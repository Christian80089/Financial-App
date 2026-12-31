"""Test API con TestClient (integration leggeri, senza DB reale):
probe di orchestrazione, shape degli errori, esenzione probe dall'auth,
cache di readiness.
"""

from backend.datasource import QueryTimeoutError


# --- /healthz: liveness, sempre 200, nessuna dipendenza ---
def test_healthz_ok(client):
    r = client.get("/healthz")
    assert r.status_code == 200
    assert r.json() == {"status": "ok"}


# --- /readyz: readiness dal datasource, 503 se giù ---
def test_readyz_ok_con_datasource_up(client, monkeypatch, main):
    monkeypatch.setattr(main, "run_query", lambda sql: [])
    r = client.get("/readyz")
    assert r.status_code == 200
    assert r.json()["status"] == "ready"


def test_readyz_503_con_datasource_giu(client, monkeypatch, main):
    def boom(sql):
        raise RuntimeError("datasource down")

    monkeypatch.setattr(main, "run_query", boom)
    r = client.get("/readyz")
    assert r.status_code == 503
    body = r.json()
    assert body["status"] == "not_ready"
    assert "detail" in body


def test_readyz_verifica_in_cache(client, monkeypatch, main):
    calls = {"n": 0}

    def count(sql):
        calls["n"] += 1
        return []

    monkeypatch.setattr(main, "run_query", count)
    for _ in range(3):
        assert client.get("/readyz").status_code == 200
    assert calls["n"] == 1  # cache 30s: una sola verifica reale


def test_readyz_dopo_errore_riparte(client, monkeypatch, main):
    def boom(sql):
        raise RuntimeError("down")

    monkeypatch.setattr(main, "run_query", boom)
    assert client.get("/readyz").status_code == 503
    monkeypatch.setattr(main, "run_query", lambda sql: [])
    main._readiness.update(ts=0.0)  # forza la ri-verifica
    assert client.get("/readyz").status_code == 200


# --- Probe esenti dall'autenticazione (middleware basic auth ops) ---
def test_probe_esenti_da_basic_auth(client, monkeypatch, main):
    monkeypatch.setattr(main, "APP_USERNAME", "admin")
    monkeypatch.setattr(main, "APP_PASSWORD", "segreta")
    # senza credenziali: i probe passano, le altre rotte no (401)
    assert client.get("/healthz").status_code == 200
    assert client.get("/readyz").status_code in (200, 503)
    assert client.get("/api/session").status_code == 401
    # con le credenziali ops: tutto passa
    r = client.get("/api/session", auth=("admin", "segreta"))
    assert r.status_code == 200


# --- Shape degli errori distinguibili per famiglia ---
def test_404_con_detail_json(client):
    r = client.get("/api/inesistente")
    assert r.status_code == 404
    assert "detail" in r.json()


def test_422_validazione_body_malformato(client):
    r = client.post(
        "/api/profilo/password",
        content=b"{non-json",
        headers={"Content-Type": "application/json"},
    )
    assert r.status_code == 422
    detail = r.json()["detail"]
    assert detail["tipo"] == "validazione"
    assert "msg" in detail and isinstance(detail["campi"], list)


def test_503_query_timeout_handler(main):
    # Il handler va invocato direttamente: una rotta di test aggiunta ora
    # cadrebbe nel catch-all SPA (registrato per ultimo) e non lo raggiungerebbe.
    import asyncio
    import json

    from starlette.requests import Request

    scope = {
        "type": "http",
        "http_version": "1.1",
        "method": "GET",
        "path": "/api/overview",
        "query_string": b"",
        "headers": [],
        "client": ("testclient", 123),
    }
    resp = asyncio.run(main._query_timeout_handler(Request(scope), QueryTimeoutError("scaduto")))
    assert resp.status_code == 503
    detail = json.loads(resp.body)["detail"]
    assert detail["tipo"] == "disponibilita"
    assert "msg" in detail


# --- La SPA catch-all non ingoia i probe né le API ---
def test_probe_non_inghiottiti_dalla_spa(client):
    assert client.get("/healthz").status_code == 200
    # una rotta UI inesistente serve la SPA (index.html) o 404, mai 500
    r = client.get("/rotta-ui-inesistente")
    assert r.status_code in (200, 404)


# --- /api/fonti: drive_connection del cliente nel payload ---
# Il pannello Elaborazione mostra l'avvio per le cartelle Google Drive
# solo se il cliente ha una drive_connection configurata
# (config.clienti); altrimenti resta solo il caricamento PDF per fonte.
# Il payload la riporta sempre (stringa o null), presa dal ctx.
def _get_fonti(client, monkeypatch, main, cliente, drive):
    ctx = {
        "cliente_id": cliente,
        "nome": cliente,
        "catalog": "workspace",
        "drive_connection": drive,
        "piano": None,
        "fonti": {"luce": {"raw_table": "bollette_luce"}},
        "tipi": {},
    }
    monkeypatch.setattr(main, "_ctx_cliente", lambda request, refresh=False: ctx)
    monkeypatch.setattr(
        main,
        "run_query",
        lambda sql: (
            [
                {
                    "fonte": "luce",
                    "attivo": "true",
                    "raw_table": "bollette_luce",
                    "header_table": "bollette_luce_header",
                    "dettaglio_table": "bollette_luce_dettaglio",
                }
            ]
            if "fonti_cliente" in sql
            else []
        ),
    )
    monkeypatch.setattr(main, "_api_cache_get", lambda key: None)
    monkeypatch.setattr(main, "_api_cache_put", lambda key, payload: None)
    return client.get("/api/fonti")


def test_fonti_drive_connection_configurata(client, monkeypatch, main):
    r = _get_fonti(client, monkeypatch, main, "cli-drive", "google_drive_connection")
    assert r.status_code == 200
    body = r.json()
    assert body["drive_connection"] == "google_drive_connection"
    assert body["fonti"][0]["fonte"] == "luce"


def test_fonti_drive_connection_assente(client, monkeypatch, main):
    r = _get_fonti(client, monkeypatch, main, "cli-nodrive", None)
    assert r.status_code == 200
    assert r.json()["drive_connection"] is None


# --- /api/admin/clienti/modifica: anagrafica cliente modificabile dall'admin ---
def _admin_header():
    return {"X-Forwarded-Preferred-Username": "admin@test"}


def _riga_cliente(**extra):
    riga = {
        "cliente_id": "cli-1",
        "nome": "Vecchio Nome",
        "nome_persona": None,
        "cognome": None,
        "email_personale": None,
        "telefono": None,
        "indirizzo": None,
        "drive_connection": "vecchia_conn",
    }
    riga.update(extra)
    return riga


def test_admin_modifica_cliente_ok(client, monkeypatch, main):
    calls: list[str] = []

    def run_query(sql):
        # l'audit asincrono scrive su audit_log con la stessa run_query:
        # non deve inquinare il conteggio SELECT/UPDATE del test
        if "audit_log" not in sql:
            calls.append(sql)
        return [_riga_cliente(nome_persona="Maria")]

    monkeypatch.setattr(main, "_ADMIN_IDENTITIES", {"admin@test"})
    monkeypatch.setattr(main, "run_query", run_query)
    r = client.post(
        "/api/admin/clienti/modifica",
        headers=_admin_header(),
        json={
            "cliente_id": "cli-1",
            "nome": "Nuovo Nome",
            "nome_persona": "Maria",
            "cognome": "D'Angelo",
            "email_personale": "maria@example.com",
            "telefono": "",
            "indirizzo": "",
            "drive_connection": "",
        },
    )
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    # campi cambiati rispetto alla riga attuale (mock)
    assert set(body["campi"]) == {
        "nome", "cognome", "email_personale", "drive_connection"
    }
    assert len(calls) == 2  # SELECT + UPDATE
    update = calls[1]
    assert "UPDATE" in update
    assert "'Nuovo Nome'" in update
    # apostrofo italiano raddoppiato da _esc_sql
    assert "'D''Angelo'" in update
    # i campi vuoti azzerano il valore (NULL)
    assert "drive_connection = NULL" in update
    assert "telefono = NULL" in update


def test_admin_modifica_cliente_404(client, monkeypatch, main):
    monkeypatch.setattr(main, "_ADMIN_IDENTITIES", {"admin@test"})
    monkeypatch.setattr(main, "run_query", lambda sql: [])
    r = client.post(
        "/api/admin/clienti/modifica",
        headers=_admin_header(),
        json={"cliente_id": "inesistente", "nome": "X"},
    )
    assert r.status_code == 404


def test_admin_modifica_cliente_email_non_valida(client, monkeypatch, main):
    monkeypatch.setattr(main, "_ADMIN_IDENTITIES", {"admin@test"})
    monkeypatch.setattr(main, "run_query", lambda sql: [_riga_cliente()])
    r = client.post(
        "/api/admin/clienti/modifica",
        headers=_admin_header(),
        json={"cliente_id": "cli-1", "nome": "X", "email_personale": "non-email"},
    )
    assert r.status_code == 400


def test_admin_modifica_cliente_nome_mancante(client, monkeypatch, main):
    monkeypatch.setattr(main, "_ADMIN_IDENTITIES", {"admin@test"})
    r = client.post(
        "/api/admin/clienti/modifica",
        headers=_admin_header(),
        json={"cliente_id": "cli-1", "nome": "  "},
    )
    assert r.status_code == 400


def test_admin_modifica_cliente_riservata_admin(client, monkeypatch, main):
    # senza header admin: _request_user() → "anonimo", non in _ADMIN_IDENTITIES
    monkeypatch.setattr(main, "_ADMIN_IDENTITIES", {"admin@test"})
    monkeypatch.setattr(main, "run_query", lambda sql: [_riga_cliente()])
    r = client.post(
        "/api/admin/clienti/modifica",
        json={"cliente_id": "cli-1", "nome": "X"},
    )
    assert r.status_code == 403
