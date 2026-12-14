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
"""
from __future__ import annotations

import json
import logging
import os
import re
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
    """Esegue una query sul backend configurato e restituisce righe-dizionario."""
    if DATA_BACKEND == "local":
        return _run_local(sql)
    return _run_databricks(sql)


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


def _run_databricks(sql: str) -> list[dict[str, Any]]:
    from databricks.sdk.service.sql import Disposition, Format, StatementState

    client = _get_client()
    stmt = client.statement_execution.execute_statement(
        statement=sql,
        warehouse_id=_get_warehouse_id(),
        disposition=Disposition.INLINE,
        format=Format.JSON_ARRAY,
    )
    # Poll until the statement is no longer running (INLINE is usually
    # immediate): interval breve per non sprecare fino a 1s a statement finito.
    while stmt.status.state in (StatementState.PENDING, StatementState.RUNNING):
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


def _run_local(sql: str) -> list[dict[str, Any]]:
    con = _get_duck()
    cur = con.execute(_duck_sql(sql))
    columns = [d[0] for d in cur.description]
    rows = [
        dict(zip(columns, [_jsonify(v) for v in row]))
        for row in cur.fetchall()
    ]
    return rows
