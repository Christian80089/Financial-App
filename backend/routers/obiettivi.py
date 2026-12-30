"""Obiettivi di risparmio del cliente: CRUD + progresso automatico.

Nuova tabella staging.obiettivi_risparmio (id app-side, cliente_id, nome,
importo_target_eur, data_inizio, data_target, note, creato_da, creato_at),
creata pigramente con CREATE TABLE IF NOT EXISTS al primo uso (pattern
audit_log, ma CORE: un fallimento è un 500, non una disattivazione silente).

Il progresso NON si inserisce a mano: è il netto cumulato (entrate - uscite)
dei documenti confermati dalla data_inizio dell'obiettivo a oggi, calcolato
in un solo statement con una JOIN tra la tabella obiettivi e la view
overview (livello 'documento', stessa semantica dei KPI).

Rotte: GET /api/obiettivi (elenco + progresso), POST /api/obiettivi
(crea, id app-side uuid, no duplicati di nome per cliente),
DELETE /api/obiettivi?id=. Audit su ogni mutazione, come budget e revisioni.
Le dipendenze condivise arrivano via bind() da main.py (pattern confronto).
"""
import logging
import uuid
from datetime import date, datetime, timedelta, timezone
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
_staging_schema: str | None = None             # schema delle tabelle app

# Tabella e stato della creazione lazily (una volta per processo).
_OBIETTIVI_TABLE: str | None = None
_table_state: dict[str, bool] = {"created": False}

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
    staging_schema: str,
) -> None:
    """Inietta le dipendenze di main.py. Idempotente: le rotte restituiscono
    RuntimeError finché main.py non ha chiamato bind()."""
    global _ctx_cliente, _confermato_sql, _storico_filtro, _esc_sql, _audit
    global _client_ip, _request_user, _api_cache_get, _api_cache_put
    global _bollette_cache, _staging_schema, _OBIETTIVI_TABLE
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
    _staging_schema = staging_schema
    _OBIETTIVI_TABLE = f"{staging_schema}.obiettivi_risparmio"


def invalidate(cliente_id: str) -> None:
    """Rimuove le cache obiettivi del cliente (chiavi a prefisso)."""
    if _bollette_cache is None:
        return
    prefisso = f"{cliente_id}:obiettivi"
    for k in [k for k in _bollette_cache if k.startswith(prefisso)]:
        _bollette_cache.pop(k, None)


def _ensure_table() -> None:
    """CREATE TABLE IF NOT EXISTS una volta per processo (CORE: errore = 500)."""
    if _table_state["created"] or _OBIETTIVI_TABLE is None:
        return
    try:
        run_query(
            f"CREATE TABLE IF NOT EXISTS {_OBIETTIVI_TABLE} ("
            f"id STRING, cliente_id STRING, nome STRING, "
            f"importo_target_eur DOUBLE, data_inizio DATE, data_target DATE, "
            f"note STRING, creato_da STRING, creato_at TIMESTAMP)"
        )
        _table_state["created"] = True
    except Exception as exc:
        raise _internal_error("Errore creazione tabella obiettivi_risparmio", exc)


def _progresso_sql(ctx: dict[str, Any], domani: date) -> str:
    """Netto cumulato per obiettivo: JOIN obiettivi x view overview in un
    solo statement (entrate - uscite dei confermati da data_inizio a oggi)."""
    return (
        "SELECT o.id AS obiettivo_id,\n"
        "       SUM(CASE WHEN v.tipo = 'entrata' THEN v.importo_eur ELSE -v.importo_eur END) AS risparmiato,\n"
        "       COUNT(*) AS n_movimenti\n"
        f"FROM {_OBIETTIVI_TABLE} o\n"
        f"JOIN {ctx['catalog']}.cur.vw_overview_entrate_uscite v\n"
        "  ON v.data_movimento >= o.data_inizio AND v.data_movimento < DATE '" + domani.isoformat() + "'\n"
        f"WHERE o.cliente_id = '{_esc_sql(ctx['cliente_id'])}'\n"
        "  AND v.livello = 'documento'\n"
        f"  AND {_confermato_sql(ctx, 'rv.file_path = v.file_path')}\n"
        f"  {_storico_filtro(ctx, 'v.data_movimento')}\n"
        "GROUP BY o.id"
    )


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
    """Obiettivi di risparmio del cliente con il progresso aggiornato a oggi.

    Il progresso è il netto cumulato (entrate - uscite) dei documenti
    confermati da data_inizio a oggi: cresce da solo, senza spuntare voci a
    mano. pct = risparmiato / importo_target; stato = 'raggiunto' se il
    netto copre il target (o la data_target è passata senza coprirlo:
    'scaduto'). Cache 60 secondi, invalidata da creazioni/cancellazioni,
    revisioni, pagamenti con effetto overview e run ETL con nuovi dati.
    """
    if _ctx_cliente is None:
        raise RuntimeError("router obiettivi non inizializzato: bind() non chiamato da main.py")
    ctx = _ctx_cliente(request)
    chiave = f"{ctx['cliente_id']}:obiettivi"
    cached = _api_cache_get(chiave)
    if cached is not None:
        return cached
    _ensure_table()
    cliente = _esc_sql(ctx["cliente_id"])
    domani = date.today() + timedelta(days=1)
    try:
        righe = run_query(
            f"SELECT id, nome, importo_target_eur, "
            f"CAST(data_inizio AS STRING) AS data_inizio, "
            f"CAST(data_target AS STRING) AS data_target, "
            f"note, creato_da, CAST(creato_at AS STRING) AS creato_at\n"
            f"FROM {_OBIETTIVI_TABLE} WHERE cliente_id = '{cliente}'\n"
            f"ORDER BY creato_at"
        )
        progresso: dict[str, dict[str, Any]] = {}
        for r in run_query(_progresso_sql(ctx, domani)):
            progresso[str(r.get("obiettivo_id") or "")] = {
                "risparmiato_eur": round(float(r.get("risparmiato") or 0), 2),
                "n_movimenti": int(r.get("n_movimenti") or 0),
            }
    except Exception as exc:
        raise _internal_error("Errore lettura obiettivi di risparmio", exc)
    oggi = date.today()
    out: list[dict[str, Any]] = []
    for r in righe:
        target = float(r.get("importo_target_eur") or 0)
        p = progresso.get(str(r.get("id") or ""), {"risparmiato_eur": 0.0, "n_movimenti": 0})
        risparmiato = p["risparmiato_eur"]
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
            "n_movimenti": p["n_movimenti"],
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
    data_inizio?, note?}.

    data_inizio default = oggi (il netto si conta da lì). id app-side
    (uuid 12 hex, come gli error id): niente identity column, la DELETE è
    per id e cliente. Massimo 20 obiettivi per cliente, nome unico tra gli
    esistenti, target 1..10M, data_target > data_inizio. Audit come budget.
    """
    if _ctx_cliente is None:
        raise RuntimeError("router obiettivi non inizializzato: bind() non chiamato da main.py")
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    _ensure_table()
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
            f"SELECT nome FROM {_OBIETTIVI_TABLE} WHERE cliente_id = '{cliente}'"
        )
    except Exception as exc:
        raise _internal_error("Errore controllo obiettivi esistenti", exc)
    nomi = {str(r.get("nome") or "").strip().lower() for r in esistenti}
    if nome.lower() in nomi:
        raise HTTPException(status_code=400, detail=f"esiste già un obiettivo chiamato {nome!r}")
    if len(esistenti) >= _MAX_OBIETTIVI:
        raise HTTPException(status_code=400, detail=f"massimo {_MAX_OBIETTIVI} obiettivi per cliente")
    ident = uuid.uuid4().hex[:12]
    try:
        run_query(
            f"INSERT INTO {_OBIETTIVI_TABLE} "
            f"(id, cliente_id, nome, importo_target_eur, data_inizio, data_target, note, creato_da, creato_at) VALUES "
            f"('{ident}', '{cliente}', '{_esc_sql(nome)}', {target}, DATE '{inizio.isoformat()}', "
            f"DATE '{fine.isoformat()}', '{_esc_sql(note)}', '{_esc_sql(user)}', current_timestamp())"
        )
    except Exception as exc:
        raise _internal_error("Errore creazione obiettivo", exc)
    invalidate(ctx["cliente_id"])
    _audit(user, "obiettivo_crea", ctx["cliente_id"],
           dettaglio=f"{nome} → {target:.2f} entro {fine.isoformat()}", ip=_client_ip(request))
    logger.info("Obiettivo creato: %s (%.2f, entro %s) cliente=%s utente=%s",
                nome, target, fine, ctx["cliente_id"], user)
    return {
        "id": ident,
        "nome": nome,
        "importo_target_eur": target,
        "data_inizio": inizio.isoformat(),
        "data_target": fine.isoformat(),
    }


@router.delete("")
def elimina_obiettivo(request: Request, id: str):
    """Elimina un obiettivo per id (confinato al cliente della sessione)."""
    if _ctx_cliente is None:
        raise RuntimeError("router obiettivi non inizializzato: bind() non chiamato da main.py")
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    _ensure_table()
    cliente = _esc_sql(ctx["cliente_id"])
    ident = _esc_sql(str(id).strip())
    if not ident:
        raise HTTPException(status_code=400, detail="id obbligatorio")
    try:
        run_query(
            f"DELETE FROM {_OBIETTIVI_TABLE} "
            f"WHERE cliente_id = '{cliente}' AND id = '{ident}'"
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
    data_inizio?, data_target?, note?}.

    I campi assenti restano invariati (merge con la riga attuale); stesse
    regole della creazione: nome unico tra gli ALTRI obiettivi, target
    1..10M, data_target successiva a data_inizio. Cambiare data_inizio
    sposta la finestra del netto cumulato (il Risparmiato si ricalcola da
    solo alla prossima GET, la cache 60s è invalidata qui). Audit come
    creazione/eliminazione.
    """
    if _ctx_cliente is None:
        raise RuntimeError("router obiettivi non inizializzato: bind() non chiamato da main.py")
    ctx = _ctx_cliente(request)
    user = _request_user(request)
    _ensure_table()
    cliente = _esc_sql(ctx["cliente_id"])
    ident = _esc_sql(str(payload.get("id") or "").strip())
    if not ident:
        raise HTTPException(status_code=400, detail="id obbligatorio")
    try:
        attuali = run_query(
            f"SELECT nome, importo_target_eur, "
            f"CAST(data_inizio AS STRING) AS data_inizio, "
            f"CAST(data_target AS STRING) AS data_target, note "
            f"FROM {_OBIETTIVI_TABLE} WHERE cliente_id = '{cliente}' AND id = '{ident}'"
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
            f"SELECT nome FROM {_OBIETTIVI_TABLE} "
            f"WHERE cliente_id = '{cliente}' AND id <> '{ident}'"
        )
    except Exception as exc:
        raise _internal_error("Errore controllo obiettivi esistenti", exc)
    if nome.lower() in {str(r.get("nome") or "").strip().lower() for r in altri}:
        raise HTTPException(status_code=400, detail=f"esiste già un obiettivo chiamato {nome!r}")
    try:
        run_query(
            f"UPDATE {_OBIETTIVI_TABLE} SET "
            f"nome = '{_esc_sql(nome)}', importo_target_eur = {target}, "
            f"data_inizio = DATE '{inizio.isoformat()}', "
            f"data_target = DATE '{fine.isoformat()}', note = '{_esc_sql(note)}' "
            f"WHERE cliente_id = '{cliente}' AND id = '{ident}'"
        )
    except Exception as exc:
        raise _internal_error("Errore modifica obiettivo", exc)
    invalidate(ctx["cliente_id"])
    _audit(user, "obiettivo_modifica", ctx["cliente_id"],
           dettaglio=f"id={ident} → {nome} {target:.2f} {inizio.isoformat()}..{fine.isoformat()}",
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
        "modificato": True,
    }