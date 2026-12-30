"""Obiettivi di risparmio del cliente: CRUD + versamenti (Risparmiato manuale).

Due tabelle nello schema staging del catalog del cliente ({uc_catalog}.staging:
separazione fisica per cliente, come i documenti raw/cur), create pigramente
con CREATE TABLE IF NOT EXISTS al
primo uso (pattern audit_log, ma CORE: un fallimento è un 500, non una
disattivazione silente): obiettivi_risparmio (id, cliente_id, nome,
importo_target_eur, data_inizio, data_target, note, creato_da, creato_at)
e obiettivi_versamenti (id, obiettivo_id, cliente_id, data, importo_eur,
note, tipo, creato_da, creato_at).

Il Risparmiato è SEMPRE manuale: nessun calcolo automatico, lo decide
l'utente. Due modi di inserirlo, che convivono: i VERSAMENTI (transazioni
con data e importo, sommate progressivamente) e l'impostazione diretta del
TOTALE (campo risparmiato_eur della PUT), che scrive una voce di rettifica
sul registro per portare il totale al valore voluto. pct e stato derivano
dal totale così ottenuto.

Rotte: GET /api/obiettivi (elenco + versamenti + totale), POST /api/obiettivi
(crea, id app-side uuid, no duplicati di nome per cliente, importo
iniziale opzionale), PUT /api/obiettivi (modifica, risparmiato_eur =
totale voluto), POST /api/obiettivi/versamenti (nuovo versamento),
DELETE /api/obiettivi/versamenti?id=, DELETE /api/obiettivi?id=. Audit su
ogni mutazione, come budget e revisioni.
Le dipendenze condivise arrivano via bind() da main.py (pattern confronto).
"""
import logging
import os
import uuid
from datetime import date, datetime, timezone
from typing import Any, Callable

from fastapi import APIRouter, HTTPException, Request

try:
    from ..datasource import run_query  # pacchetto backend.*
    from ..services.common import _internal_error
except ImportError:
    from datasource import run_query  # import come modulo top-level
    from services.common import _internal_error

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/obiettivi", tags=["obiettivi"])

# --- Dipendenze condivise, iniettate da main.py via bind() ---
_ctx_cliente: Callable | None = None          # (request) -> ctx (fail-closed)
_confermato_sql: Callable | None = None       # (ctx, condizione) -> gate revisioni
_storico_filtro: Callable | None = None       # (ctx, colonna) -> finestra storico
_esc_sql: Callable | None = None              # (s) -> escape literal SQL
_audit: Callable | None = None                # (utente, azione, cliente, dettaglio, ip)
_client_ip: Callable | None = None            # (request) -> ip per l'audit
_request_user: Callable | None = None         # (request) -> utente
_api_cache_get: Callable | None = None        # (chiave) -> payload | None (TTL 60s)
_api_cache_put: Callable | None = None        # (chiave, payload) -> None
_bollette_cache: dict | None = None           # dict condivisa con main

# Tabelle obiettivi del cliente, nello schema staging del SUO catalog
# ({uc_catalog}.staging.*: separazione fisica per cliente, come raw/cur).
# Stato della creazione lazy: una volta per processo e per cliente.
_ensured_clienti: set[str] = set()


def _tabelle(ctx: dict[str, Any]) -> tuple[str, str]:
    """FQN delle due tabelle obiettivi nel catalog del cliente."""
    schema = f"{ctx['catalog']}.staging"
    return f"{schema}.obiettivi_risparmio", f"{schema}.obiettivi_versamenti"

# Limiti di input (coerenti con budget: 1..10M, testo breve, cap per cliente)
_MAX_OBIETTIVI = 20
_MAX_NOME = 80
_MAX_NOTE = 280
_MIN_TARGET = 1.0
_MAX_TARGET = 10_000_000.0


def bind(
    ctx_cliente: Callable,
    confermato_sql: Callable,
    storico_filtro: Callable,
    esc_sql: Callable,
    audit: Callable,
    client_ip: Callable,
    request_user: Callable,
    api_cache_get: Callable,
    api_cache_put: Callable,
    bollette_cache: dict,
) -> None:
    """Inietta le dipendenze di main.py. Idempotente: le rotte restituiscono
    RuntimeError finché main.py non ha chiamato bind()."""
    global _ctx_cliente, _confermato_sql, _storico_filtro, _esc_sql, _audit
    global _client_ip, _request_user, _api_cache_get, _api_cache_put
    global _bollette_cache
    _ctx_cliente = ctx_cliente
    _confermato_sql = confermato_sql
    _storico_filtro = storico_filtro
    _esc_sql = esc_sql
    _audit = audit
    _client_ip = client_ip
    _request_user = request_user
    _api_cache_get = api_cache_get
    _api_cache_put = api_cache_put
    _bollette_cache = bollette_cache


def invalidate(cliente_id: str) -> None:
    """Rimuove le cache obiettivi del cliente (chiavi a prefisso)."""
    if _bollette_cache is None:
        return
    prefisso = f"{cliente_id}:obiettivi"
    for k in [k for k in _bollette_cache if k.startswith(prefisso)]:
        _bollette_cache.pop(k, None)


# Clienti demo (APP_MOCK_CLIENTI): tabelle obiettivi solo nella sessione
# DuckDB in-memory (redirect di datasource.run_query), mai nel centrale.
_MOCK_CLIENTI = {
    x.strip()
    for x in os.environ.get("APP_MOCK_CLIENTI", "demo").split(",")
    if x.strip()
}


def _ensure_table(ctx: dict[str, Any]) -> None:
    """CREATE SCHEMA/TABLE IF NOT EXISTS nel catalog del cliente, una volta
    per processo e cliente (CORE: errore = 500).

    Le tabelle stanno in {uc_catalog}.staging (separazione fisica per
    cliente, come raw/cur); la migrazione dalle tabelle centrali legacy
    workspace.staging avviene in main._ensure_app_tables, eseguita da
    _ctx_cliente prima di ogni rotta. La colonna abbandonata
    risparmiato_manuale_eur (override manuale sostituito dal registro dei
    versamenti) è eliminata qui: se non esiste l'errore è ignorato, altri
    errori sono solo loggati (una colonna in più non blocca mai le rotte).
    """
    if ctx["cliente_id"] in _ensured_clienti:
        return
    if ctx["cliente_id"] in _MOCK_CLIENTI:
        # Cliente demo: la sessione DuckDB ha già le tabelle obiettivi
        # seminate da services.demo_session; niente da creare sul centrale.
        _ensured_clienti.add(ctx["cliente_id"])
        return
    if os.environ.get("DATA_BACKEND", "databricks").strip().lower() == "local":
        # Backend locale: DuckDB read-only sulle viste parquet, le tabelle
        # app esistono solo su Databricks.
        _ensured_clienti.add(ctx["cliente_id"])
        return
    obb, ver = _tabelle(ctx)
    try:
        run_query(f"CREATE SCHEMA IF NOT EXISTS {ctx['catalog']}.staging")
        run_query(
            f"CREATE TABLE IF NOT EXISTS {obb} ("
            f"id STRING, cliente_id STRING, nome STRING, "
            f"importo_target_eur DOUBLE, data_inizio DATE, data_target DATE, "
            f"note STRING, creato_da STRING, creato_at TIMESTAMP)"
        )
        run_query(
            f"CREATE TABLE IF NOT EXISTS {ver} ("
            f"id STRING, obiettivo_id STRING, cliente_id STRING, data DATE, "
            f"importo_eur DOUBLE, note STRING, tipo STRING, "
            f"creato_da STRING, creato_at TIMESTAMP)"
        )
    except Exception as exc:
        raise _internal_error("Errore creazione tabelle obiettivi", exc)
    # Colonna non più letta né scritta dall'app: eliminata se esiste.
    try:
        run_query(f"ALTER TABLE {obb} DROP COLUMN risparmiato_manuale_eur")
    except Exception as exc:
        msg = str(exc).lower()
        if not any(s in msg for s in ("not exist", "not found", "does not", "no such")):
            logger.warning(
                "Colonna risparmiato_manuale_eur non rimossa da %s: %s", obb, exc
            )
    _ensured_clienti.add(ctx["cliente_id"])


# (Il Risparmiato non si calcola più dai movimenti: è sempre manuale,
#  dato dalla somma dei versamenti registrati in obiettivi_versamenti.)


def _parse_data(v: Any, campo: str) -> date:
    """Stringa ISO (o date) -> date, con errore 400 leggibile."""
    try:
        if isinstance(v, date):
            return v
        return date.fromisoformat(str(v)[:10])
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail=f"{campo} deve essere una data YYYY-MM-DD")


@router.get("")
def get_obiettivi(request: Request):
    """Obiettivi di risparmio del cliente con i versamenti e il totale.

    Il Risparmiato è sempre manuale: somma dei versamenti inseriti
    dall'utente (tabella obiettivi_versamenti, tipo 'iniziale',
    'versamento' o 'rettifica'), nessun calcolo dai movimenti. pct =
    risparmiato / importo_target; stato = 'raggiunto' se il totale copre il
    target (o la data_target è passata senza coprirlo: 'scaduto').
    Cache 60 secondi, invalidata da ogni mutazione di obiettivi e versamenti.
    """
    if _ctx_cliente is None:
        raise RuntimeError("router obiettivi non inizializzato: bind() non chiamato da main.py")
    ctx = _ctx_cliente(request)
    chiave = f"{ctx['cliente_id']}:obiettivi"
    cached = _api_cache_get(chiave)
    if cached is not None:
        return cached
    _ensure_table(ctx)
    obb, ver = _tabelle(ctx)
    cliente = _esc_sql(ctx["cliente_id"])
    try:
        righe = run_query(
            f"SELECT id, nome, importo_target_eur, "
            f"CAST(data_inizio AS STRING) AS data_inizio, "
            f"CAST(data_target AS STRING) AS data_target, "
            f"note, creato_da, CAST(creato_at AS STRING) AS creato_at\n"
            f"FROM {obb} WHERE cliente_id = '{cliente}'\n"
            f"ORDER BY creato_at"
        )
        versamenti: dict[str, list[dict[str, Any]]] = {}
        for v in run_query(
            f"SELECT id, obiettivo_id, CAST(data AS STRING) AS data, "
            f"importo_eur, note, tipo, CAST(creato_at AS STRING) AS creato_at\n"
            f"FROM {ver} WHERE cliente_id = '{cliente}'\n"
            f"ORDER BY data, creato_at"
        ):
            versamenti.setdefault(str(v.get("obiettivo_id") or ""), []).append({
                "id": v.get("id"),
                "data": str(v.get("data") or "")[:10],
                "importo_eur": round(float(v.get("importo_eur") or 0), 2),
                "note": v.get("note"),
                "tipo": v.get("tipo"),
            })
    except Exception as exc:
        raise _internal_error("Errore lettura obiettivi di risparmio", exc)
    oggi = date.today()
    out: list[dict[str, Any]] = []
    for r in righe:
        target = float(r.get("importo_target_eur") or 0)
        vs = versamenti.get(str(r.get("id") or ""), [])
        # Risparmiato sempre manuale: somma dei versamenti (iniziali,
        # versamenti e rettifiche) inseriti dall'utente.
        risparmiato = round(sum(v["importo_eur"] for v in vs), 2)
        try:
            dt = _parse_data(r.get("data_target"), "data_target")
            scaduto = dt < oggi and risparmiato < target
        except HTTPException:
            scaduto = False
        out.append({
            "id": r.get("id"),
            "nome": r.get("nome"),
            "importo_target_eur": round(target, 2),
            "data_inizio": str(r.get("data_inizio") or "")[:10],
            "data_target": str(r.get("data_target") or "")[:10],
            "note": r.get("note"),
            "creato_da": r.get("creato_da"),
            "creato_at": str(r.get("creato_at") or "")[:19],
            "risparmiato_eur": risparmiato,
            "n_versamenti": len(vs),
            "ultimo_versamento": vs[-1]["data"] if vs else None,
            "versamenti": vs,
            "pct": round(100 * risparmiato / target, 1) if target > 0 else None,
            "stato": "raggiunto" if (target > 0 and risparmiato >= target) else ("scaduto" if scaduto else "in_corso"),
        })
    payload = {
        "righe": out,
        "n": len(out),
        "aggiornato_a": oggi.isoformat(),
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    _api_cache_put(chiave, payload)
    return payload


@router.post("")
def crea_obiettivo(request: Request, payload: dict[str, Any]):
    """Crea un obiettivo: {nome, importo_target_eur, data_target,
    data_inizio?, note?, risparmiato_iniziale_eur?}.

    risparmiato_iniziale_eur (opzionale, > 0) è il primo versamento
    (tipo 'iniziale', alla data_inizio). data_inizio default = oggi. id app-side
    (uuid 12 hex, come gli error id): niente identity column, la DELETE è
    per id e cliente. Massimo 20 obiettivi per cliente, nome unico tra gli
    esistenti, target 1..10M, data_target > data_inizio. Audit come budget.
    """
    if _ctx_cliente is None:
        raise RuntimeError("router obiettivi non inizializzato: bind() non chiamato da main.py")
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    _ensure_table(ctx)
    obb, ver = _tabelle(ctx)
    cliente = _esc_sql(ctx["cliente_id"])
    nome = str(payload.get("nome") or "").strip()
    note = str(payload.get("note") or "").strip()
    if not 1 <= len(nome) <= _MAX_NOME:
        raise HTTPException(status_code=400, detail=f"nome obbligatorio (max {_MAX_NOME} caratteri)")
    if len(note) > _MAX_NOTE:
        raise HTTPException(status_code=400, detail=f"note troppo lunghe (max {_MAX_NOTE} caratteri)")
    try:
        target = round(float(payload.get("importo_target_eur")), 2)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="importo_target_eur deve essere numerico")
    if not _MIN_TARGET <= target <= _MAX_TARGET:
        raise HTTPException(status_code=400, detail="importo_target_eur deve essere tra 1 e 10.000.000")
    oggi = date.today()
    inizio = _parse_data(payload.get("data_inizio") or oggi.isoformat(), "data_inizio")
    fine = _parse_data(payload.get("data_target"), "data_target")
    if not date(2000, 1, 1) <= inizio <= date(2100, 12, 31):
        raise HTTPException(status_code=400, detail="data_inizio (2000-2100) non valida")
    if fine <= inizio:
        raise HTTPException(status_code=400, detail="data_target deve essere successiva a data_inizio")
    try:
        esistenti = run_query(
            f"SELECT nome FROM {obb} WHERE cliente_id = '{cliente}'"
        )
    except Exception as exc:
        raise _internal_error("Errore controllo obiettivi esistenti", exc)
    nomi = {str(r.get("nome") or "").strip().lower() for r in esistenti}
    if nome.lower() in nomi:
        raise HTTPException(status_code=400, detail=f"esiste già un obiettivo chiamato {nome!r}")
    if len(esistenti) >= _MAX_OBIETTIVI:
        raise HTTPException(status_code=400, detail=f"massimo {_MAX_OBIETTIVI} obiettivi per cliente")
    # Importo iniziale (opzionale): primo versamento manuale — il Risparmiato
    # non si calcola, lo inserisce l'utente fin dalla creazione.
    iniziale: float | None = None
    if payload.get("risparmiato_iniziale_eur") not in (None, ""):
        try:
            iniziale = round(float(payload.get("risparmiato_iniziale_eur")), 2)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="risparmiato_iniziale_eur deve essere numerico")
        if not _MIN_TARGET <= iniziale <= _MAX_TARGET:
            raise HTTPException(status_code=400, detail="risparmiato_iniziale_eur deve essere tra 1 e 10.000.000")
    ident = uuid.uuid4().hex[:12]
    try:
        run_query(
            f"INSERT INTO {obb} "
            f"(id, cliente_id, nome, importo_target_eur, data_inizio, data_target, note, creato_da, creato_at) VALUES "
            f"('{ident}', '{cliente}', '{_esc_sql(nome)}', {target}, DATE '{inizio.isoformat()}', "
            f"DATE '{fine.isoformat()}', '{_esc_sql(note)}', '{_esc_sql(user)}', current_timestamp())"
        )
    except Exception as exc:
        raise _internal_error("Errore creazione obiettivo", exc)
    if iniziale is not None:
        try:
            run_query(
                f"INSERT INTO {ver} "
                f"(id, obiettivo_id, cliente_id, data, importo_eur, note, tipo, creato_da, creato_at) VALUES "
                f"('{uuid.uuid4().hex[:12]}', '{ident}', '{cliente}', DATE '{inizio.isoformat()}', "
                f"{iniziale}, 'importo iniziale', 'iniziale', '{_esc_sql(user)}', current_timestamp())"
            )
        except Exception as exc:
            raise _internal_error("Errore versamento iniziale", exc)
    invalidate(ctx["cliente_id"])
    _audit(user, "obiettivo_crea", ctx["cliente_id"],
           dettaglio=f"{nome} → {target:.2f} entro {fine.isoformat()}"
                     + (f" (iniziale {iniziale:.2f})" if iniziale is not None else ""),
           ip=_client_ip(request))
    logger.info("Obiettivo creato: %s (%.2f, entro %s) cliente=%s utente=%s",
                nome, target, fine, ctx["cliente_id"], user)
    return {
        "id": ident,
        "nome": nome,
        "importo_target_eur": target,
        "data_inizio": inizio.isoformat(),
        "data_target": fine.isoformat(),
        "risparmiato_iniziale_eur": iniziale,
    }


@router.delete("")
def elimina_obiettivo(request: Request, id: str):
    """Elimina un obiettivo per id (confinato al cliente), con i versamenti."""
    if _ctx_cliente is None:
        raise RuntimeError("router obiettivi non inizializzato: bind() non chiamato da main.py")
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    _ensure_table(ctx)
    obb, ver = _tabelle(ctx)
    cliente = _esc_sql(ctx["cliente_id"])
    ident = _esc_sql(str(id).strip())
    if not ident:
        raise HTTPException(status_code=400, detail="id obbligatorio")
    try:
        run_query(
            f"DELETE FROM {obb} "
            f"WHERE cliente_id = '{cliente}' AND id = '{ident}'"
        )
        # I versamenti seguono l'obiettivo (cascade manuale).
        run_query(
            f"DELETE FROM {ver} "
            f"WHERE cliente_id = '{cliente}' AND obiettivo_id = '{ident}'"
        )
    except Exception as exc:
        raise _internal_error("Errore eliminazione obiettivo", exc)
    invalidate(ctx["cliente_id"])
    _audit(user, "obiettivo_rimuovi", ctx["cliente_id"],
           dettaglio=f"id={ident}", ip=_client_ip(request))
    logger.info("Obiettivo rimosso: id=%s cliente=%s utente=%s", ident, ctx["cliente_id"], user)
    return {"id": id, "eliminato": True}


@router.put("")
def modifica_obiettivo(request: Request, payload: dict[str, Any]):
    """Modifica un obiettivo esistente: {id, nome?, importo_target_eur?,
    data_inizio?, data_target?, note?, risparmiato_eur?}.

    I campi assenti restano invariati (merge con la riga attuale); stesse
    regole della creazione: nome unico tra gli ALTRI obiettivi, target
    1..10M, data_target successiva a data_inizio. risparmiato_eur è il
    TOTALE voluto (non un delta): se differisce dalla somma dei versamenti
    viene scritta una voce di rettifica che porta il totale esattamente a
    quel valore. Audit come creazione/eliminazione.
    """
    if _ctx_cliente is None:
        raise RuntimeError("router obiettivi non inizializzato: bind() non chiamato da main.py")
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    _ensure_table(ctx)
    obb, ver = _tabelle(ctx)
    cliente = _esc_sql(ctx["cliente_id"])
    ident = _esc_sql(str(payload.get("id") or "").strip())
    if not ident:
        raise HTTPException(status_code=400, detail="id obbligatorio")
    try:
        attuali = run_query(
            f"SELECT nome, importo_target_eur, "
            f"CAST(data_inizio AS STRING) AS data_inizio, "
            f"CAST(data_target AS STRING) AS data_target, note "
            f"FROM {obb} WHERE cliente_id = '{cliente}' AND id = '{ident}'"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura obiettivo", exc)
    if not attuali:
        raise HTTPException(status_code=404, detail="obiettivo non trovato")
    riga = attuali[0]

    # Merge dei campi: assente o vuoto = valore attuale (nota: il campo note
    # vuoto esplicito cancella la nota solo se il payload lo contiene).
    nome = str(payload.get("nome") or "").strip() or str(riga.get("nome") or "")
    if "note" in payload:
        note = str(payload.get("note") or "").strip()
    else:
        note = str(riga.get("note") or "").strip()
    if not 1 <= len(nome) <= _MAX_NOME:
        raise HTTPException(status_code=400, detail=f"nome obbligatorio (max {_MAX_NOME} caratteri)")
    if len(note) > _MAX_NOTE:
        raise HTTPException(status_code=400, detail=f"note troppo lunghe (max {_MAX_NOTE} caratteri)")
    if "importo_target_eur" in payload:
        try:
            target = round(float(payload.get("importo_target_eur")), 2)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="importo_target_eur deve essere numerico")
        if not _MIN_TARGET <= target <= _MAX_TARGET:
            raise HTTPException(status_code=400, detail="importo_target_eur deve essere tra 1 e 10.000.000")
    else:
        target = round(float(riga.get("importo_target_eur") or 0), 2)
    # Impostazione diretta del Risparmiato TOTALE (lo decide l'utente): il
    # campo contiene il totale voluto, non un delta; se differisce dalla
    # somma attuale dei versamenti si scrive una rettifica nel registro.
    rettifica: float | None = None
    if "risparmiato_eur" in payload and payload.get("risparmiato_eur") not in (None, ""):
        try:
            totale = round(float(payload.get("risparmiato_eur")), 2)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="risparmiato_eur deve essere numerico")
        if not -_MAX_TARGET <= totale <= _MAX_TARGET:
            raise HTTPException(
                status_code=400,
                detail=f"risparmiato_eur deve essere tra -{_MAX_TARGET:.0f} e {_MAX_TARGET:.0f}",
            )
        try:
            s = run_query(
                f"SELECT COALESCE(SUM(importo_eur), 0) AS tot "
                f"FROM {ver} "
                f"WHERE cliente_id = '{cliente}' AND obiettivo_id = '{ident}'"
            )
        except Exception as exc:
            raise _internal_error("Errore lettura versamenti obiettivo", exc)
        attuale = round(float((s[0] or {}).get("tot") or 0), 2)
        rettifica = round(totale - attuale, 2)
        if abs(rettifica) < 0.005:
            rettifica = None  # già a punto: nessuna voce di rettifica
    inizio = _parse_data(
        payload.get("data_inizio") or str(riga.get("data_inizio") or ""), "data_inizio"
    )
    fine = _parse_data(
        payload.get("data_target") or str(riga.get("data_target") or ""), "data_target"
    )
    if not date(2000, 1, 1) <= inizio <= date(2100, 12, 31):
        raise HTTPException(status_code=400, detail="data_inizio (2000-2100) non valida")
    if fine <= inizio:
        raise HTTPException(status_code=400, detail="data_target deve essere successiva a data_inizio")
    # Nome unico tra gli ALTRI obiettivi (il proprio resta suo).
    try:
        altri = run_query(
            f"SELECT nome FROM {obb} "
            f"WHERE cliente_id = '{cliente}' AND id <> '{ident}'"
        )
    except Exception as exc:
        raise _internal_error("Errore controllo obiettivi esistenti", exc)
    if nome.lower() in {str(r.get("nome") or "").strip().lower() for r in altri}:
        raise HTTPException(status_code=400, detail=f"esiste già un obiettivo chiamato {nome!r}")
    try:
        run_query(
            f"UPDATE {obb} SET "
            f"nome = '{_esc_sql(nome)}', importo_target_eur = {target}, "
            f"data_inizio = DATE '{inizio.isoformat()}', "
            f"data_target = DATE '{fine.isoformat()}', note = '{_esc_sql(note)}' "
            f"WHERE cliente_id = '{cliente}' AND id = '{ident}'"
        )
    except Exception as exc:
        raise _internal_error("Errore modifica obiettivo", exc)
    oggi = date.today()
    if rettifica is not None:
        try:
            run_query(
                f"INSERT INTO {ver} "
                f"(id, obiettivo_id, cliente_id, data, importo_eur, note, tipo, creato_da, creato_at) VALUES "
                f"('{uuid.uuid4().hex[:12]}', '{ident}', '{cliente}', DATE '{oggi.isoformat()}', "
                f"{rettifica}, 'rettifica totale', 'rettifica', '{_esc_sql(user)}', current_timestamp())"
            )
        except Exception as exc:
            raise _internal_error("Errore rettifica risparmiato", exc)
    invalidate(ctx["cliente_id"])
    _audit(user, "obiettivo_modifica", ctx["cliente_id"],
           dettaglio=f"id={ident} → {nome} {target:.2f} {inizio.isoformat()}..{fine.isoformat()}"
                     + (f" · rettifica {rettifica:+.2f}" if rettifica is not None else ""),
           ip=_client_ip(request))
    logger.info("Obiettivo modificato: id=%s (%s, %.2f, %s..%s) cliente=%s utente=%s",
                ident, nome, target, inizio.isoformat(), fine.isoformat(), ctx["cliente_id"], user)
    return {
        "id": ident,
        "nome": nome,
        "importo_target_eur": target,
        "data_inizio": inizio.isoformat(),
        "data_target": fine.isoformat(),
        "note": note,
        "rettifica_eur": rettifica,
        "modificato": True,
    }


@router.post("/versamenti")
def crea_versamento(request: Request, payload: dict[str, Any]):
    """Aggiunge un versamento a un obiettivo: {obiettivo_id, importo_eur,
    data? (default oggi), note?}.

    Il Risparmiato è la somma dei versamenti: niente calcoli automatici,
    ogni valore lo inserisce l'utente. Importo negativo = prelievo, mai 0,
    range ±10M; la data serve allo storico del risparmio.
    """
    if _ctx_cliente is None:
        raise RuntimeError("router obiettivi non inizializzato: bind() non chiamato da main.py")
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    _ensure_table(ctx)
    obb, ver = _tabelle(ctx)
    cliente = _esc_sql(ctx["cliente_id"])
    obiettivo = _esc_sql(str(payload.get("obiettivo_id") or "").strip())
    if not obiettivo:
        raise HTTPException(status_code=400, detail="obiettivo_id obbligatorio")
    try:
        importo = round(float(payload.get("importo_eur")), 2)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="importo_eur deve essere numerico")
    if abs(importo) < 0.01:
        raise HTTPException(status_code=400, detail="importo_eur non può essere 0")
    if not -_MAX_TARGET <= importo <= _MAX_TARGET:
        raise HTTPException(
            status_code=400, detail=f"importo_eur deve essere tra -{_MAX_TARGET:.0f} e {_MAX_TARGET:.0f}"
        )
    note = str(payload.get("note") or "").strip()
    if len(note) > _MAX_NOTE:
        raise HTTPException(status_code=400, detail=f"note troppo lunghe (max {_MAX_NOTE} caratteri)")
    oggi = date.today()
    dvers = _parse_data(payload.get("data") or oggi.isoformat(), "data")
    if not date(2000, 1, 1) <= dvers <= date(2100, 12, 31):
        raise HTTPException(status_code=400, detail="data (2000-2100) non valida")
    try:
        esiste = run_query(
            f"SELECT id FROM {obb} "
            f"WHERE cliente_id = '{cliente}' AND id = '{obiettivo}'"
        )
    except Exception as exc:
        raise _internal_error("Errore controllo obiettivo", exc)
    if not esiste:
        raise HTTPException(status_code=404, detail="obiettivo non trovato")
    ident = uuid.uuid4().hex[:12]
    try:
        run_query(
            f"INSERT INTO {ver} "
            f"(id, obiettivo_id, cliente_id, data, importo_eur, note, tipo, creato_da, creato_at) VALUES "
            f"('{ident}', '{obiettivo}', '{cliente}', DATE '{dvers.isoformat()}', "
            f"{importo}, '{_esc_sql(note)}', 'versamento', '{_esc_sql(user)}', current_timestamp())"
        )
    except Exception as exc:
        raise _internal_error("Errore creazione versamento", exc)
    invalidate(ctx["cliente_id"])
    _audit(user, "obiettivo_versamento", ctx["cliente_id"],
           dettaglio=f"obiettivo={obiettivo} {importo:+.2f} il {dvers.isoformat()}", ip=_client_ip(request))
    logger.info("Versamento creato: obiettivo=%s %+.2f il %s cliente=%s utente=%s",
                obiettivo, importo, dvers, ctx["cliente_id"], user)
    return {"id": ident, "obiettivo_id": obiettivo, "importo_eur": importo, "data": dvers.isoformat()}


@router.delete("/versamenti")
def elimina_versamento(request: Request, id: str):
    """Elimina un versamento per id (confinato al cliente della sessione)."""
    if _ctx_cliente is None:
        raise RuntimeError("router obiettivi non inizializzato: bind() non chiamato da main.py")
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    _ensure_table(ctx)
    obb, ver = _tabelle(ctx)
    cliente = _esc_sql(ctx["cliente_id"])
    ident = _esc_sql(str(id).strip())
    if not ident:
        raise HTTPException(status_code=400, detail="id obbligatorio")
    try:
        run_query(
            f"DELETE FROM {ver} "
            f"WHERE cliente_id = '{cliente}' AND id = '{ident}'"
        )
    except Exception as exc:
        raise _internal_error("Errore eliminazione versamento", exc)
    invalidate(ctx["cliente_id"])
    _audit(user, "obiettivo_versamento_rimuovi", ctx["cliente_id"],
           dettaglio=f"id={ident}", ip=_client_ip(request))
    logger.info("Versamento rimosso: id=%s cliente=%s utente=%s", ident, ctx["cliente_id"], user)
    return {"id": id, "eliminato": True}