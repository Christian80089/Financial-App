"""Test del consuntivo budget vs speso (routers/budget.py) con TestClient.

Nessun Databricks reale: run_query è mockata per restituire le righe che
la SQL di produzione produrrebbe (fonti GIÀ normalizzate allo stile della
tabella budget, perché la normalizzazione avviene DENTRO la query). I test
verificano:

- la SQL dello speso filtra le uscite (v.tipo = 'uscita': lo stipendio e
  le altre entrate non sono "speso") e normalizza la fonte della view
  ('bollette_luce' → 'luce', 'spese_condominio' → 'condominio'): il merge
  budget ↔ speso per fonte deve combaciare;
- la SQL aggrega per fonte sull'intera finestra (nessun filtro
  fornitore/fornitura) e non usa più l'alias rotto 's.fonte' (regressione
  dell'UNRESOLVED_COLUMN che mandava in errore l'endpoint);
- il merge in Python: fonti mensili (speso del mese), fonti annuali
  (speso dell'anno), fonti senza budget ('senza_budget'), totale
  complessivo del mese;
- le soglie di stato (senza budget / ≤80% / 80-100% / >100%), allineate
  al frontend (lib/budget.mjs) e alle dashboard;
- i parametri di filtro della dashboard (fornitore/fornitura/anno), se
  presenti sulla richiesta, NON alterano il consuntivo.
"""

import pytest


# --- Fixture: dipendenze del router mockate (pattern di bind() di main) ---
@pytest.fixture()
def budget_mock(main, monkeypatch):
    """Router budget con dipendenze deterministiche e run_query finta.

    Restituisce un dict con il modulo e la lista delle SQL eseguite, per
    poterne verificare il contenuto.
    """
    import backend.routers.budget as budget

    sql_eseguite: list[str] = []
    ctx = {"cliente_id": "test-budget", "catalog": "workspace"}

    def fake_ctx(_request):
        return ctx

    budget_righe: list[dict] = []
    speso_righe: list[dict] = []

    def fake_run_query(sql):
        sql_eseguite.append(sql)
        if "budget_mensile" in sql:
            return [dict(r) for r in budget_righe]
        return [dict(r) for r in speso_righe]

    monkeypatch.setattr(budget, "_ctx_cliente", fake_ctx)
    monkeypatch.setattr(budget, "_confermato_sql", lambda _ctx, cond: f"AND ({cond})")
    monkeypatch.setattr(budget, "_storico_filtro", lambda _ctx, _col: "")
    # Tabella budget ricavata dal ctx del cliente (separazione per catalog):
    # il mock ctx qui sotto usa catalog=workspace, quindi la SQL gira su
    # workspace.staging.budget_mensile come prima.
    monkeypatch.setattr(
        budget,
        "_budget_annuali",
        {"tari", "condominio", "aci", "acqua", "assicurazioni"},
    )
    monkeypatch.setattr(budget, "_esc_sql", lambda s: str(s))
    monkeypatch.setattr(budget, "_api_cache_get", lambda _k: None)
    monkeypatch.setattr(budget, "_api_cache_put", lambda _k, _v: None)
    monkeypatch.setattr(budget, "run_query", fake_run_query)
    return {
        "modulo": budget,
        "sql": sql_eseguite,
        "ctx": ctx,
        "budget_righe": budget_righe,
        "speso_righe": speso_righe,
    }


def _get(client, **params):
    return client.get("/api/budget/consumo", params=params)


def _senza_generated_at(payload):
    return {k: v for k, v in payload.items() if k != "generated_at"}


# --- Merge budget ↔ speso ---
def test_consumo_fonte_mensile_usa_speso_del_mese(client, budget_mock):
    budget_mock["budget_righe"].extend(
        [
            {"fonte": "luce", "mese": 11, "budget_eur": 100},
            {"fonte": "totale", "mese": 11, "budget_eur": 300},
        ]
    )
    budget_mock["speso_righe"].extend(
        [
            {"fonte": "luce", "finestra": "mese", "speso": 43.78},
            {"fonte": "luce", "finestra": "anno", "speso": 60.0},
        ]
    )
    r = _get(client, anno=2026, mese=11)
    assert r.status_code == 200
    body = r.json()
    riga = next(x for x in body["righe"] if x["fonte"] == "luce")
    # fonte mensile: conta la finestra 'mese' (43.78), NON quella dell'anno
    assert riga["tipo"] == "mensile"
    assert riga["budget_eur"] == 100
    assert riga["speso_eur"] == 43.78
    assert riga["residuo_eur"] == 56.22
    assert riga["utilizzo_pct"] == 43.8
    assert riga["stato"] == "sotto"
    # il totale complessivo del mese somma SOLO la finestra 'mese'
    assert body["totale"]["budget_eur"] == 300
    assert body["totale"]["derivato"] is False  # tetto esplicito, non stima
    assert body["totale"]["speso_eur"] == 43.78
    assert body["n"] == 1


def test_consumo_fonte_annuale_usa_speso_dell_anno(client, budget_mock):
    budget_mock["budget_righe"].append({"fonte": "tari", "mese": 0, "budget_eur": 400})
    budget_mock["speso_righe"].extend(
        [
            {"fonte": "tari", "finestra": "anno", "speso": 250.0},
            {"fonte": "tari", "finestra": "mese", "speso": 30.0},
        ]
    )
    body = _get(client, anno=2026, mese=11).json()
    riga = next(x for x in body["righe"] if x["fonte"] == "tari")
    # fonte annuale: conta la finestra 'anno' (250), non il solo mese
    assert riga["tipo"] == "annuale"
    assert riga["budget_eur"] == 400
    assert riga["speso_eur"] == 250.0
    assert riga["residuo_eur"] == 150.0
    assert riga["utilizzo_pct"] == 62.5
    assert riga["stato"] == "sotto"
    # il mese (30) resta nel totale complessivo del mese
    assert body["totale"]["speso_eur"] == 30.0


def test_consumo_totale_derivato_dai_budget_fonti(client, budget_mock):
    """Senza tetto esplicito il complessivo è la stima dai budget delle fonti:
    mensili interi + 1/12 degli annuali, marcata 'derivato' in UI."""
    budget_mock["budget_righe"].extend(
        [
            {"fonte": "luce", "mese": 11, "budget_eur": 100},
            {"fonte": "tari", "mese": 0, "budget_eur": 360},
        ]
    )
    budget_mock["speso_righe"].append({"fonte": "luce", "finestra": "mese", "speso": 30.0})
    body = _get(client, anno=2026, mese=11).json()
    tot = body["totale"]
    assert tot["derivato"] is True
    assert tot["budget_eur"] == 130.0  # 100 (mensile) + 360/12 (annuale)
    assert tot["speso_eur"] == 30.0
    assert tot["residuo_eur"] == 100.0
    assert tot["utilizzo_pct"] == 23.1
    assert tot["stato"] == "sotto"


def test_consumo_fonte_con_spesa_senza_budget(client, budget_mock):
    budget_mock["budget_righe"].append({"fonte": "totale", "mese": 11, "budget_eur": 300})
    budget_mock["speso_righe"].append({"fonte": "internet", "finestra": "mese", "speso": 29.99})
    body = _get(client, anno=2026, mese=11).json()
    assert body["n"] == 1
    riga = body["righe"][0]
    assert riga["fonte"] == "internet"
    assert riga["tipo"] == "mensile"
    assert riga["budget_eur"] is None
    assert riga["speso_eur"] == 29.99
    assert riga["residuo_eur"] is None
    assert riga["utilizzo_pct"] is None
    assert riga["stato"] == "senza_budget"


def test_consumo_nessun_budget_nessuna_spesa_payload_vuoto(client, budget_mock):
    body = _get(client, anno=2026, mese=11).json()
    assert body["righe"] == []
    assert body["n"] == 0
    assert body["totale"]["budget_eur"] is None
    assert body["totale"]["stato"] == "senza_budget"


def test_consumo_fonte_annuale_senza_budget_finestra_anno(client, budget_mock):
    budget_mock["speso_righe"].append({"fonte": "assicurazioni", "finestra": "anno", "speso": 400.0})
    body = _get(client, anno=2026, mese=11).json()
    riga = next(x for x in body["righe"] if x["fonte"] == "assicurazioni")
    assert riga["tipo"] == "annuale"
    assert riga["stato"] == "senza_budget"
    assert riga["speso_eur"] == 400.0


# --- Soglie di stato (allineate a lib/budget.mjs e alle dashboard) ---
def test_stato_soglie_allineate_al_frontend(budget_mock):
    stato = budget_mock["modulo"]._stato
    assert stato(None, 10) == "senza_budget"  # nessun budget
    assert stato(0, 10) == "senza_budget"  # budget 0 o negativo
    assert stato(100, 0) == "sotto"  # spesa nulla
    assert stato(100, 79.99) == "sotto"  # fino all'80% escluso
    assert stato(100, 80) == "vicino"  # 80% esatto incluso
    assert stato(100, 100) == "vicino"  # 100% NON è superato
    assert stato(100, 100.01) == "superato"  # oltre il budget


# --- SQL dello speso: filtro uscite, normalizzazione fonte, aggregazione
#     per fonte sull'intera finestra (nessun filtro fornitore/fornitura) ---
def test_speso_sql_filtra_uscite_e_normalizza_fonte(budget_mock):
    budget = budget_mock["modulo"]
    sql = budget._speso_sql(budget_mock["ctx"], 2026, 11)
    # le entrate (stipendio) non sono "speso": solo v.tipo = 'uscita'
    assert "v.tipo = 'uscita'" in sql
    # la view nomina le fonti come le tabelle: la SQL normalizza allo
    # stile della tabella budget, così il merge per fonte combacia
    assert "regexp_replace" in sql
    assert "bollette_" in sql and "costi_" in sql and "polizze_" in sql
    assert "spese_condominio" in sql and "'condominio'" in sql
    # due finestre in un solo statement: mese per le fonti mensili,
    # anno per quelle annuali
    assert "'mese' AS finestra" in sql and "'anno' AS finestra" in sql
    assert sql.count("vw_overview_entrate_uscite") == 2
    # aggregato per fonte sull'intera finestra: NESSUN filtro di
    # fornitore/fornitura, il consuntivo è sul totale della fonte
    assert "fornitore" not in sql.lower()
    # regressione: l'alias 's.fonte' (subquery senza alias) rompeva la
    # query a runtime con UNRESOLVED_COLUMN
    assert "s.fonte" not in sql
    assert "WHERE fonte IS NOT NULL" in sql


# --- I filtri della dashboard NON alterano il consuntivo ---
def test_parametri_filtro_ignorati_consuntivo_invariato(client, budget_mock):
    budget_mock["budget_righe"].extend(
        [
            {"fonte": "luce", "mese": 11, "budget_eur": 100},
            {"fonte": "gas", "mese": 11, "budget_eur": 80},
            {"fonte": "totale", "mese": 11, "budget_eur": 300},
        ]
    )
    budget_mock["speso_righe"].extend(
        [
            {"fonte": "luce", "finestra": "mese", "speso": 43.78},
            {"fonte": "gas", "finestra": "mese", "speso": 60.0},
        ]
    )
    r1 = _get(client, anno=2026, mese=11)
    r2 = _get(
        client,
        anno=2026,
        mese=11,
        fornitore="Enel",
        fornitura="IT001E00000000",
        selAnni="2025",
    )
    assert r1.status_code == 200 and r2.status_code == 200
    # stesso consuntivo, parametri di filtro ignorati (solo anno e mese
    # decidono il periodo)
    assert _senza_generated_at(r1.json()) == _senza_generated_at(r2.json())
    # e la SQL dello speso è IDENTICA nelle due chiamate: nessun filtro
    # entra mai nel consuntivo, che resta sul totale della fonte
    sql_speso = [s for s in budget_mock["sql"] if "vw_overview_entrate_uscite" in s]
    assert len(sql_speso) == 2 and sql_speso[0] == sql_speso[1]


# --- Validazione dell'input ---
def test_consumo_anno_mese_non_validi_400(client, budget_mock):
    assert _get(client, anno=1999, mese=11).status_code == 400
    assert _get(client, anno=2101, mese=11).status_code == 400
    assert _get(client, anno=2026, mese=0).status_code == 400
    assert _get(client, anno=2026, mese=13).status_code == 400
