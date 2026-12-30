"""Livello di accesso dati dell'app, con backend switchabile via env.

Backend disponibili tramite la variabile d'ambiente DATA_BACKEND:

- ``databricks`` (default): esegue le query su un SQL warehouse Databricks
  tramite statement execution API (databricks-sdk). Funziona dentro
  Databricks Apps (auth context dell'app) e su qualsiasi host esterno
  configurato con DATABRICKS_HOST + DATABRICKS_CLIENT_ID e
  DATABRICKS_CLIENT_SECRET (OAuth M2M del service principal, consigliato
  per hosting esterno) oppure DATABRICKS_TOKEN (PAT) o un altro
  meccanismo di credenziali supportato dal SDK.

- ``local``: esegue le stesse query su DuckDB leggendo gli export parquet
  prodotti da scripts/export_to_local.py nella cartella DATA_DIR (default
  ``./data``): un file ``<catalog>.<schema>.<table>.parquet`` per tabella.
  Nessuna dipendenza da Databricks a runtime.

Le query sono scritte nel dialetto Spark/Databricks; per DuckDB l'unica
funzione Spark-specifica usata dall'app (``date_format(d, 'dd/MM/yyyy')``)
viene tradotta in ``strftime``.

Concorrenza e timeout (vedi ``run_query``):

- Databricks: ogni statement ha un timeout complessivo configurabile
  (``BOLLETTE_QUERY_TIMEOUT_S``, default 60s) con cancel dello statement
  scaduto; la concorrenza per processo è limitata da un semaphore
  (``BOLLETTE_MAX_CONCURRENT_QUERIES``, default 4) e i retry con backoff
  avvengono SOLO su errori recuperabili (429/5xx temporanei, rete), mai su
  query SQL fallite.
- DuckDB (``local``): una sola connessione per processo, serializzata da un
  lock — la connessione non è thread-safe per esecuzioni concorrenti.
  Strategia multi-istanza: ogni replica ha la propria connessione read-only
  sulle viste parquet (nessuno stato condiviso), quindi più istanze local
  non si confliggono; per dati condivisi in scrittura serve un backend
  client/server (Databricks, o PostgreSQL in futuro).
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from datetime import date, datetime
from decimal import Decimal
from typing import Any

logger = logging.getLogger(__name__)

# Letti a import: cambiare DATA_BACKEND/DATA_DIR richiede il riavvio del processo.
DATA_BACKEND = os.environ.get("DATA_BACKEND", "databricks").strip().lower()
_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.environ.get("DATA_DIR", os.path.join(_REPO_ROOT, "data"))


def run_query(sql: str) -> list[dict[str, Any]]:
    """Esegue una query sul backend configurato e restituisce righe-dizionario.

    Databricks: timeout complessivo per statement con cancel, concorrenza
    limitata e retry con backoff solo su errori recuperabili. Locale: le
    query DuckDB sono serializzate da un lock di processo.
    """
    if DATA_BACKEND == "local":
        return _run_local(sql)
    # Sessione demo (DuckDB in-memory): le query dati del cliente demo
    # vengono dirottate da services.demo_session prima di toccare Databricks.
    out = _run_demo_session(sql)
    if out is not None:
        return out
    return _run_databricks_retry(sql)


def _run_demo_session(sql: str) -> list[dict[str, Any]] | None:
    """Query di sessione demo; None se la query non è di sessione."""
    try:
        from .services import demo_session
    except ImportError:
        from services import demo_session
    return demo_session.try_query(sql)


# --- Backend Databricks (SQL warehouse + Unity Catalog, default) ---

_sdk_client = None
_warehouse_id: str | None = None


def _get_client():
    global _sdk_client
    if _sdk_client is None:
        # Import lazy: il backend locale non richiede databricks-sdk.
        from databricks.sdk import WorkspaceClient

        # Dentro Databricks Apps il client usa l'auth context dell'app;
        # su host esterni: DATABRICKS_HOST + DATABRICKS_CLIENT_ID/SECRET
        # (OAuth M2M, vedi DEPLOY_ESTERNO.md) o DATABRICKS_TOKEN (PAT)
        # o altre credenziali supportate dal SDK.
        _sdk_client = WorkspaceClient()
    return _sdk_client


def get_client():
    """WorkspaceClient del backend Databricks (per API non-SQL: jobs, volumi).

    Disponibile solo con DATA_BACKEND=databricks.
    """
    if DATA_BACKEND != "databricks":
        raise RuntimeError("Operazione disponibile solo con DATA_BACKEND=databricks")
    return _get_client()


def _get_warehouse_id() -> str:
    global _warehouse_id
    if _warehouse_id is None:
        wid = os.environ.get("BOLLETTE_WAREHOUSE_ID")
        if not wid:
            for wh in _get_client().warehouses.list():
                wid = wh.id
                break
        if not wid:
            raise RuntimeError("Nessun SQL warehouse disponibile nel workspace")
        _warehouse_id = wid
        logger.info("Using SQL warehouse: %s", _warehouse_id)
    return _warehouse_id


# --- Timeout, concorrenza e retry (backend Databricks) ---
# Timeout complessivo per statement: l'API attende lato server fino a 50s
# (wait_timeout), il polling client-side copre il resto e allo scadere lo
# statement viene cancellato (niente query orfane che consumano il warehouse).
_QUERY_TIMEOUT_S = max(10.0, float(os.environ.get("BOLLETTE_QUERY_TIMEOUT_S", "60")))
# Max statement in volo per processo: FastAPI sbriga le richieste sync in un
# threadpool (decine di thread) e senza limite si satura il warehouse.
_MAX_CONCURRENT_QUERIES = max(1, int(os.environ.get("BOLLETTE_MAX_CONCURRENT_QUERIES", "4")))
_db_semaphore = threading.Semaphore(_MAX_CONCURRENT_QUERIES)
_RETRY_ATTEMPTS = 3


class QueryTimeoutError(RuntimeError):
    """La query ha superato il timeout complessivo configurato."""


def _is_recoverable(exc: Exception) -> bool:
    """True solo per errori transitori: rate limit, 5xx temporanei, rete.

    Le query SQL fallite (sintassi, permessi, tabella assente...) NON sono
    recuperabili: ritentarle è inutile e maschera l'errore reale.
    """
    code = str(getattr(exc, "error_code", "") or "").upper()
    if code in {"TOO_MANY_REQUESTS", "TEMPORARILY_UNAVAILABLE", "REQUEST_LIMIT_EXCEEDED"}:
        return True
    if isinstance(exc, TimeoutError):
        # i timeout di rete hanno già il deadline complessivo del singolo
        # statement: ritentarli raddoppia l'attesa percepita dal client
        return False
    # Errori di trasporto del client HTTP usato dal SDK (best effort sul
    # nome della classe: requests/urllib non sono dipendenze dirette qui).
    return type(exc).__name__ in {"ConnectionError", "ConnectTimeout", "ReadTimeout", "Timeout"}


def _run_databricks_retry(sql: str) -> list[dict[str, Any]]:
    for attempt in range(1, _RETRY_ATTEMPTS + 1):
        try:
            with _db_semaphore:
                return _run_databricks_once(sql)
        except QueryTimeoutError:
            raise
        except Exception as exc:
            if attempt < _RETRY_ATTEMPTS and _is_recoverable(exc):
                attesa = min(2.0**attempt, 8.0)
                logger.warning(
                    "Query Databricks retry %d/%d (errore recuperabile %s, attesa %.0fs): %s",
                    attempt, _RETRY_ATTEMPTS, type(exc).__name__, attesa, exc,
                )
                time.sleep(attesa)
                continue
            raise
    raise RuntimeError("retry esauriti")  # pragma: no cover


def _run_databricks_once(sql: str) -> list[dict[str, Any]]:
    from databricks.sdk.service.sql import Disposition, Format, StatementState

    client = _get_client()
    scadenza = time.time() + _QUERY_TIMEOUT_S
    stmt = client.statement_execution.execute_statement(
        statement=sql,
        warehouse_id=_get_warehouse_id(),
        disposition=Disposition.INLINE,
        format=Format.JSON_ARRAY,
        # Attesa lato server (max 50s): la maggior parte delle query torna
        # già chiusa, senza il polling client-side.
        wait_timeout=f"{min(int(_QUERY_TIMEOUT_S), 50)}s",
    )
    # Poll until the statement is no longer running (INLINE is usually
    # immediate): interval breve per non sprecare fino a 1s a statement finito.
    while stmt.status.state in (StatementState.PENDING, StatementState.RUNNING):
        if time.time() > scadenza:
            try:
                client.statement_execution.cancel_statement(stmt.statement_id)
            except Exception:  # best effort: il cancel può già essere arrivato
                logger.warning("cancel dello statement %s fallito", stmt.statement_id)
            raise QueryTimeoutError(
                f"query oltre la scadenza di {_QUERY_TIMEOUT_S:.0f}s (statement cancellato)"
            )
        time.sleep(0.25)
        stmt = client.statement_execution.get_statement(stmt.statement_id)
    if stmt.status.state == StatementState.FAILED:
        message = getattr(stmt.status.error, "message", "unknown error")
        raise RuntimeError(f"Query fallita: {message}")
    # DML (INSERT/UPDATE/DELETE): nessun result set da deserializzare.
    if stmt.manifest is None or stmt.manifest.schema is None:
        return []
    columns = [c.name for c in stmt.manifest.schema.columns]
    rows: list[dict[str, Any]] = []
    for raw in stmt.result.data_array or []:
        # A seconda della versione del SDK, gli elementi di data_array arrivano
        # come stringhe JSON da deserializzare o come liste già deserializzate.
        values = json.loads(raw) if isinstance(raw, str) else raw
        rows.append(dict(zip(columns, values)))
    return rows


# --- Backend locale (DuckDB su export parquet in DATA_DIR) ---

_duck_con = None
_local_views: list[str] = []

# Unica funzione Spark-specifica usata dall'app -> dialetto DuckDB.
_DATE_FORMAT_RE = re.compile(r"date_format\(\s*([^,()]+?)\s*,\s*'dd/MM/yyyy'\s*\)")


def _duck_sql(sql: str) -> str:
    out = _DATE_FORMAT_RE.sub(
        lambda m: f"strftime({m.group(1)}, '%d/%m/%Y')", sql
    )
    # Le viste DuckDB hanno nome quoted con i punti ("a.b.c"): i riferimenti
    # FQN non quoted nel SQL vengono quotati per risolvere sulla vista giusta.
    for view in _local_views:
        out = re.sub(rf"(?<![\w.]){re.escape(view)}(?![\w.])", f'"{view}"', out)
    return out


def _get_duck():
    global _duck_con
    if _duck_con is None:
        import duckdb

        if not os.path.isdir(DATA_DIR):
            raise RuntimeError(
                f"DATA_BACKEND=local ma la cartella {DATA_DIR} non esiste: "
                "esegui prima scripts/export_to_local.py (oppure imposta DATA_DIR)."
            )
        _duck_con = duckdb.connect()
        for fname in sorted(os.listdir(DATA_DIR)):
            if not fname.endswith(".parquet"):
                continue
            view = fname[: -len(".parquet")]
            path = os.path.join(DATA_DIR, fname).replace("'", "''")
            _duck_con.execute(
                f'CREATE OR REPLACE VIEW "{view}" AS '
                f"SELECT * FROM read_parquet('{path}')"
            )
            _local_views.append(view)
        logger.info("DuckDB backend: %d viste da %s", len(_local_views), DATA_DIR)
    return _duck_con


def _jsonify(value: Any) -> Any:
    """Rende i valori DuckDB direttamente serializzabili in JSON."""
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(value, Decimal):
        return float(value)
    return value


# Lock di processo: la singola connessione DuckDB non è thread-safe per
# esecuzioni concorrenti (FastAPI sbriga le richieste sync in threadpool).
_duck_lock = threading.Lock()


def _run_local(sql: str) -> list[dict[str, Any]]:
    with _duck_lock:
        con = _get_duck()
        cur = con.execute(_duck_sql(sql))
        columns = [d[0] for d in cur.description]
        rows = [
            dict(zip(columns, [_jsonify(v) for v in row]))
            for row in cur.fetchall()
        ]
        return rows
