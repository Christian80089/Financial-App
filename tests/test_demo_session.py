"""Sessioni demo in-memory: traduzione dialetto, redirect, isolamento, TTL."""
import threading
import time

import pytest

duckdb = pytest.importorskip("duckdb")

try:
    from services import demo_session as ds
except ImportError:  # esecuzione come pacchetto backend.*
    from backend.services import demo_session as ds


@pytest.fixture(autouse=True)
def _pulisci_store():
    ds.drop_all()
    ds._sessions.clear()
    yield
    ds.drop_all()
    ds._sessions.clear()


def _mk_entry(key):
    con = duckdb.connect()
    con.execute("ATTACH ':memory:' AS demo")
    con.execute("CREATE SCHEMA demo.staging")
    con.execute("CREATE TABLE demo.staging.r (bk VARCHAR, stato VARCHAR)")
    return {"key": key, "cliente_id": "demo", "con": con,
            "lock": threading.Lock(), "last_used": time.time()}


class _CtxSession:
    """Attiva una sessione nel context del test e lo resetta dopo."""

    def __init__(self, entry):
        self.entry = entry

    def __enter__(self):
        self.token = ds._active.set(self.entry)
        return self.entry

    def __exit__(self, *exc):
        ds._active.reset(self.token)
        return False


def test_demo_sql_traduce_dialetto():
    out = ds.demo_sql(
        "SELECT date_format(d, 'dd/MM/yyyy') FROM demo.cur.t "
        "WHERE x = current_timestamp()"
    )
    assert out == ("SELECT strftime(d, '%d/%m/%Y') FROM demo.cur.t "
                   "WHERE x = now()")


def test_try_query_senza_sessione_none():
    # Nessuna sessione attiva: il redirect non scatta, la query va al backend.
    assert ds.try_query("SELECT * FROM demo.cur.bollette_luce_header") is None


def test_try_query_non_demo_none():
    entry = _mk_entry("k1")
    with _CtxSession(entry):
        # Config e audit restano su Databricks: il redirect scatta solo per
        # le tabelle del catalog demo.
        assert ds.try_query("SELECT * FROM workspace.config.clienti") is None
        assert ds.try_query(
            "INSERT INTO workspace.staging.audit_log VALUES (1)"
        ) is None


def test_redirect_e_mutazioni_in_sessione():
    a = _mk_entry("sess-a")
    with _CtxSession(a):
        assert ds.try_query(
            "INSERT INTO demo.staging.r VALUES ('b1', 'nuovo')"
        ) == []
        rows = ds.try_query("SELECT * FROM demo.staging.r")
    assert rows == [{"bk": "b1", "stato": "nuovo"}]


def test_isolamento_tra_sessioni():
    a, b = _mk_entry("sess-a"), _mk_entry("sess-b")
    with _CtxSession(a):
        ds.try_query("INSERT INTO demo.staging.r VALUES ('b1', 'x')")
    with _CtxSession(b):
        assert ds.try_query("SELECT * FROM demo.staging.r") == []
    with _CtxSession(a):
        assert ds.try_query(
            "SELECT count(*) AS n FROM demo.staging.r"
        ) == [{"n": 1}]


def test_merge_into_in_sessione():
    a = _mk_entry("sess-a")
    with _CtxSession(a):
        ds.try_query("INSERT INTO demo.staging.r VALUES ('b1', 'da_revisionare')")
        ds.try_query(
            "MERGE INTO demo.staging.r t USING (SELECT 'b1' AS bk) s "
            "ON t.bk = s.bk "
            "WHEN MATCHED THEN UPDATE SET stato = 'confermato' "
            "WHEN NOT MATCHED THEN INSERT (bk, stato) VALUES (s.bk, 'nuovo')"
        )
        ds.try_query(
            "MERGE INTO demo.staging.r t USING (SELECT 'b9' AS bk) s "
            "ON t.bk = s.bk "
            "WHEN MATCHED THEN UPDATE SET stato = 'x' "
            "WHEN NOT MATCHED THEN INSERT (bk, stato) VALUES (s.bk, 'nuovo')"
        )
        rows = ds.try_query("SELECT * FROM demo.staging.r ORDER BY bk")
    assert rows == [
        {"bk": "b1", "stato": "confermato"},
        {"bk": "b9", "stato": "nuovo"},
    ]


def test_sweep_droppa_sessioni_inattive():
    vecchia = _mk_entry("vecchia")
    vecchia["last_used"] = time.time() - (ds.DEMO_IDLE_S + 60)
    ds._sessions["vecchia"] = vecchia
    ds._sessions["viva"] = _mk_entry("viva")
    chiuse = ds.sweep()
    assert chiuse == ["vecchia"]
    assert set(ds._sessions) == {"viva"}
    # La connessione è chiusa davvero: non è solo rimossa dallo store.
    with pytest.raises(Exception):
        vecchia["con"].execute("SELECT 1")


def test_drop_all():
    ds._sessions["a"] = _mk_entry("a")
    ds._sessions["b"] = _mk_entry("b")
    assert sorted(ds.drop_all()) == ["a", "b"]
    assert ds.session_count() == 0
