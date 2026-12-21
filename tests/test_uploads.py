"""Test del flusso upload PDF da UI (metodo principale dal 21/12/2026):

- servizio backend/services/uploads.py (funzioni pure + Files API mockata);
- POST /api/etl/uploads: validazioni, quota documenti/mese del piano,
  verifica fonte↔PDF (il CONTENUTO di ogni PDF deve essere compatibile
  con la fonte selezionata: rifiuto a prova di errore se un PDF appartiene
  a un'altra fonte, anche di un fornitore comune come luce/gas),
  scrittura nel volume di staging;
- pulizia dei file caricati alla decisione di revisione (conferma/rigetto).

Nessuna dipendenza esterna: uploads_service, datasource e le dipendenze
bindate via bind() sono mockati con monkeypatch (pattern di test_api.py).
"""
from datetime import datetime, timedelta, timezone
import time

import backend.main as main
import backend.routers.etl as etl
from backend.services import uploads


# --- uploads service: is_upload_path / sanitize_file_name (funzioni pure) ---

def test_is_upload_path():
    up = "/Volumes/workspace/staging/uploads/luce/bolletta.pdf"
    assert uploads.is_upload_path(up) == up
    # Spark (binaryFile) può restituire la forma file://... nei file_path raw/cur
    assert uploads.is_upload_path(f"file://{up}") == up
    assert uploads.is_upload_path("https://drive.google.com/file/x.pdf") is None
    assert uploads.is_upload_path("/Volumes/workspace/raw/bolletta.pdf") is None
    assert uploads.is_upload_path(None) is None
    assert uploads.is_upload_path("") is None
    assert uploads.is_upload_path("/Volumes/altro_catalog/staging/uploads/gas/a.pdf") is not None


def test_sanitize_file_name():
    # nessun path traversal: basename + caratteri ostili → '_'
    assert uploads.sanitize_file_name("../../etc/passwd") == "passwd"
    assert "/" not in uploads.sanitize_file_name("a/b.pdf")
    assert "\\" not in uploads.sanitize_file_name("a\\b.pdf")
    assert "#" not in uploads.sanitize_file_name("bolletta #2.pdf")
    assert uploads.sanitize_file_name(None) == "documento.pdf"
    assert uploads.sanitize_file_name("   ") == "documento.pdf"


# --- uploads service: Files API mockata ---

class _FakeFiles:
    """Files API fake con la firma delle versioni recenti dell'SDK (0.122):
    list_directory_contents(directory_path=...), upload con contents
    BinaryIO, voci come dizionari con last_modified epoch in MILLISECONDI."""

    def __init__(self, entries=()):
        self.entries = [dict(e) for e in entries]

    def list_directory_contents(self, **kw):
        return [dict(e) for e in self.entries]

    def upload(self, file_path="", contents=None, **kw):
        data = contents.getvalue() if hasattr(contents, "getvalue") else contents
        self.entries.append({
            "path": file_path,
            "name": file_path.rsplit("/", 1)[-1],
            "is_directory": False,
            "file_size": len(data),
            "last_modified": int(time.time() * 1000),
        })

    def delete(self, file_path=""):
        if not any(e["path"] == file_path for e in self.entries):
            raise FileNotFoundError(file_path)
        self.entries = [e for e in self.entries if e["path"] != file_path]


class _FakeClient:
    def __init__(self, files):
        self.files = files

    @property
    def api_client(self):
        return self

    def do(self, method, path, **kw):
        raise AssertionError("fallback REST non atteso nei test unitari")


def _fake_fs(monkeypatch, entries=()):
    """Sostituisce get_client() del servizio con un client fake: ritorna
    il _FakeFiles su cui ispezionare lo stato del volume."""
    fx = _FakeFiles(entries)
    client = _FakeClient(fx)
    monkeypatch.setattr(uploads, "get_client", lambda: client)
    return fx


def test_epoch_sec_forme_diverse():
    # l'SDK recente restituisce epoch in MILLISECONDI, versioni vecchie
    # datetime o stringhe ISO: tutte le forme devono diventare secondi
    ms = 1797890728000
    assert abs(uploads._epoch_sec(ms) - 1797890728.0) < 1.0
    assert abs(uploads._epoch_sec(1797890728) - 1797890728.0) < 1.0  # secondi
    d = datetime(2026, 12, 21, tzinfo=timezone.utc)
    assert abs(uploads._epoch_sec(d) - d.timestamp()) < 1.0
    d_naive = datetime(2026, 12, 21)  # naive → trattato come UTC
    assert abs(uploads._epoch_sec(d_naive) - d.timestamp()) < 1.0
    assert uploads._epoch_sec("2026-12-21T00:00:00Z") is not None
    assert uploads._epoch_sec("pippo") is None
    assert uploads._epoch_sec(None) is None


def test_list_entries_firma_sdk_storica(monkeypatch):
    # SDK vecchie usavano path= invece di directory_path=: _list_entries
    # deve provarle entrambe senza rompersi
    visti = {}

    class _OldSdkFiles:
        def list_directory_contents(self, path=""):
            visti["path"] = path
            return [{"path": f"{path}/a.pdf", "is_directory": False}]

    monkeypatch.setattr(uploads, "get_client", lambda: _FakeClient(_OldSdkFiles()))
    voci = uploads._list_entries("/Volumes/workspace/staging/uploads/luce")
    assert visti == {"path": "/Volumes/workspace/staging/uploads/luce"}
    assert voci[0]["path"] == "/Volumes/workspace/staging/uploads/luce/a.pdf"


def test_put_upload_distinzione_collisione(monkeypatch):
    # lo stesso nome non deve SOVRASCRIVERE un file già nel volume: il
    # secondo caricamento diventa nome_1.pdf (identità file_path diversa)
    fx = _fake_fs(monkeypatch)
    p1 = uploads.put_upload("workspace", "luce", "bolletta.pdf", b"%PDF-1")
    p2 = uploads.put_upload("workspace", "luce", "bolletta.pdf", b"%PDF-2")
    p3 = uploads.put_upload("workspace", "luce", "bolletta.pdf", b"%PDF-3")
    assert p1 == "/Volumes/workspace/staging/uploads/luce/bolletta.pdf"
    assert p2 == "/Volumes/workspace/staging/uploads/luce/bolletta_1.pdf"
    assert p3 == "/Volumes/workspace/staging/uploads/luce/bolletta_2.pdf"
    assert len(fx.entries) == 3  # nessuna sovrascrittura


def test_delete_uploads_solo_percorsi_volume(monkeypatch):
    up = "/Volumes/workspace/staging/uploads/luce/bolletta.pdf"
    fx = _fake_fs(monkeypatch, entries=[{"path": up, "is_directory": False, "last_modified": 0}])
    # i file Drive NON sono toccati; gli upload (anche file://) sì
    assert uploads.delete_uploads([
        "https://drive.google.com/x.pdf",
        f"file://{up}",
        None,
        up,
    ]) == 1
    assert fx.entries == []


def test_delete_upload_mai_raise(monkeypatch):
    class _Broken:
        def delete(self, file_path=""):
            raise RuntimeError("boom")

    monkeypatch.setattr(uploads, "get_client", lambda: _FakeClient(_Broken()))
    # best-effort: un errore della Files API resta False, senza raise
    assert uploads.delete_upload("/Volumes/workspace/staging/uploads/luce/a.pdf") is False


def test_purge_old_uploads_elimina_solo_scaduti(monkeypatch):
    base = "/Volumes/workspace/staging/uploads/luce"
    vecchio_ms = int(
        (datetime.now(timezone.utc) - timedelta(days=uploads.UPLOAD_TTL_DAYS + 1)).timestamp() * 1000
    )
    fresco_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    fx = _fake_fs(monkeypatch, entries=[
        {"path": f"{base}/vecchio.pdf", "is_directory": False, "last_modified": vecchio_ms},
        {"path": f"{base}/fresco.pdf", "is_directory": False, "last_modified": fresco_ms},
        {"path": f"{base}/cartella", "is_directory": True, "last_modified": vecchio_ms},
    ])
    assert uploads.purge_old_uploads("workspace", "luce") == 1
    percorsi = [e["path"] for e in fx.entries]
    assert f"{base}/vecchio.pdf" not in percorsi
    assert f"{base}/fresco.pdf" in percorsi
    assert f"{base}/cartella" in percorsi  # le directory non sono toccate


# --- POST /api/etl/uploads: validazioni, quota piano, scrittura volume ---

def _ctx_fake(**over):
    ctx = {
        "cliente_id": "c1",
        "nome": "Cliente Test",
        "catalog": "workspace",
        "piano": None,
        "fonti": {
            "luce": {
                "raw_table": "bollette_luce",
                "header_table": "bollette_luce_header",
                "dettaglio_table": "bollette_luce_dettaglio",
                "fornitore_col": "fornitore",
            }
        },
        "tipi": {"luce": {"header_table": "workspace.cur.bollette_luce_header"}},
        "max_fonti": None,
        "fonti_eccessive": 0,
    }
    ctx.update(over)
    return ctx


def _mock_etl_deps(monkeypatch, ctx, n_mese=None):
    """Mocka le dipendenze bindate del router etl e il servizio upload.

    Ritorna la lista dove l'endpoint registra i put_upload effettuati."""
    monkeypatch.setattr(etl, "_ctx_cliente", lambda request: ctx)
    monkeypatch.setattr(etl, "_rate_limit", lambda *a, **k: 0)
    monkeypatch.setattr(etl, "_audit", lambda *a, **k: None)
    monkeypatch.setattr(etl, "_request_user", lambda request: "utente@test")
    monkeypatch.setattr(etl, "_client_ip", lambda request: "127.0.0.1")
    scritti = []

    def _fake_put(catalog, fonte, name, data):
        scritti.append((catalog, fonte, name, data))
        return f"/Volumes/{catalog}/staging/uploads/{fonte}/{name}"

    monkeypatch.setattr(etl.uploads_service, "put_upload", _fake_put)
    monkeypatch.setattr(etl.uploads_service, "purge_old_uploads", lambda catalog, fonte: 0)
    if n_mese is not None:
        # run_query restituisce STRINGHE (Format.JSON_ARRAY): il cast int()
        # nel backend è obbligatorio, il mock riproduce il comportamento reale
        monkeypatch.setattr(etl, "run_query", lambda sql: [{"n": str(n_mese)}])
    return scritti


def test_upload_pdf_ok(client, monkeypatch):
    scritti = _mock_etl_deps(monkeypatch, _ctx_fake())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[("files", ("bolletta.pdf", b"%PDF-1.4 finto", "application/pdf"))],
    )
    assert r.status_code == 200
    body = r.json()
    assert body["caricati"] == 1
    assert body["purgati"] == 0
    assert body["percorsi"] == ["/Volumes/workspace/staging/uploads/luce/bolletta.pdf"]
    assert scritti == [("workspace", "luce", "bolletta.pdf", b"%PDF-1.4 finto")]


def test_upload_multipli_pdf_ok(client, monkeypatch):
    scritti = _mock_etl_deps(monkeypatch, _ctx_fake())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[
            ("files", ("a.pdf", b"%PDF-1", "application/pdf")),
            ("files", ("b.pdf", b"%PDF-2", "application/pdf")),
        ],
    )
    assert r.status_code == 200
    assert r.json()["caricati"] == 2
    assert [s[2] for s in scritti] == ["a.pdf", "b.pdf"]


def test_upload_fonte_non_attiva_400(client, monkeypatch):
    _mock_etl_deps(monkeypatch, _ctx_fake())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "gas"},  # gas non è tra le fonti attive del ctx
        files=[("files", ("a.pdf", b"%PDF", "application/pdf"))],
    )
    assert r.status_code == 400


def test_upload_magic_number_non_pdf_400(client, monkeypatch):
    _mock_etl_deps(monkeypatch, _ctx_fake())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[("files", ("a.pdf", b"<html>non un pdf</html>", "application/pdf"))],
    )
    assert r.status_code == 400


def test_upload_estensione_sbagliata_400(client, monkeypatch):
    _mock_etl_deps(monkeypatch, _ctx_fake())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[("files", ("a.txt", b"%PDF", "text/plain"))],
    )
    assert r.status_code == 400


def test_upload_quota_piano_429(client, monkeypatch):
    ctx = _ctx_fake(piano={"piano_id": "base", "max_documenti_mese": 5})
    _mock_etl_deps(monkeypatch, ctx, n_mese=4)  # 4 documenti + 2 PDF > 5
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[
            ("files", ("a.pdf", b"%PDF", "application/pdf")),
            ("files", ("b.pdf", b"%PDF", "application/pdf")),
        ],
    )
    assert r.status_code == 429
    assert "piano" in r.json()["detail"]


def test_upload_quota_piano_entro_limite_ok(client, monkeypatch):
    ctx = _ctx_fake(piano={"piano_id": "base", "max_documenti_mese": 5})
    scritti = _mock_etl_deps(monkeypatch, ctx, n_mese=4)  # 4 + 1 = 5 ≤ 5
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[("files", ("a.pdf", b"%PDF", "application/pdf"))],
    )
    assert r.status_code == 200
    assert len(scritti) == 1


# --- Verifica fonte↔PDF: ogni PDF caricato deve appartenere alla fonte
# selezionata (PDF VERI generati con reportlab, testo estratto con pypdf —
# lo stesso parser del backend e del notebook 01) ---

from io import BytesIO


def _pdf_con_testo(testo: str) -> bytes:
    """PDF vero (reportlab) con il testo dato su una riga: il backend lo
    legge con pypdf come farebbe con una bolletta reale."""
    from reportlab.pdfgen import canvas

    buf = BytesIO()
    c = canvas.Canvas(buf)
    for i, riga in enumerate(testo.split("\n")):
        c.drawString(72, 800 - 20 * i, riga)
    c.save()
    return buf.getvalue()


# Registri fornitori di test: come nel config reale, luce e gas condividono
# gli stessi fornitori (octopus/enel) — il caso che rendeva possibile
# caricare un PDF gas come luce ed estrarlo in silenzio con lo schema luce.
_REGISTRI = {
    "luce": {
        "octopus": {"keywords": ["octopus"]},
        "enel": {"keywords": ["enel", "servizio elettrico nazionale"]},
    },
    "gas": {
        "octopus": {"keywords": ["octopus"]},
        "enel": {"keywords": ["enel"]},
    },
    "acqua": {"san_tammaro_idrico": {"keywords": ["servizio idrico"]}},
    "tari": {"san_tammaro": {"keywords": ["tassa sui rifiuti"]}},
}


def _ctx_fake_registri():
    """ctx con più fonti attive, ciascuna col suo registro fornitori."""
    return _ctx_fake(fonti={
        f: {
            "raw_table": f"t_{f}",
            "header_table": f"t_{f}_header",
            "dettaglio_table": f"t_{f}_dettaglio",
            "fornitore_col": "fornitore",
            "fornitori": reg,
        }
        for f, reg in _REGISTRI.items()
    })


_PDF_LUCE = _pdf_con_testo(
    "Octopus Energy Italia\nPOD: IT001E12345678\nConsumo periodo: 150 kWh"
)
_PDF_GAS = _pdf_con_testo(
    "Octopus Energy Italia\nPOD: IT012G87654321\nConsumo periodo: 120 Smc"
)
_PDF_ACQUA = _pdf_con_testo(
    "Comune di San Tammaro - servizio idrico integrato"
)


def test_testo_pdf_estrae_e_degrada():
    assert "octopus" in etl._testo_pdf(_PDF_LUCE).lower()
    # PDF corrotto (magic %PDF ma contenuto non leggibile): testo vuoto,
    # nessuna eccezione
    assert etl._testo_pdf(b"%PDF-1.7 corrotto") == ""


def test_verifica_fonte_pdf_casi_puri():
    # luce/gas condividono octopus+enel: la verifica discrimina sul contenuto
    ok, _ = etl._verifica_fonte_pdf(
        "Octopus POD IT001E1 kWh energia elettrica", "luce", _REGISTRI
    )
    assert ok
    ok, _ = etl._verifica_fonte_pdf(
        "Octopus POD IT012G1 Smc metano", "gas", _REGISTRI
    )
    assert ok
    # gas sotto luce: contraddizione netta (POD G) → rifiuto con la fonte giusta
    ok, motivo = etl._verifica_fonte_pdf(
        "Octopus POD IT012G1 Smc metano", "luce", _REGISTRI
    )
    assert not ok and "gas" in motivo
    # fornitore comune ma contenuto senza evidenze (no POD/unità): ambiguo
    # → rifiuto (mai istruzioni sbagliate per uncertezza)
    ok, motivo = etl._verifica_fonte_pdf("octopus nota informativa", "luce", _REGISTRI)
    assert not ok and "non distinguibile" in motivo
    # PDF di un'altra fonte non condivisa → rifiuto con suggerimento
    ok, motivo = etl._verifica_fonte_pdf("servizio idrico", "luce", _REGISTRI)
    assert not ok and "acqua" in motivo
    ok, _ = etl._verifica_fonte_pdf("servizio idrico", "acqua", _REGISTRI)
    assert ok
    # fornitore di nessuna fonte / testo assente / fonte senza registro
    ok, motivo = etl._verifica_fonte_pdf("fornetta meridiana", "luce", _REGISTRI)
    assert not ok and "non riconosciuto" in motivo
    ok, motivo = etl._verifica_fonte_pdf("", "luce", _REGISTRI)
    assert not ok and "non estraibile" in motivo
    ok, _ = etl._verifica_fonte_pdf("qualsiasi testo", "luce", {})
    assert ok


def test_upload_pdf_luce_sotto_luce_ok(client, monkeypatch):
    scritti = _mock_etl_deps(monkeypatch, _ctx_fake_registri())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[("files", ("bolletta_luce.pdf", _PDF_LUCE, "application/pdf"))],
    )
    assert r.status_code == 200
    assert r.json()["caricati"] == 1
    assert len(scritti) == 1


def test_upload_pdf_gas_sotto_luce_rifiutato(client, monkeypatch):
    # il caso d'errore temuto: bolletta GAS caricata per sbaglio come luce
    # (octopus è fornitore di entrambe) → 400, NESSUN file scritto
    scritti = _mock_etl_deps(monkeypatch, _ctx_fake_registri())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[("files", ("bolletta_gas.pdf", _PDF_GAS, "application/pdf"))],
    )
    assert r.status_code == 400
    assert "gas" in r.json()["detail"]
    assert scritti == []  # tutto-o-niente: nessun file nel volume


def test_upload_pdf_acqua_sotto_luce_rifiutato(client, monkeypatch):
    scritti = _mock_etl_deps(monkeypatch, _ctx_fake_registri())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[("files", ("bolletta_acqua.pdf", _PDF_ACQUA, "application/pdf"))],
    )
    assert r.status_code == 400
    assert "acqua" in r.json()["detail"]
    assert scritti == []


def test_upload_fornitore_sconosciuto_rifiutato(client, monkeypatch):
    pdf = _pdf_con_testo("Fornetta Meridiana spa - fattura 99 euro")
    scritti = _mock_etl_deps(monkeypatch, _ctx_fake_registri())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[("files", ("sconosciuto.pdf", pdf, "application/pdf"))],
    )
    assert r.status_code == 400
    assert "non riconosciuto" in r.json()["detail"]
    assert scritti == []


def test_upload_ambiguo_luce_gas_rifiutato(client, monkeypatch):
    # octopus ma senza POD/unità nel testo: impossibile dire luce o gas
    # → rifiuto (fail-safe), MAI estrazione con istruzioni incerte
    pdf = _pdf_con_testo("Octopus Energy Italia - nota informativa")
    scritti = _mock_etl_deps(monkeypatch, _ctx_fake_registri())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[("files", ("nota.pdf", pdf, "application/pdf"))],
    )
    assert r.status_code == 400
    assert "non distinguibile" in r.json()["detail"]
    assert scritti == []


def test_upload_pdf_corrotto_rifiutato(client, monkeypatch):
    scritti = _mock_etl_deps(monkeypatch, _ctx_fake_registri())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[("files", ("rotto.pdf", b"%PDF-1.7 corrotto", "application/pdf"))],
    )
    assert r.status_code == 400
    assert "non estraibile" in r.json()["detail"]
    assert scritti == []


def test_upload_tutto_o_niente_un_pdf_cattivo_blocca_tutti(client, monkeypatch):
    # 2 PDF per fonti diverse nello stesso caricamento: quello sbagliato
    # blocca TUTTO (nessun file parziale nel volume, nessuna elaborazione
    # con istruzioni sbagliate)
    scritti = _mock_etl_deps(monkeypatch, _ctx_fake_registri())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[
            ("files", ("bolletta_luce.pdf", _PDF_LUCE, "application/pdf")),
            ("files", ("bolletta_gas.pdf", _PDF_GAS, "application/pdf")),
        ],
    )
    assert r.status_code == 400
    assert "bolletta_gas.pdf" in r.json()["detail"]
    assert scritti == []


def test_upload_fonte_senza_registro_verifica_saltata(client, monkeypatch):
    # ctx senza fornitori nel config (pre-modifica/ambienti minimi): la
    # verifica è impossibile e l'upload resta ammesso (compatibilità)
    pdf = _pdf_con_testo("Documento qualsiasi senza fornitore")
    scritti = _mock_etl_deps(monkeypatch, _ctx_fake())
    r = client.post(
        "/api/etl/uploads",
        data={"fonte": "luce"},
        files=[("files", ("qualsiasi.pdf", pdf, "application/pdf"))],
    )
    assert r.status_code == 200
    assert len(scritti) == 1


# --- Revisione: i file caricati via UI escono dal volume alla decisione ---

def _mock_revisione_deps(monkeypatch, ctx):
    eliminati = []
    monkeypatch.setattr(main, "_ctx_cliente", lambda request: ctx)
    monkeypatch.setattr(main, "_audit", lambda *a, **k: None)
    monkeypatch.setattr(main, "_invalidate_analisi", lambda cid: None)

    def _fake_delete(fps):
        eliminati.extend(fps)
        return sum(1 for p in eliminati if uploads.is_upload_path(p))

    monkeypatch.setattr(main.uploads_service, "delete_uploads", _fake_delete)
    sqls = []
    monkeypatch.setattr(main, "run_query", lambda sql: sqls.append(sql) or [])
    return eliminati, sqls


def test_conferma_elimina_solo_upload_volume(client, monkeypatch, main):
    eliminati, sqls = _mock_revisione_deps(monkeypatch, _ctx_fake())
    r = client.post("/api/revisione/conferma", json={"conferme": [
        {"bk": None, "fonte": "luce", "file_path": "/Volumes/workspace/staging/uploads/luce/bolletta.pdf"},
        {"bk": "abc", "fonte": "luce", "file_path": "https://drive.google.com/x.pdf"},
    ]})
    assert r.status_code == 200
    assert r.json()["confermati"] == 2
    # la cancellazione è richiesta per TUTTI i file_path decisi: il servizio
    # isola da solo i percorsi volume (i file Drive restano al loro posto)
    assert sorted(eliminati) == [
        "/Volumes/workspace/staging/uploads/luce/bolletta.pdf",
        "https://drive.google.com/x.pdf",
    ]
    assert r.json()["upload_eliminati"] == 1
    # la MERGE della revisione è comunque stata eseguita
    assert sqls and "MERGE INTO" in sqls[0]


def test_rigetta_elimina_upload(client, monkeypatch, main):
    eliminati, _ = _mock_revisione_deps(monkeypatch, _ctx_fake())
    r = client.post("/api/revisione/rigetta", json={"conferme": [
        {"bk": None, "fonte": "luce", "file_path": "/Volumes/workspace/staging/uploads/luce/altro.pdf"},
    ]})
    assert r.status_code == 200
    assert r.json()["rigettati"] == 1
    assert r.json()["upload_eliminati"] == 1
    assert eliminati == ["/Volumes/workspace/staging/uploads/luce/altro.pdf"]
