"""Lancio e monitoraggio dei run del job ETL «Framework ETL finanze».

Estratto da main.py (split del monolite per dominio). Il job concatena i
task 01→02→03 della folder Framework (il 03 ricrea la view solo se ne cambia
la definizione; se il 02 non ha processato nuovi documenti, il 03 esce
subito via segnale skipExecution); le fonti da processare sono un parametro
del run. I PDF arrivano dalle cartelle Google Drive del config cliente.

Rotte:
- POST /api/etl/runs — lancia il run-now sulle fonti scelte (rate limit 3
  lanci/15 min per cliente, oltre al limite documenti/mese del piano) e
  salva lo snapshot pre-run delle raw.
- GET /api/etl/runs/{run_id} — stato fasi/progresso; a run riuscito confronta
  le raw con lo snapshot e invalida le cache SOLO delle fonti con nuovi
  dati (più overview e analisi derivate). Ownership: visibili solo i run
  lanciati dall'app per il cliente dell'identità autenticata (404 altrimenti).

Con REDIS_URL lo stato dei run (ctx + snapshot + new_data) è condiviso tra
repliche e sopravvive ai riavvii del processo (TTL 24h).
Le dipendenze condivise arrivano via bind() da main.py (pattern confronto).
"""
import logging
import os
from typing import Any, Callable

from fastapi import APIRouter, HTTPException, Request

try:
    from ..datasource import get_client, run_query  # pacchetto backend.*
    from .. import redis_store
    from ..services.common import _internal_error
except ImportError:
    from datasource import get_client, run_query  # import come modulo top-level
    import redis_store
    from services.common import _internal_error

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/etl", tags=["etl"])

# --- Dipendenze condivise, iniettate da main.py via bind() ---
_ctx_cliente: Callable | None = None          # (request) -> ctx (fail-closed)
_rate_limit: Callable | None = None            # (chiave, n, finestra_sec) -> attesa_sec | 0
_audit: Callable | None = None                 # (utente, azione, cliente, dettaglio, ip)
_client_ip: Callable | None = None             # (request) -> ip per l'audit
_request_user: Callable | None = None           # (request) -> utente
_bollette_cache: dict | None = None             # dict condivisa con main
_invalidate_analisi: Callable | None = None     # (cliente_id) -> invalida analisi derivate
_api_cache_invalidate: Callable | None = None  # (cliente, *tag) -> invalida cache API

# Il job «Framework ETL finanze» concatena i task 01→02→03 della folder
# Framework; job id configurabile via ETL_JOB_ID.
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


def bind(
    ctx_cliente: Callable,
    rate_limit: Callable,
    audit: Callable,
    client_ip: Callable,
    request_user: Callable,
    bollette_cache: dict,
    invalidate_analisi: Callable,
    api_cache_invalidate: Callable,
) -> None:
    """Inietta le dipendenze di main.py (pattern confronto/obiettivi)."""
    global _ctx_cliente, _rate_limit, _audit, _client_ip, _request_user
    global _bollette_cache, _invalidate_analisi, _api_cache_invalidate
    _ctx_cliente = ctx_cliente
    _rate_limit = rate_limit
    _audit = audit
    _client_ip = client_ip
    _request_user = request_user
    _bollette_cache = bollette_cache
    _invalidate_analisi = invalidate_analisi
    _api_cache_invalidate = api_cache_invalidate


_TASK_LABELS = {
    "01_estrazione_raw": "01 · Estrazione",
    "02_trasformazione_cur": "02 · Trasformazione",
    "03_views_overview": "03 · View overview",
}


@router.post("/runs")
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
            try:
                # Format.JSON_ARRAY serializza i valori come STRINGHE: cast
                # esplicito come in _fonte_fingerprint, altrimenti il confronto
                # col limite del piano solleva un TypeError non gestito (500).
                n_documenti = int(run_query(
                    f"WITH docs AS ({docs_sql}) "
                    f"SELECT COUNT(DISTINCT content_hash) AS n FROM docs "
                    f"WHERE ingested_at >= DATE_TRUNC('month', current_date())"
                )[0]["n"])
                if n_documenti >= int(max_documenti):
                    raise HTTPException(
                        status_code=429,
                        detail=f"il piano '{piano['piano_id']}' consente {max_documenti} documenti unici al mese; il cliente ne ha già {n_documenti}",
                    )
            except HTTPException:
                raise
            except Exception as exc:
                raise _internal_error("Errore conteggio documenti del mese", exc)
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


@router.get("/runs/{run_id}")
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
