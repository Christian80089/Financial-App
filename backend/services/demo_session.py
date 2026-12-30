"""Sessioni demo in-memory (DuckDB): una copia isolata per token di sessione.

Il cliente demo non scrive mai righe nel DB centrale: le sue query dati
(tabelle ``demo.cur.*`` / ``demo.staging.*``) vengono dirottate da
``datasource.run_query`` su una connessione DuckDB in-memory posseduta dalla
sessione (cookie ``app_session``, claim ``jti``). Ogni sessione parte da un
seed pulito:

- 20 tabelle ``demo.cur`` + ``vw_overview_entrate_uscite`` (la vista centrale
  diventa tabella, così resta consistente con le mutazioni di sessione);
- ``demo.staging.budget_mensile`` copiata dalla baseline centrale del cliente;
- ``revisioni_documenti`` / ``pagamenti_documenti`` / ``anomalie_verificate``
  vuote (DDL dal centrale via DESCRIBE);
- ``obiettivi_risparmio`` / ``obiettivi_versamenti`` con seed fittizio.

Reset automatico: drop dopo ``APP_DEMO_IDLE_S`` secondi di inattività
(default 1800 = 30 minuti) e a login/logout (``drop_all``). Isolamento
totale tra token concorrenti. Le query di config e audit (``workspace.*``)
restano sul backend Databricks: il redirect copre solo le tabelle del
catalog demo.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from contextvars import ContextVar
from datetime import date, datetime
from decimal import Decimal
from typing import Any, Callable

logger = logging.getLogger(__name__)

DEMO_CATALOG = os.environ.get("APP_DEMO_CATALOG", "demo").strip() or "demo"
DEMO_CLIENTE = (
    os.environ.get("APP_MOCK_CLIENTI", "demo").split(",")[0].strip() or "demo"
)
DEMO_IDLE_S = max(60, int(os.environ.get("APP_DEMO_IDLE_S", "1800")))

# Redirect per-request: settato da main._activate_demo_session e letto da
# datasource.run_query. FastAPI copia il context nei thread del threadpool;
# i thread di background NON lo ereditano: lì la sessione va attivata o
# passata esplicitamente dal chiamante.
_active: ContextVar[Any] = ContextVar("demo_session", default=None)

# SQL che tocca tabelle dati del catalog demo → sessione. Config, audit e
# tabelle degli altri clienti non matchano e restano su Databricks.
_DEMO_TABLE_RE = re.compile(rf"{DEMO_CATALOG}\.(?:cur|staging|raw)\.")

# Dialetto Spark → DuckDB (come datasource._duck_sql, più i timestamp:
# DuckDB non ha né date_format né current_timestamp()).
_DATE_FORMAT_RE = re.compile(r"date_format\(\s*([^,()]+?)\s*,\s*'dd/MM/yyyy'\s*\)")
_CURRENT_TS_RE = re.compile(r"current_timestamp\s*\(\s*\)")


def demo_sql(sql: str) -> str:
    """Traduce una query dell'app (dialetto Spark) per il DuckDB di sessione."""
    out = _DATE_FORMAT_RE.sub(
        lambda m: f"strftime({m.group(1)}, '%d/%m/%Y')", sql
    )
    return _CURRENT_TS_RE.sub("now()", out)


def _jsonify(value: Any) -> Any:
    """Valori DuckDB → valori JSON-friendly (come il backend locale)."""
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(value, Decimal):
        return float(value)
    return value


# --- Store ---------------------------------------------------------------

_sessions: dict[str, dict[str, Any]] = {}
_store_lock = threading.Lock()
_sweeper_state = threading.Lock()
_sweeper_started = False


def _start_sweeper() -> None:
    """Thread daemon: droppa le sessioni inattive oltre DEMO_IDLE_S."""
    global _sweeper_started
    with _sweeper_state:
        if _sweeper_started:
            return
        _sweeper_started = True

    def _loop() -> None:
        while True:
            time.sleep(60)
            try:
                sweep()
            except Exception:  # pragma: no cover - best effort
                logger.warning("Sweep sessioni demo fallito", exc_info=True)

    threading.Thread(target=_loop, name="demo-session-sweeper", daemon=True).start()


def _close_entry(entry: dict[str, Any]) -> None:
    try:
        with entry["lock"]:
            entry["con"].close()
    except Exception:  # pragma: no cover - best effort
        logger.warning("Chiusura sessione demo '%s' fallita", entry.get("key"))


def sweep(now: float | None = None) -> list[str]:
    """Droppa le sessioni inattive da più di DEMO_IDLE_S (idle auto-reset)."""
    now = time.time() if now is None else now
    chiuse: list[str] = []
    with _store_lock:
        scadute = [
            k for k, e in _sessions.items() if now - e["last_used"] > DEMO_IDLE_S
        ]
        for k in scadute:
            _close_entry(_sessions.pop(k))
            chiuse.append(k)
    if chiuse:
        logger.info("Sessioni demo inattive droppate: %s", chiuse)
    return chiuse


def drop_all() -> list[str]:
    """Droppa tutte le sessioni del processo (login/logout demo)."""
    with _store_lock:
        entries = list(_sessions.values())
        _sessions.clear()
    for e in entries:
        _close_entry(e)
    if entries:
        logger.info("Sessioni demo droppate: %d", len(entries))
    return [e["key"] for e in entries]


def session_count() -> int:
    return len(_sessions)


# --- Esecuzione -----------------------------------------------------------

def activate(key: str, cliente_id: str | None = None) -> dict[str, Any]:
    """Get-or-create della sessione per token; setta la ContextVar.

    La creazione semina la copia DuckDB con fetch dal backend Databricks:
    qui la ContextVar non è ancora settata, quindi i fetch di seeding non
    vengono reindirizzati (nessun corto-circuito sul DB ancora vuoto).
    """
    entry = _active.get()
    if entry is not None and entry["key"] == key:
        entry["last_used"] = time.time()
        return entry
    with _store_lock:
        entry = _sessions.get(key)
        if entry is None:
            entry = {
                "key": key,
                "cliente_id": cliente_id or DEMO_CLIENTE,
                "con": _new_session(cliente_id or DEMO_CLIENTE),
                "lock": threading.Lock(),
                "last_used": time.time(),
            }
            _sessions[key] = entry
            logger.info("Nuova sessione demo '%s' creata (seed completato)", key)
            _start_sweeper()
        else:
            entry["last_used"] = time.time()
    _active.set(entry)
    return entry


def try_query(sql: str) -> list[dict[str, Any]] | None:
    """Esegue sulla sessione demo; None se la query non è di sessione.

    None = "non è roba del catalog demo": datasource.run_query la gira al
    backend Databricks (config, audit, clienti reali).
    """
    entry = _active.get()
    if entry is None or not _DEMO_TABLE_RE.search(sql):
        return None
    return run_session_sql(entry, sql)


# DuckDB 2.x restituisce un result set ("Count") anche per DML/DDL: il
# backend Databricks non restituisce alcuna riga per le mutazioni, quindi
# si allineano le semantiche (le rotte non si aspettano righe dai DML).
_DML_PREFIX = re.compile(
    r"^\s*(insert|update|delete|merge|create|alter|drop|attach|detach)\b",
    re.IGNORECASE,
)


def run_session_sql(entry: dict[str, Any], sql: str) -> list[dict[str, Any]]:
    """Esegue una query tradotta sulla connessione della sessione."""
    with entry["lock"]:
        cur = entry["con"].execute(demo_sql(sql))
        if cur is None or cur.description is None or _DML_PREFIX.match(sql):
            return []
        columns = [d[0] for d in cur.description]
        return [
            dict(zip(columns, [_jsonify(v) for v in row]))
            for row in cur.fetchall()
        ]


# --- Seed -----------------------------------------------------------------

# 20 tabelle cur del catalog demo (header + dettaglio/movimenti).
_SEED_CUR = (
    "bollette_acqua_dettaglio", "bollette_acqua_header",
    "bollette_gas_dettaglio", "bollette_gas_header",
    "bollette_internet_dettaglio", "bollette_internet_header",
    "bollette_luce_dettaglio", "bollette_luce_header",
    "bollette_tari_dettaglio", "bollette_tari_header",
    "costi_aci_dettaglio", "costi_aci_header",
    "entrate_stipendio_dettaglio", "entrate_stipendio_header",
    "estratti_conto_header", "estratti_conto_movimenti",
    "polizze_assicurazioni_dettaglio", "polizze_assicurazioni_header",
    "spese_condominio_dettaglio", "spese_condominio_header",
)
_OVERVIEW = "vw_overview_entrate_uscite"
_EMPTY_STAGING = ("revisioni_documenti", "pagamenti_documenti", "anomalie_verificate")
_BUDGET_SRC = "workspace.staging.budget_mensile"

_TYPE_MAP = {
    "string": "VARCHAR", "varchar": "VARCHAR",
    "int": "INTEGER", "integer": "INTEGER", "smallint": "SMALLINT",
    "tinyint": "TINYINT", "bigint": "BIGINT", "long": "BIGINT",
    "double": "DOUBLE", "float": "DOUBLE", "real": "DOUBLE",
    "boolean": "BOOLEAN", "date": "DATE",
    "timestamp": "TIMESTAMP", "timestamp_ntz": "TIMESTAMP",
}

# Stesso DDL di routers/obiettivi.py (verificato): le tabelle obiettivi del
# demo non esistono nel centrale, quindi qui si crea dal DDL dell'app.
_OBIETTIVI_DDL = (
    "CREATE TABLE {c}.staging.obiettivi_risparmio ("
    "id VARCHAR, cliente_id VARCHAR, nome VARCHAR, importo_target_eur DOUBLE, "
    "data_inizio DATE, data_target DATE, note VARCHAR, creato_da VARCHAR, "
    "creato_at TIMESTAMP)",
    "CREATE TABLE {c}.staging.obiettivi_versamenti ("
    "id VARCHAR, obiettivo_id VARCHAR, cliente_id VARCHAR, data DATE, "
    "importo_eur DOUBLE, note VARCHAR, tipo VARCHAR, creato_da VARCHAR, "
    "creato_at TIMESTAMP)",
)


def _fetch() -> Callable[[str], list[dict[str, Any]]]:
    """run_query del backend, import lazy (evita il ciclo con datasource)."""
    try:
        from .datasource import run_query
    except ImportError:
        from datasource import run_query
    return run_query


def _duck_type(spark_type: str) -> str:
    """Tipo Spark → DuckDB; complessi (array/struct/map) → VARCHAR (JSON)."""
    t = (spark_type or "").strip().lower()
    m = re.match(r"decimal\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)", t)
    if m:
        return f"DECIMAL({m.group(1)},{m.group(2)})"
    return _TYPE_MAP.get(t, "VARCHAR")


def _conv(value: Any, duck_type: str) -> Any:
    """Valore dal backend Databricks (JSON) → valore nativo DuckDB."""
    if value is None:
        return None
    t = duck_type.upper()
    try:
        if t.startswith("DECIMAL"):
            return Decimal(str(value))
        if t == "DATE":
            return value if isinstance(value, date) else date.fromisoformat(
                str(value)[:10]
            )
        if t == "TIMESTAMP":
            if isinstance(value, datetime):
                return value
            return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if t in ("INTEGER", "SMALLINT", "TINYINT", "BIGINT"):
            return int(float(str(value)))
        if t == "DOUBLE":
            return float(str(value))
    except (ValueError, ArithmeticError):  # pragma: no cover - difensivo
        return value
    if isinstance(value, (list, dict)):
        return json.dumps(value)
    return value


def _describe(fetch: Callable, src: str) -> list[tuple[str, str]]:
    """[(nome, tipo_duck)] dal DESCRIBE Databricks della tabella/vista."""
    nome_tipo: list[tuple[str, str]] = []
    for r in fetch(f"DESCRIBE {src}"):
        nome = r.get("col_name") or r.get("column_name")
        tipo = (r.get("data_type") or "").strip()
        if nome and tipo and not str(nome).startswith("#"):
            nome_tipo.append((str(nome), _duck_type(tipo)))
    if not nome_tipo:
        raise RuntimeError(f"DESCRIBE {src}: nessuna colonna")
    return nome_tipo


def _create(con, dst: str, nome_tipo: list[tuple[str, str]]) -> None:
    con.execute(
        f"CREATE TABLE {dst} ("
        + ", ".join(f'"{n}" {t}' for n, t in nome_tipo)
        + ")"
    )


def _copy_rows(con, fetch, src: str, dst: str, nome_tipo, where: str = "") -> int:
    sel = ", ".join(f'"{n}"' for n, _ in nome_tipo)
    rows = fetch(f"SELECT {sel} FROM {src} {where}".strip())
    if rows:
        ph = ", ".join("?" for _ in nome_tipo)
        con.executemany(
            f"INSERT INTO {dst} VALUES ({ph})",
            [tuple(_conv(r.get(n), t) for n, t in nome_tipo) for r in rows],
        )
    return len(rows)


def _copy_table(fetch, con, src: str, dst: str, where: str = "") -> int:
    """Copia schema+righe dal backend Databricks alla sessione DuckDB."""
    nome_tipo = _describe(fetch, src)
    _create(con, dst, nome_tipo)
    return _copy_rows(con, fetch, src, dst, nome_tipo, where)


def _copy_empty(fetch, con, src: str, dst: str) -> None:
    """Copia solo lo schema (tabelle app: partono vuote in sessione)."""
    _create(con, dst, _describe(fetch, src))


def _seed_obiettivi(con, cliente_id: str) -> None:
    """Baseline fittizia: 3 obiettivi, versamenti iniziale/versamento/rettifica."""
    da = "demo@mockdemo.it"
    t0 = datetime(2026, 9, 1, 9, 0, 0)
    con.executemany(
        f"INSERT INTO {DEMO_CATALOG}.staging.obiettivi_risparmio VALUES "
        "(?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            ("demo-obb-1", cliente_id, "Viaggio in Giappone", 6000.0,
             date(2026, 9, 1), date(2027, 9, 30),
             "Risparmio per il viaggio di settembre 2027", da, t0),
            ("demo-obb-2", cliente_id, "Fondo emergenze", 3000.0,
             date(2026, 6, 1), date(2027, 12, 31),
             "Cuscino per imprevisti", da, datetime(2026, 6, 1, 9, 0, 0)),
            ("demo-obb-3", cliente_id, "Nuovo laptop", 1500.0,
             date(2026, 12, 1), date(2027, 3, 31), None, da,
             datetime(2026, 12, 1, 9, 0, 0)),
        ],
    )
    con.executemany(
        f"INSERT INTO {DEMO_CATALOG}.staging.obiettivi_versamenti VALUES "
        "(?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            ("demo-vers-1", "demo-obb-1", cliente_id, date(2026, 9, 5), 500.0,
             "Apertura piano", "iniziale", da, t0),
            ("demo-vers-2", "demo-obb-1", cliente_id, date(2026, 10, 5), 350.0,
             None, "versamento", da, t0),
            ("demo-vers-3", "demo-obb-1", cliente_id, date(2026, 11, 5), 400.0,
             None, "versamento", da, t0),
            ("demo-vers-4", "demo-obb-1", cliente_id, date(2026, 12, 5), 380.0,
             None, "versamento", da, t0),
            ("demo-vers-5", "demo-obb-2", cliente_id, date(2026, 6, 10), 250.0,
             "Apertura fondo", "iniziale", da, t0),
            ("demo-vers-6", "demo-obb-2", cliente_id, date(2026, 8, 15), -30.0,
             "Correzione doppio versamento", "rettifica", da, t0),
            ("demo-vers-7", "demo-obb-2", cliente_id, date(2026, 12, 10), 120.0,
             None, "versamento", da, t0),
            ("demo-vers-8", "demo-obb-3", cliente_id, date(2026, 12, 15), 200.0,
             "Primo versamento", "iniziale", da, t0),
        ],
    )


def _new_session(cliente_id: str) -> Any:
    """Connessione DuckDB in-memory (catalog 'demo') con seed completo."""
    import duckdb  # lazy: dipendenza solo del flusso demo

    fetch = _fetch()
    esc = cliente_id.replace("'", "''")
    con = duckdb.connect()
    con.execute(f"ATTACH ':memory:' AS {DEMO_CATALOG}")
    con.execute(f"CREATE SCHEMA {DEMO_CATALOG}.cur")
    con.execute(f"CREATE SCHEMA {DEMO_CATALOG}.staging")
    righe = 0
    for t in _SEED_CUR:
        righe += _copy_table(fetch, con, f"{DEMO_CATALOG}.cur.{t}",
                             f"{DEMO_CATALOG}.cur.{t}")
    # Overview: la vista diventa tabella di sessione (segue le mutazioni).
    _copy_table(fetch, con, f"{DEMO_CATALOG}.cur.{_OVERVIEW}",
                f"{DEMO_CATALOG}.cur.{_OVERVIEW}")
    for t in _EMPTY_STAGING:
        _copy_empty(fetch, con, f"workspace.staging.{t}",
                    f"{DEMO_CATALOG}.staging.{t}")
    _copy_table(fetch, con, _BUDGET_SRC,
                f"{DEMO_CATALOG}.staging.budget_mensile",
                f"WHERE cliente_id = '{esc}'")
    for ddl in _OBIETTIVI_DDL:
        con.execute(ddl.format(c=DEMO_CATALOG))
    _seed_obiettivi(con, cliente_id)
    logger.info("Seed sessione demo '%s' completato: %d righe cur", cliente_id, righe)
    return con
