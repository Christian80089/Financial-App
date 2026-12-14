# --- diagnostics bootstrap: install crash/exception logging before app code ---
import os as _diag_os
import sys as _diag_sys

_diag_dir = _diag_os.path.dirname(_diag_os.path.abspath(__file__))
if _diag_dir not in _diag_sys.path:
    _diag_sys.path.insert(0, _diag_dir)
import app_diagnostics  # noqa: E402

app_diagnostics.install_diagnostics()
# --- end diagnostics bootstrap ---

import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import (
    FileResponse,
    HTMLResponse,
    JSONResponse,
    RedirectResponse,
    Response,
)

# Livello di accesso dati: backend Databricks (default) o locale su DuckDB,
# selezionato dalla variabile d'ambiente DATA_BACKEND (vedi backend/datasource.py).
try:
    from .datasource import get_client, run_query  # pacchetto backend.* (uvicorn backend.main:app)
except ImportError:
    from datasource import get_client, run_query  # import come modulo top-level

# --- Logging Setup ---
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s"
)
logger = logging.getLogger(__name__)


def _internal_error(context: str, exc: Exception) -> HTTPException:
    """500 generico con error id correlabile ai log (no dettagli SQL/interni al client)."""
    err_id = uuid.uuid4().hex[:12]
    logger.exception("%s (error_id=%s)", context, err_id)
    return HTTPException(status_code=500, detail=f"errore interno (id {err_id})")

app = FastAPI(title="Dashboard Finanze: Bollette Luce, Gas, Acqua, TARI, Condominio, Costi ACI, Stipendio ed Estratti Conto")

# Compressione HTTP delle risposte JSON: l'overview non compressa pesa ~1.3 MB
# (2124 righe) e domina i tempi di rete di refresh e cambio pagina.
app.add_middleware(GZipMiddleware, minimum_size=1024)

# --- Autenticazione HTTP: piattaforma (default) o utenti da tabella ---
# Su Databricks Apps l'autenticazione è già gestita dalla piattaforma (OAuth):
# se le variabili non sono impostate (default) il middleware non fa nulla e
# l'identità arriva dagli header X-Forwarded-* iniettati SOLO dalla piattaforma.
# Su hosting esterno due meccanismi:
#   - APP_USERNAME/APP_PASSWORD: account condiviso (ops) su tutta l'app;
#   - APP_USER_AUTH=table: ogni utente ha le sue credenziali in
#     {CONFIG_SCHEMA}.clienti_utenti (colonna password_hash, PBKDF2). Il login
#     decide anche il cliente: l'identità autenticata è quella che _ctx_cliente
#     risolve in cliente → uc_catalog → tabelle, quindi ogni utente vede solo i
#     dati del proprio cliente. In questa modalità gli header X-Forwarded-*
#     inviati dal client NON sono fidati (spoofabili fuori dalla piattaforma:
#     chiunque potrebbe fingersi un altro utente) e vengono ignorati.
APP_USERNAME = os.environ.get("APP_USERNAME")
APP_PASSWORD = os.environ.get("APP_PASSWORD")
APP_USER_AUTH = os.environ.get("APP_USER_AUTH", "").strip().lower() == "table"

# Hash delle password: pbkdf2_sha256$<iterazioni>$<salt hex>$<digest hex>
# (formato condiviso con scripts/set_utente_password.py)
_PBKDF2_ITERATIONS = 390_000
# Cache identità→hash (5 min): evita una query al warehouse a ogni richiesta;
# la revoca/rotazione di una password vale al più 5 minuti dopo la modifica.
_USER_CACHE_TTL = 300
_user_cache: dict[str, Any] = {"ts": 0.0, "users": {}}
# Cache dei login riusciti (5 min): il verify PBKDF2 costa ~100ms di CPU e il
# browser reinvia le credenziali Basic a ogni richiesta (anche i file statici).
_auth_cache: dict[tuple[str, str], float] = {}


def _hash_password(password: str) -> str:
    """Genera l'hash PBKDF2 da salvare in clienti_utenti.password_hash."""
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt, _PBKDF2_ITERATIONS
    ).hex()
    return f"pbkdf2_sha256${_PBKDF2_ITERATIONS}${salt.hex()}${digest}"


def _verify_password(password: str, stored: str | None) -> bool:
    """Verifica una password contro l'hash PBKDF2 salvato (tempo costante)."""
    if not stored:
        return False
    try:
        algo, iterations, salt, digest = stored.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        calc = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), bytes.fromhex(salt), int(iterations)
        ).hex()
        return hmac.compare_digest(calc, digest)
    except Exception:
        return False


def _utenti_auth() -> dict[str, str]:
    """identità (lowercase) → password_hash da {CONFIG_SCHEMA}.clienti_utenti.

    Fail-closed: se la tabella non è leggibile si usa l'ultima cache valida
    (o nessun utente), mai un accesso senza verifica.
    """
    now = time.time()
    if now - _user_cache["ts"] > _USER_CACHE_TTL:
        try:
            rows = run_query(
                f"SELECT identita, password_hash FROM {CONFIG_SCHEMA}.clienti_utenti "
                f"WHERE password_hash IS NOT NULL"
            )
            _user_cache["users"] = {
                r["identita"].strip().lower(): r["password_hash"] for r in rows
            }
        except Exception:
            # Tabella non leggibile (bootstrap fail-closed): resta l'ultima cache
            logger.exception("lettura clienti_utenti per l'auth fallita (fail-closed)")
        _user_cache["ts"] = now
    return _user_cache["users"]


def _check_user_credentials(username: str, password: str) -> bool:
    """Verifica Basic per-utente con cache dei login riusciti (5 min)."""
    user = username.strip().lower()
    key = (user, hashlib.sha256(password.encode("utf-8")).hexdigest())
    now = time.time()
    hit = _auth_cache.get(key)
    if hit is not None and now - hit < _USER_CACHE_TTL:
        return True
    if _verify_password(password, _utenti_auth().get(user)):
        _auth_cache[key] = now
        if len(_auth_cache) > 512:  # rasatura: tiene solo login recenti
            cutoff = now - _USER_CACHE_TTL
            for k in [k for k, t in _auth_cache.items() if t < cutoff]:
                _auth_cache.pop(k, None)
        return True
    return False


# --- Sessioni (pagina di login, modalità APP_USER_AUTH=table) ---
# Cookie firmato HMAC: payload base64url + firma. Il token è vincolato
# all'hash della password (fingerprint): ruotare o revocare la password
# invalida anche le sessioni già emesse. TTL 7 giorni.
_SESSION_COOKIE = "app_session"
_SESSION_TTL = 7 * 24 * 3600
# Segreto di firma: da env (stabile, sopravvive ai riavvii) o casuale per
# processo (i login si perdono a ogni riavvio del container).
_SESSION_SECRET = os.environ.get("APP_SESSION_SECRET") or secrets.token_hex(32)


def _hash_fingerprint(stored: str) -> str:
    """Fingerprint breve dell'hash salvato (lega la sessione alla password)."""
    return hashlib.sha256(stored.encode("utf-8")).hexdigest()[:8]


def _session_token(user: str, fingerprint: str) -> str:
    """Token di sessione firmato: base64url(payload).hmac."""
    payload = json.dumps(
        {"u": user, "h": fingerprint, "t": int(time.time())},
        separators=(",", ":"),
    )
    body = base64.urlsafe_b64encode(payload.encode("utf-8")).decode("ascii")
    sig = hmac.new(
        _SESSION_SECRET.encode("utf-8"), body.encode("ascii"), hashlib.sha256
    ).hexdigest()
    return f"{body}.{sig}"


def _session_identity(request: Request) -> str | None:
    """Cookie di sessione → identità, se firma valida, non scaduto e con
    fingerprint ancora corrispondente alla password salvata."""
    token = request.cookies.get(_SESSION_COOKIE)
    if not token:
        return None
    try:
        body, sig = token.split(".", 1)
        calc = hmac.new(
            _SESSION_SECRET.encode("utf-8"), body.encode("ascii"), hashlib.sha256
        ).hexdigest()
        if not hmac.compare_digest(calc, sig):
            return None
        payload = json.loads(base64.urlsafe_b64decode(body.encode("ascii")))
        user = str(payload.get("u", "")).strip().lower()
        fp = str(payload.get("h", ""))
        ts = int(payload.get("t", 0))
        if not user or time.time() - ts > _SESSION_TTL:
            return None
        if fp == "admin":
            # Sessione dell'account ops: valida solo se l'account esiste ancora
            return user if (APP_USERNAME and user == APP_USERNAME.strip().lower()) else None
        stored = _utenti_auth().get(user)
        if not stored or _hash_fingerprint(stored) != fp:
            return None  # password ruotata/revocata: sessione invalidata
        return user
    except Exception:
        return None


@app.middleware("http")
async def optional_basic_auth(request: Request, call_next):
    if APP_USER_AUTH:
        # Modalità per-utente (hosting esterno): identità SOLO dal login —
        # sessione (cookie firmato emesso da /api/login) oppure credenziali
        # Basic (per client API/curl). Gli header X-Forwarded-* del client sono
        # rifiutati: fuori dalla piattaforma chiunque può fingersi un altro
        # utente. Senza login: pagina /login per il browser, 401 JSON per le
        # API (nessun WWW-Authenticate, così il browser non apre il popup).
        if request.url.path in ("/login", "/api/login", "/api/logout"):
            return await call_next(request)
        forwarded = (b"x-forwarded-preferred-username", b"x-forwarded-email")
        request.scope["headers"] = [
            (k, v)
            for k, v in request.scope.get("headers", [])
            if k.lower() not in forwarded
        ]
        identity: str | None = _session_identity(request)
        if identity is None:
            header = request.headers.get("authorization", "")
            scheme, _, param = header.partition(" ")
            basic_ok = False
            if scheme.lower() == "basic" and param:
                try:
                    decoded = base64.b64decode(param).decode("utf-8")
                    username, _, password = decoded.partition(":")
                except Exception:
                    username = password = ""
                if (
                    APP_USERNAME
                    and APP_PASSWORD
                    and hmac.compare_digest(username, APP_USERNAME)
                    and hmac.compare_digest(password, APP_PASSWORD)
                ):
                    basic_ok = True  # account ops condiviso: identità anonima (bootstrap)
                elif username and _check_user_credentials(username, password):
                    basic_ok = True
                    identity = username.strip().lower()
                else:
                    # Basic errato: 401 secco, senza popup
                    return JSONResponse(
                        {"detail": "credenziali non valide"}, status_code=401
                    )
            if not basic_ok:
                # Nessuna sessione né Basic: il browser va alla pagina di login,
                # le chiamate API/statici ricevono 401 JSON (fetch del frontend).
                if (
                    request.method == "GET"
                    and "text/html" in request.headers.get("accept", "")
                ):
                    return RedirectResponse("/login", status_code=302)
                return JSONResponse(
                    {"detail": "autenticazione richiesta"}, status_code=401
                )
        if identity:
            # Identità autenticata: la inietta come header interno (fidato) per
            # _request_user → _ctx_cliente → cliente/catalog/tabelle del cliente.
            request.scope["headers"] = request.scope["headers"] + [
                (b"x-forwarded-preferred-username", identity.encode("utf-8"))
            ]
        return await call_next(request)
    if APP_USERNAME and APP_PASSWORD:
        header = request.headers.get("authorization", "")
        scheme, _, param = header.partition(" ")
        ok = False
        if scheme.lower() == "basic" and param:
            try:
                decoded = base64.b64decode(param).decode("utf-8")
                user, _, password = decoded.partition(":")
                ok = hmac.compare_digest(user, APP_USERNAME) and hmac.compare_digest(
                    password, APP_PASSWORD
                )
            except Exception:
                ok = False
        if not ok:
            return Response(
                status_code=401,
                headers={"WWW-Authenticate": 'Basic realm="financial-app"'},
            )
    return await call_next(request)

# --- Databricks / Unity Catalog config ---
# CATALOG resta solo come default del bootstrap (DuckDB locale e usi residui):
# il perimetro dati reale è per cliente, risolto da _ctx_cliente (config da
# tabelle: clienti, clienti_utenti, piani, abbonamenti, fonti_cliente).
CATALOG = os.environ.get("BOLLETTE_CATALOG", "workspace")
CACHE_TTL_SECONDS = 300

# Configurazione per tipo (luce / gas / acqua / tari / condominio / aci / internet / assicurazioni / stipendio): tabelle curate
# di destinazione e colonne di header e dettaglio. Bollette (luce/gas/acqua): voci
# di costo; TARI: voci di costo dell'avviso; ACI: voci del versamento bollo auto;
# stipendio: voci busta paga.
_TIPI: dict[str, dict[str, str]] = {
    "luce": {
        "header_table": f"{CATALOG}.cur.bollette_luce_header",
        "detail_table": f"{CATALOG}.cur.bollette_luce_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, numero_fattura, codice_fornitura,
  codice_pod, indirizzo_fatturazione,
  data_fattura, periodo_inizio, periodo_fine,
  data_scadenza_pagamento, data_scadenza_offerta,
  importo_totale_da_pagare_eur, potenza_impegnata_kw,
  consumo_fatturato_kwh, consumo_annuo_kwh, nome_offerta,
  metodo_pagamento, mercato, tipologia_cliente,
  mandatory_ok, mandatory_missing
""",
    },
    "gas": {
        "header_table": f"{CATALOG}.cur.bollette_gas_header",
        "detail_table": f"{CATALOG}.cur.bollette_gas_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, numero_fattura, codice_fornitura,
  codice_pod, categoria_uso, matricola_contatore,
  indirizzo_fatturazione, data_fattura, periodo_inizio, periodo_fine,
  data_scadenza_pagamento, data_scadenza_offerta,
  importo_totale_da_pagare_eur, consumo_fatturato_effettivo_smc,
  consumo_fatturato_stimato_smc, consumo_annuo_stimato_smc, nome_offerta,
  metodo_pagamento, mercato, tipologia_cliente,
  mandatory_ok, mandatory_missing
""",
    },
    # Acqua: bollette del servizio idrico integrato (Comune di San Tammaro).
    "acqua": {
        "header_table": f"{CATALOG}.cur.bollette_acqua_header",
        "detail_table": f"{CATALOG}.cur.bollette_acqua_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, numero_fattura,
  indirizzo_fornitura, tipologia_fattura, tipologia_tariffa,
  matricola_contatore, data_fattura, periodo_inizio, periodo_fine,
  data_scadenza_pagamento, importo_totale_da_pagare_eur, metodo_pagamento,
  consumo_fatturato_effettivo_mc, consumo_fatturato_stimato_mc,
  consumo_totale_fatturato_mc, consumo_medio_annuo_stimato_mc,
  mandatory_ok, mandatory_missing
""",
    },
    # TARI: avvisi di pagamento tassa rifiuti (Comune di San Tammaro).
    # numero_avviso e data_avviso sono aliasati come numero_fattura/data_fattura
    # così la dashboard bollette del frontend li riusa senza modifiche.
    "tari": {
        "header_table": f"{CATALOG}.cur.bollette_tari_header",
        "detail_table": f"{CATALOG}.cur.bollette_tari_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, numero_avviso AS numero_fattura,
  data_avviso AS data_fattura, codice_utenza,
  indirizzo_immobile, categoria_utenza, dati_catastali,
  riduzioni, periodo_inizio, periodo_fine, data_scadenza_pagamento,
  anno_riferimento, giorni, superficie_mq, numero_rate,
  importo_totale_da_pagare_eur, quota_tari_eur, quota_tefa_eur,
  mandatory_ok, mandatory_missing
""",
        "header_order": "anno_riferimento, data_avviso",
        "detail_columns": """
  file_path, fornitore, numero_avviso AS numero_fattura,
  data_avviso AS data_fattura,
  voce_ordine, descrizione, importo_eur, quantita
""",
        "detail_order": "data_avviso, numero_avviso, voce_ordine",
    },
    # Condominio: solleciti/avvisi di pagamento oneri condominiali (Studio Verrillo,
    # Condominio Parco Il Nuovo Villaggio). data_documento e gestione_periodo_* sono
    # aliasati come data_fattura / periodo_inizio / periodo_fine e la scadenza di
    # ogni rata come quantita, così la dashboard bollette del frontend li riusa
    # senza modifiche.
    "condominio": {
        "header_table": f"{CATALOG}.cur.spese_condominio_header",
        "detail_table": f"{CATALOG}.cur.spese_condominio_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, ente, amministratore, condominio_indirizzo,
  unita_immobiliare_codice,
  tipo_documento, data_documento AS data_fattura, gestione_tipo,
  gestione_periodo_inizio AS periodo_inizio, gestione_periodo_fine AS periodo_fine,
  importo_totale_da_pagare_eur,
  mandatory_ok, mandatory_missing
""",
        "header_order": "data_documento",
        "detail_columns": """
  file_path, fornitore, tipo_documento,
  data_documento AS data_fattura,
  voce_ordine, descrizione, date_format(scadenza, 'dd/MM/yyyy') AS quantita,
  importo_eur
""",
        "detail_order": "data_documento, file_path, voce_ordine",
    },
    # ACI: attestazioni di versamento bollo auto (esattore BolloNet). data_versamento
    # e data_scadenza_bollo sono aliasati come data_fattura / data_scadenza_pagamento
    # e numero_versamento come numero_fattura, così la dashboard bollette del
    # frontend li riusa senza modifiche.
    "aci": {
        "header_table": f"{CATALOG}.cur.costi_aci_header",
        "detail_table": f"{CATALOG}.cur.costi_aci_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, targa, tipo_veicolo, alimentazione,
  classe_ambientale, potenza_kw, destinazione_uso, causale_versamento,
  regione, ufficio_esattore, iuv, identificativo_bollo,
  data_immatricolazione, validita_mesi,
  numero_versamento AS numero_fattura,
  data_versamento AS data_fattura, data_scadenza_bollo AS data_scadenza_pagamento,
  importo_totale_da_pagare_eur, tassa_eur, sanzioni_eur, interessi_eur,
  mandatory_ok, mandatory_missing
""",
        "header_order": "data_versamento, targa",
        "detail_columns": """
  file_path, fornitore, targa,
  data_versamento AS data_fattura,
  voce_ordine, descrizione, importo_eur, quantita
""",
        "detail_order": "data_versamento, targa, voce_ordine",
    },
    # Internet: fatture di connettività (fibra/telefonia), pattern bollette luce
    # (stesse colonne, nessun alias: il dettaglio riusa il default luce).
    "internet": {
        "header_table": f"{CATALOG}.cur.bollette_internet_header",
        "detail_table": f"{CATALOG}.cur.bollette_internet_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, codice_fornitura, tipo_servizio,
  indirizzo_fornitura,
  numero_fattura, data_fattura, periodo_inizio, periodo_fine,
  data_scadenza_pagamento, importo_totale_da_pagare_eur,
  nome_offerta, metodo_pagamento,
  mandatory_ok, mandatory_missing
""",
        "header_order": "data_fattura, numero_fattura",
    },
    # Assicurazioni: polizze/quietanze/rate. numero_documento e data_documento
    # sono aliasati come numero_fattura/data_fattura (pattern tari/aci) così la
    # dashboard bollette del frontend li riusa senza modifiche.
    "assicurazioni": {
        "header_table": f"{CATALOG}.cur.polizze_assicurazioni_header",
        "detail_table": f"{CATALOG}.cur.polizze_assicurazioni_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, tipo_documento, tipo_polizza,
  numero_polizza, targa, frequenza_pagamento,
  numero_documento AS numero_fattura,
  data_documento AS data_fattura, data_effetto, data_scadenza,
  data_scadenza_pagamento,
  importo_totale_da_pagare_eur,
  mandatory_ok, mandatory_missing
""",
        "header_order": "data_fattura, numero_polizza",
        "detail_columns": """
  file_path, fornitore, tipo_documento, numero_polizza AS numero_fattura,
  data_documento AS data_fattura,
  voce_ordine, descrizione, importo_eur, quantita
""",
        "detail_order": "data_fattura, numero_polizza, voce_ordine",
    },
    # Buste paga: header una riga per busta, dettaglio una riga per voce.
    "stipendio": {
        "header_table": f"{CATALOG}.cur.entrate_stipendio_header",
        "detail_table": f"{CATALOG}.cur.entrate_stipendio_dettaglio",
        "header_columns": """
  file_path, file_name, datore_lavoro, azienda,
  mese_numero, anno, periodo_paga, periodo_data,
  ore_lavorate, ore_smart_working, ore_straordinarie,
  ore_ferie_residue, ore_permessi_residui, giorni_lavorati, giorni_retribuiti,
  retribuzione_mensile_eur, totale_competenze_eur, totale_ritenute_eur,
  netto_in_busta_eur, irpef_netta_mensile_eur,
  addizionale_regionale_eur, addizionale_comunale_eur, tfr_mese_eur,
  mandatory_ok, mandatory_missing
""",
        "header_order": "anno, mese_numero",
        "detail_columns": """
  file_path, anno, mese_numero, voce_ordine, codice, descrizione,
  ore_o_giorni, dato_base, importo_figurativo_eur, ritenuta_eur, competenza_eur
""",
        "detail_order": "anno, mese_numero, voce_ordine",
    },
    # Estratti conto bancari (ING Conto Corrente Arancio): header una riga per
    # estratto, dettaglio una riga per movimento (uscita o entrata).
    "estratti_conto": {
        "header_table": f"{CATALOG}.cur.estratti_conto_header",
        "detail_table": f"{CATALOG}.cur.estratti_conto_movimenti",
        "header_columns": """
  file_path, file_name, fornitore, banca, tipo_conto, frequenza,
  data_riferimento, data_inizio_movimenti, data_fine_movimenti,
  saldo_iniziale_eur, saldo_finale_eur, n_movimenti,
  mandatory_ok, mandatory_missing
""",
        "header_order": "data_riferimento",
        "detail_columns": """
  file_path, fornitore, data_riferimento,
  movimento_ordine, data_operazione, data_valuta,
  uscita_eur, entrata_eur, descrizione
""",
        "detail_order": "data_operazione, movimento_ordine",
    },
}


def _header_sql(tipo: str, tipi: dict[str, dict] | None = None, ctx: dict[str, Any] | None = None) -> str:
    # ctx presente → gate di revisione: SOLO i documenti confermati (alias d;
    # i pendenti e i rigettati restano fuori), con le info di revisione (stato,
    # chi, quando) accanto ai dati del documento. Il LEFT JOIN usa una subquery
    # con colonne rinominate (rev_key/stato_revisione) così i nomi comuni
    # (file_path, bk, stato) non entrano in conflitto con l'header.
    cfg = (tipi or _TIPI)[tipo]
    if ctx is None:
        return (
            f"SELECT {cfg['header_columns'].strip()}\n"
            f"FROM {cfg['header_table']}\n"
            f"ORDER BY {cfg.get('header_order', 'data_fattura')}"
        )
    # Oltre al gate di revisione, la bk del documento (identità di business
    # usata anche dalle anomalie verificate) e lo stato di pagamento impostato
    # dall'utente (da_pagare | pagato_dichiarato | pagato_verificato) via
    # pagamenti_documenti. Join DIRETTO sulla tabella
    # (niente subquery): l'ORDER BY usa colonne originali del tipo (data_avviso,
    # data_versamento, data_documento...) che una subquery con alias romperebbe
    # (risolvevano a 500 su tari/aci). Le subquery di join rinominano le colonne
    # comuni (bk/file_path/stato) così non entrano in conflitto con l'header.
    return (
        f"SELECT bk, {cfg['header_columns'].strip()},\n"
        f"       coalesce(rev.stato_revisione, 'da_revisionare') AS stato_revisione,\n"
        f"       rev.confermato_da, CAST(rev.confermato_at AS STRING) AS confermato_at,\n"
        f"       coalesce(pag.stato_pagamento, 'da_pagare') AS stato_pagamento,\n"
        f"       CAST(pag.data_pagamento AS STRING) AS data_pagamento\n"
        f"FROM {cfg['header_table']} d\n"
        f"LEFT JOIN (\n"
        f"  SELECT coalesce(bk, file_path) AS rev_key, stato AS stato_revisione, confermato_da, confermato_at\n"
        f"  FROM {_REVISIONI_TABLE} WHERE cliente_id = '{_esc_sql(ctx['cliente_id'])}'\n"
        f") rev ON rev.rev_key = coalesce(d.bk, d.file_path)\n"
        f"LEFT JOIN (\n"
        f"  SELECT bk AS pag_key, fonte AS pag_fonte, stato AS stato_pagamento, data_pagamento\n"
        f"  FROM {_PAGAMENTI_TABLE} WHERE cliente_id = '{_esc_sql(ctx['cliente_id'])}'\n"
        f") pag ON pag.pag_key = d.bk AND pag.pag_fonte = '{_esc_sql(tipo)}'\n"
        f"WHERE {_confermato_sql(ctx, 'coalesce(rv.bk, rv.file_path) = coalesce(d.bk, d.file_path)')}\n"
        f"ORDER BY {cfg.get('header_order', 'data_fattura')}"
    )


def _detail_sql(tipo: str, tipi: dict[str, dict] | None = None, ctx: dict[str, Any] | None = None) -> str:
    # ctx presente → gate di revisione: SOLO le voci dei documenti confermati.
    cfg = (tipi or _TIPI)[tipo]
    columns = cfg.get(
        "detail_columns",
        "file_path, fornitore, numero_fattura, data_fattura,\n"
        "voce_ordine, descrizione, importo_eur, quantita",
    )
    where = (
        f"WHERE {_confermato_sql(ctx, 'coalesce(rv.bk, rv.file_path) = coalesce(d.bk, d.file_path)')}\n"
        if ctx is not None else ""
    )
    return (
        f"SELECT {columns.strip()}\n"
        f"FROM {cfg['detail_table']} d\n"
        f"{where}"
        f"ORDER BY {cfg.get('detail_order', 'data_fattura, numero_fattura, voce_ordine')}"
    )

# Cache per tipo degli ultimi risultati caricati (TTL CACHE_TTL_SECONDS).
# L'accesso dati è in backend/datasource.py (Databricks o DuckDB locale).
_bollette_cache: dict[str, dict[str, Any]] = {}

# Cache breve (60s) dei GET "piccoli" richiesti a ogni caricamento pagina
# (revisione, scadenze, anomalie, budget): senza cache ogni switch/refresh
# sparava una query al warehouse anche senza dati nuovi. Le mutazioni e i run
# ETL con nuovi dati invalidano le chiavi toccate, quindi l'utente continua a
# vedere subito i cambiamenti che fa lui; al peggio un documento arrivato da
# un run ETL esterno (fuori dall'app) appare con 60s di ritardo.
_API_CACHE_TTL = 60


def _api_cache_get(key: str) -> dict[str, Any] | None:
    cache = _bollette_cache.get(key)
    if (
        cache is not None
        and cache.get("data") is not None
        and time.time() - cache["ts"] < _API_CACHE_TTL
    ):
        return cache["data"]
    return None


def _api_cache_put(key: str, data: dict[str, Any]) -> None:
    _bollette_cache[key] = {"ts": time.time(), "data": data}


def _api_cache_invalidate(cliente_id: str, *chiavi: str) -> None:
    for c in chiavi:
        _bollette_cache.pop(f"{cliente_id}:{c}", None)


def _invalidate_budget(cliente_id: str) -> None:
    pref = f"{cliente_id}:budget"
    for k in [k for k in _bollette_cache if k == pref or k.startswith(f"{pref}:")]:
        _bollette_cache.pop(k, None)


# --- Config del cliente (fonti attive) ---
# Il config vive nelle tabelle dello schema config (clienti, clienti_utenti,
# piani, abbonamenti, fonti_cliente): vedere _ctx_cliente più avanti.
# La DuckDB locale di sviluppo può usare il JSON nel volume come prima.

# --- Refresh manuali (?refresh=true): limite 5 ogni 30 minuti per utente ---
# Il bottone di refresh del frontend forza il ricaricamento dei dati della
# pagina corrente bypassando la cache di 5 minuti. Per non martellare il
# warehouse i refresh manuali sono limitati a 5 in ogni finestra di 30
# minuti per utente (l'utente OAuth è negli header X-Forwarded-* iniettati
# dalla piattaforma Databricks Apps). Oltre il limite: 429 con l'attesa in
# secondi; la quota residua è esposta da /api/refresh-quota.
MANUAL_REFRESH_LIMIT = 5
MANUAL_REFRESH_WINDOW = 30 * 60  # secondi
_refresh_log: dict[str, list[float]] = {}


def _request_user(request: Request) -> str:
    return (
        request.headers.get("X-Forwarded-Preferred-Username")
        or request.headers.get("X-Forwarded-Email")
        or "anonimo"
    )


def _refresh_window(user: str) -> list[float]:
    """Timestamp dei refresh manuali dell'utente ancora nella finestra."""
    now = time.time()
    return [t for t in _refresh_log.get(user, []) if now - t < MANUAL_REFRESH_WINDOW]


def _refresh_remaining(user: str) -> int:
    return max(0, MANUAL_REFRESH_LIMIT - len(_refresh_window(user)))


def _refresh_retry_after(user: str) -> int:
    """Secondi dopo cui si libera un posto (0 se la quota non è esaurita)."""
    window = _refresh_window(user)
    if len(window) < MANUAL_REFRESH_LIMIT:
        return 0
    return max(1, int(MANUAL_REFRESH_WINDOW - (time.time() - min(window))))


def _register_refresh(user: str) -> dict[str, int]:
    """Registra un refresh manuale riuscito; ritorna la quota aggiornata."""
    _refresh_log.setdefault(user, []).append(time.time())
    return {
        "rimanenti": _refresh_remaining(user),
        "attesa_sec": _refresh_retry_after(user),
    }


# --- Multi-cliente: clienti, piani, abbonamenti e config fonti da tabelle ---
# Fonte autoritativa dell'app = schema config di Unity Catalog:
#   clienti (1 riga = 1 cliente, con il suo uc_catalog Databricks),
#   clienti_utenti (identità OAuth → cliente), piani (catalogo),
#   abbonamenti (validità del diritto di accesso), fonti_cliente (fonti
#   attive e tabelle raw/cur del cliente). Ogni richiesta risolve
#   identità → cliente attivo → abbonamento attivo → catalog e tabelle:
#   stato account, abbonamento e diritto di accesso restano distinti.
# Fail-closed: identità sconosciuta (con più clienti attivi), cliente
# sospeso o abbonamento scaduto → 403 esplicito, mai fail-open.
CONFIG_SCHEMA = os.environ.get("BOLLETTE_CONFIG_SCHEMA", "workspace.config")
STAGING_SCHEMA = os.environ.get("BOLLETTE_STAGING_SCHEMA", "workspace.staging")
_REVISIONI_TABLE = f"{STAGING_SCHEMA}.revisioni_documenti"
_cliente_cache: dict[str, dict[str, Any]] = {}  # cliente_id -> {ts, ctx}


def _esc_sql(value: Any) -> str:
    """Apici raddoppiati per l'interpolazione sicura dei valori nei SQL."""
    return str(value).replace("'", "''")


def _ctx_tipi(uc_catalog: str, fonti_cfg: dict[str, Any]) -> dict[str, dict]:
    """Tipi del cliente: stesse colonne dello schema standard del framework,
    nomi tabelle dal suo config fonti prefissati sul suo catalog."""
    tipi: dict[str, dict] = {}
    for fonte, fcfg in fonti_cfg.items():
        if fonte in _TIPI and fcfg:
            tipi[fonte] = {
                **_TIPI[fonte],
                "header_table": f"{uc_catalog}.cur.{fcfg['header_table']}",
                "detail_table": f"{uc_catalog}.cur.{fcfg['dettaglio_table']}",
            }
    return tipi


def _ctx_cliente(request: Request, refresh: bool = False) -> dict[str, Any]:
    """Identità OAuth → cliente + diritto di accesso + config fonti + tabelle.

    Il diritto NON è "avere un account": serve cliente attivo con
    abbonamento attivo. Bootstrap: finché esiste un solo cliente attivo,
    un'identità non mappata è dirottata su di lui (avviso nei log) — da
    rimuovere al secondo cliente. Config fonti cache-ata 5 minuti.
    """
    user = _request_user(request)
    now = time.time()
    rows = run_query(f"""
      SELECT c.cliente_id, c.nome, c.uc_catalog, c.stato,
             a.piano_id, a.stato AS stato_abb
      FROM {CONFIG_SCHEMA}.clienti_utenti u
      JOIN {CONFIG_SCHEMA}.clienti c ON c.cliente_id = u.cliente_id
      LEFT JOIN {CONFIG_SCHEMA}.abbonamenti a
        ON a.cliente_id = c.cliente_id AND a.stato = 'attivo'
           AND current_date() BETWEEN a.valido_dal AND a.valido_al
      WHERE LOWER(u.identita) = '{_esc_sql(user).lower()}'
    """)
    if rows:
        c = rows[0]
        if c["stato"] != "attivo":
            raise HTTPException(
                status_code=403,
                detail=(
                    f"account cliente '{c['cliente_id']}' {c['stato']}: "
                    "accesso non consentito, contattare l'assistenza"
                ),
            )
        if not c["piano_id"]:
            raise HTTPException(
                status_code=403,
                detail="nessun abbonamento attivo: rinnovarlo per accedere all'app",
            )
        cliente_id, uc_catalog, nome, piano = (
            c["cliente_id"], c["uc_catalog"], c["nome"], c["piano_id"]
        )
    else:
        attivi = run_query(
            f"SELECT cliente_id, nome, uc_catalog FROM {CONFIG_SCHEMA}.clienti "
            f"WHERE stato = 'attivo' LIMIT 2"
        )
        if len(attivi) != 1:
            raise HTTPException(
                status_code=403,
                detail=(
                    f"identità '{user}' non associata a nessun cliente: "
                    "richiedere l'associazione all'assistenza"
                ),
            )
        logger.warning(
            "Bootstrap multi-cliente: identità '%s' non mappata, uso l'unico cliente attivo '%s'",
            user, attivi[0]["cliente_id"],
        )
        cliente_id, uc_catalog, nome, piano = (
            attivi[0]["cliente_id"], attivi[0]["uc_catalog"], attivi[0]["nome"], None
        )
    if (
        not refresh
        and cliente_id in _cliente_cache
        and now - _cliente_cache[cliente_id]["ts"] < CACHE_TTL_SECONDS
    ):
        return _cliente_cache[cliente_id]["ctx"]
    frows = run_query(f"""
      SELECT fonte, raw_table, header_table, dettaglio_table, fornitore_col
      FROM {CONFIG_SCHEMA}.fonti_cliente
      WHERE cliente_id = '{_esc_sql(cliente_id)}' AND attivo = true
      ORDER BY fonte
    """)
    if not frows:
        raise HTTPException(
            status_code=503,
            detail=f"config fonti del cliente '{cliente_id}' assente: contattare l'assistenza",
        )
    fonti_cfg = {r["fonte"]: dict(r) for r in frows}
    ctx = {
        "cliente_id": cliente_id,
        "nome": nome,
        "catalog": uc_catalog,
        "piano": piano,
        "fonti": fonti_cfg,
        "tipi": _ctx_tipi(uc_catalog, fonti_cfg),
    }
    _cliente_cache[cliente_id] = {"ts": now, "ctx": ctx}
    return ctx


# --- API Routes ---
@app.get("/api/hello")
async def hello():
    logger.info("Accessed /api/hello")
    return {"message": "Hello from FastAPI!"}


# Health check "deep" con risultati cachati (60s) per non martellare il
# warehouse a ogni probe del deploy (interno o esterno).
_health_cache: dict[str, Any] = {"ts": 0.0, "data": None}
_HEALTH_TTL = 60


@app.get("/api/health")
def health_check(refresh: bool = False):
    """Health check: app + config cliente + backend dati (cachato 60s).

    "healthy" se tutto risponde, "degraded" con i dettagli dei check falliti.
    I check falliti non alzano eccezioni: l'endpoint resta utilizzabile come
    readiness probe dell'hosting.
    """
    now = time.time()
    if (
        refresh
        or _health_cache["data"] is None
        or now - _health_cache["ts"] >= _HEALTH_TTL
    ):
        checks: dict[str, str] = {}
        try:
            run_query(f"SELECT 1 AS ok FROM {CONFIG_SCHEMA}.clienti LIMIT 1")
            checks["config"] = "ok"
        except Exception as exc:
            checks["config"] = f"errore: {type(exc).__name__}"
        try:
            run_query("SELECT 1")
            checks["dati"] = "ok"
        except Exception as exc:
            checks["dati"] = f"errore: {type(exc).__name__}"
        status = "healthy" if all(v == "ok" for v in checks.values()) else "degraded"
        _health_cache.update(
            ts=now, data={"status": status, "checks": checks}
        )
        logger.info("Health check: %s %s", status, checks)
    return _health_cache["data"]


@app.get("/api/fonti")
def get_fonti(request: Request, refresh: bool = False):
    """Fonti attive del cliente dalla sua config in fonti_cliente (tabelle).

    Per ogni fonte: dashboard=true se l'app ha una pagina dedicata (i tipi
    del cliente). Il frontend costruisce la sidebar dalle fonti attive.
    `?refresh=true` bypassa la cache di 5 minuti del config cliente.
    """
    try:
        ctx = _ctx_cliente(request, refresh)
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Errore lettura config cliente (tabelle config)", exc)
    fonti = [
        {
            "fonte": fonte,
            "attiva": True,
            "dashboard": fonte in ctx["tipi"],
            "raw_table": (fcfg or {}).get("raw_table"),
            "header_table": (fcfg or {}).get("header_table"),
            "dettaglio_table": (fcfg or {}).get("dettaglio_table"),
        }
        for fonte, fcfg in ctx["fonti"].items()
    ]
    return {
        "cliente": ctx["nome"] or ctx["cliente_id"],
        "cliente_id": ctx["cliente_id"],
        "descrizione": None,
        "catalog": ctx["catalog"],
        "fonti": fonti,
    }


@app.get("/api/bollette")
def get_bollette(request: Request, tipo: str = "luce", refresh: bool = False):
    """Restituisce bollette (header) e voci di costo (dettaglio) da Unity Catalog.

    `?tipo=luce` (default) legge le tabelle curate luce, `?tipo=gas` quelle gas,
    `?tipo=acqua` le bollette del servizio idrico, `?tipo=tari` gli avvisi TARI,
    `?tipo=condominio` i solleciti/avvisi di spese condominiali,
    `?tipo=aci` le attestazioni di versamento bollo auto (costi veicoli ACI),
    `?tipo=stipendio` le buste paga (entrate stipendio Relatech),
    `?tipo=estratti_conto` gli estratti conto bancari (ING Conto Arancio).
    I dati sono piccoli (decine di righe), quindi un solo endpoint che restituisce
    tutto e lascia al frontend l'interattività (filtri, grafici). Cache di 5 minuti
    per tipo; `?refresh=true` la bypassa (limite: 5 refresh manuali ogni 30
    minuti per utente, oltre il quale risponde 429).
    """
    # Cliente + fonti attive + tabelle: risolti dall'identità OAuth (config in
    # tabelle). _ctx_cliente è fail-closed (403/503 espliciti, mai fail-open).
    ctx = _ctx_cliente(request)
    tipi = ctx["tipi"]
    if tipo not in tipi:
        raise HTTPException(
            status_code=400,
            detail=f"tipo non valido: {tipo!r} (valori ammessi: {', '.join(tipi)})",
        )
    if tipo not in ctx["fonti"]:
        raise HTTPException(
            status_code=400,
            detail=f"fonte non attiva per il cliente '{ctx['cliente_id']}': {tipo!r} "
            f"(attive: {', '.join(sorted(ctx['fonti']))})",
        )
    # Limite refresh manuali (5 ogni 30 min per utente): prima del bypass,
    # così un refresh rifiutato non consuma quota né tocca il warehouse.
    user = _request_user(request)
    if refresh:
        attesa = _refresh_retry_after(user)
        if attesa > 0:
            raise HTTPException(
                status_code=429,
                detail={
                    "errore": "limite refresh manuali raggiunto",
                    "attesa_sec": attesa,
                    "limite": MANUAL_REFRESH_LIMIT,
                    "finestra_min": 30,
                },
            )
    cache = _bollette_cache.setdefault(f"{ctx['cliente_id']}:{tipo}", {"ts": 0.0, "data": None})
    now = time.time()
    if (
        not refresh
        and cache["data"] is not None
        and now - cache["ts"] < CACHE_TTL_SECONDS
    ):
        return cache["data"]
    try:
        # Header e dettaglio in PARALLELO: a cache fredda i due statement
        # viaggiano insieme sul warehouse invece di sommare i loro tempi.
        with ThreadPoolExecutor(max_workers=2) as ex:
            fh = ex.submit(run_query, _header_sql(tipo, tipi, ctx))
            fd = ex.submit(run_query, _detail_sql(tipo, tipi, ctx))
            header = fh.result()
            dettaglio = fd.result()
    except Exception as exc:
        raise _internal_error(f"Errore lettura tabelle bollette (tipo={tipo})", exc)
    payload = {
        "tipo": tipo,
        "header": header,
        "dettaglio": dettaglio,
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    cache.update(ts=now, data=payload)
    logger.info(
        "Loaded %d bollette and %d voci di costo (tipo=%s)",
        len(header), len(dettaglio), tipo,
    )
    if refresh:
        # Quota aggiornata solo nella risposta, non nella copia cachata.
        payload = dict(payload, refresh_quota=_register_refresh(user))
    return payload

# --- Overview: entrate e uscite categorizzate da tutte le fonti ---
# Legge la view workspace.cur.vw_overview_entrate_uscite: una riga per documento
# (fattura, avviso, busta paga, sollecito, bollo) o movimento bancario, da tutte
# le tabelle cur generate dai notebook della folder Transformation.
def _overview_sql(ctx: dict[str, Any]) -> str:
    """Righe della view overview del cliente (documento o movimento).

    Gate di revisione: SOLO le righe dei documenti confermati (match su
    file_path — la view non espone la bk; i movimenti bancari seguono
    l'estratto di appartenenza).
    """
    return f"""
      SELECT v.data_movimento, v.anno, v.mese, v.mese_nome, v.trimestre, v.tipo, v.livello,
             v.fonte, v.categoria, v.sottocategoria, v.fornitore, v.descrizione, v.importo_eur,
             v.importo_con_segno, v.riferimento, v.file_path
      FROM {ctx['catalog']}.cur.vw_overview_entrate_uscite v
      WHERE {_confermato_sql(ctx, 'rv.file_path = v.file_path')}
      ORDER BY v.data_movimento
    """


@app.get("/api/overview")
def get_overview(request: Request, refresh: bool = False):
    """Restituisce tutte le righe della view overview entrate/uscite.

    Il dataset è piccolo (~2k righe), quindi un solo endpoint restituisce tutto e
    lascia al frontend filtri, aggregazioni e drill-down (KPI, trend, categorie,
    dettaglio). Livello 'documento' = documenti senza doppioni bancari,
    'movimento_bancario' = movimenti ING/Deutsche Bank (i due si sovrappongono).
    Cache di 5 minuti; `?refresh=true` la bypassa (limite: 5 refresh manuali
    ogni 30 minuti per utente, oltre il quale risponde 429).
    """
    user = _request_user(request)
    if refresh:
        attesa = _refresh_retry_after(user)
        if attesa > 0:
            raise HTTPException(
                status_code=429,
                detail={
                    "errore": "limite refresh manuali raggiunto",
                    "attesa_sec": attesa,
                    "limite": MANUAL_REFRESH_LIMIT,
                    "finestra_min": 30,
                },
            )
    ctx = _ctx_cliente(request)
    cache = _bollette_cache.setdefault(f"{ctx['cliente_id']}:overview", {"ts": 0.0, "data": None})
    now = time.time()
    if (
        not refresh
        and cache["data"] is not None
        and now - cache["ts"] < CACHE_TTL_SECONDS
    ):
        return cache["data"]
    try:
        righe = run_query(_overview_sql(ctx))
    except Exception as exc:
        raise _internal_error("Errore lettura view overview entrate/uscite", exc)
    payload = {
        "righe": righe,
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    cache.update(ts=now, data=payload)
    logger.info("Loaded %d righe overview entrate/uscite", len(righe))
    if refresh:
        # Quota aggiornata solo nella risposta, non nella copia cachata.
        payload = dict(payload, refresh_quota=_register_refresh(user))
    return payload


# --- Export Excel/PDF delle righe filtrate fornite dal frontend ---


def _fogli_da_payload(payload: dict[str, Any]) -> tuple[str, list[tuple[str, list[dict[str, Any]]]]]:
    """Normalizza il payload retrocompatibile {righe,nome} o {fogli,nome}."""
    def _foglio_valido(f: Any) -> bool:
        rg = f.get("righe") if isinstance(f, dict) else None
        return (
            isinstance(rg, list)
            and bool(rg)
            and isinstance(rg[0], dict)
            and all(isinstance(r, dict) for r in rg[:10])
        )

    nome_raw = str(payload.get("nome") or "export")
    nome = "".join(c if (c.isalnum() or c in "-_") else "_" for c in nome_raw)[:40] or "export"
    fogli_raw = payload.get("fogli")
    if isinstance(fogli_raw, list) and fogli_raw:
        if not all(_foglio_valido(f) for f in fogli_raw):
            raise HTTPException(
                status_code=400,
                detail="payload non valido: ogni foglio richiede 'nome' e 'righe' non vuote di oggetti",
            )
        fogli: list[tuple[str, list[dict[str, Any]]]] = [
            (str(f.get("nome") or "foglio"), f["righe"]) for f in fogli_raw
        ]
    else:
        righe = payload.get("righe")
        if (
            not isinstance(righe, list)
            or not righe
            or not isinstance(righe[0], dict)
            or not all(isinstance(r, dict) for r in righe[:10])
        ):
            raise HTTPException(status_code=400, detail="payload non valido: serve 'righe' non vuoto di oggetti")
        fogli = [(nome, righe)]
    if sum(len(rg) for _, rg in fogli) > 5000:
        raise HTTPException(status_code=400, detail="troppo grande: massimo 5000 righe per esportazione")
    return nome, fogli


@app.post("/api/export/xlsx")
def export_xlsx(payload: dict[str, Any]):
    """Esporta in .xlsx le righe fornite dal frontend (foglio singolo o multi).

    Due forme retrocompatibili:
    - {righe, nome}: un foglio singolo (export dalla tabella overview).
    - {fogli: [{nome, righe}, ...], nome}: un foglio per voce — usato dal
      pannello di export (un foglio per fonte selezionata).
    L'endpoint non interroga il warehouse: serializza e risponde con il file.
    Le celle testuali che iniziano con = + - @ sono forzate a testo (data_type
    's') per evitare che Excel le esegua come formule all'apertura del file.
    """
    nome, fogli = _fogli_da_payload(payload)
    try:
        import io

        from openpyxl import Workbook
        from openpyxl.styles import Font
        from openpyxl.utils import get_column_letter
    except Exception as exc:
        raise _internal_error("Libreria openpyxl non disponibile", exc)

    wb = Workbook()
    wb.remove(wb.active)

    def _scrivi_foglio(ws: Any, righe: list[dict[str, Any]]) -> None:
        colonne = list(righe[0].keys())
        ws.append(colonne)
        for idx in range(1, len(colonne) + 1):
            ws.cell(row=1, column=idx).font = Font(bold=True)
        for r in righe:
            ws.append([r.get(c) for c in colonne])
        # Guardia formula-injection: i valori testuali che iniziano con = + - @
        # restano testo, non formule eseguibili all'apertura del file.
        pericolosi = ("=", "+", "-", "@")
        for r_idx, r in enumerate(righe, start=2):
            for c_idx, col in enumerate(colonne, start=1):
                v = r.get(col)
                if isinstance(v, str) and v[:1] in pericolosi:
                    ws.cell(row=r_idx, column=c_idx).data_type = "s"
        # Larghezza colonne: tra 10 e 40, stimata sulle prime 200 righe
        for c_idx, col in enumerate(colonne, start=1):
            campione = [len(str(r.get(col) or "")) for r in righe[:200]]
            larghezza = max([len(str(col))] + campione) + 2
            ws.column_dimensions[get_column_letter(c_idx)].width = min(40, max(10, larghezza))

    # Titoli foglio: i caratteri vietati da Excel ([]:*?\/) diventano _, il
    # titolo è troncato a 31 caratteri e reso univo se più fonti collidono.
    usati: set[str] = set()
    for titolo, righe in fogli:
        base = "".join(c if c not in "[]:*?\\/" else "_" for c in str(titolo))[:31] or "foglio"
        titolo_ok = base
        n = 1
        while titolo_ok in usati:
            suffix = f"_{n}"
            titolo_ok = base[: 31 - len(suffix)] + suffix
            n += 1
        usati.add(titolo_ok)
        _scrivi_foglio(wb.create_sheet(title=titolo_ok), righe)

    out = io.BytesIO()
    wb.save(out)
    filename = f"{nome}-{datetime.now().strftime('%Y%m%d-%H%M')}.xlsx"
    logger.info(
        "Export xlsx %s: %d fogli, %d righe totali",
        filename, len(fogli), sum(len(rg) for _, rg in fogli),
    )
    return Response(
        content=out.getvalue(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _bytes_pdf(nome: str, fogli: list[tuple[str, list[dict[str, Any]]]]) -> bytes:
    """Un PDF landscape, con una sezione impaginata per fonte."""
    import io
    from xml.sax.saxutils import escape

    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate, Table, TableStyle

    out = io.BytesIO()
    doc = SimpleDocTemplate(
        out, pagesize=landscape(A4), leftMargin=20, rightMargin=20,
        topMargin=30, bottomMargin=20,
    )
    styles = getSampleStyleSheet()
    titolo = styles["Title"]
    cella = styles["BodyText"]
    cella.fontSize = 7
    cella.leading = 9
    flow = []
    for idx, (fonte, righe) in enumerate(fogli):
        if idx:
            flow.append(PageBreak())
        flow.append(Paragraph(f"Esportazione {escape(nome)} · {escape(fonte)}", titolo))
        colonne = list(righe[0].keys())
        corpo = [[Paragraph(escape(str(c)), cella) for c in colonne]]
        for r in righe:
            corpo.append([
                Paragraph(escape(str(r.get(c) if r.get(c) is not None else "")), cella)
                for c in colonne
            ])
        larghezza = (landscape(A4)[0] - 40) / max(len(colonne), 1)
        tabella = Table(corpo, repeatRows=1, colWidths=[larghezza] * len(colonne))
        tabella.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), "#E8EEF7"),
            ("GRID", (0, 0), (-1, -1), 0.25, "#BBBBBB"),
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ("TOPPADDING", (0, 0), (-1, -1), 2),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
        ]))
        flow.append(tabella)
    doc.build(flow)
    return out.getvalue()


@app.post("/api/export/pdf")
def export_pdf(payload: dict[str, Any]):
    """Esporta le stesse righe del pannello in un PDF impaginato."""
    nome, fogli = _fogli_da_payload(payload)
    try:
        pdf = _bytes_pdf(nome, fogli)
    except Exception as exc:
        raise _internal_error("Generazione PDF non riuscita", exc)
    filename = f"{nome}-{datetime.now().strftime('%Y%m%d-%H%M')}.pdf"
    logger.info("Export pdf %s: %d sezioni, %d righe", filename, len(fogli), sum(len(r) for _, r in fogli))
    return Response(content=pdf, media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@app.post("/api/export/bundle")
def export_bundle(payload: dict[str, Any]):
    """Un clic, un ZIP: Excel (un foglio per fonte) + PDF (una sezione per fonte)."""
    import io
    import zipfile

    nome, fogli = _fogli_da_payload(payload)
    try:
        xlsx = export_xlsx(dict(payload, nome=nome))
        pdf = _bytes_pdf(nome, fogli)
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            timestamp = datetime.now().strftime("%Y%m%d-%H%M")
            z.writestr(f"{nome}-{timestamp}.xlsx", xlsx.body)
            z.writestr(f"{nome}-{timestamp}.pdf", pdf)
        filename = f"{nome}-{timestamp}.zip"
        logger.info("Export bundle %s: %d fonti, %d righe", filename, len(fogli), sum(len(r) for _, r in fogli))
        return Response(content=out.getvalue(), media_type="application/zip",
                        headers={"Content-Disposition": f'attachment; filename="{filename}"'})
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Generazione bundle non riuscita", exc)


@app.get("/api/refresh-quota")
async def get_refresh_quota(request: Request):
    """Quota residua dei refresh manuali (5 ogni 30 minuti per utente).

    Usata dal bottone di refresh del frontend per abilitarsi/disabilitarsi
    senza consumare un refresh. Nessuna query al database: solo memoria.
    """
    user = _request_user(request)
    return {
        "utente": user,
        "limite": MANUAL_REFRESH_LIMIT,
        "rimanenti": _refresh_remaining(user),
        "attesa_sec": _refresh_retry_after(user),
        "finestra_sec": MANUAL_REFRESH_WINDOW,
    }

# --- ETL dal frontend: run del job Framework (01→02→03; il 03 salta via taskValues se il 02 non ha nuovi documenti) ---
# Il job "Framework ETL finanze" concatena i task 01→02→03 della folder Framework
# (il 03 ricrea la view solo se ne cambia la definizione; se il 02 non ha
# processato nuovi documenti, il 03 esce subito via segnale skipExecution);
# le fonti da processare sono un parametro del run. I PDF arrivano dalle
# cartelle Google Drive del config cliente.
ETL_JOB_ID = int(os.environ.get("ETL_JOB_ID", "854037408981558"))

# Snapshot pre-run delle raw delle fonti avviate (n. documenti + ultimo
# ingested_at): a fine run il confronto dice a quali fonti sono arrivati
# davvero nuovi dati, e solo quelle vengono rifrescate.
_ETL_RUN_SNAPSHOTS: dict[int, dict[str, tuple[int, str] | None]] = {}
_ETL_RUN_CTX: dict[int, dict[str, Any]] = {}
_ETL_RUN_NEW_DATA: dict[int, list[str]] = {}


def _fonte_fingerprint(fonte: str, ctx: dict[str, Any]) -> tuple[int, str] | None:
    """Fingerprint della raw di una fonte del cliente: n. doc + ultimo ingested_at."""
    raw_table = (ctx["fonti"].get(fonte) or {}).get("raw_table")
    if not raw_table:
        return None
    try:
        rows = run_query(
            f"SELECT COUNT(*) AS n, "
            f"CAST(COALESCE(MAX(ingested_at), TIMESTAMP '1970-01-01') AS STRING) AS ultimo "
            f"FROM {ctx['catalog']}.raw.{raw_table}"
        )
        if not rows:
            return None
        r = rows[0]
        return (int(r["n"]), str(r["ultimo"]))
    except Exception:
        logger.warning("Fingerprint non calcolabile per la fonte '%s'", fonte, exc_info=True)
        return None


def _enum_val(v):
    return getattr(v, "value", v)


@app.post("/api/etl/runs")
def start_etl_run(request: Request, payload: dict[str, Any]):
    """Lancia il job 'Framework ETL finanze' (01→02→03) sulle fonti scelte."""
    ctx = _ctx_cliente(request)
    fonti = payload.get("fonti") or []
    if not isinstance(fonti, list) or not fonti:
        raise HTTPException(status_code=400, detail="specificare almeno una fonte in 'fonti'")
    attive = set(ctx["fonti"])
    non_attive = [f for f in fonti if f not in attive]
    if non_attive:
        raise HTTPException(status_code=400, detail=f"fonti non attive: {', '.join(non_attive)}")
    # Snapshot del contenuto attuale delle raw: preso PRIMA del lancio per non
    # perdere scritture del job (che impiega minuti a raggiungere il warehouse).
    snap: dict[str, tuple[int, str] | None] = {}
    for fonte in fonti:
        snap[fonte] = _fonte_fingerprint(fonte, ctx)
    try:
        resp = get_client().jobs.run_now(
            job_id=ETL_JOB_ID,
            job_parameters={"catalog": ctx["catalog"], "fonti": ",".join(fonti)},
        )
    except Exception as exc:
        raise _internal_error(f"Errore lancio job ETL {ETL_JOB_ID}", exc)
    _ETL_RUN_SNAPSHOTS[resp.run_id] = snap
    _ETL_RUN_CTX[resp.run_id] = ctx
    _ETL_RUN_NEW_DATA.pop(resp.run_id, None)
    logger.info("Job ETL %s lanciato (fonti: %s) → run %s", ETL_JOB_ID, ",".join(fonti), resp.run_id)
    return {"run_id": resp.run_id}


_TASK_LABELS = {
    "01_estrazione_raw": "01 · Estrazione",
    "02_trasformazione_cur": "02 · Trasformazione",
    "03_views_overview": "03 · View overview",
}


@app.get("/api/etl/runs/{run_id}")
def get_etl_run(run_id: int):
    """Stato di un run del job ETL: fasi (notebook), progresso e stato complessivo."""
    try:
        run = get_client().jobs.get_run(run_id=run_id)
    except Exception as exc:
        raise _internal_error(f"Errore lettura run {run_id}", exc)
    tasks = []
    n_done = 0
    for t in sorted(run.tasks or [], key=lambda x: x.task_key):
        st = _enum_val(t.state.result_state) if (t.state and t.state.result_state) else (
            _enum_val(t.state.life_cycle_state) if (t.state and t.state.life_cycle_state) else "PENDING"
        )
        tasks.append({
            "task_key": t.task_key,
            "label": _TASK_LABELS.get(t.task_key, t.task_key),
            "state": st,
        })
        if st == "SUCCESS":
            n_done += 1
    life_cycle = _enum_val(run.state.life_cycle_state) if (run.state and run.state.life_cycle_state) else ""
    result_state = _enum_val(run.state.result_state) if (run.state and run.state.result_state) else None
    # Run riuscito: confronta le raw con lo snapshot pre-run e restituisce le
    # fonti con nuovi dati (memoizzato: una sola lettura per run). Le cache dei
    # dati di quelle fonti (e dell'overview, che le aggrega) vengono invalidate,
    # così le pagine colpite rileggono i dati nuovi senza refresh manuale né
    # consumo di quota.
    new_data: list[str] | None = None
    if result_state == "SUCCESS" and run_id in _ETL_RUN_SNAPSHOTS:
        if run_id in _ETL_RUN_NEW_DATA:
            new_data = _ETL_RUN_NEW_DATA[run_id]
        else:
            snap = _ETL_RUN_SNAPSHOTS[run_id]
            ctx_run = _ETL_RUN_CTX.get(run_id) or {}
            cliente = ctx_run.get("cliente_id", "sconosciuto")
            new_data = [
                fonte
                for fonte, prima in snap.items()
                if prima is not None and ctx_run and _fonte_fingerprint(fonte, ctx_run) != prima
            ]
            _ETL_RUN_NEW_DATA[run_id] = new_data
            for fonte in new_data:
                _bollette_cache.pop(f"{cliente}:{fonte}", None)
            if new_data:
                _bollette_cache.pop(f"{cliente}:overview", None)
                _api_cache_invalidate(cliente, "revisione", "scadenze")
            logger.info("Run %s completato: nuovi dati in [%s]", run_id, ", ".join(new_data) or "nessuna fonte")
    return {
        "run_id": run_id,
        "state": result_state or life_cycle or "UNKNOWN",
        "running": life_cycle not in ("TERMINATED", "SKIPPED"),
        "progress": round(100 * n_done / len(tasks)) if tasks else 0,
        "tasks": tasks,
        "new_data": new_data,
    }


# --- Coda di revisione documenti estratti (conferma BLOCCANTE dal 10/12/2026) ---
# Ogni documento presente nelle tabelle cur del cliente e NON ancora deciso
# (nessuna riga in revisioni_documenti) compare nella coda "Da revisionare" e
# NON compare nelle dashboard. Confermato → compare; rigettato → non compare
# più. La colonna stato di revisioni_documenti vale 'confermato' | 'rigettato'
# (le righe storiche sono state backfillate a 'confermato').
# _REVISIONI_TABLE è definita nella sezione multi-cliente (schema staging).

REVISIONE_CONFERMATO = "confermato"
REVISIONE_RIGETTATO = "rigettato"


def _confermato_sql(ctx: dict[str, Any], match: str) -> str:
    """Predicato SQL: il documento ha una revisione CONFERMATA per il cliente.

    `match` è l'espressione di confronto con la riga esterna (già qualificata
    con gli alias del contesto, es. 'rv.file_path = v.file_path').
    """
    return (
        f"EXISTS (SELECT 1 FROM {_REVISIONI_TABLE} rv "
        f"WHERE rv.cliente_id = '{_esc_sql(ctx['cliente_id'])}' "
        f"AND rv.stato = '{REVISIONE_CONFERMATO}' AND {match})"
    )

# Un SELECT per fonte sulle tabelle header (nomi tabelle dai tipi del cliente,
# allineati al config): bk (business key del documento) + file_path + fornitore +
# numero + data + scadenza + importo, con gli alias uniformati tra fonti che usano
# nomi colonna diversi. La coda e le conferme viaggiano sulla bk: un documento
# ricaricato da un path diverso resta confermato (identità di business).
# scadenza: data entro cui pagare (per prossima scadenza e stato pagamento);
# NULL per le fonti senza scadenza (condominio: scadenze per rata nel dettaglio;
# stipendio/estratti conto: non pagabili).
_REVISIONE_SELECTS: dict[str, str] = {
    "luce": "SELECT bk, file_path, '{f}' AS fonte, fornitore, numero_fattura AS numero, data_fattura AS data_documento, data_scadenza_pagamento AS scadenza, importo_totale_da_pagare_eur AS importo_eur FROM {t}",
    "gas": "SELECT bk, file_path, '{f}' AS fonte, fornitore, numero_fattura AS numero, data_fattura AS data_documento, data_scadenza_pagamento AS scadenza, importo_totale_da_pagare_eur AS importo_eur FROM {t}",
    "acqua": "SELECT bk, file_path, '{f}' AS fonte, fornitore, numero_fattura AS numero, data_fattura AS data_documento, data_scadenza_pagamento AS scadenza, importo_totale_da_pagare_eur AS importo_eur FROM {t}",
    "tari": "SELECT bk, file_path, '{f}' AS fonte, fornitore, numero_avviso AS numero, data_avviso AS data_documento, data_scadenza_pagamento AS scadenza, importo_totale_da_pagare_eur AS importo_eur FROM {t}",
    "condominio": "SELECT bk, file_path, '{f}' AS fonte, fornitore, gestione_tipo AS numero, data_documento AS data_documento, NULL AS scadenza, importo_totale_da_pagare_eur AS importo_eur FROM {t}",
    "aci": "SELECT bk, file_path, '{f}' AS fonte, fornitore, numero_versamento AS numero, data_versamento AS data_documento, data_scadenza_bollo AS scadenza, importo_totale_da_pagare_eur AS importo_eur FROM {t}",
    "internet": "SELECT bk, file_path, '{f}' AS fonte, fornitore, numero_fattura AS numero, data_fattura AS data_documento, data_scadenza_pagamento AS scadenza, importo_totale_da_pagare_eur AS importo_eur FROM {t}",
    "assicurazioni": "SELECT bk, file_path, '{f}' AS fonte, fornitore, coalesce(numero_documento, numero_polizza) AS numero, data_documento AS data_documento, data_scadenza_pagamento AS scadenza, importo_totale_da_pagare_eur AS importo_eur FROM {t}",
    "stipendio": "SELECT bk, file_path, '{f}' AS fonte, datore_lavoro AS fornitore, periodo_paga AS numero, COALESCE(periodo_data, make_date(anno, CASE mese_numero WHEN 13 THEN 12 WHEN 14 THEN 6 ELSE mese_numero END, 1)) AS data_documento, NULL AS scadenza, netto_in_busta_eur AS importo_eur FROM {t}",
    "estratti_conto": "SELECT bk, file_path, '{f}' AS fonte, banca AS fornitore, date_format(data_riferimento, 'dd/MM/yyyy') AS numero, data_riferimento AS data_documento, NULL AS scadenza, NULL AS importo_eur FROM {t}",
}


def _documenti_sql(ctx: dict[str, Any]) -> str:
    """UNION documentale del cliente: una riga per documento cur (header).

    Serve alla coda di revisione, allo stato pagamento e alla prossima
    scadenza: stesse colonne (bk, file_path, fonte, fornitore, numero,
    data_documento, scadenza, importo_eur).
    """
    attive = [
        f for f in ctx["fonti"]
        if f in _REVISIONE_SELECTS and f in ctx["tipi"]
    ]
    if not attive:
        return ""
    parts = [
        _REVISIONE_SELECTS[f].format(f=f, t=ctx["tipi"][f]["header_table"])
        for f in attive
    ]
    return "\n  UNION ALL\n".join(parts)


def _revisione_sql(ctx: dict[str, Any]) -> str:
    """Documenti cur non ancora decisi (anti-join con le revisioni del cliente:
    nessuna riga = da revisionare; confermati e rigettati restano fuori)."""
    inner = _documenti_sql(ctx)
    if not inner:
        return ""
    return (
        "SELECT d.bk, d.file_path, d.fonte, d.fornitore, d.numero, "
        "CAST(d.data_documento AS STRING) AS data_documento, "
        "CAST(d.scadenza AS STRING) AS scadenza, d.importo_eur\n"
        "FROM (\n  " + inner + "\n) d\n"
        f"LEFT JOIN {_REVISIONI_TABLE} r ON r.cliente_id = '{_esc_sql(ctx['cliente_id'])}' "
        "AND coalesce(r.bk, r.file_path) = coalesce(d.bk, d.file_path)\n"
        "WHERE r.file_path IS NULL\n"
        "ORDER BY d.data_documento DESC"
    )


@app.get("/api/revisione")
def get_revisione(request: Request):
    """Documenti estratti in attesa di decisione (conferma o rigetto).

    Righe presenti nelle tabelle cur del cliente senza revisione registrata:
    finché non sono confermati NON compaiono nelle dashboard. Il badge
    "Da revisionare" della sidebar conta queste righe. Cache di 60 secondi,
    invalidata da conferme/rigetti e dai run ETL con nuovi dati.
    """
    ctx = _ctx_cliente(request)
    cached = _api_cache_get(f"{ctx['cliente_id']}:revisione")
    if cached is not None:
        return cached
    sql = _revisione_sql(ctx)
    if not sql:
        return {"righe": [], "n": 0, "generated_at": datetime.now(timezone.utc).isoformat()}
    try:
        righe = run_query(sql)
    except Exception as exc:
        raise _internal_error("Errore lettura coda revisione documenti", exc)
    payload = {
        "righe": righe,
        "n": len(righe),
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    _api_cache_put(f"{ctx['cliente_id']}:revisione", payload)
    return payload


@app.post("/api/revisione/conferma")
def conferma_revisione(request: Request, payload: dict[str, Any]):
    """Conferma uno o più documenti estratti, o tutti i pendenti con tutti=true.

    Registra la business key (bk) del documento, fonte, utente e timestamp nella
    tabella delle revisioni con stato 'confermato' (MERGE idempotente: anche un
    documento rigettato può essere riconfermato). I confermati compaiono nelle
    dashboard: le cache delle fonti toccate vengono invalidate subito.
    """
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    attive = set(ctx["fonti"])
    # (bk, fonte, file_path): file_path è NOT NULL in revisioni_documenti e DEVE
    # stare nell'INSERT della MERGE; coalesce(bk, file_path) è l'identità di
    # business usata da coda di revisione e dashboard (un documento ricaricato
    # da un path diverso resta confermato).
    val: list[tuple[str | None, str, str]] = []
    if payload.get("tutti"):
        sql = _revisione_sql(ctx)
        if sql:
            try:
                pendenti = run_query(sql)
            except Exception as exc:
                raise _internal_error("Errore lettura coda revisione documenti", exc)
            val = [(r.get("bk"), r["fonte"], r["file_path"]) for r in pendenti]
    else:
        conferme = payload.get("conferme") or []
        if not isinstance(conferme, list) or not conferme:
            raise HTTPException(status_code=400, detail="specificare 'conferme' o 'tutti'")
        for c in conferme:
            bkv = (c or {}).get("bk")
            fo = (c or {}).get("fonte")
            fpth = (c or {}).get("file_path")
            if not fpth or fo not in ctx["tipi"] or fo not in attive:
                raise HTTPException(status_code=400, detail=f"conferma non valida: {c!r}")
            val.append((bkv, fo, fpth))
    if not val:
        return {"confermati": 0}

    def _esc(s: str) -> str:
        return str(s).replace("'", "''")

    # N.B. (VALUES ...) AS v(colonne) NON è ammesso in MERGE su questo motore
    # (COLUMN_ALIASES_NOT_ALLOWED — stesso motivo per cui il MERGE dei pagamenti
    # usa SELECT ... AS): sorgente = UNION ALL di SELECT, alias sulla prima riga.
    def _lit(s: str | None) -> str:
        return "NULL" if s is None else f"'{_esc(s)}'"

    src = "\n  UNION ALL\n  ".join(
        (f"SELECT {_lit(bkv)} AS bkv, {_lit(fo)} AS fo, {_lit(fpth)} AS fpth" if i == 0
         else f"SELECT {_lit(bkv)}, {_lit(fo)}, {_lit(fpth)}")
        for i, (bkv, fo, fpth) in enumerate(val)
    )
    try:
        # file_path è NOT NULL in revisioni_documenti: DEVE stare nell'INSERT
        # (omissione = [DELTA_NOT_NULL_CONSTRAINT_VIOLATED]). ON con
        # coalesce(bk, file_path): stessa identità di coda e dashboard.
        run_query(
            f"MERGE INTO {_REVISIONI_TABLE} t\n"
            f"USING (\n  {src}\n) v\n"
            f"ON t.cliente_id = '{_esc_sql(ctx['cliente_id'])}' AND coalesce(t.bk, t.file_path) = coalesce(v.bkv, v.fpth)\n"
            f"WHEN MATCHED THEN UPDATE SET t.stato = '{REVISIONE_CONFERMATO}', t.fonte = v.fo, "
            f"t.bk = coalesce(v.bkv, t.bk), t.file_path = v.fpth, "
            f"t.confermato_da = '{_esc(user)}', t.confermato_at = current_timestamp()\n"
            f"WHEN NOT MATCHED THEN INSERT (cliente_id, bk, fonte, file_path, confermato_da, confermato_at, stato) "
            f"VALUES ('{_esc_sql(ctx['cliente_id'])}', v.bkv, v.fo, v.fpth, '{_esc(user)}', current_timestamp(), '{REVISIONE_CONFERMATO}')"
        )
    except Exception as exc:
        raise _internal_error("Errore conferma documenti estratti", exc)
    # Le dashboard mostrano solo i confermati: invalidate subito le cache toccate.
    for _bk, fo, _fp in val:
        _bollette_cache.pop(f"{ctx['cliente_id']}:{fo}", None)
    _bollette_cache.pop(f"{ctx['cliente_id']}:overview", None)
    _api_cache_invalidate(ctx["cliente_id"], "revisione", "scadenze")
    logger.info("Confermate %d revisioni (utente=%s)", len(val), user)
    return {"confermati": len(val)}


@app.post("/api/revisione/rigetta")
def rigetta_revisione(request: Request, payload: dict[str, Any]):
    """Rigetta uno o più documenti estratti: escono dalle dashboard.

    Stesso payload della conferma ({conferme: [{bk, fonte}]}), stato
    'rigettato' (MERGE idempotente). Il documento resta in cur (i dati non si
    cancellano mai) ma non compare più nelle dashboard né nella coda; il
    rigetto è reversibile riconfermando via /api/revisione/conferma.
    """
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    attive = set(ctx["fonti"])
    conferme = payload.get("conferme") or []
    if not isinstance(conferme, list) or not conferme:
        raise HTTPException(status_code=400, detail="specificare 'conferme'")
    # (bk, fonte, file_path): come la conferma — file_path è NOT NULL in
    # revisioni_documenti e coalesce(bk, file_path) è l'identità di business.
    val: list[tuple[str | None, str, str]] = []
    for c in conferme:
        bkv = (c or {}).get("bk")
        fo = (c or {}).get("fonte")
        fpth = (c or {}).get("file_path")
        if not fpth or fo not in ctx["tipi"] or fo not in attive:
            raise HTTPException(status_code=400, detail=f"rigetto non valido: {c!r}")
        val.append((bkv, fo, fpth))
    if not val:
        return {"rigettati": 0}

    def _esc(s: str) -> str:
        return str(s).replace("'", "''")

    def _lit(s: str | None) -> str:
        return "NULL" if s is None else f"'{_esc(s)}'"

    src = "\n  UNION ALL\n  ".join(
        (f"SELECT {_lit(bkv)} AS bkv, {_lit(fo)} AS fo, {_lit(fpth)} AS fpth" if i == 0
         else f"SELECT {_lit(bkv)}, {_lit(fo)}, {_lit(fpth)}")
        for i, (bkv, fo, fpth) in enumerate(val)
    )
    try:
        run_query(
            f"MERGE INTO {_REVISIONI_TABLE} t\n"
            f"USING (\n  {src}\n) v\n"
            f"ON t.cliente_id = '{_esc_sql(ctx['cliente_id'])}' AND coalesce(t.bk, t.file_path) = coalesce(v.bkv, v.fpth)\n"
            f"WHEN MATCHED THEN UPDATE SET t.stato = '{REVISIONE_RIGETTATO}', t.fonte = v.fo, "
            f"t.bk = coalesce(v.bkv, t.bk), t.file_path = v.fpth, "
            f"t.confermato_da = '{_esc(user)}', t.confermato_at = current_timestamp()\n"
            f"WHEN NOT MATCHED THEN INSERT (cliente_id, bk, fonte, file_path, confermato_da, confermato_at, stato) "
            f"VALUES ('{_esc_sql(ctx['cliente_id'])}', v.bkv, v.fo, v.fpth, '{_esc(user)}', current_timestamp(), '{REVISIONE_RIGETTATO}')"
        )
    except Exception as exc:
        raise _internal_error("Errore rigetto documenti estratti", exc)
    for _bk, fo, _fp in val:
        _bollette_cache.pop(f"{ctx['cliente_id']}:{fo}", None)
    _bollette_cache.pop(f"{ctx['cliente_id']}:overview", None)
    _api_cache_invalidate(ctx["cliente_id"], "revisione", "scadenze")
    logger.info("Rigettate %d revisioni (utente=%s)", len(val), user)
    return {"rigettati": len(val)}


# --- Scadenze dei documenti del cliente ---
# Solo lo STATO PAGAMENTO decide se un documento è pagato (la scadenza NON
# si deduce più dalle date): l'endpoint restituisce tutti i documenti
# CONFERMATI con una scadenza e stato 'da_pagare', PASSATE INCLUSE — una
# scadenza passata non pagata è SCADUTA e resta tra i documenti da pagare
# finché l'utente non la segna pagata (singola o "conferma tutti"). Lo stato
# pagamento esplicito (pagato_dichiarato / pagato_verificato in
# pagamenti_documenti) toglie il documento dall'elenco. Stipendio ed estratti
# conto non hanno scadenze.
@app.get("/api/scadenze")
def get_scadenze(request: Request):
    """Documenti confermati con scadenza NON pagata (bk, fonte, fornitore, importo).

    Restituisce le scadenze dei documenti 'da_pagare', passate incluse (una
    scadenza passata non pagata è SCADUTA, non pagata): la divisione tra a
    venire e scadute sta nel frontend. Cache di 60 secondi, invalidata dalle
    mutazioni di pagamento e revisione e dai run ETL con nuovi dati.
    """
    ctx = _ctx_cliente(request)
    cached = _api_cache_get(f"{ctx['cliente_id']}:scadenze")
    if cached is not None:
        return cached
    inner = _documenti_sql(ctx)
    if not inner:
        return {"righe": [], "n": 0, "generated_at": datetime.now(timezone.utc).isoformat()}
    sql = (
        "SELECT d.bk, d.fonte, d.fornitore, d.numero, "
        "CAST(d.data_documento AS STRING) AS data_documento, "
        "CAST(d.scadenza AS STRING) AS scadenza, d.importo_eur\n"
        "FROM (\n  " + inner + "\n) d\n"
        f"LEFT JOIN {_PAGAMENTI_TABLE} pag ON pag.cliente_id = '{_esc_sql(ctx['cliente_id'])}' "
        "AND pag.bk = d.bk AND pag.fonte = d.fonte\n"
        f"WHERE {_confermato_sql(ctx, 'coalesce(rv.bk, rv.file_path) = coalesce(d.bk, d.file_path)')} "
        "AND d.scadenza IS NOT NULL "
        "AND coalesce(pag.stato, 'da_pagare') = 'da_pagare'\n"
        "ORDER BY d.scadenza"
    )
    try:
        righe = run_query(sql)
    except Exception as exc:
        raise _internal_error("Errore lettura scadenze", exc)
    payload = {
        "righe": righe,
        "n": len(righe),
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    _api_cache_put(f"{ctx['cliente_id']}:scadenze", payload)
    return payload


# --- Stato pagamento dei documenti (impostato dall'utente) ---
# Riattivato su richiesta del cliente: stato per documento (da_pagare |
# pagato_dichiarato | pagato_verificato) con data e importo di pagamento,
# impostabile dal dettaglio o in blocco per fonte ("conferma tutti"). SOLO
# lo STATO PAGAMENTO decide se un documento è pagato: una scadenza passata
# non pagata è SCADUTA e resta tra i "da pagare" (già applicato in
# /api/scadenze). Chiave: cliente_id + fonte +
# bk (la bk è stabile sui run ETL, come per revisioni e anomalie).
_PAGAMENTI_TABLE = f"{STAGING_SCHEMA}.pagamenti_documenti"
_PAGAMENTI_STATI = ("da_pagare", "pagato_dichiarato", "pagato_verificato")


@app.post("/api/pagamenti")
def set_pagamento(request: Request, payload: dict[str, Any]):
    """Imposta lo stato di pagamento di UN documento.

    Payload {bk, fonte, stato, data_pagamento?, importo_pagato?, note?} dove
    stato è da_pagare | pagato_dichiarato | pagato_verificato. MERGE
    idempotente su cliente+fonte+bk; con stato 'da_pagare' la riga è rimossa.
    """
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    bk = payload.get("bk")
    fonte = payload.get("fonte")
    stato = payload.get("stato")
    if not isinstance(bk, str) or not bk.strip():
        raise HTTPException(status_code=400, detail="bk mancante o non valido")
    if fonte not in ctx["tipi"]:
        raise HTTPException(status_code=400, detail=f"fonte non valida: {fonte}")
    if stato not in _PAGAMENTI_STATI:
        raise HTTPException(status_code=400, detail=f"stato non valido: {stato!r}")
    cliente = _esc_sql(ctx["cliente_id"])
    bk_s, fonte_s, stato_s = _esc_sql(bk.strip()), _esc_sql(fonte), _esc_sql(stato)
    data_pag = payload.get("data_pagamento")
    if data_pag in (None, ""):
        data_pag_s = "NULL" if stato == "da_pagare" else "current_date()"
    else:
        try:
            data_norm = datetime.strptime(str(data_pag).strip(), "%Y-%m-%d").date().isoformat()
        except ValueError:
            raise HTTPException(status_code=400, detail="data_pagamento deve essere YYYY-MM-DD")
        data_pag_s = f"'{data_norm}'"
    imp = payload.get("importo_pagato")
    if imp in (None, ""):
        imp_s = "NULL"
    else:
        try:
            imp_f = round(float(imp), 2)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="importo_pagato deve essere numerico")
        if not (0 < imp_f <= 10_000_000):
            raise HTTPException(status_code=400, detail="importo_pagato deve essere tra 0 e 10.000.000")
        imp_s = str(imp_f)
    note_s = _esc_sql(str(payload.get("note") or "")) if payload.get("note") else "NULL"
    if stato == "da_pagare":
        try:
            run_query(
                f"DELETE FROM {_PAGAMENTI_TABLE} "
                f"WHERE cliente_id = '{cliente}' AND bk = '{bk_s}' AND fonte = '{fonte_s}'"
            )
        except Exception as exc:
            raise _internal_error("Errore ripristino pagamento", exc)
        _bollette_cache.pop(f"{ctx['cliente_id']}:{fonte}", None)
        _api_cache_invalidate(ctx["cliente_id"], "scadenze")
        logger.info(
            "Stato pagamento bk=%s fonte=%s → da_pagare (cliente=%s, utente=%s)",
            bk.strip(), fonte, ctx["cliente_id"], user,
        )
        return {"bk": bk.strip(), "fonte": fonte, "stato": "da_pagare"}
    try:
        run_query(f"""
          MERGE INTO {_PAGAMENTI_TABLE} t
          USING (SELECT '{bk_s}' AS bk, '{fonte_s}' AS fonte) s
          ON t.cliente_id = '{cliente}' AND t.bk = s.bk AND t.fonte = s.fonte
          WHEN MATCHED THEN UPDATE SET t.stato = '{stato_s}',
            t.data_pagamento = {data_pag_s}, t.importo_pagato = {imp_s}, t.note = {note_s},
            t.modificato_da = '{_esc_sql(user)}', t.modificato_at = current_timestamp()
          WHEN NOT MATCHED THEN INSERT
            (cliente_id, bk, fonte, stato, data_pagamento, importo_pagato, note, modificato_da, modificato_at)
            VALUES ('{cliente}', s.bk, s.fonte, '{stato_s}', {data_pag_s}, {imp_s}, {note_s},
                    '{_esc_sql(user)}', current_timestamp())
        """)
    except Exception as exc:
        raise _internal_error("Errore salvataggio pagamento", exc)
    _bollette_cache.pop(f"{ctx['cliente_id']}:{fonte}", None)
    _api_cache_invalidate(ctx["cliente_id"], "scadenze")
    logger.info(
        "Stato pagamento bk=%s fonte=%s → %s (cliente=%s, utente=%s)",
        bk.strip(), fonte, stato, ctx["cliente_id"], user,
    )
    return {"bk": bk.strip(), "fonte": fonte, "stato": stato}


@app.post("/api/pagamenti/conferma-tutti")
def conferma_tutti_pagamenti(request: Request, payload: dict[str, Any]):
    """Segna come PAGATI (dichiarato) TUTTI i documenti di una fonte.

    Payload {fonte}: tutti i documenti confermati della fonte con bk diventano
    pagato_dichiarato con data di pagamento oggi e importo del documento
    (MERGE idempotente; i già pagati vengono solo riallineati). È il
    "conferma tutti i pagamenti" della dashboard della fonte.
    """
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    fonte = payload.get("fonte")
    if fonte not in ctx["tipi"]:
        raise HTTPException(status_code=400, detail=f"fonte non valida: {fonte!r}")
    inner = _documenti_sql(ctx)
    if not inner or fonte not in ctx["fonti"]:
        return {"fonte": fonte, "confermati": 0}
    cliente = _esc_sql(ctx["cliente_id"])
    fonte_s = _esc_sql(fonte)
    try:
        run_query(f"""
          MERGE INTO {_PAGAMENTI_TABLE} t
          USING (
            SELECT d.bk, d.importo_eur
            FROM (\n  {inner}\n) d
            WHERE {_confermato_sql(ctx, 'coalesce(rv.bk, rv.file_path) = coalesce(d.bk, d.file_path)')}
              AND d.fonte = '{fonte_s}' AND d.bk IS NOT NULL
          ) s
          ON t.cliente_id = '{cliente}' AND t.bk = s.bk AND t.fonte = '{fonte_s}'
          WHEN MATCHED THEN UPDATE SET t.stato = 'pagato_dichiarato',
            t.data_pagamento = current_date(), t.importo_pagato = s.importo_eur,
            t.modificato_da = '{_esc_sql(user)}', t.modificato_at = current_timestamp()
          WHEN NOT MATCHED THEN INSERT
            (cliente_id, bk, fonte, stato, data_pagamento, importo_pagato, note, modificato_da, modificato_at)
            VALUES ('{cliente}', s.bk, '{fonte_s}', 'pagato_dichiarato', current_date(), s.importo_eur, NULL,
                    '{_esc_sql(user)}', current_timestamp())
        """)
        n = run_query(
            f"SELECT count(*) AS n FROM {_PAGAMENTI_TABLE} "
            f"WHERE cliente_id = '{cliente}' AND fonte = '{fonte_s}'"
        )
        confermati = int(n[0]["n"]) if n else 0
    except Exception as exc:
        raise _internal_error("Errore conferma pagamenti", exc)
    _bollette_cache.pop(f"{ctx['cliente_id']}:{fonte}", None)
    _api_cache_invalidate(ctx["cliente_id"], "scadenze")
    logger.info(
        "Confermati %d pagamenti fonte=%s (cliente=%s, utente=%s)",
        confermati, fonte, ctx["cliente_id"], user,
    )
    return {"fonte": fonte, "confermati": confermati}


# --- Budget del cliente (impostato dall'utente) ---
# Un budget per anno-mese E fonte: 'totale' = budget complessivo del mese
# (usato dalla overview), oppure la singola fonte (luce/gas/internet) usata
# dalla dashboard della fonte. I budget mensili sono confrontati con la
# spesa del proprio mese per residuo, utilizzo e stato.
# ACI/Acqua/Assicurazioni/condominio/TARI usano invece un budget ANNUALE,
# codificato con mese = 0: una sola riga per cliente+fonte+anno.
_BUDGET_TABLE = f"{STAGING_SCHEMA}.budget_mensile"
_BUDGET_ANNUALI = {"tari", "condominio", "aci", "acqua", "assicurazioni"}


@app.get("/api/budget")
def get_budget(request: Request):
    """Budget mensili e annuali impostati dal cliente (una riga per anno/mese/fonte).

    `fonte` = 'totale' per il complessivo mensile, oppure la singola fonte.
    Le fonti annuali usano mese = 0. `?fonte=` filtra una fonte sola (le
    righe storiche senza fonte restano 'totale' via coalesce)."""
    ctx = _ctx_cliente(request)
    filtro = request.query_params.get("fonte")
    cache_key = f"{ctx['cliente_id']}:budget:{filtro or 'totale'}"
    cached = _api_cache_get(cache_key)
    if cached is not None:
        return cached
    where = f"cliente_id = '{_esc_sql(ctx['cliente_id'])}'"
    if filtro:
        where += f" AND coalesce(fonte, 'totale') = '{_esc_sql(filtro)}'"
    try:
        righe = run_query(
            f"SELECT coalesce(fonte, 'totale') AS fonte, anno, mese, budget_eur, modificato_da, "
            f"CAST(modificato_at AS STRING) AS modificato_at\n"
            f"FROM {_BUDGET_TABLE} WHERE {where}\n"
            f"ORDER BY fonte, anno, mese"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura budget mensili", exc)
    payload = {
        "righe": righe,
        "n": len(righe),
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    _api_cache_put(cache_key, payload)
    return payload


@app.post("/api/budget")
def set_budget(request: Request, payload: dict[str, Any]):
    """Imposta il budget del cliente, o lo azzera con budget null.

    Payload {anno, mese, budget_eur, fonte?}: senza `fonte` (o con 'totale')
    modifica il budget complessivo del mese; con una fonte attiva del cliente
    il budget della singola fonte. MERGE idempotente su
    cliente+fonte+anno+mese; con budget null la riga viene rimossa.

    Le fonti annuali inviano {annuale: true, mese: 0}: il valore 0 è riservato
    al budget dell'intero anno e non viene mostrato come mese.
    """
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    anno = payload.get("anno")
    mese = payload.get("mese")
    budget = payload.get("budget_eur")
    fonte = str(payload.get("fonte") or "totale").strip() or "totale"
    annuale = bool(payload.get("annuale") or False)
    if fonte != "totale" and fonte not in ctx["fonti"]:
        raise HTTPException(status_code=400, detail=f"fonte non valida: {fonte!r}")
    try:
        anno_i = int(anno)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="anno e mese devono essere interi")
    if not 2000 <= anno_i <= 2100:
        raise HTTPException(status_code=400, detail="anno (2000-2100) non valido")
    if annuale:
        if fonte not in _BUDGET_ANNUALI:
            raise HTTPException(status_code=400, detail=f"la fonte {fonte!r} non usa un budget annuale")
        mese_i = 0
    else:
        try:
            mese_i = int(mese)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="anno e mese devono essere interi")
        if not 1 <= mese_i <= 12:
            raise HTTPException(status_code=400, detail="mese (1-12) non valido")
    cliente = _esc_sql(ctx["cliente_id"])
    fonte_s = _esc_sql(fonte)
    if budget is None or budget == "":
        try:
            run_query(
                f"DELETE FROM {_BUDGET_TABLE} "
                f"WHERE cliente_id = '{cliente}' AND coalesce(fonte, 'totale') = '{fonte_s}' "
                f"AND anno = {anno_i} AND mese = {mese_i}"
            )
        except Exception as exc:
            raise _internal_error("Errore azzeramento budget", exc)
        _invalidate_budget(ctx["cliente_id"])
        logger.info(
            "Budget azzerato %s%s fonte=%s (cliente=%s, utente=%s)",
        anno_i, f"-{mese_i:02d}" if not annuale else " (annuale)",
        fonte, ctx["cliente_id"], user,
        )
        return {"anno": anno_i, "mese": mese_i, "fonte": fonte, "budget_eur": None}
    try:
        budget_f = round(float(budget), 2)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="budget_eur deve essere numerico")
    if not (0 < budget_f <= 1_000_000):
        raise HTTPException(status_code=400, detail="budget_eur deve essere tra 0 e 1.000.000")
    try:
        run_query(f"""
          MERGE INTO {_BUDGET_TABLE} t
          USING (SELECT {anno_i} AS anno, {mese_i} AS mese, '{fonte_s}' AS fonte) s
          ON t.cliente_id = '{cliente}' AND coalesce(t.fonte, 'totale') = s.fonte
            AND t.anno = s.anno AND t.mese = s.mese
          WHEN MATCHED THEN UPDATE SET t.budget_eur = {budget_f},
            t.modificato_da = '{_esc_sql(user)}', t.modificato_at = current_timestamp()
          WHEN NOT MATCHED THEN INSERT
            (cliente_id, fonte, anno, mese, budget_eur, modificato_da, modificato_at)
            VALUES ('{cliente}', s.fonte, s.anno, s.mese, {budget_f}, '{_esc_sql(user)}', current_timestamp())
        """)
    except Exception as exc:
        raise _internal_error("Errore salvataggio budget", exc)
    _invalidate_budget(ctx["cliente_id"])
    logger.info(
        "Budget %s%s fonte=%s → %.2f (cliente=%s, utente=%s)",
        anno_i, f"-{mese_i:02d}" if not annuale else " (annuale)",
        fonte, budget_f, ctx["cliente_id"], user,
    )
    return {"anno": anno_i, "mese": mese_i, "fonte": fonte, "budget_eur": budget_f}


# --- Anomalie verificate (esclusioni decise dall'utente) ---
# Le anomalie sono calcolate al volo dal frontend (duplicati, consumi anomali,
# periodi irregolari, dati mancanti): qui si persiste solo la DECISIONE
# dell'utente "questa anomalia è stata verificata, non mostrarla più".
# Chiave: cliente_id + fonte + bk + tipo_anomalia. La decisione sopravvive ai
# run ETL perché la bk è la business key del documento.
_ANOMALIE_TABLE = f"{STAGING_SCHEMA}.anomalie_verificate"


@app.get("/api/anomalie")
def get_anomalie(request: Request):
    """Anomalie marcate come verificate dal cliente: lista di chiavi
    (fonte, bk, tipo_anomalia) da escludere dalle card anomalie del frontend.
    Isolato per cliente_id (multi-tenant)."""
    ctx = _ctx_cliente(request)
    cached = _api_cache_get(f"{ctx['cliente_id']}:anomalie")
    if cached is not None:
        return cached
    try:
        righe = run_query(
            f"SELECT bk, fonte, tipo_anomalia, verificata_da, "
            f"CAST(verificata_at AS STRING) AS verificata_at "
            f"FROM {_ANOMALIE_TABLE} WHERE cliente_id = '{_esc_sql(ctx['cliente_id'])}' "
            f"ORDER BY verificata_at DESC"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura anomalie verificate", exc)
    payload = {"righe": righe, "n": len(righe)}
    _api_cache_put(f"{ctx['cliente_id']}:anomalie", payload)
    return payload


@app.post("/api/anomalie")
def set_anomalia(request: Request, payload: dict[str, Any]):
    """Marca (o ripristina) un'anomalia come verificata.

    Payload: {bk, fonte, tipo, verificata} dove `tipo` è il tipo di anomalia
    (es. "Possibile duplicata") e `verificata` true/false. Idempotente (MERGE
    / DELETE): ripetere la stessa richiesta non ha effetto.
    """
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    bk = payload.get("bk")
    fonte = payload.get("fonte")
    tipo = payload.get("tipo")
    verificata = payload.get("verificata")
    if not isinstance(bk, str) or not bk.strip():
        raise HTTPException(status_code=400, detail="bk mancante o non valido")
    if fonte not in ctx["tipi"]:
        raise HTTPException(status_code=400, detail=f"fonte non valida: {fonte}")
    if not isinstance(tipo, str) or not tipo.strip():
        raise HTTPException(status_code=400, detail="tipo anomalia mancante")
    cliente = _esc_sql(ctx["cliente_id"])
    bk_s, fonte_s, tipo_s = _esc_sql(bk.strip()), _esc_sql(fonte), _esc_sql(tipo.strip())
    if verificata is False:
        try:
            run_query(
                f"DELETE FROM {_ANOMALIE_TABLE} "
                f"WHERE cliente_id = '{cliente}' AND bk = '{bk_s}' "
                f"AND fonte = '{fonte_s}' AND tipo_anomalia = '{tipo_s}'"
            )
        except Exception as exc:
            raise _internal_error("Errore ripristino anomalia", exc)
        _api_cache_invalidate(ctx["cliente_id"], "anomalie")
        logger.info(
            "Anomalia ripristinata bk=%s fonte=%s tipo=%s (cliente=%s, utente=%s)",
            bk, fonte, tipo, ctx["cliente_id"], user,
        )
        return {"bk": bk.strip(), "fonte": fonte, "tipo": tipo.strip(), "verificata": False}
    try:
        run_query(f"""
          MERGE INTO {_ANOMALIE_TABLE} t
          USING (SELECT '{bk_s}' AS bk, '{fonte_s}' AS fonte, '{tipo_s}' AS tipo_anomalia) s
          ON t.cliente_id = '{cliente}' AND t.bk = s.bk
            AND t.fonte = s.fonte AND t.tipo_anomalia = s.tipo_anomalia
          WHEN MATCHED THEN UPDATE SET t.verificata_da = '{_esc_sql(user)}',
            t.verificata_at = current_timestamp()
          WHEN NOT MATCHED THEN INSERT
            (cliente_id, bk, fonte, tipo_anomalia, verificata_da, verificata_at)
            VALUES ('{cliente}', s.bk, s.fonte, s.tipo_anomalia, '{_esc_sql(user)}', current_timestamp())
        """)
    except Exception as exc:
        raise _internal_error("Errore verifica anomalia", exc)
    _api_cache_invalidate(ctx["cliente_id"], "anomalie")
    logger.info(
        "Anomalia verificata bk=%s fonte=%s tipo=%s (cliente=%s, utente=%s)",
        bk, fonte, tipo, ctx["cliente_id"], user,
    )
    return {"bk": bk.strip(), "fonte": fonte, "tipo": tipo.strip(), "verificata": True}


# --- Pagina di login (modalità APP_USER_AUTH=table, hosting esterno) ---
# Pagina self-contained servita da FastAPI (niente dipendenze frontend):
# fa POST a /api/login e riceve il cookie di sessione firmato. Su Databricks
# Apps non è usata (login OAuth della piattaforma).
_LOGIN_PAGE_HTML = """<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Accesso — Dashboard Finanze</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:#0f1419; color:#e6e6e6; font-family:system-ui,"Segoe UI",Roboto,sans-serif; }
  .card { width:100%; max-width:380px; padding:2.5rem 2.25rem; background:#161c23;
          border:1px solid #263039; border-radius:14px; box-shadow:0 10px 40px rgba(0,0,0,.45); }
  h1 { margin:0 0 .35rem; font-size:1.35rem; }
  p.sub { margin:0 0 1.75rem; color:#8b98a5; font-size:.9rem; }
  label { display:block; margin-bottom:.35rem; font-size:.85rem; color:#aab6c2; }
  input { width:100%; padding:.65rem .8rem; margin-bottom:1.1rem; background:#0f1419;
          color:#e6e6e6; border:1px solid #2c3742; border-radius:8px; font-size:1rem; }
  input:focus { outline:none; border-color:#4da3ff; }
  .pwd { position:relative; margin-bottom:1.1rem; }
  .pwd input { margin-bottom:0; padding-right:2.8rem; }
  .pwd .toggle { position:absolute; right:.5rem; top:50%; transform:translateY(-50%);
                  width:auto; padding:.2rem; margin:0; background:none; border:none;
                  color:#8b98a5; font-size:1rem; cursor:pointer; border-radius:4px; }
  .pwd .toggle:hover { background:none; color:#e6e6e6; }
  button { width:100%; padding:.7rem; background:#2f81f7; border:none; border-radius:8px;
           color:#fff; font-size:1rem; font-weight:600; cursor:pointer; }
  button:hover { background:#3b8bfd; }
  button:disabled { opacity:.6; cursor:default; }
  .errore { display:none; margin:0 0 1rem; padding:.6rem .8rem; background:#3a1d24;
            border:1px solid #7f2b3b; color:#ff9aa7; border-radius:8px; font-size:.85rem; }
  .nota { margin:1.25rem 0 0; font-size:.75rem; color:#66727e; text-align:center; }
</style>
</head>
<body>
  <form class="card" id="f">
    <h1>Dashboard Finanze</h1>
    <p class="sub">Accedi con le credenziali del tuo cliente</p>
    <div class="errore" id="err"></div>
    <label for="u">Email</label>
    <input id="u" type="text" required autofocus autocomplete="username">
    <label for="p">Password</label>
    <div class="pwd">
      <input id="p" type="password" required autocomplete="current-password">
      <button type="button" class="toggle" id="toggle" aria-label="Mostra password">👁</button>
    </div>
    <button type="submit" id="b">Accedi</button>
    <p class="nota">Password dimenticata? Contatta l'amministrazione.</p>
  </form>
<script>
  const f = document.getElementById('f'), err = document.getElementById('err'),
        b = document.getElementById('b'), u = document.getElementById('u'),
        p = document.getElementById('p'), tg = document.getElementById('toggle');
  tg.addEventListener('click', () => {
    const mostra = p.type === 'password';
    p.type = mostra ? 'text' : 'password';
    tg.textContent = mostra ? '🙈' : '👁';
  });
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.style.display = 'none'; b.disabled = true; b.textContent = 'Accesso in corso…';
    try {
      const r = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: u.value, password: p.value }),
      });
      if (r.ok) { location.replace('/'); return; }
      const d = await r.json().catch(() => ({}));
      err.textContent = d.detail || 'Credenziali non valide';
      err.style.display = 'block';
    } catch (ex) {
      err.textContent = 'Errore di rete, riprova';
      err.style.display = 'block';
    } finally {
      b.disabled = false; b.textContent = 'Accedi';
    }
  });
</script>
</body>
</html>"""


@app.get("/login")
def login_page(request: Request):
    """Pagina di login: se già autenticato (sessione o Basic) rimanda all'app."""
    if _session_identity(request) is not None:
        return RedirectResponse("/", status_code=302)
    header = request.headers.get("authorization", "")
    scheme, _, param = header.partition(" ")
    if scheme.lower() == "basic" and param:
        try:
            decoded = base64.b64decode(param).decode("utf-8")
            username, _, password = decoded.partition(":")
            if (
                APP_USERNAME
                and APP_PASSWORD
                and hmac.compare_digest(username, APP_USERNAME)
                and hmac.compare_digest(password, APP_PASSWORD)
            ):
                return RedirectResponse("/", status_code=302)
            if username and _check_user_credentials(username, password):
                return RedirectResponse("/", status_code=302)
        except Exception:
            pass
    return HTMLResponse(_LOGIN_PAGE_HTML)


def _is_secure_request(request: Request) -> bool:
    """Cookie Secure solo su HTTPS (diretto o dietro reverse proxy)."""
    proto = request.headers.get("x-forwarded-proto", "").lower()
    return request.url.scheme == "https" or proto == "https"


@app.post("/api/login")
def api_login(request: Request, payload: dict[str, Any]):
    """Verifica le credenziali e emette il cookie di sessione firmato.

    Utenti: clienti_utenti.password_hash (stessa verifica del Basic auth).
    Account ops: APP_USERNAME/APP_PASSWORD (identità anonima). Il cookie è
    HttpOnly, SameSite=Lax, TTL 7 giorni, vincolato all'hash della password.
    """
    if not APP_USER_AUTH:
        raise HTTPException(status_code=404, detail="login non attivo su questa installazione")
    username = str(payload.get("username") or "").strip()
    password = str(payload.get("password") or "")
    if not username or not password:
        raise HTTPException(status_code=400, detail="username e password obbligatori")
    identity: str | None = None
    fingerprint = ""
    if (
        APP_USERNAME
        and APP_PASSWORD
        and hmac.compare_digest(username, APP_USERNAME)
        and hmac.compare_digest(password, APP_PASSWORD)
    ):
        identity = APP_USERNAME.strip().lower()
        fingerprint = "admin"
    else:
        stored = _utenti_auth().get(username.lower())
        if stored and _verify_password(password, stored):
            identity = username.lower()
            fingerprint = _hash_fingerprint(stored)
            # login riuscito: entra anche nella cache Basic (cookie perso → Basic ok)
            _auth_cache[(identity, hashlib.sha256(password.encode("utf-8")).hexdigest())] = time.time()
    if identity is None:
        time.sleep(0.3)  # piccolo freno ai tentativi (oltre al costo PBKDF2)
        logger.warning("Login fallito per l'utente '%s'", username)
        raise HTTPException(status_code=401, detail="credenziali non valide")
    token = _session_token(identity, fingerprint)
    resp = JSONResponse({"ok": True, "utente": identity})
    resp.set_cookie(
        _SESSION_COOKIE,
        token,
        max_age=_SESSION_TTL,
        httponly=True,
        samesite="lax",
        secure=_is_secure_request(request),
        path="/",
    )
    logger.info("Login ok: utente '%s' (sessione emessa)", identity)
    return resp


@app.post("/api/logout")
def api_logout():
    """Elimina il cookie di sessione."""
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(_SESSION_COOKIE, path="/")
    return resp


# --- Amministrazione utenti (identità in APP_ADMINS) ---
# Sezione riservata: chi è in APP_ADMINS (email separate da virgola)
# può generare o modificare le password di accesso esterno di tutti gli
# account in clienti_utenti. Senza APP_ADMINS la sezione è disattivata
# (fail-closed: 403 per tutti).
_ADMIN_IDENTITIES = {
    x.strip().lower()
    for x in os.environ.get("APP_ADMINS", "").split(",")
    if x.strip()
}


def _require_admin(request: Request) -> str:
    user = _request_user(request)
    if user not in _ADMIN_IDENTITIES:
        raise HTTPException(status_code=403, detail="riservato agli amministratori")
    return user


def _genera_password() -> str:
    """Password casuale leggibile: 4 gruppi di 4 (minuscole + cifre)."""
    alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
    return "-".join(
        "".join(secrets.choice(alphabet) for _ in range(4)) for _ in range(4)
    )


@app.get("/api/admin/utenti")
def admin_utenti(request: Request):
    """Elenco degli account: identità, cliente, accesso esterno attivo."""
    _require_admin(request)
    try:
        righe = run_query(
            f"SELECT cu.identita, cu.cliente_id, c.nome AS cliente_nome, "
            f"(cu.password_hash IS NOT NULL) AS accesso_esterno "
            f"FROM {CONFIG_SCHEMA}.clienti_utenti cu "
            f"LEFT JOIN {CONFIG_SCHEMA}.clienti c ON c.cliente_id = cu.cliente_id "
            f"ORDER BY cu.cliente_id, cu.identita"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura utenti", exc)
    return {"righe": righe, "n": len(righe)}


@app.post("/api/admin/utenti/password")
def admin_utenti_password(request: Request, payload: dict[str, Any]):
    """Genera (password in chiaro nella risposta, UNA volta sola) o imposta
    la password di un account. Le sessioni attive dell'utente sono invalidate
    subito (token legato all'hash); la nuova password è attiva appena la cache
    identità si aggiorna (max 5 min)."""
    admin = _require_admin(request)
    identita = str(payload.get("identita") or "").strip().lower()
    if not identita:
        raise HTTPException(status_code=400, detail="identita mancante")
    password = payload.get("password")
    if password is None or str(password) == "":
        password = _genera_password()
        generata = True
    else:
        password = str(password)
        if len(password) < 8:
            raise HTTPException(
                status_code=400, detail="password troppo corta: minimo 8 caratteri"
            )
        generata = False
    try:
        esistenti = [
            r["identita"].strip().lower()
            for r in run_query(f"SELECT identita FROM {CONFIG_SCHEMA}.clienti_utenti")
        ]
        if identita not in esistenti:
            raise HTTPException(
                status_code=404, detail=f"identita non trovata: {identita}"
            )
        h = _hash_password(password)
        run_query(
            f"UPDATE {CONFIG_SCHEMA}.clienti_utenti "
            f"SET password_hash = '{_esc_sql(h)}' "
            f"WHERE LOWER(identita) = '{_esc_sql(identita)}'"
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Errore aggiornamento password", exc)
    # forza il refill della cache identità al prossimo accesso
    _user_cache["ts"] = 0.0
    logger.info(
        "Password utente '%s' %s dall'admin '%s'",
        identita,
        "generata" if generata else "impostata",
        admin,
    )
    return {
        "ok": True,
        "identita": identita,
        "generata": generata,
        # la password in chiaro torna SOLO se generata (da mostrare una volta)
        "password": password if generata else None,
    }


# --- Static Files Setup ---
static_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
os.makedirs(static_dir, exist_ok=True)

app.mount("/", StaticFiles(directory=static_dir, html=True), name="static")

# --- Catch-all for React Routes ---
@app.get("/{full_path:path}")
async def serve_react(full_path: str):
    index_html = os.path.join(static_dir, "index.html")
    if os.path.exists(index_html):
        logger.info(f"Serving React frontend for path: /{full_path}")
        return FileResponse(index_html)
    logger.error("Frontend not built. index.html missing.")
    raise HTTPException(
        status_code=404,
        detail="Frontend not built. Please run 'npm run build' first."
    )