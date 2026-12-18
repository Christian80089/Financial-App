"""Unit test delle funzioni pure di backend: cache LRU, password PBKDF2,
sessioni firmate, datasource (retry/timeout/traduzione DuckDB) e fallback
Redis in-memory. Nessuna dipendenza esterna: tutto mockato o puro.
"""
from datetime import date, datetime
from decimal import Decimal

import pytest

import backend.datasource as ds
import backend.main as main
import backend.redis_store as redis_store
from backend.datasource import QueryTimeoutError


# --- main._cache_put: tetto con evizione della chiave meno recente ---
def test_cache_put_eviction():
    cache: dict = {}
    for i in range(main._CACHE_MAX_ENTRIES + 5):
        main._cache_put(cache, f"k{i}", i)
    assert len(cache) == main._CACHE_MAX_ENTRIES
    assert "k0" not in cache  # la più vecchia è stata evitta
    assert f"k{main._CACHE_MAX_ENTRIES + 4}" in cache  # le recenti restano


def test_cache_put_rewrite_refreshes_position():
    cache: dict = {}
    main._cache_put(cache, "a", 1)
    for i in range(main._CACHE_MAX_ENTRIES - 1):
        main._cache_put(cache, f"x{i}", i)
    assert len(cache) == main._CACHE_MAX_ENTRIES and "a" in cache
    main._cache_put(cache, "a", 2)  # riscrittura = rinfresco posizione
    main._cache_put(cache, "new", 3)  # overflow: evitta x0 (meno recente), NON "a"
    assert "a" in cache and "x0" not in cache and cache["a"] == 2
    assert len(cache) == main._CACHE_MAX_ENTRIES


# --- Password: hash PBKDF2 e verifica in tempo costante ---
def test_password_hash_verify_roundtrip():
    h = main._hash_password("Segreta123!")
    assert h.startswith("pbkdf2_sha256$")
    assert main._verify_password("Segreta123!", h)
    assert not main._verify_password("sbagliata", h)


def test_verify_password_input_ostili():
    assert not main._verify_password("x", None)
    assert not main._verify_password("x", "")
    assert not main._verify_password("x", "formato-sconosciuto")
    assert not main._verify_password("x", "pbkdf2_sha256$abc$zz$non-hex")
    assert not main._verify_password("x", "pbkdf2_sha256$1000$salt$digest-in-meno")


# --- Sessioni firmate HMAC (payload base64url + firma) ---
def test_session_token_payload_roundtrip(monkeypatch):
    monkeypatch.setattr(main, "_SESSION_SECRET", "segreto-di-test")
    tok = main._session_token("utente@example.com", "abcd1234")
    assert tok.count(".") == 1
    payload = main._session_payload(tok)
    assert payload is not None
    assert payload["u"] == "utente@example.com"
    assert payload["h"] == "abcd1234"
    assert "j" in payload and "t" in payload


def test_session_payload_rifiuta_manomissioni(monkeypatch):
    monkeypatch.setattr(main, "_SESSION_SECRET", "segreto-di-test")
    tok = main._session_token("utente@example.com", "abcd1234")
    body, sig = tok.split(".", 1)
    assert main._session_payload(f"{body[:-2]}xx.{sig}") is None  # body alterato
    assert main._session_payload(f"{body}.{sig[:-2]}") is None  # firma alterata
    assert main._session_payload("non-un-token") is None  # senza separatore
    # firma valida ma segreto diverso → non valida
    monkeypatch.setattr(main, "_SESSION_SECRET", "altro-segreto")
    assert main._session_payload(tok) is None


def test_hash_fingerprint_stabile():
    fp = main._hash_fingerprint("pbkdf2_sha256$1$ab$cd")
    assert len(fp) == 8 and fp == main._hash_fingerprint("pbkdf2_sha256$1$ab$cd")
    assert fp != main._hash_fingerprint("pbkdf2_sha256$1$ab$ce")


# --- datasource: errori recuperabili vs irreversibili ---
def test_is_recoverable_rate_limit_e_5xx():
    for code in ("TOO_MANY_REQUESTS", "TEMPORARILY_UNAVAILABLE", "REQUEST_LIMIT_EXCEEDED"):
        exc = RuntimeError("boom")
        exc.error_code = code  # type: ignore[attr-defined]
        assert ds._is_recoverable(exc), code


def test_is_recoverable_errore_sql_no():
    exc = RuntimeError("Query fallita: syntax error")
    exc.error_code = "SYNTAX_ERROR"  # type: ignore[attr-defined]
    assert not ds._is_recoverable(exc)
    assert not ds._is_recoverable(ValueError("tabella assente"))


def test_is_recoverable_rete():
    # timeout di rete: NON recuperabile (il deadline dello statement copre già)
    assert not ds._is_recoverable(TimeoutError("polling"))
    assert ds._is_recoverable(ConnectionError("connection reset"))


# --- datasource: retry SOLO su errori recuperabili ---
def test_run_databricks_retry_recupera_dopo_errori_transitori(monkeypatch):
    calls = {"n": 0}

    def flaky(sql):
        calls["n"] += 1
        if calls["n"] < 3:
            raise ConnectionError("reset")
        return [{"ok": 1}]

    monkeypatch.setattr(ds, "_run_databricks_once", flaky)
    monkeypatch.setattr(ds.time, "sleep", lambda s: None)
    assert ds._run_databricks_retry("SELECT 1") == [{"ok": 1}]
    assert calls["n"] == 3  # 2 fallimenti + 1 successo


def test_run_databricks_retry_errore_sql_non_ritenta(monkeypatch):
    calls = {"n": 0}

    def boom(sql):
        calls["n"] += 1
        raise RuntimeError("Query fallita: syntax")

    monkeypatch.setattr(ds, "_run_databricks_once", boom)
    monkeypatch.setattr(ds.time, "sleep", lambda s: None)
    with pytest.raises(RuntimeError):
        ds._run_databricks_retry("SELECT booo")
    assert calls["n"] == 1


def test_run_databricks_retry_timeout_non_ritenta(monkeypatch):
    calls = {"n": 0}

    def slow(sql):
        calls["n"] += 1
        raise QueryTimeoutError("query oltre la scadenza")

    monkeypatch.setattr(ds, "_run_databricks_once", slow)
    monkeypatch.setattr(ds.time, "sleep", lambda s: None)
    with pytest.raises(QueryTimeoutError):
        ds._run_databricks_retry("SELECT 1")
    assert calls["n"] == 1


def test_run_databricks_retry_esauriti(monkeypatch):
    monkeypatch.setattr(
        ds, "_run_databricks_once", lambda sql: (_ for _ in ()).throw(ConnectionError("giù"))
    )
    monkeypatch.setattr(ds.time, "sleep", lambda s: None)
    with pytest.raises(ConnectionError):
        ds._run_databricks_retry("SELECT 1")  # 3 tentativi, poi l'errore originale


# --- datasource: traduzione Spark → DuckDB e serializzazione JSON ---
def test_duck_sql_traduce_date_format_e_quota_le_viste(monkeypatch):
    monkeypatch.setattr(ds, "_local_views", ["workspace.config.clienti"])
    out = ds._duck_sql(
        "SELECT date_format(data_fattura, 'dd/MM/yyyy') FROM workspace.config.clienti "
        "WHERE workspace.config.clienti.cliente_id = 'x'"
    )
    assert "strftime(data_fattura, '%d/%m/%Y')" in out
    # ogni riferimento non-quoted alla vista FQN viene quotato
    assert '"workspace.config.clienti"' in out
    assert "FROM workspace.config.clienti" not in out.replace('"workspace.config.clienti"', "")


def test_duck_sql_senza_viste_lascia_il_sql(monkeypatch):
    monkeypatch.setattr(ds, "_local_views", [])
    sql = "SELECT 1 AS ok"
    assert ds._duck_sql(sql) == sql


def test_jsonify_valori_duckdb_serializzabili():
    assert ds._jsonify(date(2026, 12, 17)) == "2026-12-17"
    assert ds._jsonify(datetime(2026, 12, 17, 10, 30)) == "2026-12-17T10:30:00"
    assert ds._jsonify(Decimal("12.5")) == 12.5
    assert ds._jsonify("testo") == "testo"
    assert ds._jsonify(None) is None
    assert ds._jsonify(3) == 3


# --- redis_store: fallback in-memory senza REDIS_URL ---
def test_redis_fallback_senza_url(monkeypatch):
    monkeypatch.setattr(redis_store, "_STATE", {"client": None, "failed_at": 0.0})
    monkeypatch.delenv("REDIS_URL", raising=False)
    assert redis_store.get_client() is None
    assert not redis_store.enabled()
    assert redis_store.rate_limit("k", 5, 60) is None  # None = usa il limiter in memoria


def test_redis_sessioni_fail_open(monkeypatch):
    monkeypatch.setattr(redis_store, "_STATE", {"client": None, "failed_at": 0.0})
    monkeypatch.delenv("REDIS_URL", raising=False)
    # register/revoke sono no-op; session_active è fail-open (un Redis down
    # non deve sloggare gli utenti)
    redis_store.session_register("u", "j", 3600)
    assert redis_store.session_active("u", "j") is True
    redis_store.session_revoke("u", "j")
    assert redis_store.session_active("u", "j") is True  # senza Redis la firma basta


def test_redis_etl_state_noop_senza_redis(monkeypatch):
    monkeypatch.setattr(redis_store, "_STATE", {"client": None, "failed_at": 0.0})
    monkeypatch.delenv("REDIS_URL", raising=False)
    redis_store.etl_save(1, {}, {})
    assert redis_store.etl_ctx(1) is None
    assert redis_store.etl_snap(1) is None
    assert redis_store.etl_newdata_get(1) is None
    redis_store.etl_newdata_set(1, ["luce"])
