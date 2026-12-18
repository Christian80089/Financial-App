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
import re
import secrets
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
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
    from .datasource import QueryTimeoutError, get_client, run_query  # pacchetto backend.* (uvicorn backend.main:app)
    from .login_page import _LOGIN_PAGE_HTML
    from . import redis_store
except ImportError:
    from datasource import QueryTimeoutError, get_client, run_query  # import come modulo top-level
    from login_page import _LOGIN_PAGE_HTML
    import redis_store

# --- Logging Setup ---
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s"
)
logger = logging.getLogger(__name__)


# _internal_error è spostata in backend/services/common.py: helper condiviso
# con i routers estratti, per evitare la dipendenza circolare main <-> routers.
try:
    from .services.common import _internal_error  # pacchetto backend.* (uvicorn backend.main:app)
except ImportError:
    from services.common import _internal_error  # import come modulo top-level

app = FastAPI(title="Dashboard Finanze: Bollette Luce, Gas, Acqua, TARI, Condominio, Costi ACI, Stipendio ed Estratti Conto")

# Compressione HTTP delle risposte JSON: l'overview non compressa pesa ~1.3 MB
# (2124 righe) e domina i tempi di rete di refresh e cambio pagina.
app.add_middleware(GZipMiddleware, minimum_size=1024)


# --- Errori distinguibili per famiglia: validazione (422), autorizzazione
# (403, restituiti dalle singole rotte), rate limit (429 con attesa_sec, vedi
# _rate_limit), disponibilità (503, query/datasource). Il body resta
# {"detail": ...} come le altre risposte: il frontend (lib/api.ts) legge il
# messaggio da detail stringa o {msg}. ---
@app.exception_handler(RequestValidationError)
async def _validation_error_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
    campi = [
        f"{'.'.join(str(p) for p in err.get('loc', []) if str(p) not in ('body', 'query'))}"
        f": {err.get('msg', 'non valido')}"
        for err in exc.errors()
    ]
    return JSONResponse(
        status_code=422,
        content={
            "detail": {
                "tipo": "validazione",
                "msg": "dati non validi: " + "; ".join(campi[:5]),
                "campi": campi,
            }
        },
    )


@app.exception_handler(QueryTimeoutError)
async def _query_timeout_handler(request: Request, exc: QueryTimeoutError) -> JSONResponse:
    logger.warning("Query oltre il timeout: %s", exc)
    return JSONResponse(
        status_code=503,
        content={
            "detail": {
                "tipo": "disponibilita",
                "msg": "dati momentaneamente non disponibili (query troppo lenta): riprova tra poco",
            }
        },
    )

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

# Dimensione massima delle cache in memoria: le entry scadono per TTL ma il
# numero di chiavi non era limitato (cache per cliente/utente/identity cresceva
# senza tetto tra i riavvii del processo). _cache_put impone il limite con
# evizione della chiave meno recente (riscrivere una chiave ne rinfresca la
# posizione); le letture restano dirette, senza lock.
_CACHE_MAX_ENTRIES = max(16, int(os.environ.get("APP_CACHE_MAX_ENTRIES", "512")))


def _cache_put(cache: dict, key, value) -> None:
    """Scrive in una cache in memoria con tetto di dimensione (APP_CACHE_MAX_ENTRIES)."""
    if key in cache:
        cache.pop(key, None)
    cache[key] = value
    while len(cache) > _CACHE_MAX_ENTRIES:
        cache.pop(next(iter(cache)), None)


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
        _cache_put(_auth_cache, key, now)
        if len(_auth_cache) > 512:  # rasatura: tiene solo login recenti
            cutoff = now - _USER_CACHE_TTL
            for k in [k for k, t in _auth_cache.items() if t < cutoff]:
                _auth_cache.pop(k, None)
        return True
    return False


# --- Sessioni (pagina di login, modalità APP_USER_AUTH=table) ---
# Cookie firmato HMAC: payload base64url + firma. Il token è vincolato
# all'hash della password (fingerprint): ruotare o revocare la password
# invalida anche le sessioni già emesse. TTL configurabile via env
# (APP_SESSION_TTL_HOURS, default 24h; in precedenza era fisso 7 giorni:
# un TTL corto limita la finestra d'uso di un token rubato, dato che non
# esiste revoca server-side — nessuno store centralizzato delle sessioni).
# Per una gestione completa (revoca immediata, elenco sessioni attive,
# "esci ovunque") serve uno store distribuito tipo Redis.
_SESSION_COOKIE = "app_session"
_SESSION_TTL = max(1, int(os.environ.get("APP_SESSION_TTL_HOURS", "24"))) * 3600
# Segreto di firma: da env (stabile, sopravvive ai riavvii) o casuale per
# processo (i login si perdono a ogni riavvio del container).
_SESSION_SECRET = os.environ.get("APP_SESSION_SECRET") or secrets.token_hex(32)


def _hash_fingerprint(stored: str) -> str:
    """Fingerprint breve dell'hash salvato (lega la sessione alla password)."""
    return hashlib.sha256(stored.encode("utf-8")).hexdigest()[:8]


def _session_token(user: str, fingerprint: str) -> str:
    """Token di sessione firmato: base64url(payload).hmac.

    Il payload include un id di sessione (jti): con Redis attivo
    (REDIS_URL) la sessione è anche registrata server-side con TTL e il
    logout la revoca davvero; senza Redis vale la sola firma HMAC
    (comportamento pre-Redis, nessun registro distribuito).
    """
    jti = secrets.token_hex(8)
    payload = json.dumps(
        {"u": user, "h": fingerprint, "t": int(time.time()), "j": jti},
        separators=(",", ":"),
    )
    body = base64.urlsafe_b64encode(payload.encode("utf-8")).decode("ascii")
    sig = hmac.new(
        _SESSION_SECRET.encode("utf-8"), body.encode("ascii"), hashlib.sha256
    ).hexdigest()
    redis_store.session_register(user, jti, _SESSION_TTL)
    return f"{body}.{sig}"


def _session_payload(token: str) -> dict[str, Any] | None:
    """Token di sessione → payload, se la firma HMAC è valida."""
    try:
        body, sig = token.split(".", 1)
        calc = hmac.new(
            _SESSION_SECRET.encode("utf-8"), body.encode("ascii"), hashlib.sha256
        ).hexdigest()
        if not hmac.compare_digest(calc, sig):
            return None
        payload = json.loads(base64.urlsafe_b64decode(body.encode("ascii")))
        return payload if isinstance(payload, dict) else None
    except Exception:
        return None


def _session_identity(request: Request, cookie: str = _SESSION_COOKIE) -> str | None:
    """Cookie di sessione → identità, se firma valida, non scaduto e con
    fingerprint ancora corrispondente alla password salvata. `cookie`
    permette di validare anche il token di impersonazione admin (supporto)."""
    token = request.cookies.get(cookie)
    if not token:
        return None
    try:
        payload = _session_payload(token)
        if payload is None:
            return None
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
        if cookie == _SESSION_COOKIE and redis_store.enabled():
            # Con Redis la sessione deve risultare anche nel registro
            # server-side (revocabile al logout). Token senza jti (emessi
            # pre-Redis) o revocati → None: un re-login una tantum al primo
            # deploy con Redis. Il cookie di impersonazione (4 ore,
            # fingerprint-bound) resta fuori dal registro.
            jti = str(payload.get("j", ""))
            if not jti or not redis_store.session_active(user, jti):
                return None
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
        # Anti-CSRF: mutazioni (POST/PUT/PATCH/DELETE) con Origin/Referer di
        # un altro host → 403. Vale anche per /api/login (login CSRF).
        if request.method in _UNSAFE_METHODS and not _same_origin(request):
            return JSONResponse(
                {"detail": "richiesta cross-origin non consentita"}, status_code=403
            )
        if request.url.path in ("/login", "/api/login", "/api/logout"):
            return await call_next(request)
        # Probe di orchestrazione (Docker HEALTHCHECK, load balancer): senza
        # autenticazione, così i check non dipendono dalle credenziali.
        if request.url.path in ("/healthz", "/readyz"):
            return await call_next(request)
        forwarded = (b"x-forwarded-preferred-username", b"x-forwarded-email")
        request.scope["headers"] = [
            (k, v)
            for k, v in request.scope.get("headers", [])
            if k.lower() not in forwarded
        ]
        # Impersonazione admin (supporto): cookie dedicato con precedenza
        # sulla sessione normale; l'admin conserva la propria sessione.
        identity: str | None = _session_identity(
            request, cookie=_IMPERSONA_COOKIE
        ) or _session_identity(request)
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
    # Probe di orchestrazione (Docker HEALTHCHECK): senza autenticazione.
    if request.url.path in ("/healthz", "/readyz"):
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
# Nessun catalog è cablato (né "workspace" né altro): il perimetro dati è
# SEMPRE per cliente e risolto a ogni richiesta da _ctx_cliente tramite le
# tabelle di config (clienti.uc_catalog + fonti_cliente). _TIPI sotto contiene
# solo lo schema standard del framework (schema cur + nome tabella, SENZA
# catalog): il catalog reale del cliente è applicato da _ctx_tipi. Per questo
# la variabile d'ambiente BOLLETTE_CATALOG non esiste più.
CACHE_TTL_SECONDS = 300

# Configurazione per tipo (luce / gas / acqua / tari / condominio / aci / internet / assicurazioni / stipendio): tabelle curate
# di destinazione e colonne di header e dettaglio. Bollette (luce/gas/acqua): voci
# di costo; TARI: voci di costo dell'avviso; ACI: voci del versamento bollo auto;
# stipendio: voci busta paga.
_TIPI: dict[str, dict[str, str]] = {
    "luce": {
        "header_table": "cur.bollette_luce_header",
        "detail_table": "cur.bollette_luce_dettaglio",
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
        "header_table": "cur.bollette_gas_header",
        "detail_table": "cur.bollette_gas_dettaglio",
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
        "header_table": "cur.bollette_acqua_header",
        "detail_table": "cur.bollette_acqua_dettaglio",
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
        "header_table": "cur.bollette_tari_header",
        "detail_table": "cur.bollette_tari_dettaglio",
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
        "header_table": "cur.spese_condominio_header",
        "detail_table": "cur.spese_condominio_dettaglio",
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
        "header_table": "cur.costi_aci_header",
        "detail_table": "cur.costi_aci_dettaglio",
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
        "header_table": "cur.bollette_internet_header",
        "detail_table": "cur.bollette_internet_dettaglio",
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
        "header_table": "cur.polizze_assicurazioni_header",
        "detail_table": "cur.polizze_assicurazioni_dettaglio",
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
        "header_table": "cur.entrate_stipendio_header",
        "detail_table": "cur.entrate_stipendio_dettaglio",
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
        "header_table": "cur.estratti_conto_header",
        "detail_table": "cur.estratti_conto_movimenti",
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

_STORICO_DATE = {
    "luce": "d.data_fattura",
    "gas": "d.data_fattura",
    "acqua": "d.data_fattura",
    "tari": "d.data_avviso",
    "condominio": "d.data_documento",
    "aci": "d.data_versamento",
    "internet": "d.data_fattura",
    "assicurazioni": "d.data_documento",
    "stipendio": "coalesce(d.periodo_data, make_date(d.anno, CASE d.mese_numero WHEN 13 THEN 12 WHEN 14 THEN 6 ELSE d.mese_numero END, 1))",
    "estratti_conto": "d.data_riferimento",
}


def _storico_filtro(ctx: dict[str, Any], data_expr: str) -> str:
    """Vincolo server-side della finestra storica del piano attivo."""
    mesi = (ctx.get("piano") or {}).get("max_storico_mesi")
    if mesi is None:
        return ""
    return f"AND ({data_expr} IS NULL OR {data_expr} >= add_months(current_date(), -{int(mesi)}))"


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
        f"{_storico_filtro(ctx, _STORICO_DATE[tipo])}\n"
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
    if ctx is not None:
        header_table = (tipi or _TIPI)[tipo]["header_table"]
        where += (
            f"AND EXISTS (SELECT 1 FROM {header_table} h "
            f"WHERE h.file_path = d.file_path {_storico_filtro(ctx, _STORICO_DATE[tipo].replace('d.', 'h.'))})\n"
        )
    return (
        f"SELECT {columns.strip()}\n"
        f"FROM {cfg['detail_table']} d\n"
        f"{where}"
        f"ORDER BY {cfg.get('detail_order', 'data_fattura, numero_fattura, voce_ordine')}"
    )

# Cache per tipo degli ultimi risultati caricati (TTL CACHE_TTL_SECONDS).
# L'accesso dati è in backend/datasource.py (Databricks o DuckDB locale).
#
# NOTA SCALABILITÀ: tutte le cache di questo processo (_bollette_cache,
# _cliente_cache, _identity_cache, _user_cache, _auth_cache, _health_cache,
# _refresh_log, _rate_limit, _ETL_RUN_*, _FONTI_LOCKS) vivono nella memoria
# della SINGOLA istanza. Con più repliche: cache dati duplicate (solo
# spreco), ma limiti (rate limiting, refresh quota) azzerati per replica e
# ownership dei run ETL (_ETL_RUN_CTX) persa tra istanze. Prima di scalare
# orizzontalmente: sessioni, rate limiting e stato run ETL sono già su Redis
# quando REDIS_URL è impostata (backend/redis_store.py); restano in memoria
# solo le cache DATI (opzionale migrarle: si duplicano per replica, ma non
# si corrompono — l'invalidazione mutata semplicemente non è globale).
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
    _cache_put(_bollette_cache, key, {"ts": time.time(), "data": data})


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


# --- Rate limiting (anti brute-force) ---
# Limiter a finestra mobile IN MEMORIA: protegge login, cambio/reset
# password e lanci ETL da tentativi ripetuti nella singola istanza.
# NON è persistente né condiviso tra repliche: per quello serve uno store
# distribuito (Redis o equivalente), da introdurre prima di scalare
# orizzontalmente. Chiave tipica: "login:ip:<ip>" / "login:u:<ip>:<user>".
_RATE_LOG: dict[str, list[float]] = {}
_RATE_LOG_GUARD = threading.Lock()


def _rate_limit(key: str, limit: int, window: float) -> int:
    """Registra un tentativo e restituisce l'attesa in secondi (0 = ammesso).

    Con Redis attivo (REDIS_URL) il conteggio è distribuito e persistente
    (vale su tutte le repliche, sopravvive ai riavvii); altrimenti finestra
    mobile in memoria della singola istanza.
    """
    attesa = redis_store.rate_limit(key, limit, window)
    if attesa is not None:
        return attesa
    now = time.time()
    with _RATE_LOG_GUARD:
        eventi = [t for t in _RATE_LOG.get(key, []) if now - t < window]
        _RATE_LOG[key] = eventi
        if len(eventi) < limit:
            eventi.append(now)
            return 0
        return max(1, int(window - (now - eventi[0])))


def _client_ip(request: Request) -> str:
    """IP del client (dietro il reverse proxy dell'hosting, best effort)."""
    forwarded = request.headers.get("x-forwarded-for", "")
    ip = forwarded.split(",")[0].strip()
    return ip or (request.client.host if request.client else "sconosciuto")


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
_identity_cache: dict[str, dict[str, Any]] = {}  # utente -> {ts, row}
_IDENTITY_CACHE_TTL = 60


def _esc_sql(value: Any) -> str:
    """Apici raddoppiati per l'interpolazione sicura dei valori nei SQL."""
    return str(value).replace("'", "''")


# --- Audit trail (append-only, best-effort) ---
# Eventi di sicurezza e mutazioni (login/logout, cambio/reset password,
# lanci ETL, azioni admin, revisioni, fonti) scritti su una tabella
# append-only {STAGING_SCHEMA}.audit_log, creata al primo utilizzo se il
# principal dell'app ne ha il diritto; altrimenti l'audit degrada sui log
# di piattaforma (un fallimento di audit NON blocca mai la richiesta).
# Scritture asincrone su un worker dedicato: zero latenza sulla risposta.
# Append-only per convenzione: la retention (cancellazione a finestra)
# va imposta con un job esterno programmato, NON dall'app.
_AUDIT_TABLE = f"{STAGING_SCHEMA}.audit_log"
_audit_state: dict[str, Any] = {"created": False, "broken": False}
_AUDIT_EX = ThreadPoolExecutor(max_workers=1, thread_name_prefix="audit")


def _audit(utente: str, azione: str, cliente_id: str = "",
           dettaglio: str = "", ip: str = "") -> None:
    """Registra un evento di audit (asincrono, non bloccante)."""
    riga = (
        f"INSERT INTO {_AUDIT_TABLE} "
        f"(event_time, utente, azione, cliente_id, dettaglio, ip) VALUES "
        f"(current_timestamp(), '{_esc_sql(utente)}', '{_esc_sql(azione)}', "
        f"'{_esc_sql(cliente_id)}', '{_esc_sql(str(dettaglio)[:500])}', '{_esc_sql(ip)}')"
    )

    def _write() -> None:
        if _audit_state["broken"]:
            return
        try:
            if not _audit_state["created"]:
                run_query(
                    f"CREATE TABLE IF NOT EXISTS {_AUDIT_TABLE} ("
                    f"event_time TIMESTAMP, utente STRING, azione STRING, "
                    f"cliente_id STRING, dettaglio STRING, ip STRING)"
                )
                _audit_state["created"] = True
            run_query(riga)
        except Exception:
            # Prima scrittura fallita (es. CREATE non consentito): audit su
            # log di piattaforma per il resto della vita del processo.
            _audit_state["broken"] = True
            logger.warning(
                "Audit su tabella disabilitato (audit_log non scrivibile: %s); "
                "restano i log dell'app",
                azione, exc_info=True,
            )

    _AUDIT_EX.submit(_write)


def _utente_bloccato(identita: str) -> bool:
    """True se l'utente è sospeso dall'amministrazione (bloccato_at non NULL).

    Usato al login e nei gate di accesso: bloccare NON tocca la password,
    così lo sblocco ripristina l'accesso senza ridistribuire le credenziali.
    """
    try:
        righe = run_query(
            f"SELECT bloccato_at FROM {CONFIG_SCHEMA}.clienti_utenti "
            f"WHERE LOWER(identita) = '{_esc_sql(identita).lower()}' LIMIT 1"
        )
        return bool(righe and righe[0].get("bloccato_at"))
    except Exception:
        logger.warning("Check blocco utente '%s' fallito", identita, exc_info=True)
        return False


def _login_user(identita: str) -> dict[str, Any]:
    """Hash password e stato di blocco dell'utente in UNA sola query."""
    try:
        rows = run_query(
            f"SELECT password_hash, bloccato_at FROM {CONFIG_SCHEMA}.clienti_utenti "
            f"WHERE LOWER(identita) = '{_esc_sql(identita).lower()}' LIMIT 1"
        )
        return dict(rows[0]) if rows else {}
    except Exception:
        return {}


def _piano_attivo(cliente_id: str) -> dict[str, Any] | None:
    """Limiti del piano legato all'abbonamento attivo del cliente."""
    rows = run_query(f"""
      SELECT a.piano_id, p.nome, p.max_utenti, p.max_fonti, p.max_documenti_mese, p.max_storico_mesi
      FROM {CONFIG_SCHEMA}.abbonamenti a
      LEFT JOIN {CONFIG_SCHEMA}.piani p ON p.piano_id = a.piano_id
      WHERE a.cliente_id = '{_esc_sql(cliente_id)}'
        AND a.stato = 'attivo'
        AND current_date() BETWEEN a.valido_dal AND a.valido_al
      LIMIT 1
    """)
    return dict(rows[0]) if rows else None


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

    Il mapping identità→cliente è memoriizzato 60 secondi per evitare una
    query a ogni richiesta della stessa pagina. Config e tabelle restano
    cache-ate 5 minuti; refresh riallinea anche il mapping identità.
    """
    user = _request_user(request)
    now = time.time()
    cached_identity = _identity_cache.get(user)
    c = cached_identity.get("row") if (
        cached_identity and now - cached_identity["ts"] < _IDENTITY_CACHE_TTL
    ) else None
    if refresh or c is None:
        rows = run_query(f"""
          SELECT c.cliente_id, c.nome, c.uc_catalog, c.stato,
                 a.piano_id, a.stato AS stato_abb, u.bloccato_at
          FROM {CONFIG_SCHEMA}.clienti_utenti u
          JOIN {CONFIG_SCHEMA}.clienti c ON c.cliente_id = u.cliente_id
          LEFT JOIN {CONFIG_SCHEMA}.abbonamenti a
            ON a.cliente_id = c.cliente_id AND a.stato = 'attivo'
               AND current_date() BETWEEN a.valido_dal AND a.valido_al
          WHERE LOWER(u.identita) = '{_esc_sql(user).lower()}'
          LIMIT 1
        """)
        c = rows[0] if rows else {}
        _cache_put(_identity_cache, user, {"ts": now, "row": c})
    if c:
        if c.get("bloccato_at"):
            raise HTTPException(
                status_code=403,
                detail="account sospeso dall'amministrazione: accesso non consentito",
            )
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
        cliente_id, uc_catalog, nome = c["cliente_id"], c["uc_catalog"], c["nome"]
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
        cliente_id, uc_catalog, nome = (
            attivi[0]["cliente_id"], attivi[0]["uc_catalog"], attivi[0]["nome"]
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
    fonti_cfg = {r["fonte"]: dict(r) for r in frows}
    piano = _piano_attivo(cliente_id)
    max_fonti = (piano or {}).get("max_fonti")
    fonti_eccessive = max(0, len(fonti_cfg) - int(max_fonti)) if max_fonti is not None else 0
    ctx = {
        "cliente_id": cliente_id,
        "nome": nome,
        "catalog": uc_catalog,
        "piano": piano,
        "fonti": fonti_cfg,
        "tipi": _ctx_tipi(uc_catalog, fonti_cfg),
        "max_fonti": max_fonti,
        "fonti_eccessive": fonti_eccessive,
    }
    _cache_put(_cliente_cache, cliente_id, {"ts": now, "ctx": ctx})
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
    """Fonti CONFIGURATE del cliente, con stato reale e limiti del piano.

    Mostra solo fonti supportate con raw/header/dettaglio completi: righe
    incomplete o di altre origini non finiscono nel pannello. La sidebar usa
    le attive; il pannello può riattivare una disattivata. Cache 60s.
    """
    try:
        ctx = _ctx_cliente(request, refresh)
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Errore lettura config cliente (tabelle config)", exc)
    cache_key = f"{ctx['cliente_id']}:fonti"
    if not refresh:
        cached = _api_cache_get(cache_key)
        if cached is not None:
            return cached
    try:
        frows = run_query(f"""
          SELECT fonte, attivo, raw_table, header_table, dettaglio_table
          FROM {CONFIG_SCHEMA}.fonti_cliente f
          WHERE cliente_id = '{_esc_sql(ctx['cliente_id'])}'
            AND coalesce(trim(raw_table), '') <> ''
            AND coalesce(trim(header_table), '') <> ''
            AND coalesce(trim(dettaglio_table), '') <> ''
            AND EXISTS (SELECT 1 FROM {ctx['catalog']}.information_schema.tables t WHERE t.table_schema = 'cur' AND t.table_name = f.header_table)
            AND EXISTS (SELECT 1 FROM {ctx['catalog']}.information_schema.tables t WHERE t.table_schema = 'cur' AND t.table_name = f.dettaglio_table)
            AND fonte IN ('{"','".join(sorted(_TIPI))}')
          ORDER BY fonte
        """)
    except Exception as exc:
        raise _internal_error("Errore lettura fonti cliente", exc)
    fonti = [
        {
            "fonte": r["fonte"],
            "attiva": str(r["attivo"]).strip().lower() == "true",
            "dashboard": str(r["attivo"]).strip().lower() == "true" and r["fonte"] in _TIPI,
            "raw_table": r.get("raw_table"),
            "header_table": r.get("header_table"),
            "dettaglio_table": r.get("dettaglio_table"),
        }
        for r in frows
    ]
    n_attive = sum(1 for f in fonti if f["attiva"])
    piano = ctx.get("piano") or {}
    max_fonti = piano.get("max_fonti")
    payload = {
        "cliente": ctx["nome"] or ctx["cliente_id"],
        "cliente_id": ctx["cliente_id"],
        "descrizione": None,
        "catalog": ctx["catalog"],
        "piano": {
            "piano_id": piano.get("piano_id"),
            "nome": piano.get("nome"),
            "max_fonti": max_fonti,
            "max_storico_mesi": piano.get("max_storico_mesi"),
        },
        "fonti_attive": n_attive,
        "fonti_eccessive": max(0, n_attive - int(max_fonti)) if max_fonti is not None else 0,
        "fonti": fonti,
    }
    _api_cache_put(cache_key, payload)
    return payload


# Serializzazione per cliente delle mutazioni su fonti_cliente: FastAPI gira
# gli handler sync su un thread pool, quindi due POST /api/fonti/toggle
# concorrenti dello stesso cliente potevano superare ENTRAMBE il controllo
# max_fonti (check-then-update non atomico) e attivare più fonti del piano.
_FONTI_LOCKS: dict[str, threading.Lock] = {}
_FONTI_LOCKS_GUARD = threading.Lock()


def _lock_fonti(cliente_id: str) -> threading.Lock:
    """Lock per cliente (creato una sola volta, mai rimosso: pochi clienti)."""
    with _FONTI_LOCKS_GUARD:
        lock = _FONTI_LOCKS.get(cliente_id)
        if lock is None:
            lock = threading.Lock()
            _FONTI_LOCKS[cliente_id] = lock
        return lock


@app.post("/api/fonti/toggle")
def toggle_fonte(request: Request, payload: dict[str, Any]):
    """Attiva/disattiva una fonte del proprio cliente.

    La disattivazione è sempre consentita e non cancella dati. Una nuova
    attivazione è accettata solo se le fonti attive risultanti restano nel
    limite del piano, così un downgrade non impedisce l'accesso all'app.
    """
    ctx = _ctx_cliente(request, refresh=True)
    fonte = str(payload.get("fonte") or "").strip()
    attiva = bool(payload.get("attiva"))
    if not fonte or fonte not in _TIPI:
        raise HTTPException(status_code=400, detail=f"fonte non valida: {fonte!r}")
    cliente_id = ctx["cliente_id"]
    # Sezione critica sotto lock per-cliente: il conteggio delle fonti attive
    # (check) e l'UPDATE dello stato avvengono in modo indivisibile rispetto
    # ad altri toggle dello stesso cliente.
    with _lock_fonti(cliente_id):
        try:
            currenti = run_query(
                f"SELECT attivo FROM {CONFIG_SCHEMA}.fonti_cliente "
                f"WHERE cliente_id = '{_esc_sql(cliente_id)}' AND fonte = '{_esc_sql(fonte)}' LIMIT 1"
            )
        except Exception as exc:
            raise _internal_error("Errore lettura stato fonte", exc)
        if not currenti:
            raise HTTPException(status_code=404, detail=f"fonte non trovata: {fonte}")
        attuale = str(currenti[0]["attivo"]).strip().lower() == "true"
        if attiva == attuale:
            return {"fonte": fonte, "attiva": attuale, "non_cambiata": True}
        if attiva:
            piano = ctx.get("piano") or {}
            max_fonti = piano.get("max_fonti")
            n_attive = run_query(
                f"SELECT COUNT(*) AS n FROM {CONFIG_SCHEMA}.fonti_cliente "
                f"WHERE cliente_id = '{_esc_sql(cliente_id)}' AND attivo = true"
            )[0]["n"]
            if max_fonti is not None and int(n_attive) + 1 > int(max_fonti):
                raise HTTPException(
                    status_code=403,
                    detail=(
                        f"il piano '{piano.get('nome') or piano.get('piano_id')}' consente {max_fonti} fonti attive: "
                        "disattivare altre fonti prima di attivarne una nuova"
                    ),
                )
        try:
            run_query(
                f"UPDATE {CONFIG_SCHEMA}.fonti_cliente SET attivo = {'true' if attiva else 'false'} "
                f"WHERE cliente_id = '{_esc_sql(cliente_id)}' AND fonte = '{_esc_sql(fonte)}'"
            )
        except Exception as exc:
            raise _internal_error("Errore aggiornamento fonte", exc)
        _cliente_cache.pop(cliente_id, None)
        _api_cache_invalidate(cliente_id, "fonti")
        for k in [k for k in _bollette_cache if k.startswith(f"{cliente_id}:")]:
            _bollette_cache.pop(k, None)
    _audit(_request_user(request), "fonte_toggle", cliente_id,
           dettaglio=f"{fonte}={'on' if attiva else 'off'}", ip=_client_ip(request))
    return {"fonte": fonte, "attiva": attiva, "non_cambiata": False}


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
# Legge la view vw_overview_entrate_uscite nel catalog del cliente: una riga per documento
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
      {_storico_filtro(ctx, 'v.data_movimento')}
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
_ETL_RUN_SNAPSHOTS: dict[int, dict[str, list[int | str] | None]] = {}
_ETL_RUN_CTX: dict[int, dict[str, Any]] = {}
_ETL_RUN_NEW_DATA: dict[int, list[str]] = {}


def _fonte_fingerprint(fonte: str, ctx: dict[str, Any]) -> list[int | str] | None:
    """Fingerprint della raw di una fonte del cliente: n. doc + ultimo
    ingested_at. Lista (non tuple): il confronto resta corretto anche dopo
    il roundtrip JSON dello snapshot su Redis."""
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
        return [int(r["n"]), str(r["ultimo"])]
    except Exception:
        logger.warning("Fingerprint non calcolabile per la fonte '%s'", fonte, exc_info=True)
        return None


def _enum_val(v):
    return getattr(v, "value", v)


@app.post("/api/etl/runs")
def start_etl_run(request: Request, payload: dict[str, Any]):
    """Lancia il job 'Framework ETL finanze' (01→02→03) sulle fonti scelte."""
    ctx = _ctx_cliente(request)
    # Rate limit: 3 lanci ogni 15 minuti per cliente (oltre al limite
    # documenti/mese del piano), per non martellare il job Databricks.
    attesa = _rate_limit(f"etl:{ctx['cliente_id']}", 3, 15 * 60)
    if attesa:
        raise HTTPException(
            status_code=429,
            detail=f"troppi lanci ETL: riprovare tra {attesa} secondi",
        )
    fonti = payload.get("fonti") or []
    if not isinstance(fonti, list) or not fonti:
        raise HTTPException(status_code=400, detail="specificare almeno una fonte in 'fonti'")
    attive = set(ctx["fonti"])
    non_attive = [f for f in fonti if f not in attive]
    if non_attive:
        raise HTTPException(status_code=400, detail=f"fonti non attive: {', '.join(non_attive)}")
    piano = ctx.get("piano") or {}
    max_documenti = piano.get("max_documenti_mese")
    if max_documenti is not None:
        raw_parts = [
            f"SELECT content_hash, ingested_at FROM {ctx['catalog']}.raw.{cfg['raw_table']}"
            for cfg in ctx["fonti"].values()
            if cfg.get("raw_table")
        ]
        if raw_parts:
            docs_sql = "\nUNION ALL\n".join(raw_parts)
            n_documenti = run_query(
                f"WITH docs AS ({docs_sql}) "
                f"SELECT COUNT(DISTINCT content_hash) AS n FROM docs "
                f"WHERE ingested_at >= DATE_TRUNC('month', current_date())"
            )[0]["n"]
            if n_documenti >= int(max_documenti):
                raise HTTPException(
                    status_code=429,
                    detail=f"il piano '{piano['piano_id']}' consente {max_documenti} documenti unici al mese; il cliente ne ha già {n_documenti}",
                )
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
    # Con Redis lo stato del run (ownership ctx + snapshot) è condiviso tra
    # repliche e sopravvive ai riavvii del processo (TTL 24h).
    redis_store.etl_save(resp.run_id, ctx, snap)
    logger.info("Job ETL %s lanciato (fonti: %s) → run %s", ETL_JOB_ID, ",".join(fonti), resp.run_id)
    _audit(
        _request_user(request), "etl_run", ctx["cliente_id"],
        dettaglio=f"job={ETL_JOB_ID} run={resp.run_id} fonti={','.join(fonti)}",
        ip=_client_ip(request),
    )
    return {"run_id": resp.run_id}


_TASK_LABELS = {
    "01_estrazione_raw": "01 · Estrazione",
    "02_trasformazione_cur": "02 · Trasformazione",
    "03_views_overview": "03 · View overview",
}


@app.get("/api/etl/runs/{run_id}")
def get_etl_run(run_id: int, request: Request):
    """Stato di un run del job ETL: fasi (notebook), progresso e stato complessivo.

    Ownership: il run deve essere stato lanciato dall'app (POST
    /api/etl/runs) PER IL CLIENTE dell'identità autenticata. Run di altri
    clienti o run avviati fuori dall'app rispondono 404, senza rivelare
    nemmeno la loro esistenza (e senza toccarne le cache).
    """
    ctx = _ctx_cliente(request)
    ctx_run = redis_store.etl_ctx(run_id) or _ETL_RUN_CTX.get(run_id)
    if ctx_run is None or ctx_run.get("cliente_id") != ctx["cliente_id"]:
        raise HTTPException(status_code=404, detail=f"run non trovato: {run_id}")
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
    snap = redis_store.etl_snap(run_id) or _ETL_RUN_SNAPSHOTS.get(run_id)
    if result_state == "SUCCESS" and snap is not None:
        new_data = redis_store.etl_newdata_get(run_id)
        if new_data is None:
            new_data = _ETL_RUN_NEW_DATA.get(run_id)
        if new_data is None:
            cliente = ctx_run.get("cliente_id", "sconosciuto")
            new_data = [
                fonte
                for fonte, prima in snap.items()
                if prima is not None and ctx_run and _fonte_fingerprint(fonte, ctx_run) != prima
            ]
            _ETL_RUN_NEW_DATA[run_id] = new_data
            redis_store.etl_newdata_set(run_id, new_data)
            for fonte in new_data:
                _bollette_cache.pop(f"{cliente}:{fonte}", None)
            if new_data:
                _bollette_cache.pop(f"{cliente}:overview", None)
                _invalidate_analisi(cliente)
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
        f"{_storico_filtro(ctx, 'd.data_documento')}\n"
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
    _invalidate_analisi(ctx["cliente_id"])
    _api_cache_invalidate(ctx["cliente_id"], "revisione", "scadenze")
    logger.info("Confermate %d revisioni (utente=%s)", len(val), user)
    _audit(user, "revisione_conferma", ctx["cliente_id"],
           dettaglio=f"{len(val)} documenti", ip=_client_ip(request))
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
    _invalidate_analisi(ctx["cliente_id"])
    _api_cache_invalidate(ctx["cliente_id"], "revisione", "scadenze")
    logger.info("Rigettate %d revisioni (utente=%s)", len(val), user)
    _audit(user, "revisione_rigetta", ctx["cliente_id"],
           dettaglio=f"{len(val)} documenti", ip=_client_ip(request))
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
        f"{_storico_filtro(ctx, 'd.data_documento')} "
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
        _previsioni_mod.invalidate(ctx["cliente_id"])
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
    _previsioni_mod.invalidate(ctx["cliente_id"])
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
    _previsioni_mod.invalidate(ctx["cliente_id"])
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
        _audit(user, "anomalia_ripristinata", ctx["cliente_id"],
               dettaglio=f"bk={bk} fonte={fonte}", ip=_client_ip(request))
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
    _audit(user, "anomalia_verificata", ctx["cliente_id"],
           dettaglio=f"bk={bk} fonte={fonte}", ip=_client_ip(request))
    return {"bk": bk.strip(), "fonte": fonte, "tipo": tipo.strip(), "verificata": True}


@app.get("/login")
def login_page(request: Request, esci: bool = False):
    """Pagina di login: se già autenticato (sessione o Basic) rimanda all'app.

    `?esci=1` (arrivo dal pulsante Esci dell'app): la pagina viene mostrata
    SEMPRE, anche con una sessione ancora valida, così il logout porta
    sempre qui e il cambio account è senza ambiguità.
    """
    if esci:
        return HTMLResponse(_LOGIN_PAGE_HTML)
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


# --- Anti-CSRF: mutazioni autenticate via cookie ---
# I cookie di sessione sono già HttpOnly + SameSite=Lax (i browser NON
# allegano il cookie alle richieste POST cross-site). Difesa in più: una
# richiesta non-safe con Origin/Referer di un ALTRO host è rifiutata —
# i browser inviano SEMPRE Origin sulle richieste cross-site, quindi un
# mismatch è un tentativo CSRF; i client API con Basic auth e senza header
# Origin restano validi (nessun rischio cookie). Origin "null" è rifiutato.
_UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}


def _same_origin(request: Request) -> bool:
    """Origin/Referer (se presenti) puntano allo stesso host della richiesta."""
    src = (request.headers.get("origin") or request.headers.get("referer") or "").strip()
    if not src:
        return True  # client API senza header: autenticazione Basic, no cookie
    if src.lower() == "null":
        return False
    try:
        host = urlsplit(src).netloc.lower().split("@")[-1]
        req_host = (request.headers.get("host") or "").lower()
        return bool(host) and bool(req_host) and host == req_host
    except Exception:
        return False


# --- Profilo DEMO (cliente mock): reset a ogni sessione ---
# Il cliente demo/mock serve a mostrare l'app (demo a prospect): le decisioni
# prese sui documenti — conferme/rigetti in coda di revisione, stati di
# pagamento, anomalie verificate — NON devono persistere tra una sessione e
# l'altra. A ogni login (e a ogni "Esci") vengono azzerate, così il profilo
# riparte sempre dall'esperienza "prima volta": i documenti tornano nella
# coda 🧾 Da revisionare, i pagamenti da segnare, le anomalie da verificare.
# Il budget NON è toccato: è setup di lungo periodo del cliente, non una
# decisione sul singolo documento. Nessun cliente reale è mai coinvolto: il
# reset è limitato ai cliente_id configurati (default: "demo").
_MOCK_CLIENTE_IDS = {
    x.strip()
    for x in os.environ.get("APP_MOCK_CLIENTI", "demo").split(",")
    if x.strip()
}


def _reset_profilo_mock(identita: str, motivo: str) -> None:
    """Azzera le decisioni del cliente demo collegato all'identità data.

    No-op silenzioso per identità sconosciute o clienti non mock; un errore
    del database non blocca mai login/logout (si logga e si riprova al
    prossimo giro). Invalida anche ogni cache del cliente (breve e dati),
    così il frontend vede subito lo stato resettato.
    """
    try:
        righe = run_query(
            f"SELECT cliente_id FROM {CONFIG_SCHEMA}.clienti_utenti "
            f"WHERE LOWER(identita) = '{_esc_sql(identita).lower()}' LIMIT 1"
        )
    except Exception:
        logger.warning(
            "Reset profilo mock: cliente di '%s' non risolto", identita, exc_info=True
        )
        return
    cliente_id = (righe[0] or {}).get("cliente_id") if righe else None
    if not cliente_id or cliente_id not in _MOCK_CLIENTE_IDS:
        return
    for tabella in (_REVISIONI_TABLE, _PAGAMENTI_TABLE, _ANOMALIE_TABLE):
        try:
            run_query(f"DELETE FROM {tabella} WHERE cliente_id = '{_esc_sql(cliente_id)}'")
        except Exception:
            logger.warning("Reset profilo mock: %s fallito", tabella, exc_info=True)
    # Cache API (60s: revisione/scadenze/anomalie/...) e cache dati (5 min:
    # bollette/overview) vivono entrambe in _bollette_cache, prefissate per
    # cliente; la ctx del cliente (config/fonti/piano) è in _cliente_cache.
    for k in [k for k in _bollette_cache if k.startswith(f"{cliente_id}:")]:
        _bollette_cache.pop(k, None)
    _cliente_cache.pop(cliente_id, None)
    logger.info(
        "Profilo mock '%s' resettato (%s): revisioni/pagamenti/anomalie azzerati",
        cliente_id, motivo,
    )


@app.post("/api/login")
def api_login(request: Request, payload: dict[str, Any]):
    """Verifica le credenziali e emette il cookie di sessione firmato.

    Utenti: clienti_utenti.password_hash (stessa verifica del Basic auth).
    Account ops: APP_USERNAME/APP_PASSWORD (identità anonima). Il cookie è
    HttpOnly, SameSite=Lax, TTL configurabile (default 24h), vincolato
    all'hash della password.
    """
    if not APP_USER_AUTH:
        raise HTTPException(status_code=404, detail="login non attivo su questa installazione")
    username = str(payload.get("username") or "").strip()
    password = str(payload.get("password") or "")
    if not username or not password:
        raise HTTPException(status_code=400, detail="username e password obbligatori")
    # Rate limiting login (in-memory, finestra 15 min): 8 tentativi per
    # IP+utente, 30 per IP (brute force ed enumerazione utenti). Oltre: 429.
    ip = _client_ip(request)
    for key, limite in (
        (f"login:u:{ip}:{username.strip().lower()}", 8),
        (f"login:ip:{ip}", 30),
    ):
        attesa = _rate_limit(key, limite, 15 * 60)
        if attesa:
            logger.warning("Rate limit login superato per '%s' (ip %s)", username, ip)
            raise HTTPException(
                status_code=429,
                detail=f"troppi tentativi: riprovare tra {attesa} secondi",
            )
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
        user = _login_user(username)
        stored = user.get("password_hash")
        if stored and _verify_password(password, stored):
            identity = username.lower()
            fingerprint = _hash_fingerprint(stored)
            if user.get("bloccato_at"):
                logger.warning("Login rifiutato: utente '%s' sospeso", identity)
                raise HTTPException(
                    status_code=403,
                    detail=(
                        "account sospeso dall'amministrazione: "
                        "contattare l'assistenza"
                    ),
                )
            # login riuscito: entra anche nella cache Basic (cookie perso → Basic ok)
            _cache_put(
                _auth_cache,
                (identity, hashlib.sha256(password.encode("utf-8")).hexdigest()),
                time.time(),
            )
    if identity is None:
        time.sleep(0.3)  # piccolo freno ai tentativi (oltre al costo PBKDF2)
        logger.warning("Login fallito per l'utente '%s'", username)
        _audit(username.strip().lower(), "login_fallito",
               dettaglio="credenziali non valide", ip=ip)
        raise HTTPException(status_code=401, detail="credenziali non valide")
    # cliente demo/mock: la nuova sessione riparte dalle decisioni azzerate
    _reset_profilo_mock(identity, "login")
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
    # Account bootstrap/ops (APP_USERNAME condiviso) distinto dagli utenti
    # reali di clienti_utenti: azione di audit dedicata.
    _audit(identity, "login_bootstrap" if fingerprint == "admin" else "login", ip=ip)
    return resp


@app.post("/api/logout")
def api_logout(request: Request):
    """Esci dall'app: elimina la sessione e ogni cookie di impersonazione.

    Il cliente demo/mock viene resettato QUI oltre che al login, così il
    profilo riparte vergine anche se la sessione resta valida per giorni nel
    browser: ogni uscita chiude il cerchio (prossimo login = coda di
    revisione di nuovo piena).
    """
    _reset_profilo_mock(_request_user(request), "logout")
    _audit(_request_user(request), "logout", ip=_client_ip(request))
    # Con Redis attivo la sessione è revocata anche server-side; senza, il
    # token resta valido fino a scadenza/rotazione password (come prima).
    tok = request.cookies.get(_SESSION_COOKIE)
    if tok:
        p = _session_payload(tok)
        if p:
            redis_store.session_revoke(
                str(p.get("u", "")).strip().lower(), str(p.get("j", ""))
            )
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(_SESSION_COOKIE, path="/")
    resp.delete_cookie(_IMPERSONA_COOKIE, path="/")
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


@app.get("/api/admin/check")
def admin_check(request: Request):
    """Probe leggero per il menu admin: nessuna query al warehouse."""
    _require_admin(request)
    return {"admin": _request_user(request)}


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
        # Abbonamento "rappresentativo" per cliente: quello attivo se esiste,
        # altrimenti il più recente per scadenza (rn = 1).
        righe = run_query(
            f"SELECT cu.identita, cu.cliente_id, c.nome AS cliente_nome, "
            f"c.nome_persona, c.cognome, c.email_personale, c.telefono, "
            f"c.indirizzo, (cu.password_hash IS NOT NULL) AS accesso_esterno, "
            f"(cu.bloccato_at IS NOT NULL) AS bloccato, "
            f"CAST(cu.bloccato_at AS STRING) AS bloccato_il, cu.bloccato_da, "
            f"ab.abbonamento_id, ab.piano_id, ab.valido_dal, ab.valido_al, "
            f"ab.stato_abb, ab.abbonamento_attivo "
            f"FROM {CONFIG_SCHEMA}.clienti_utenti cu "
            f"LEFT JOIN {CONFIG_SCHEMA}.clienti c ON c.cliente_id = cu.cliente_id "
            f"LEFT JOIN ("
            f"  SELECT cliente_id, abbonamento_id, piano_id, "
            f"  CAST(valido_dal AS STRING) AS valido_dal, "
            f"  CAST(valido_al AS STRING) AS valido_al, "
            f"  stato AS stato_abb, "
            f"  (stato = 'attivo' AND current_date() BETWEEN valido_dal "
            f"  AND valido_al) AS abbonamento_attivo, "
            f"  ROW_NUMBER() OVER (PARTITION BY cliente_id "
            f"  ORDER BY (stato = 'attivo' AND current_date() BETWEEN "
            f"  valido_dal AND valido_al) DESC, valido_al DESC) AS rn "
            f"  FROM {CONFIG_SCHEMA}.abbonamenti"
            f") ab ON ab.cliente_id = cu.cliente_id AND ab.rn = 1 "
            f"ORDER BY cu.cliente_id, cu.identita"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura utenti", exc)
    try:
        clienti = run_query(
            f"SELECT c.cliente_id, c.nome, c.stato, "
            f"ab.abbonamento_id, ab.piano_id, ab.valido_dal, ab.valido_al, "
            f"ab.stato_abb, ab.abbonamento_attivo "
            f"FROM {CONFIG_SCHEMA}.clienti c "
            f"LEFT JOIN ("
            f"  SELECT cliente_id, abbonamento_id, piano_id, "
            f"  CAST(valido_dal AS STRING) AS valido_dal, "
            f"  CAST(valido_al AS STRING) AS valido_al, "
            f"  stato AS stato_abb, "
            f"  (stato = 'attivo' AND current_date() BETWEEN valido_dal "
            f"  AND valido_al) AS abbonamento_attivo, "
            f"  ROW_NUMBER() OVER (PARTITION BY cliente_id "
            f"  ORDER BY (stato = 'attivo' AND current_date() BETWEEN "
            f"  valido_dal AND valido_al) DESC, valido_al DESC) AS rn "
            f"  FROM {CONFIG_SCHEMA}.abbonamenti"
            f") ab ON ab.cliente_id = c.cliente_id AND ab.rn = 1 "
            f"ORDER BY c.cliente_id"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura clienti", exc)
    try:
        piani = run_query(
            f"SELECT piano_id, nome, attivo FROM {CONFIG_SCHEMA}.piani "
            f"ORDER BY piano_id"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura piani", exc)
    # Statement execution restituisce i BOOLEAN come stringhe JSON ("true"/"false").
    # Normalizziamoli per il frontend: una stringa non vuota "false" è truthy in JS
    # e causerebbe lo stato "Sospeso" anche per account attivi.
    for r in righe:
        r["accesso_esterno"] = r["accesso_esterno"] == "true"
        r["bloccato"] = r["bloccato"] == "true"
        r["abbonamento_attivo"] = r["abbonamento_attivo"] == "true"
    for c in clienti:
        c["abbonamento_attivo"] = c["abbonamento_attivo"] == "true"
    for p in piani:
        p["attivo"] = p["attivo"] == "true"
    return {
        "righe": righe,
        "n": len(righe),
        # elenco clienti (con abbonamento rappresentativo) + piani + admin
        "clienti": clienti,
        "piani": piani,
        "me": _request_user(request),
    }


@app.post("/api/admin/clienti")
def admin_crea_cliente(request: Request, payload: dict[str, Any]):
    """Crea un cliente con abbonamento Personale attivo e, se richiesto, un
    account iniziale. Il catalogo e la connessione Drive del cliente devono
    essere già predisposti: l'onboarding delle fonti rimane separato."""
    admin = _require_admin(request)
    nome = str(payload.get("nome") or "").strip()
    uc_catalog = str(payload.get("uc_catalog") or "").strip().lower()
    drive_connection = str(payload.get("drive_connection") or "").strip()
    identita = str(payload.get("identita") or "").strip().lower()
    password = payload.get("password")
    valid_al = str(payload.get("valido_al") or "").strip()
    piano_id = str(payload.get("piano_id") or "personal").strip()
    if not piano_id:
        raise HTTPException(status_code=400, detail="piano_id non valido")
    try:
        piani_ok = run_query(
            f"SELECT piano_id FROM {CONFIG_SCHEMA}.piani "
            f"WHERE piano_id = '{_esc_sql(piano_id)}' AND attivo = true"
        )
        if not piani_ok:
            raise HTTPException(status_code=404, detail=f"piano non trovato o non attivo: {piano_id}")
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Errore validazione piano", exc)
    # L'ID è di sistema: se assente, deriva dal nome e si disambigua con -2, -3…
    slug = re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", unicodedata.normalize(
        "NFKD", nome).encode("ascii", "ignore").decode("ascii").lower()
    )).strip("-")
    base_id = ("cliente-" + slug)[:60] if slug else "cliente"
    try:
        usati = {r["cliente_id"] for r in run_query(
            f"SELECT cliente_id FROM {CONFIG_SCHEMA}.clienti"
        )}
    except Exception as exc:
        raise _internal_error("Errore generazione ID cliente", exc)
    cliente_id = base_id
    for n in range(2, 101):
        if cliente_id not in usati:
            break
        cliente_id = f"{base_id}-{n}"
    else:
        raise HTTPException(status_code=409, detail="impossibile generare un ID cliente univoco")
    if not all(x.isalnum() or x in "-_" for x in cliente_id):

        raise HTTPException(
            status_code=400,
            detail="cliente_id non valido: usa lettere, cifre, - o _",
        )
    if not nome:
        raise HTTPException(status_code=400, detail="nome cliente mancante")
    if not uc_catalog or not all(x.isalnum() or x in "_-" for x in uc_catalog):
        raise HTTPException(
            status_code=400,
            detail="uc_catalog non valido: specifica il catalogo Unity Catalog",
        )
    if not valid_al:
        raise HTTPException(status_code=400, detail="valido_al mancante")
    try:
        al = datetime.strptime(valid_al, "%Y-%m-%d").date().isoformat()
    except ValueError:
        raise HTTPException(status_code=400, detail="valido_al deve essere YYYY-MM-DD")
    generata = False
    if password is None or str(password) == "":
        password = _genera_password()
        generata = True
    else:
        password = str(password)
        if len(password) < 8:
            raise HTTPException(
                status_code=400, detail="password troppo corta: minimo 8 caratteri"
            )
    try:
        esistenti = run_query(
            f"SELECT cliente_id, uc_catalog FROM {CONFIG_SCHEMA}.clienti "
            f"WHERE cliente_id = '{_esc_sql(cliente_id)}' OR uc_catalog = '{_esc_sql(uc_catalog)}'"
        )
        if esistenti:
            conflitto = esistenti[0]
            campo = "ID" if conflitto["cliente_id"] == cliente_id else "catalogo"
            raise HTTPException(
                status_code=409, detail=f"{campo} cliente già esistente"
            )
        if identita:
            if "@" not in identita or "." not in identita.split("@", 1)[1]:
                raise HTTPException(status_code=400, detail="identita non valida: serve un'email")
            usati = [
                r["identita"].strip().lower()
                for r in run_query(
                    f"SELECT identita FROM {CONFIG_SCHEMA}.clienti_utenti "
                    f"WHERE LOWER(identita) = '{_esc_sql(identita)}'"
                )
            ]
            if usati:
                raise HTTPException(status_code=409, detail=f"identita già esistente: {identita}")
        run_query(
            f"INSERT INTO {CONFIG_SCHEMA}.clienti "
            f"(cliente_id, nome, uc_catalog, stato, creato_at, aggiornato_at, "
            f"aggiornato_da, drive_connection) "
            f"VALUES ('{_esc_sql(cliente_id)}', '{_esc_sql(nome)}', "
            f"'{_esc_sql(uc_catalog)}', 'attivo', current_timestamp(), "
            f"current_timestamp(), '{_esc_sql(admin)}', "
            f"{('NULL' if not drive_connection else chr(39) + _esc_sql(drive_connection) + chr(39))})"
        )
        run_query(
            f"INSERT INTO {CONFIG_SCHEMA}.abbonamenti "
            f"(abbonamento_id, cliente_id, piano_id, valido_dal, valido_al, "
            f"stato, aggiornato_da, aggiornato_at, fonte_aggiornamento) "
            f"VALUES ('abb-{_esc_sql(cliente_id)}-{_esc_sql(piano_id)}', '{_esc_sql(cliente_id)}', "
            f"'{_esc_sql(piano_id)}', current_date(), DATE '{al}', 'attivo', '{_esc_sql(admin)}', "
            f"current_timestamp(), 'admin-app')"
        )
        if identita:
            run_query(
                f"INSERT INTO {CONFIG_SCHEMA}.clienti_utenti "
                f"(cliente_id, identita, creato_at, password_hash) "
                f"VALUES ('{_esc_sql(cliente_id)}', '{_esc_sql(identita)}', "
                f"current_timestamp(), '{_esc_sql(_hash_password(str(password)))}')"
            )
            _user_cache["ts"] = 0.0
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Errore creazione cliente", exc)
    _cliente_cache.pop(cliente_id, None)
    logger.info("Cliente '%s' creato dall'admin '%s'", cliente_id, admin)
    _audit(admin, "cliente_creato", cliente_id,
           dettaglio=f"catalog={uc_catalog} piano={piano_id}", ip=_client_ip(request))
    return {
        "ok": True,
        "cliente_id": cliente_id,
        "uc_catalog": uc_catalog,
        "drive_connection": drive_connection or None,
        "valido_al": al,
        "identita": identita or None,
        "generata": generata if identita else False,
        "password": str(password) if identita and generata else None,
    }


@app.post("/api/admin/utenti")
def admin_crea_utente(request: Request, payload: dict[str, Any]):
    """Crea un nuovo utente: identità (email) + cliente + password facoltativa
    (vuota = generata, mostrata UNA volta). Il nuovo utente vede solo i dati
    del cliente assegnato. Il cliente deve esistere ed essere attivo."""
    admin = _require_admin(request)
    identita = str(payload.get("identita") or "").strip().lower()
    cliente_id = str(payload.get("cliente_id") or "").strip()
    if not identita or "@" not in identita or "." not in identita.split("@", 1)[1]:
        raise HTTPException(status_code=400, detail="identita non valida: serve un'email")
    if not cliente_id:
        raise HTTPException(status_code=400, detail="cliente_id mancante")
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
        clienti = run_query(
            f"SELECT cliente_id, stato FROM {CONFIG_SCHEMA}.clienti "
            f"WHERE cliente_id = '{_esc_sql(cliente_id)}'"
        )
        if not clienti:
            raise HTTPException(status_code=404, detail=f"cliente non trovato: {cliente_id}")
        if str(clienti[0].get("stato") or "").lower() != "attivo":
            raise HTTPException(
                status_code=400, detail=f"cliente non attivo: {cliente_id}"
            )
        piano = _piano_attivo(cliente_id)
        if not piano:
            raise HTTPException(400, detail=f"nessun abbonamento attivo per il cliente {cliente_id}")
        max_utenti = piano.get("max_utenti")
        if max_utenti is not None:
            n_utenti = run_query(
                f"SELECT COUNT(*) AS n FROM {CONFIG_SCHEMA}.clienti_utenti "
                f"WHERE cliente_id = '{_esc_sql(cliente_id)}'"
            )[0]["n"]
            if n_utenti >= int(max_utenti):
                raise HTTPException(
                    status_code=403,
                    detail=f"il piano '{piano['piano_id']}' consente {max_utenti} utenti; il cliente ne ha già {n_utenti}",
                )
        esistenti = [
            r["identita"].strip().lower()
            for r in run_query(f"SELECT identita FROM {CONFIG_SCHEMA}.clienti_utenti")
        ]
        if identita in esistenti:
            raise HTTPException(
                status_code=409, detail=f"identita già esistente: {identita}"
            )
        h = _hash_password(password)
        run_query(
            f"INSERT INTO {CONFIG_SCHEMA}.clienti_utenti "
            f"(cliente_id, identita, creato_at, password_hash) "
            f"VALUES ('{_esc_sql(cliente_id)}', '{_esc_sql(identita)}', "
            f"current_timestamp(), '{_esc_sql(h)}')"
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Errore creazione utente", exc)
    _user_cache["ts"] = 0.0
    logger.info(
        "Utente '%s' (cliente '%s') creato dall'admin '%s'", identita, cliente_id, admin
    )
    _audit(admin, "utente_creato", cliente_id,
           dettaglio=f"utente={identita}", ip=_client_ip(request))
    return {
        "ok": True,
        "identita": identita,
        "cliente_id": cliente_id,
        "generata": generata,
        "password": password if generata else None,
    }


@app.post("/api/admin/utenti/delete")
def admin_elimina_utente(request: Request, payload: dict[str, Any]):
    """Elimina un utente da clienti_utenti: perde accesso esterno e mappatura
    al cliente (i dati del cliente restano intatti). L'admin non può
    eliminare il proprio account, altrimenti perderebbe l'accesso alle
    dashboard. Le sessioni attive di quell'utente restano valide al massimo
    fino alla rotazione della password o alla scadenza (fingerprint su hash
    che ora non esiste più)."""
    admin = _require_admin(request)
    identita = str(payload.get("identita") or "").strip().lower()
    if not identita:
        raise HTTPException(status_code=400, detail="identita mancante")
    if identita == admin:
        raise HTTPException(
            status_code=400, detail="non puoi eliminare il tuo account"
        )
    try:
        esistenti = [
            r["identita"].strip().lower()
            for r in run_query(f"SELECT identita FROM {CONFIG_SCHEMA}.clienti_utenti")
        ]
        if identita not in esistenti:
            raise HTTPException(
                status_code=404, detail=f"identita non trovata: {identita}"
            )
        run_query(
            f"DELETE FROM {CONFIG_SCHEMA}.clienti_utenti "
            f"WHERE LOWER(identita) = '{_esc_sql(identita)}'"
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Errore eliminazione utente", exc)
    _user_cache["ts"] = 0.0
    logger.info("Utente '%s' eliminato dall'admin '%s'", identita, admin)
    _audit(admin, "utente_eliminato", dettaglio=f"utente={identita}", ip=_client_ip(request))
    return {"ok": True, "identita": identita}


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
    _audit(admin, "password_reset", dettaglio=f"utente={identita}", ip=_client_ip(request))
    return {
        "ok": True,
        "identita": identita,
        "generata": generata,
        # la password in chiaro torna SOLO se generata (da mostrare una volta)
        "password": password if generata else None,
    }


@app.post("/api/admin/utenti/blocca")
def admin_utenti_blocca(request: Request, payload: dict[str, Any]):
    """Sospende (bloccato=true) o riattiva (false) l'accesso all'app di un
    utente: bloccato → login rifiutato, popup di blocco e 403 su tutte le
    API dati. La password NON è toccata: lo sblocco ripristina l'accesso
    senza ridistribuire le credenziali. L'admin non può bloccare se stesso.
    """
    admin = _require_admin(request)
    identita = str(payload.get("identita") or "").strip().lower()
    bloccato = bool(payload.get("bloccato"))
    if not identita:
        raise HTTPException(status_code=400, detail="identita mancante")
    if identita == admin and bloccato:
        raise HTTPException(status_code=400, detail="non puoi bloccare il tuo account")
    try:
        esistenti = run_query(
            f"SELECT identita FROM {CONFIG_SCHEMA}.clienti_utenti "
            f"WHERE LOWER(identita) = '{_esc_sql(identita)}'"
        )
        if not esistenti:
            raise HTTPException(
                status_code=404, detail=f"identita non trovata: {identita}"
            )
        if bloccato:
            run_query(
                f"UPDATE {CONFIG_SCHEMA}.clienti_utenti "
                f"SET bloccato_at = current_timestamp(), "
                f"bloccato_da = '{_esc_sql(admin)}' "
                f"WHERE LOWER(identita) = '{_esc_sql(identita)}'"
            )
        else:
            run_query(
                f"UPDATE {CONFIG_SCHEMA}.clienti_utenti "
                f"SET bloccato_at = NULL, bloccato_da = NULL "
                f"WHERE LOWER(identita) = '{_esc_sql(identita)}'"
            )
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Errore blocco/sblocco utente", exc)
    # refill immediato della cache identità (il login deve vedere il blocco)
    _user_cache["ts"] = 0.0
    logger.info(
        "Utente '%s' %s dall'admin '%s'",
        identita, "bloccato" if bloccato else "sbloccato", admin,
    )
    _audit(admin, "utente_bloccato" if bloccato else "utente_sbloccato",
           dettaglio=f"utente={identita}", ip=_client_ip(request))
    return {"ok": True, "identita": identita, "bloccato": bloccato}


# --- Gestione abbonamenti e clienti (rinnovo piani e accesso all'app) ---
def _abb_rappresentativo(cliente_id: str) -> dict[str, Any] | None:
    """Abbonamento rappresentativo del cliente (quello attivo, altrimenti il
    più recente per scadenza) oppure None se non ne ha nessuno."""
    righe = run_query(
        f"SELECT abbonamento_id, piano_id, valido_dal, valido_al, stato "
        f"FROM {CONFIG_SCHEMA}.abbonamenti "
        f"WHERE cliente_id = '{_esc_sql(cliente_id)}' "
        f"ORDER BY (stato = 'attivo' AND current_date() BETWEEN valido_dal "
        f"AND valido_al) DESC, valido_al DESC LIMIT 1"
    )
    return righe[0] if righe else None


@app.post("/api/admin/abbonamenti")
def admin_abbonamenti(request: Request, payload: dict[str, Any]):
    """Rinnova, sospende o riattiva l'abbonamento di un cliente.

    azione='rinnova' richiede valido_al (YYYY-MM-DD): estende la validità
    dell'abbonamento rappresentativo e lo riporta attivo (piano_id
    facoltativo: se assente resta quello attuale, alla creazione 'personal');
    se il cliente non ha abbonamenti ne crea uno da oggi. azione='sospendi'
    / 'riattiva' cambiano solo lo stato. Effetto immediato: la cache ctx
    del cliente è invalidata, gli utenti vedono il popup o rientrano al
    prossimo caricamento.
    """
    admin = _require_admin(request)
    cliente_id = str(payload.get("cliente_id") or "").strip()
    azione = str(payload.get("azione") or "").strip().lower()
    if not cliente_id:
        raise HTTPException(status_code=400, detail="cliente_id mancante")
    if azione not in ("rinnova", "sospendi", "riattiva"):
        raise HTTPException(status_code=400, detail=f"azione non valida: {azione!r}")
    valido_al = payload.get("valido_al")
    piano_id = payload.get("piano_id")
    try:
        clienti = run_query(
            f"SELECT cliente_id FROM {CONFIG_SCHEMA}.clienti "
            f"WHERE cliente_id = '{_esc_sql(cliente_id)}'"
        )
        if not clienti:
            raise HTTPException(
                status_code=404, detail=f"cliente non trovato: {cliente_id}"
            )
        if azione == "rinnova":
            try:
                al = datetime.strptime(
                    str(valido_al or "").strip(), "%Y-%m-%d"
                ).date().isoformat()
            except ValueError:
                raise HTTPException(
                    status_code=400, detail="valido_al deve essere YYYY-MM-DD"
                )
            abb = _abb_rappresentativo(cliente_id)
            piano_s = str(piano_id or "").strip() or (abb or {}).get("piano_id") or "personal"
            if str(piano_id or "").strip():
                piani_ok = run_query(
                    f"SELECT piano_id FROM {CONFIG_SCHEMA}.piani "
                    f"WHERE piano_id = '{_esc_sql(piano_s)}'"
                )
                if not piani_ok:
                    raise HTTPException(
                        status_code=404, detail=f"piano non trovato: {piano_s}"
                    )
            if abb:
                run_query(
                    f"UPDATE {CONFIG_SCHEMA}.abbonamenti "
                    f"SET valido_al = DATE '{al}', stato = 'attivo', "
                    f"piano_id = '{_esc_sql(piano_s)}', "
                    f"aggiornato_da = '{_esc_sql(admin)}', "
                    f"aggiornato_at = current_timestamp(), "
                    f"fonte_aggiornamento = 'admin-app' "
                    f"WHERE abbonamento_id = '{_esc_sql(abb['abbonamento_id'])}'"
                )
            else:
                nuovo_id = f"abb-{cliente_id}-{piano_s}"
                run_query(
                    f"INSERT INTO {CONFIG_SCHEMA}.abbonamenti "
                    f"(abbonamento_id, cliente_id, piano_id, valido_dal, valido_al, "
                    f"stato, aggiornato_da, aggiornato_at, fonte_aggiornamento) "
                    f"VALUES ('{_esc_sql(nuovo_id)}', '{_esc_sql(cliente_id)}', "
                    f"'{_esc_sql(piano_s)}', current_date(), DATE '{al}', 'attivo', "
                    f"'{_esc_sql(admin)}', current_timestamp(), 'admin-app')"
                )
        else:
            abb = _abb_rappresentativo(cliente_id)
            if not abb:
                raise HTTPException(
                    status_code=404,
                    detail=f"nessun abbonamento per il cliente {cliente_id}",
                )
            nuovo_stato = "sospeso" if azione == "sospendi" else "attivo"
            run_query(
                f"UPDATE {CONFIG_SCHEMA}.abbonamenti SET stato = '{nuovo_stato}', "
                f"aggiornato_da = '{_esc_sql(admin)}', "
                f"aggiornato_at = current_timestamp(), "
                f"fonte_aggiornamento = 'admin-app' "
                f"WHERE abbonamento_id = '{_esc_sql(abb['abbonamento_id'])}'"
            )
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Errore gestione abbonamento", exc)
    # effetto immediato: la ctx del cliente è cachata 5 minuti
    _cliente_cache.pop(cliente_id, None)
    logger.info(
        "Abbonamento cliente '%s': azione '%s' dall'admin '%s'",
        cliente_id, azione, admin,
    )
    _audit(admin, "abbonamento", cliente_id,
           dettaglio=f"azione={azione} valido_al={valido_al}", ip=_client_ip(request))
    return {"ok": True, "cliente_id": cliente_id, "azione": azione}


@app.post("/api/admin/clienti/stato")
def admin_clienti_stato(request: Request, payload: dict[str, Any]):
    """Sospende o riattiva un INTERO cliente (tutti i suoi utenti): blocca
    l'accesso all'app per motivi amministrativi/contrattuali senza toccare i
    singoli account né l'abbonamento."""
    admin = _require_admin(request)
    cliente_id = str(payload.get("cliente_id") or "").strip()
    stato = str(payload.get("stato") or "").strip().lower()
    if not cliente_id:
        raise HTTPException(status_code=400, detail="cliente_id mancante")
    if stato not in ("attivo", "sospeso"):
        raise HTTPException(status_code=400, detail=f"stato non valido: {stato!r}")
    try:
        righe = run_query(
            f"SELECT cliente_id FROM {CONFIG_SCHEMA}.clienti "
            f"WHERE cliente_id = '{_esc_sql(cliente_id)}'"
        )
        if not righe:
            raise HTTPException(
                status_code=404, detail=f"cliente non trovato: {cliente_id}"
            )
        run_query(
            f"UPDATE {CONFIG_SCHEMA}.clienti SET stato = '{stato}', "
            f"aggiornato_at = current_timestamp(), aggiornato_da = '{_esc_sql(admin)}' "
            f"WHERE cliente_id = '{_esc_sql(cliente_id)}'"
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Errore aggiornamento stato cliente", exc)
    _cliente_cache.pop(cliente_id, None)
    logger.info(
        "Cliente '%s' → stato '%s' dall'admin '%s'", cliente_id, stato, admin
    )
    _audit(admin, "cliente_stato", cliente_id,
           dettaglio=f"stato={stato}", ip=_client_ip(request))
    return {"ok": True, "cliente_id": cliente_id, "stato": stato}


# --- Impersonazione admin (accesso assistito, "login as user") ---
# Pattern standard per il supporto: l'admin NON vede mai la password degli
# utenti (hash irreversibile per costruzione) ma può aprire una sessione
# "come utente". Cookie DEDICATO: la sessione admin resta valida e l'accesso
# assistito si termina senza riloggarsi. Ogni inizio/fine è loggato; una
# rotazione della password dell'utente invalida anche l'impersonazione.
_IMPERSONA_COOKIE = "app_impersona"


def _impersona_token(target: str, admin: str, fingerprint: str) -> str:
    payload = json.dumps(
        {"u": target, "a": admin, "h": fingerprint, "t": int(time.time())},
        separators=(",", ":"),
    )
    body = base64.urlsafe_b64encode(payload.encode("utf-8")).decode("ascii")
    sig = hmac.new(
        _SESSION_SECRET.encode("utf-8"), body.encode("ascii"), hashlib.sha256
    ).hexdigest()
    return f"{body}.{sig}"


@app.post("/api/admin/impersona")
def admin_impersona(request: Request, payload: dict[str, Any]):
    """Apre una sessione "come utente" (supporto). Non rivela mai la
    password: emette un cookie di impersonazione firmato, legato all'hash
    dell'utente, valido 4 ore."""
    admin = _require_admin(request)
    identita = str(payload.get("identita") or "").strip().lower()
    if not identita:
        raise HTTPException(status_code=400, detail="identita mancante")
    try:
        righe = run_query(
            f"SELECT identita, password_hash FROM {CONFIG_SCHEMA}.clienti_utenti"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura utenti", exc)
    stored = next(
        (r["password_hash"] for r in righe if r["identita"].strip().lower() == identita),
        None,
    )
    if stored is None:
        raise HTTPException(status_code=404, detail=f"identita non trovata: {identita}")
    if not stored:
        raise HTTPException(
            status_code=400,
            detail="utente senza accesso esterno: prima impostare una password",
        )
    token = _impersona_token(identita, admin, _hash_fingerprint(stored))
    resp = JSONResponse({"ok": True, "utente": identita})
    resp.set_cookie(
        _IMPERSONA_COOKIE,
        token,
        max_age=4 * 3600,
        httponly=True,
        samesite="lax",
        secure=_is_secure_request(request),
        path="/",
    )
    logger.warning("IMPERSONAZIONE avviata: admin '%s' → utente '%s'", admin, identita)
    _audit(admin, "impersona_start", dettaglio=f"utente={identita}", ip=_client_ip(request))
    return resp


@app.post("/api/admin/impersona/stop")
def admin_impersona_stop(request: Request):
    """Termina l'impersonazione: rimuove SOLO il cookie dedicato, l'admin
    torna alla propria sessione senza riloggarsi."""
    user = _request_user(request)
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(_IMPERSONA_COOKIE, path="/")
    logger.warning("IMPERSONAZIONE terminata (era attiva come '%s')", user)
    _audit(user, "impersona_stop", ip=_client_ip(request))
    return resp


@app.get("/api/session")
def session_info(request: Request):
    """Identità della sessione corrente + stato di impersonazione (banner UI)."""
    user = _request_user(request)
    tok = request.cookies.get(_IMPERSONA_COOKIE)
    payload = _session_payload(tok) if tok else None
    impersonato = None
    if payload is not None and user is not None:
        impersonato = {
            "utente": user,
            "admin": (str(payload.get("a", "")).strip() or None),
        }
    return {"utente": user, "impersonato": impersonato}


# --- Profilo personale (self-service per l'utente autenticato) ---
@app.get("/api/profilo")
def profilo(request: Request):
    """Dati del proprio account: identità, cliente, abbonamento e stato
    dell'accesso esterno. Non richiede abbonamento attivo (visualizzazione)."""
    user = _request_user(request)
    if not user or user == "anonimo":
        raise HTTPException(status_code=403, detail="utenza non associata a un cliente")
    try:
        righe = run_query(
            f"SELECT cu.identita, cu.cliente_id, c.nome AS cliente_nome, "
            f"c.stato AS cliente_stato, "
            f"c.nome_persona, c.cognome, c.email_personale, "
            f"c.telefono, c.indirizzo, "
            f"(cu.password_hash IS NOT NULL) AS accesso_esterno, "
            f"a.piano_id, CAST(a.valido_dal AS STRING) AS valido_dal, "
            f"CAST(a.valido_al AS STRING) AS valido_al, a.stato AS stato_abb "
            f"FROM {CONFIG_SCHEMA}.clienti_utenti cu "
            f"LEFT JOIN {CONFIG_SCHEMA}.clienti c ON c.cliente_id = cu.cliente_id "
            f"LEFT JOIN {CONFIG_SCHEMA}.abbonamenti a "
            f"  ON a.cliente_id = cu.cliente_id AND a.stato = 'attivo' "
            f"  AND current_date() BETWEEN a.valido_dal AND a.valido_al "
            f"WHERE LOWER(cu.identita) = '{_esc_sql(user)}'"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura profilo", exc)
    if not righe:
        raise HTTPException(status_code=404, detail="utenza non trovata")
    r = righe[0]
    return {
        "utente": user,
        "cliente_id": r.get("cliente_id"),
        "cliente_nome": r.get("cliente_nome"),
        "cliente_stato": r.get("cliente_stato"),
        "nome_persona": r.get("nome_persona"),
        "cognome": r.get("cognome"),
        "email_personale": r.get("email_personale"),
        "telefono": r.get("telefono"),
        "indirizzo": r.get("indirizzo"),
        "accesso_esterno": bool(r.get("accesso_esterno")),
        "piano_id": r.get("piano_id"),
        "valido_dal": r.get("valido_dal"),
        "valido_al": r.get("valido_al"),
        "stato_abb": r.get("stato_abb"),
        "user_auth": APP_USER_AUTH,
    }


@app.post("/api/profilo/password")
def profilo_password(request: Request, payload: dict[str, Any]):
    """Cambia la PROPRIA password di accesso esterno. Se una password esiste
    già, quella attuale è obbligatoria (verifica PBKDF2); se non esiste è il
    primo imposito (es. da piattaforma, per abilitare l'accesso esterno).
    Al cambio: cache identità forzata, sessioni/impersonazioni dell'utente
    invalidate; la sessione corrente viene riemessa col nuovo fingerprint."""
    user = _request_user(request)
    if not user or user == "anonimo":
        raise HTTPException(status_code=403, detail="utenza non associata a un cliente")
    # Rate limit: 5 cambi password all'ora per utente (brute force della
    # password attuale tramite questo endpoint).
    attesa = _rate_limit(f"pwd:{user}", 5, 3600)
    if attesa:
        raise HTTPException(
            status_code=429,
            detail=f"troppi tentativi: riprovare tra {attesa} secondi",
        )
    attuale = str(payload.get("password_attuale") or "")
    nuova = str(payload.get("password_nuova") or "")
    if len(nuova) < 8:
        raise HTTPException(
            status_code=400, detail="nuova password troppo corta: minimo 8 caratteri"
        )
    if len(nuova) > 128:
        raise HTTPException(status_code=400, detail="nuova password troppo lunga")
    try:
        righe = run_query(
            f"SELECT identita, password_hash, bloccato_at "
            f"FROM {CONFIG_SCHEMA}.clienti_utenti "
            f"WHERE LOWER(identita) = '{_esc_sql(user)}'"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura profilo", exc)
    if not righe:
        raise HTTPException(status_code=404, detail="utenza non trovata")
    if righe[0].get("bloccato_at"):
        raise HTTPException(
            status_code=403, detail="account sospeso dall'amministrazione"
        )
    stored = righe[0].get("password_hash")
    if stored and not _verify_password(attuale, stored):
        time.sleep(0.3)  # freno ai tentativi (oltre al costo PBKDF2)
        logger.warning("Cambio password profilo fallito (attuale errata): '%s'", user)
        raise HTTPException(status_code=401, detail="password attuale non corretta")
    h = _hash_password(nuova)
    try:
        run_query(
            f"UPDATE {CONFIG_SCHEMA}.clienti_utenti "
            f"SET password_hash = '{_esc_sql(h)}' "
            f"WHERE LOWER(identita) = '{_esc_sql(user)}'"
        )
    except Exception as exc:
        raise _internal_error("Errore aggiornamento password", exc)
    # cache identità forzata al refill; le sessioni/impersonazioni legate al
    # vecchio hash muoiono da sole (fingerprint cambiato)
    _user_cache["ts"] = 0.0
    logger.info("Password profilo aggiornata: utente '%s'", user)
    _audit(user, "password_cambiata", ip=_client_ip(request))
    resp = JSONResponse({"ok": True, "utente": user})
    # in modalità login: riemette la sessione corrente col nuovo fingerprint,
    # così l'utente resta connesso (le ALTRRE sessioni cadono)
    if APP_USER_AUTH:
        resp.set_cookie(
            _SESSION_COOKIE,
            _session_token(user, _hash_fingerprint(h)),
            max_age=_SESSION_TTL,
            httponly=True,
            samesite="lax",
            secure=_is_secure_request(request),
            path="/",
        )
    return resp


@app.post("/api/profilo/contatti")
def profilo_contatti(request: Request, payload: dict[str, Any]):
    """Aggiorna i dati personali del PROPRIO cliente: nome, cognome, email
    personale, telefono, indirizzo di residenza. Campo vuoto = cancella il
    valore (NULL). Ogni modifica è tracciata su clienti (aggiornato_at/da)."""
    user = _request_user(request)
    if not user or user == "anonimo":
        raise HTTPException(status_code=403, detail="utenza non associata a un cliente")
    campi = ("nome_persona", "cognome", "email_personale", "telefono", "indirizzo")
    valori: dict[str, str] = {}
    for campo in campi:
        v = str(payload.get(campo) or "").strip()
        if len(v) > 160:
            raise HTTPException(
                status_code=400, detail=f"{campo}: valore troppo lungo (max 160)"
            )
        valori[campo] = v
    try:
        righe = run_query(
            f"SELECT cliente_id, bloccato_at FROM {CONFIG_SCHEMA}.clienti_utenti "
            f"WHERE LOWER(identita) = '{_esc_sql(user)}'"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura profilo", exc)
    if not righe:
        raise HTTPException(status_code=404, detail="utenza non trovata")
    if righe[0].get("bloccato_at"):
        raise HTTPException(
            status_code=403, detail="account sospeso dall'amministrazione"
        )
    cliente_id = righe[0]["cliente_id"]
    sets = ", ".join(
        f"{c} = NULLIF('{_esc_sql(v)}', '')" for c, v in valori.items()
    )
    try:
        run_query(
            f"UPDATE {CONFIG_SCHEMA}.clienti "
            f"SET {sets}, aggiornato_at = current_timestamp(), "
            f"aggiornato_da = '{_esc_sql(user)}' "
            f"WHERE cliente_id = '{_esc_sql(cliente_id)}'"
        )
    except Exception as exc:
        raise _internal_error("Errore aggiornamento dati personali", exc)
    logger.info(
        "Dati personali aggiornati: utente '%s' cliente '%s'", user, cliente_id
    )
    _audit(user, "contatti_aggiornati", cliente_id, ip=_client_ip(request))
    return {"ok": True, "cliente_id": cliente_id, **valori}


# --- Stato abbonamento (popup di blocco se scaduto) ---
@app.get("/api/abbonamento")
def abbonamento_stato(request: Request):
    """Stato dell'abbonamento del cliente dell'utente: usato dalla UI per
    bloccare l'app con un popup quando è scaduto/non attivo. Consultabile
    anche SENZA abbonamento attivo (altrimenti non si vedrebbe lo stato)."""
    user = _request_user(request)
    if not user or user == "anonimo":
        raise HTTPException(status_code=403, detail="utenza non associata a un cliente")
    try:
        righe = run_query(
            f"SELECT a.piano_id, CAST(a.valido_dal AS STRING) AS valido_dal, "
            f"CAST(a.valido_al AS STRING) AS valido_al, a.stato, "
            f"(a.stato = 'attivo' AND current_date() BETWEEN a.valido_dal "
            f"AND a.valido_al) AS attivo, "
            f"(current_date() > a.valido_al) AS scaduto, cu.bloccato_at "
            f"FROM {CONFIG_SCHEMA}.clienti_utenti cu "
            f"JOIN {CONFIG_SCHEMA}.clienti c ON c.cliente_id = cu.cliente_id "
            f"JOIN {CONFIG_SCHEMA}.abbonamenti a ON a.cliente_id = cu.cliente_id "
            f"WHERE LOWER(cu.identita) = '{_esc_sql(user)}' "
            f"ORDER BY attivo DESC, valido_al DESC"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura abbonamento", exc)
    if not righe:
        return {
            "attivo": False,
            "scaduto": False,
            "motivo": "nessun_abbonamento",
            "piano_id": None,
            "valido_dal": None,
            "valido_al": None,
            "stato": None,
            "user_auth": APP_USER_AUTH,
        }
    a = righe[0]
    if a.get("bloccato_at"):
        return {
            "attivo": False,
            "scaduto": False,
            "motivo": "account_bloccato",
            "piano_id": a.get("piano_id"),
            "valido_dal": a.get("valido_dal"),
            "valido_al": a.get("valido_al"),
            "stato": a.get("stato"),
            "user_auth": APP_USER_AUTH,
        }
    attivo = bool(a.get("attivo"))
    scaduto = bool(a.get("scaduto"))
    if attivo:
        motivo = None
    elif scaduto:
        motivo = "scaduto"
    elif str(a.get("stato") or "").lower() != "attivo":
        motivo = "sospeso"
    else:
        motivo = "non_iniziato"
    return {
        "attivo": attivo,
        "scaduto": scaduto,
        "motivo": motivo,
        "piano_id": a.get("piano_id"),
        "valido_dal": a.get("valido_dal"),
        "valido_al": a.get("valido_al"),
        "stato": a.get("stato"),
        "user_auth": APP_USER_AUTH,
    }


# --- Health / readiness (orchestrazione Docker/K8s/load balancer) ---
# /healthz = LIVENESS: il processo risponde. Nessuna dipendenza esterna: un
#   container non deve essere riavviato perché il warehouse o Redis sono giù.
# /readyz = READINESS: il processo può servire traffico reale. Verifica il
#   datasource (SELECT 1) con esito in cache 30s (un probe ogni 5-10s non deve
#   aggiungere query al warehouse); 503 finché il datasource non risponde,
#   così il load balancer lo toglie dalla rotazione SENZA uccidere il processo.
# Entrambi esenti dall'autenticazione (vedi optional_basic_auth).
_readiness_ttl = 30.0
_readiness: dict[str, Any] = {"ts": 0.0, "ok": False, "detail": "non ancora verificato"}


@app.get("/healthz")
def healthz() -> dict[str, str]:
    """Liveness probe: sempre 200 se il processo risponde."""
    return {"status": "ok"}


@app.get("/readyz")
def readyz():
    """Readiness probe: 200 se il datasource risponde, 503 altrimenti."""
    now = time.time()
    if now - _readiness["ts"] > _readiness_ttl:
        try:
            run_query("SELECT 1 AS ok")
            _readiness.update(ts=now, ok=True, detail="datasource ok")
        except Exception as exc:
            logger.warning("readyz: datasource non pronto: %s", exc)
            _readiness.update(ts=now, ok=False, detail="datasource non disponibile")
    if not _readiness["ok"]:
        return JSONResponse(
            {"status": "not_ready", "detail": _readiness["detail"]}, status_code=503
        )
    return {"status": "ready", "detail": _readiness["detail"]}


# --- Routers estratti da main.py (split per dominio, un router per volta) ---
# Registrati PRIMA del mount statico e del catch-all SPA: i path /api/export/*
# e /api/confronto devono avere priorità sulle rotte di frontend.
try:
    from .routers.export import router as _export_router  # pacchetto backend.*
    from .routers import confronto as _confronto_mod
    from .routers import previsioni as _previsioni_mod
    from .routers import budget as _budget_consumo_mod
    from .routers import obiettivi as _obiettivi_mod
except ImportError:
    from routers.export import router as _export_router  # import come modulo top-level
    from routers import confronto as _confronto_mod
    from routers import previsioni as _previsioni_mod
    from routers import budget as _budget_consumo_mod
    from routers import obiettivi as _obiettivi_mod

# I router delle analisi finanziarie (confronto, previsioni, budget
# consuntivo, obiettivi) riusano ctx/filtri/cache/quota che vivono in
# main.py: glieli inietta bind() invece di importare main (niente ciclo
# d'import). Quando lo split sposterà queste dipendenze in services/, i
# bind spariranno.
_confronto_mod.bind(
    ctx_cliente=_ctx_cliente,
    confermato_sql=_confermato_sql,
    storico_filtro=_storico_filtro,
    api_cache_get=_api_cache_get,
    api_cache_put=_api_cache_put,
    bollette_cache=_bollette_cache,
    request_user=_request_user,
    refresh_retry_after=_refresh_retry_after,
    register_refresh=_register_refresh,
    manual_refresh_limit=MANUAL_REFRESH_LIMIT,
)
_previsioni_mod.bind(
    ctx_cliente=_ctx_cliente,
    confermato_sql=_confermato_sql,
    storico_filtro=_storico_filtro,
    documenti_sql=_documenti_sql,
    pagamenti_table=_PAGAMENTI_TABLE,
    esc_sql=_esc_sql,
    api_cache_get=_api_cache_get,
    api_cache_put=_api_cache_put,
    bollette_cache=_bollette_cache,
    request_user=_request_user,
    refresh_retry_after=_refresh_retry_after,
    register_refresh=_register_refresh,
    manual_refresh_limit=MANUAL_REFRESH_LIMIT,
)
_budget_consumo_mod.bind(
    ctx_cliente=_ctx_cliente,
    confermato_sql=_confermato_sql,
    storico_filtro=_storico_filtro,
    budget_table=_BUDGET_TABLE,
    budget_annuali=_BUDGET_ANNUALI,
    esc_sql=_esc_sql,
    api_cache_get=_api_cache_get,
    api_cache_put=_api_cache_put,
    bollette_cache=_bollette_cache,
)
_obiettivi_mod.bind(
    ctx_cliente=_ctx_cliente,
    confermato_sql=_confermato_sql,
    storico_filtro=_storico_filtro,
    esc_sql=_esc_sql,
    audit=_audit,
    client_ip=_client_ip,
    request_user=_request_user,
    api_cache_get=_api_cache_get,
    api_cache_put=_api_cache_put,
    bollette_cache=_bollette_cache,
    staging_schema=STAGING_SCHEMA,
)


def _invalidate_analisi(cliente_id: str) -> None:
    """Invalida le cache derivate dall'overview (router analisi finanziarie):
    confronto, previsioni, budget consuntivo e obiettivi. Chiamata dove si
    invalida l'overview: run ETL con nuovi dati e revisioni confermate o
    rigettate (i pagamenti toccano solo le previsioni, vedi i loro siti)."""
    _confronto_mod.invalidate(cliente_id)
    _previsioni_mod.invalidate(cliente_id)
    _budget_consumo_mod.invalidate(cliente_id)
    _obiettivi_mod.invalidate(cliente_id)


app.include_router(_export_router)
app.include_router(_confronto_mod.router)
app.include_router(_previsioni_mod.router)
app.include_router(_budget_consumo_mod.router)
app.include_router(_obiettivi_mod.router)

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