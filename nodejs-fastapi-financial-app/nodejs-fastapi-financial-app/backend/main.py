# --- diagnostics bootstrap: install crash/exception logging before app code ---
import os as _diag_os
import sys as _diag_sys

_diag_dir = _diag_os.path.dirname(_diag_os.path.abspath(__file__))
if _diag_dir not in _diag_sys.path:
    _diag_sys.path.insert(0, _diag_dir)
import app_diagnostics  # noqa: E402

app_diagnostics.install_diagnostics()
# --- end diagnostics bootstrap ---

import json
import logging
import os
import time
from datetime import datetime, timezone
from typing import Any

from databricks.sdk import WorkspaceClient
from databricks.sdk.service.sql import Disposition, Format, StatementState
from fastapi import FastAPI, HTTPException, Request
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

# --- Logging Setup ---
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s"
)
logger = logging.getLogger(__name__)

app = FastAPI(title="Dashboard Finanze: Bollette Luce, Gas, Acqua, TARI, Condominio, Costi ACI, Stipendio ed Estratti Conto")

# --- Databricks / Unity Catalog config ---
CATALOG = os.environ.get("BOLLETTE_CATALOG", "workspace")
CACHE_TTL_SECONDS = 300

# Configurazione per tipo (luce / gas / acqua / tari / condominio / aci / stipendio): tabelle curate
# di destinazione e colonne di header e dettaglio. Bollette (luce/gas/acqua): voci
# di costo; TARI: voci di costo dell'avviso; ACI: voci del versamento bollo auto;
# stipendio: voci busta paga.
_TIPI: dict[str, dict[str, str]] = {
    "luce": {
        "header_table": f"{CATALOG}.cur.bollette_luce_header",
        "detail_table": f"{CATALOG}.cur.bollette_luce_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, numero_fattura, codice_fornitura,
  codice_pod, cliente_nome, indirizzo_fatturazione,
  data_fattura, periodo_inizio, periodo_fine,
  data_scadenza_pagamento, data_scadenza_offerta,
  importo_totale_da_pagare_eur, potenza_impegnata_kw,
  consumo_fatturato_kwh, consumo_annuo_kwh, nome_offerta,
  metodo_pagamento, mercato, tipologia_cliente
""",
    },
    "gas": {
        "header_table": f"{CATALOG}.cur.bollette_gas_header",
        "detail_table": f"{CATALOG}.cur.bollette_gas_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, numero_fattura, codice_fornitura,
  codice_pod, categoria_uso, matricola_contatore, cliente_nome,
  indirizzo_fatturazione, data_fattura, periodo_inizio, periodo_fine,
  data_scadenza_pagamento, data_scadenza_offerta,
  importo_totale_da_pagare_eur, consumo_fatturato_effettivo_smc,
  consumo_fatturato_stimato_smc, consumo_annuo_stimato_smc, nome_offerta,
  metodo_pagamento, mercato, tipologia_cliente
""",
    },
    # Acqua: bollette del servizio idrico integrato (Comune di San Tammaro).
    "acqua": {
        "header_table": f"{CATALOG}.cur.bollette_acqua_header",
        "detail_table": f"{CATALOG}.cur.bollette_acqua_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, numero_fattura, codice_cliente,
  cliente_nome, indirizzo_fornitura, tipologia_fattura, tipologia_tariffa,
  matricola_contatore, data_fattura, periodo_inizio, periodo_fine,
  data_scadenza_pagamento, importo_totale_da_pagare_eur, metodo_pagamento,
  consumo_fatturato_effettivo_mc, consumo_fatturato_stimato_mc,
  consumo_totale_fatturato_mc, consumo_medio_annuo_stimato_mc
""",
    },
    # TARI: avvisi di pagamento tassa rifiuti (Comune di San Tammaro).
    # numero_avviso e data_avviso sono aliasati come numero_fattura/data_fattura
    # così la dashboard bollette del frontend li riusa senza modifiche.
    "tari": {
        "header_table": f"{CATALOG}.cur.bollette_tari_header",
        "detail_table": f"{CATALOG}.cur.bollette_tari_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, numero_avviso AS numero_fattura,
  data_avviso AS data_fattura, codice_contribuente, codice_utenza,
  cliente_nome, indirizzo_immobile, categoria_utenza, dati_catastali,
  riduzioni, periodo_inizio, periodo_fine, data_scadenza_pagamento,
  anno_riferimento, giorni, superficie_mq, numero_rate,
  importo_totale_da_pagare_eur, quota_tari_eur, quota_tefa_eur
""",
        "header_order": "anno_riferimento, data_avviso",
        "detail_columns": """
  file_path, fornitore, numero_avviso AS numero_fattura,
  data_avviso AS data_fattura,
  voce_ordine, descrizione, importo_eur, quantita
""",
        "detail_order": "data_avviso, numero_avviso, voce_ordine",
    },
    # Condominio: solleciti/avvisi di pagamento oneri condominiali (Studio Verrillo,
    # Condominio Parco Il Nuovo Villaggio). data_documento e gestione_periodo_* sono
    # aliasati come data_fattura / periodo_inizio / periodo_fine e la scadenza di
    # ogni rata come quantita, così la dashboard bollette del frontend li riusa
    # senza modifiche.
    "condominio": {
        "header_table": f"{CATALOG}.cur.spese_condominio_header",
        "detail_table": f"{CATALOG}.cur.spese_condominio_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, ente, amministratore, condominio_indirizzo,
  destinatario_nome, destinatario_indirizzo, unita_immobiliare_codice,
  tipo_documento, data_documento AS data_fattura, gestione_tipo,
  gestione_periodo_inizio AS periodo_inizio, gestione_periodo_fine AS periodo_fine,
  importo_totale_da_pagare_eur, iban
""",
        "header_order": "data_documento",
        "detail_columns": """
  file_path, fornitore, tipo_documento,
  data_documento AS data_fattura,
  voce_ordine, descrizione, date_format(scadenza, 'dd/MM/yyyy') AS quantita,
  importo_eur
""",
        "detail_order": "data_documento, file_path, voce_ordine",
    },
    # ACI: attestazioni di versamento bollo auto (esattore BolloNet). data_versamento
    # e data_scadenza_bollo sono aliasati come data_fattura / data_scadenza_pagamento
    # e numero_versamento come numero_fattura, così la dashboard bollette del
    # frontend li riusa senza modifiche.
    "aci": {
        "header_table": f"{CATALOG}.cur.costi_aci_header",
        "detail_table": f"{CATALOG}.cur.costi_aci_dettaglio",
        "header_columns": """
  file_path, file_name, fornitore, targa, tipo_veicolo, alimentazione,
  classe_ambientale, potenza_kw, destinazione_uso, causale_versamento,
  regione, ufficio_esattore, codice_fiscale, iuv, identificativo_bollo,
  data_immatricolazione, validita_mesi,
  numero_versamento AS numero_fattura,
  data_versamento AS data_fattura, data_scadenza_bollo AS data_scadenza_pagamento,
  importo_totale_da_pagare_eur, tassa_eur, sanzioni_eur, interessi_eur
""",
        "header_order": "data_versamento, targa",
        "detail_columns": """
  file_path, fornitore, targa,
  data_versamento AS data_fattura,
  voce_ordine, descrizione, importo_eur, quantita
""",
        "detail_order": "data_versamento, targa, voce_ordine",
    },
    # Buste paga: header una riga per busta, dettaglio una riga per voce.
    "stipendio": {
        "header_table": f"{CATALOG}.cur.entrate_stipendio_header",
        "detail_table": f"{CATALOG}.cur.entrate_stipendio_dettaglio",
        "header_columns": """
  file_path, file_name, datore_lavoro, azienda, dipendente_nome,
  mese_numero, anno, periodo_paga, periodo_data,
  ore_lavorate, ore_smart_working, ore_straordinarie,
  ore_ferie_residue, ore_permessi_residui, giorni_lavorati, giorni_retribuiti,
  retribuzione_mensile_eur, totale_competenze_eur, totale_ritenute_eur,
  netto_in_busta_eur, irpef_netta_mensile_eur,
  addizionale_regionale_eur, addizionale_comunale_eur, tfr_mese_eur
""",
        "header_order": "anno, mese_numero",
        "detail_columns": """
  file_path, anno, mese_numero, voce_ordine, codice, descrizione,
  ore_o_giorni, dato_base, importo_figurativo_eur, ritenuta_eur, competenza_eur
""",
        "detail_order": "anno, mese_numero, voce_ordine",
    },
    # Estratti conto bancari (ING Conto Corrente Arancio): header una riga per
    # estratto, dettaglio una riga per movimento (uscita o entrata).
    "estratti_conto": {
        "header_table": f"{CATALOG}.cur.estratti_conto_header",
        "detail_table": f"{CATALOG}.cur.estratti_conto_movimenti",
        "header_columns": """
  file_path, file_name, fornitore, banca, tipo_conto, intestatario,
  indirizzo_intestatario, numero_conto, abi, cab, iban, bic, frequenza,
  data_riferimento, data_inizio_movimenti, data_fine_movimenti,
  saldo_iniziale_eur, saldo_finale_eur, n_movimenti
""",
        "header_order": "data_riferimento",
        "detail_columns": """
  file_path, fornitore, numero_conto, data_riferimento,
  movimento_ordine, data_operazione, data_valuta,
  uscita_eur, entrata_eur, descrizione
""",
        "detail_order": "data_operazione, movimento_ordine",
    },
}


def _header_sql(tipo: str) -> str:
    cfg = _TIPI[tipo]
    return (
        f"SELECT {cfg['header_columns'].strip()}\n"
        f"FROM {cfg['header_table']}\n"
        f"ORDER BY {cfg.get('header_order', 'data_fattura')}"
    )


def _detail_sql(tipo: str) -> str:
    cfg = _TIPI[tipo]
    columns = cfg.get(
        "detail_columns",
        "file_path, fornitore, numero_fattura, data_fattura,\n"
        "voce_ordine, descrizione, importo_eur, quantita",
    )
    return (
        f"SELECT {columns.strip()}\n"
        f"FROM {cfg['detail_table']}\n"
        f"ORDER BY {cfg.get('detail_order', 'data_fattura, numero_fattura, voce_ordine')}"
    )

_sdk_client = None
_warehouse_id = None
_bollette_cache: dict[str, dict[str, Any]] = {}


def _get_client() -> WorkspaceClient:
    # In Databricks Apps the client picks up the app's auth context automatically.
    global _sdk_client
    if _sdk_client is None:
        _sdk_client = WorkspaceClient()
    return _sdk_client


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


def _run_query(sql: str) -> list[dict[str, Any]]:
    client = _get_client()
    stmt = client.statement_execution.execute_statement(
        statement=sql,
        warehouse_id=_get_warehouse_id(),
        disposition=Disposition.INLINE,
        format=Format.JSON_ARRAY,
    )
    # Poll until the statement is no longer running (INLINE is usually immediate).
    while stmt.status.state in (StatementState.PENDING, StatementState.RUNNING):
        time.sleep(1)
        stmt = client.statement_execution.get_statement(stmt.statement_id)
    if stmt.status.state == StatementState.FAILED:
        message = getattr(stmt.status.error, "message", "unknown error")
        raise RuntimeError(f"Query fallita: {message}")
    columns = [c.name for c in stmt.manifest.schema.columns]
    rows: list[dict[str, Any]] = []
    for raw in stmt.result.data_array or []:
        # A seconda della versione del SDK, gli elementi di data_array arrivano
        # come stringhe JSON da deserializzare o come liste già deserializzate.
        values = json.loads(raw) if isinstance(raw, str) else raw
        rows.append(dict(zip(columns, values)))
    return rows


# --- API Routes ---
@app.get("/api/hello")
async def hello():
    logger.info("Accessed /api/hello")
    return {"message": "Hello from FastAPI!"}


@app.get("/api/health")
async def health_check():
    logger.info("Health check at /api/health")
    return {"status": "healthy"}


@app.get("/api/bollette")
async def get_bollette(tipo: str = "luce", refresh: bool = False):
    """Restituisce bollette (header) e voci di costo (dettaglio) da Unity Catalog.

    `?tipo=luce` (default) legge le tabelle curate luce, `?tipo=gas` quelle gas,
    `?tipo=acqua` le bollette del servizio idrico, `?tipo=tari` gli avvisi TARI,
    `?tipo=condominio` i solleciti/avvisi di spese condominiali,
    `?tipo=aci` le attestazioni di versamento bollo auto (costi veicoli ACI),
    `?tipo=stipendio` le buste paga (entrate stipendio Relatech),
    `?tipo=estratti_conto` gli estratti conto bancari (ING Conto Arancio).
    I dati sono piccoli (decine di righe), quindi un solo endpoint che restituisce
    tutto e lascia al frontend l'interattività (filtri, grafici). Cache di 5 minuti
    per tipo; `?refresh=true` la bypassa.
    """
    if tipo not in _TIPI:
        raise HTTPException(
            status_code=400,
            detail=f"tipo non valido: {tipo!r} (valori ammessi: {', '.join(_TIPI)})",
        )
    cache = _bollette_cache.setdefault(tipo, {"ts": 0.0, "data": None})
    now = time.time()
    if (
        not refresh
        and cache["data"] is not None
        and now - cache["ts"] < CACHE_TTL_SECONDS
    ):
        return cache["data"]
    try:
        header = _run_query(_header_sql(tipo))
        dettaglio = _run_query(_detail_sql(tipo))
    except Exception as exc:
        logger.exception("Errore lettura tabelle bollette (tipo=%s)", tipo)
        raise HTTPException(status_code=500, detail=str(exc))
    payload = {
        "tipo": tipo,
        "header": header,
        "dettaglio": dettaglio,
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    cache.update(ts=now, data=payload)
    logger.info(
        "Loaded %d bollette and %d voci di costo (tipo=%s)",
        len(header), len(dettaglio), tipo,
    )
    return payload

# --- Overview: entrate e uscite categorizzate da tutte le fonti ---
# Legge la view workspace.cur.vw_overview_entrate_uscite: una riga per documento
# (fattura, avviso, busta paga, sollecito, bollo) o movimento bancario, da tutte
# le tabelle cur generate dai notebook della folder Transformation.
_OVERVIEW_SQL = f"""
  SELECT data_movimento, anno, mese, mese_nome, trimestre, tipo, livello,
         fonte, categoria, sottocategoria, fornitore, descrizione, importo_eur,
         importo_con_segno, riferimento, file_path
  FROM {CATALOG}.cur.vw_overview_entrate_uscite
  ORDER BY data_movimento
"""


@app.get("/api/overview")
async def get_overview(refresh: bool = False):
    """Restituisce tutte le righe della view overview entrate/uscite.

    Il dataset è piccolo (~2k righe), quindi un solo endpoint restituisce tutto e
    lascia al frontend filtri, aggregazioni e drill-down (KPI, trend, categorie,
    dettaglio). Livello 'documento' = documenti senza doppioni bancari,
    'movimento_bancario' = movimenti ING/Deutsche Bank (i due si sovrappongono).
    Cache di 5 minuti; `?refresh=true` la bypassa.
    """
    cache = _bollette_cache.setdefault("overview", {"ts": 0.0, "data": None})
    now = time.time()
    if (
        not refresh
        and cache["data"] is not None
        and now - cache["ts"] < CACHE_TTL_SECONDS
    ):
        return cache["data"]
    try:
        righe = _run_query(_OVERVIEW_SQL)
    except Exception as exc:
        logger.exception("Errore lettura view overview entrate/uscite")
        raise HTTPException(status_code=500, detail=str(exc))
    payload = {
        "righe": righe,
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    cache.update(ts=now, data=payload)
    logger.info("Loaded %d righe overview entrate/uscite", len(righe))
    return payload

# --- Static Files Setup ---
static_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
os.makedirs(static_dir, exist_ok=True)

app.mount("/", StaticFiles(directory=static_dir, html=True), name="static")

# --- Catch-all for React Routes ---
@app.get("/{full_path:path}")
async def serve_react(full_path: str):
    index_html = os.path.join(static_dir, "index.html")
    if os.path.exists(index_html):
        logger.info(f"Serving React frontend for path: /{full_path}")
        return FileResponse(index_html)
    logger.error("Frontend not built. index.html missing.")
    raise HTTPException(
        status_code=404,
        detail="Frontend not built. Please run 'npm run build' first."
    )