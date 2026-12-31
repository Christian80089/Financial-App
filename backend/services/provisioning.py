"""Provisioning Unity Catalog idempotente dei clienti (onboarding admin UI).

Un cliente = un catalog Unity Catalog. Questo modulo implementa
l'onboarding automatico:

* ``provisiona_cliente`` — crea (IF NOT EXISTS) il catalog con gli schemi
  raw/cur/staging e il volume ``staging.uploads`` (inbox dei PDF caricati
  dall'app), più il grant best-effort all'admin (il job ETL gira come utente
  admin: senza grant non può scrivere raw/cur);
* ``provisiona_fonte`` — crea la tabella raw e le tabelle cur di una fonte
  con i DDL standard del framework (registro hardcoded generato da SHOW
  CREATE TABLE delle tabelle template di workspace.cur — internet da
  demo.cur — con ``{cat}`` parametrico al posto del catalog), poi aggiorna
  la view di overview;
* ``aggiorna_view_overview`` — replica la logica del notebook
  03_Views_Overview: UNION dei frammenti SQL delle fonti ATTIVE nel config
  del cliente (fonti_cliente JOIN clienti su uc_catalog) e con tabella cur
  esistente; la view ``<cat>.cur.vw_overview_entrate_uscite`` è ricreata
  SOLO se cambia la firma (insieme delle tabelle cur referenziate, estratto
  con SHOW CREATE TABLE + regex sulla view esistente).

Tutto passa da datasource.run_query (dialetto Databricks SQL, statement
execution): nessuno spark.sql. Ogni DDL è idempotente (IF NOT EXISTS): un
onboarding interrotto e riprovato riparte senza stati inconsistenti. I nomi
tabelle del REGISTRO sono gli STANDARD del framework; a runtime il nome
reale arriva dalla riga config del cliente (es. lo stipendio usa la raw
'entrate_relatech' del config, non lo standard 'entrate_stipendio').
"""
import logging
import os
import re

# backend come pacchetto (uvicorn backend.main:app) o modulo top-level:
# stesso try/except degli altri services.
try:
    from ..datasource import run_query  # pacchetto backend.*
except ImportError:
    from datasource import run_query  # import come modulo top-level

logger = logging.getLogger(__name__)

# Schema config centrale (stessa env di main.py).
CONFIG_SCHEMA = os.environ.get("BOLLETTE_CONFIG_SCHEMA", "workspace.config")

# Fonti supportate dal framework (una riga config.fonti_cliente ciascuna).
# L'ordine è anche l'ordine fisso dei frammenti nell'UNION della view
# (notebook 03_Views_Overview: registro FRAMMENTI).
FONTI_SUPPORTATE = [
    "luce", "gas", "acqua", "tari", "condominio", "aci",
    "internet", "assicurazioni", "stipendio", "estratti_conto",
]


def _esc(value) -> str:
    """Apici raddoppiati per l'interpolazione sicura dei valori nei SQL."""
    return str(value).replace("'", "''")


# --- Schema raw standard (notebook 01_Estrazione_Raw) ---
# Le tabelle raw di TUTTE le fonti sono identiche: PDF originale + testo/
# estratti + esiti di validazione. La bk e i campi extracted_data sono
# scritti dal notebook 01; qui si crea solo la struttura vuota.
_RAW_COLONNE = """  file_name STRING,
  file_path STRING,
  fornitore STRING,
  ingested_at TIMESTAMP,
  pdf_content BINARY,
  content_hash STRING,
  bk STRING,
  parsed_content VARIANT,
  extracted_data VARIANT,
  mandatory_ok BOOLEAN,
  mandatory_missing STRING"""

# Nome tabella raw STANDARD per fonte (a runtime può cambiare via config,
# es. stipendio → 'entrate_relatech').
_RAW_STD = {
    "luce": "bollette_luce",
    "gas": "bollette_gas",
    "acqua": "bollette_acqua",
    "tari": "bollette_tari",
    "condominio": "spese_condominio",
    "aci": "costi_aci",
    "internet": "bollette_internet",
    "assicurazioni": "polizze_assicurazioni",
    "stipendio": "entrate_stipendio",
    "estratti_conto": "estratti_conto",
}


def _ddl_raw(cat: str, tabella: str) -> str:
    """DDL idempotente della tabella raw di una fonte (schema NB01)."""
    return (
        f"CREATE TABLE IF NOT EXISTS {cat}.raw.{tabella} (\n"
        f"{_RAW_COLONNE}\n)\nUSING delta\n"
        f"COMMENT 'Documenti originali della fonte: PDF + testo/estratti + "
        f"esiti di validazione (schema standard del notebook 01)'"
    )


# --- REGISTRO DDL cur ---
# DDL delle tabelle cur standard per fonte, catturati con SHOW CREATE TABLE
# dalle tabelle template (workspace.cur; internet da demo.cur, che workspace
# non ha). Formato: prima riga già riscritta in 'CREATE TABLE IF NOT EXISTS
# {cat}.cur.<nome> (' e catalog parametrico {cat} anche nei COMMENT. Ogni
# voce: (nome standard, colonna config da cui arriva il nome reale, DDL).
_DDL_CUR: dict[str, list[tuple[str, str, str]]] = {
    "luce": [
        ("bollette_luce_header", "header_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.bollette_luce_header (
  file_path STRING COLLATE UTF8_BINARY,
  file_name STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  numero_fattura STRING COLLATE UTF8_BINARY,
  codice_fornitura STRING COLLATE UTF8_BINARY,
  codice_pod STRING COLLATE UTF8_BINARY,
  indirizzo_fatturazione STRING COLLATE UTF8_BINARY,
  data_fattura DATE,
  periodo_inizio DATE,
  periodo_fine DATE,
  data_scadenza_pagamento DATE,
  data_scadenza_offerta DATE,
  importo_totale_da_pagare_eur DECIMAL(10,2),
  potenza_impegnata_kw DECIMAL(6,3),
  consumo_fatturato_kwh INT,
  consumo_annuo_kwh INT,
  nome_offerta STRING COLLATE UTF8_BINARY,
  metodo_pagamento STRING COLLATE UTF8_BINARY,
  mercato STRING COLLATE UTF8_BINARY,
  tipologia_cliente STRING COLLATE UTF8_BINARY,
  ingested_at TIMESTAMP,
  mandatory_ok BOOLEAN,
  mandatory_missing STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Bollette luce normalizzate, una riga per bolletta (fonte: {cat}.raw.bollette_luce)'
CLUSTER BY (data_fattura,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.columnMapping.mode' = 'name',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.columnMapping' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
        ("bollette_luce_dettaglio", "dettaglio_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.bollette_luce_dettaglio (
  file_path STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  numero_fattura STRING COLLATE UTF8_BINARY,
  data_fattura DATE,
  voce_ordine INT,
  descrizione STRING COLLATE UTF8_BINARY,
  importo_eur DECIMAL(10,2),
  quantita STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Voci di costo delle bollette luce, una riga per voce (fonte: {cat}.raw.bollette_luce)'
CLUSTER BY (data_fattura,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
    ],
    "gas": [
        ("bollette_gas_header", "header_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.bollette_gas_header (
  file_path STRING COLLATE UTF8_BINARY,
  file_name STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  numero_fattura STRING COLLATE UTF8_BINARY,
  codice_fornitura STRING COLLATE UTF8_BINARY,
  codice_pod STRING COLLATE UTF8_BINARY,
  categoria_uso STRING COLLATE UTF8_BINARY,
  matricola_contatore STRING COLLATE UTF8_BINARY,
  indirizzo_fatturazione STRING COLLATE UTF8_BINARY,
  data_fattura DATE,
  periodo_inizio DATE,
  periodo_fine DATE,
  data_scadenza_pagamento DATE,
  data_scadenza_offerta DATE,
  importo_totale_da_pagare_eur DECIMAL(10,2),
  consumo_fatturato_effettivo_smc DECIMAL(10,4),
  consumo_fatturato_stimato_smc DECIMAL(10,4),
  consumo_annuo_stimato_smc DECIMAL(10,4),
  nome_offerta STRING COLLATE UTF8_BINARY,
  metodo_pagamento STRING COLLATE UTF8_BINARY,
  mercato STRING COLLATE UTF8_BINARY,
  tipologia_cliente STRING COLLATE UTF8_BINARY,
  ingested_at TIMESTAMP,
  mandatory_ok BOOLEAN,
  mandatory_missing STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Bollette gas normalizzate, una riga per bolletta (fonte: {cat}.raw.bollette_gas)'
CLUSTER BY (data_fattura,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.columnMapping.mode' = 'name',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.columnMapping' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
        ("bollette_gas_dettaglio", "dettaglio_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.bollette_gas_dettaglio (
  file_path STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  numero_fattura STRING COLLATE UTF8_BINARY,
  data_fattura DATE,
  voce_ordine INT,
  descrizione STRING COLLATE UTF8_BINARY,
  importo_eur DECIMAL(10,2),
  quantita STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Voci di costo delle bollette gas, una riga per voce (fonte: {cat}.raw.bollette_gas)'
CLUSTER BY (data_fattura,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
    ],
    "acqua": [
        ("bollette_acqua_header", "header_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.bollette_acqua_header (
  file_path STRING COLLATE UTF8_BINARY,
  file_name STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  numero_fattura STRING COLLATE UTF8_BINARY,
  indirizzo_fornitura STRING COLLATE UTF8_BINARY,
  tipologia_fattura STRING COLLATE UTF8_BINARY,
  tipologia_tariffa STRING COLLATE UTF8_BINARY,
  matricola_contatore STRING COLLATE UTF8_BINARY,
  data_fattura DATE,
  periodo_inizio DATE,
  periodo_fine DATE,
  data_scadenza_pagamento DATE,
  importo_totale_da_pagare_eur DECIMAL(10,2),
  metodo_pagamento STRING COLLATE UTF8_BINARY,
  consumo_fatturato_effettivo_mc DECIMAL(10,4),
  consumo_fatturato_stimato_mc DECIMAL(10,4),
  consumo_totale_fatturato_mc DECIMAL(10,4),
  consumo_medio_annuo_stimato_mc DECIMAL(10,4),
  ingested_at TIMESTAMP,
  mandatory_ok BOOLEAN,
  mandatory_missing STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Bollette acqua normalizzate, una riga per bolletta (fonte: {cat}.raw.bollette_acqua)'
CLUSTER BY (data_fattura,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.columnMapping.mode' = 'name',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.columnMapping' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
        ("bollette_acqua_dettaglio", "dettaglio_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.bollette_acqua_dettaglio (
  file_path STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  numero_fattura STRING COLLATE UTF8_BINARY,
  data_fattura DATE,
  voce_ordine INT,
  descrizione STRING COLLATE UTF8_BINARY,
  importo_eur DECIMAL(10,2),
  quantita STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Voci di costo delle bollette acqua, una riga per voce (fonte: {cat}.raw.bollette_acqua)'
CLUSTER BY (data_fattura,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
    ],
    "tari": [
        ("bollette_tari_header", "header_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.bollette_tari_header (
  file_path STRING COLLATE UTF8_BINARY,
  file_name STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  numero_avviso STRING COLLATE UTF8_BINARY,
  codice_utenza STRING COLLATE UTF8_BINARY,
  indirizzo_immobile STRING COLLATE UTF8_BINARY,
  categoria_utenza STRING COLLATE UTF8_BINARY,
  dati_catastali STRING COLLATE UTF8_BINARY,
  riduzioni STRING COLLATE UTF8_BINARY,
  data_avviso DATE,
  periodo_inizio DATE,
  periodo_fine DATE,
  data_scadenza_pagamento DATE,
  anno_riferimento INT,
  giorni INT,
  superficie_mq INT,
  numero_rate INT,
  importo_totale_da_pagare_eur DECIMAL(10,2),
  quota_tari_eur DECIMAL(10,2),
  quota_tefa_eur DECIMAL(10,2),
  ingested_at TIMESTAMP,
  mandatory_ok BOOLEAN,
  mandatory_missing STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Avvisi TARI normalizzati, una riga per avviso (fonte: {cat}.raw.bollette_tari)'
CLUSTER BY (data_avviso,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.columnMapping.mode' = 'name',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.columnMapping' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
        ("bollette_tari_dettaglio", "dettaglio_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.bollette_tari_dettaglio (
  file_path STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  numero_avviso STRING COLLATE UTF8_BINARY,
  data_avviso DATE,
  voce_ordine INT,
  descrizione STRING COLLATE UTF8_BINARY,
  importo_eur DECIMAL(10,2),
  quantita STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Voci di costo degli avvisi TARI, una riga per voce (fonte: {cat}.raw.bollette_tari)'
CLUSTER BY (data_avviso,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
    ],
    "condominio": [
        ("spese_condominio_header", "header_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.spese_condominio_header (
  file_path STRING COLLATE UTF8_BINARY,
  file_name STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  ente STRING COLLATE UTF8_BINARY,
  amministratore STRING COLLATE UTF8_BINARY,
  condominio_indirizzo STRING COLLATE UTF8_BINARY,
  unita_immobiliare_codice STRING COLLATE UTF8_BINARY,
  tipo_documento STRING COLLATE UTF8_BINARY,
  data_documento DATE,
  gestione_tipo STRING COLLATE UTF8_BINARY,
  gestione_periodo_inizio DATE,
  gestione_periodo_fine DATE,
  importo_totale_da_pagare_eur DECIMAL(10,2),
  ingested_at TIMESTAMP,
  mandatory_ok BOOLEAN,
  mandatory_missing STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Spese condominio normalizzate, una riga per sollecito/avviso (fonte: {cat}.raw.spese_condominio)'
CLUSTER BY (data_documento,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.columnMapping.mode' = 'name',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.columnMapping' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
        ("spese_condominio_dettaglio", "dettaglio_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.spese_condominio_dettaglio (
  file_path STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  tipo_documento STRING COLLATE UTF8_BINARY,
  data_documento DATE,
  voce_ordine INT,
  descrizione STRING COLLATE UTF8_BINARY,
  scadenza DATE,
  importo_eur DECIMAL(10,2),
  versato_eur DECIMAL(10,2),
  residuo_eur DECIMAL(10,2),
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Rate di pagamento delle spese condominio, una riga per rata (fonte: {cat}.raw.spese_condominio)'
CLUSTER BY (data_documento,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
    ],
    "aci": [
        ("costi_aci_header", "header_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.costi_aci_header (
  file_path STRING COLLATE UTF8_BINARY,
  file_name STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  ente STRING COLLATE UTF8_BINARY,
  regione STRING COLLATE UTF8_BINARY,
  targa STRING COLLATE UTF8_BINARY,
  tipo_veicolo STRING COLLATE UTF8_BINARY,
  alimentazione STRING COLLATE UTF8_BINARY,
  classe_ambientale STRING COLLATE UTF8_BINARY,
  iuv STRING COLLATE UTF8_BINARY,
  numero_versamento STRING COLLATE UTF8_BINARY,
  identificativo_bollo STRING COLLATE UTF8_BINARY,
  causale_versamento STRING COLLATE UTF8_BINARY,
  destinazione_uso STRING COLLATE UTF8_BINARY,
  ufficio_esattore STRING COLLATE UTF8_BINARY,
  data_versamento DATE,
  data_immatricolazione DATE,
  data_scadenza_bollo DATE,
  potenza_kw INT,
  validita_mesi INT,
  importo_totale_da_pagare_eur DECIMAL(10,2),
  tassa_eur DECIMAL(10,2),
  sanzioni_eur DECIMAL(10,2),
  interessi_eur DECIMAL(10,2),
  ingested_at TIMESTAMP,
  mandatory_ok BOOLEAN,
  mandatory_missing STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Ricevute ACI bollo auto normalizzate, una riga per versamento (fonte: {cat}.raw.costi_aci)'
CLUSTER BY (targa,data_versamento)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.columnMapping.mode' = 'name',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.columnMapping' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
        ("costi_aci_dettaglio", "dettaglio_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.costi_aci_dettaglio (
  file_path STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  targa STRING COLLATE UTF8_BINARY,
  data_versamento DATE,
  voce_ordine INT,
  descrizione STRING COLLATE UTF8_BINARY,
  importo_eur DECIMAL(10,2),
  quantita STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Voci dei versamenti ACI (tassa, sanzioni, interessi), una riga per voce (fonte: {cat}.raw.costi_aci)'
CLUSTER BY (targa,data_versamento)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
    ],
    # Template da demo.cur (workspace non ha le tabelle internet).
    "internet": [
        ("bollette_internet_header", "header_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.bollette_internet_header (
  file_path STRING COLLATE UTF8_BINARY,
  file_name STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  numero_fattura STRING COLLATE UTF8_BINARY,
  codice_fornitura STRING COLLATE UTF8_BINARY,
  tipo_servizio STRING COLLATE UTF8_BINARY,
  indirizzo_fornitura STRING COLLATE UTF8_BINARY,
  data_fattura DATE,
  periodo_inizio DATE,
  periodo_fine DATE,
  data_scadenza_pagamento DATE,
  importo_totale_da_pagare_eur DECIMAL(10,2),
  nome_offerta STRING COLLATE UTF8_BINARY,
  metodo_pagamento STRING COLLATE UTF8_BINARY,
  ingested_at TIMESTAMP,
  mandatory_ok BOOLEAN,
  mandatory_missing STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
DEFAULT COLLATION UTF8_BINARY
CLUSTER BY AUTO
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
        ("bollette_internet_dettaglio", "dettaglio_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.bollette_internet_dettaglio (
  file_path STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  numero_fattura STRING COLLATE UTF8_BINARY,
  data_fattura DATE,
  voce_ordine INT,
  descrizione STRING COLLATE UTF8_BINARY,
  importo_eur DECIMAL(10,2),
  quantita STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
DEFAULT COLLATION UTF8_BINARY
CLUSTER BY AUTO
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
    ],
    "assicurazioni": [
        ("polizze_assicurazioni_header", "header_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.polizze_assicurazioni_header (
  bk STRING COLLATE UTF8_BINARY,
  file_path STRING COLLATE UTF8_BINARY,
  file_name STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  tipo_documento STRING COLLATE UTF8_BINARY,
  tipo_polizza STRING COLLATE UTF8_BINARY,
  numero_polizza STRING COLLATE UTF8_BINARY,
  numero_documento STRING COLLATE UTF8_BINARY,
  data_documento DATE,
  data_effetto DATE,
  data_scadenza DATE,
  data_scadenza_pagamento DATE,
  targa STRING COLLATE UTF8_BINARY,
  frequenza_pagamento STRING COLLATE UTF8_BINARY,
  importo_totale_da_pagare_eur DECIMAL(10,2),
  ingested_at TIMESTAMP,
  mandatory_ok BOOLEAN,
  mandatory_missing STRING COLLATE UTF8_BINARY)
USING delta
CLUSTER BY AUTO
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
        ("polizze_assicurazioni_dettaglio", "dettaglio_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.polizze_assicurazioni_dettaglio (
  bk STRING COLLATE UTF8_BINARY,
  file_path STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  tipo_documento STRING COLLATE UTF8_BINARY,
  numero_polizza STRING COLLATE UTF8_BINARY,
  data_documento DATE,
  voce_ordine INT,
  descrizione STRING COLLATE UTF8_BINARY,
  importo_eur DECIMAL(10,2),
  quantita STRING COLLATE UTF8_BINARY)
USING delta
CLUSTER BY AUTO
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
    ],
    "stipendio": [
        ("entrate_stipendio_header", "header_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.entrate_stipendio_header (
  file_path STRING COLLATE UTF8_BINARY,
  file_name STRING COLLATE UTF8_BINARY,
  datore_lavoro STRING COLLATE UTF8_BINARY,
  azienda STRING COLLATE UTF8_BINARY,
  mese_numero INT,
  anno INT,
  periodo_paga STRING COLLATE UTF8_BINARY,
  periodo_data DATE,
  ore_lavorate DECIMAL(10,2),
  ore_smart_working DECIMAL(10,2),
  ore_straordinarie DECIMAL(10,2),
  ore_ferie_residue DECIMAL(10,2),
  ore_permessi_residui DECIMAL(10,2),
  giorni_lavorati INT,
  giorni_retribuiti INT,
  retribuzione_mensile_eur DECIMAL(10,2),
  totale_competenze_eur DECIMAL(10,2),
  totale_ritenute_eur DECIMAL(10,2),
  netto_in_busta_eur DECIMAL(10,2),
  irpef_netta_mensile_eur DECIMAL(10,2),
  addizionale_regionale_eur DECIMAL(10,2),
  addizionale_comunale_eur DECIMAL(10,2),
  tfr_mese_eur DECIMAL(10,2),
  ingested_at TIMESTAMP,
  mandatory_ok BOOLEAN,
  mandatory_missing STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Buste paga normalizzate, una riga per busta (fonte: {cat}.raw.entrate_relatech)'
CLUSTER BY (anno,mese_numero)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.columnMapping.mode' = 'name',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.columnMapping' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
        ("entrate_stipendio_dettaglio", "dettaglio_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.entrate_stipendio_dettaglio (
  file_path STRING COLLATE UTF8_BINARY,
  datore_lavoro STRING COLLATE UTF8_BINARY,
  anno INT,
  mese_numero INT,
  voce_ordine INT,
  codice STRING COLLATE UTF8_BINARY,
  descrizione STRING COLLATE UTF8_BINARY,
  ore_o_giorni DECIMAL(10,2),
  dato_base DECIMAL(12,5),
  importo_figurativo_eur DECIMAL(10,2),
  ritenuta_eur DECIMAL(10,2),
  competenza_eur DECIMAL(10,2),
  bk STRING COLLATE UTF8_BINARY)
USING delta
COMMENT 'Voci delle buste paga, una riga per voce (fonte: {cat}.raw.entrate_relatech)'
CLUSTER BY (anno,mese_numero)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
    ],
    # Estratti conto: UNA sola tabella dettaglio ('estratti_conto_movimenti',
    # usata anche dalla view), più la header dei dati dell'estratto.
    "estratti_conto": [
        ("estratti_conto_header", "header_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.estratti_conto_header (
  file_path STRING COLLATE UTF8_BINARY,
  file_name STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  banca STRING COLLATE UTF8_BINARY,
  tipo_conto STRING COLLATE UTF8_BINARY,
  frequenza STRING COLLATE UTF8_BINARY,
  data_riferimento DATE,
  data_inizio_movimenti DATE,
  data_fine_movimenti DATE,
  saldo_iniziale_eur DECIMAL(12,2),
  saldo_finale_eur DECIMAL(12,2),
  n_movimenti INT,
  ingested_at TIMESTAMP,
  mandatory_ok BOOLEAN,
  mandatory_missing STRING COLLATE UTF8_BINARY,
  bk STRING COLLATE UTF8_BINARY)
USING delta
CLUSTER BY (data_riferimento,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.columnMapping.mode' = 'name',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.columnMapping' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
        ("estratti_conto_movimenti", "dettaglio_table", """CREATE TABLE IF NOT EXISTS {cat}.cur.estratti_conto_movimenti (
  file_path STRING COLLATE UTF8_BINARY,
  fornitore STRING COLLATE UTF8_BINARY,
  data_riferimento DATE,
  movimento_ordine INT,
  data_operazione DATE,
  data_valuta DATE,
  uscita_eur DECIMAL(12,2),
  entrata_eur DECIMAL(12,2),
  descrizione STRING COLLATE UTF8_BINARY,
  ingested_at TIMESTAMP,
  bk STRING COLLATE UTF8_BINARY)
USING delta
CLUSTER BY (data_operazione,fornitore)
TBLPROPERTIES (
  'delta.checkpointPolicy' = 'v2',
  'delta.columnMapping.mode' = 'name',
  'delta.enableDeletionVectors' = 'true',
  'delta.enableInCommitTimestamps' = 'true',
  'delta.enableRowTracking' = 'true',
  'delta.feature.appendOnly' = 'supported',
  'delta.feature.columnMapping' = 'supported',
  'delta.feature.deletionVectors' = 'supported',
  'delta.feature.inCommitTimestamp' = 'supported',
  'delta.feature.invariants' = 'supported',
  'delta.feature.rowTracking' = 'supported',
  'delta.feature.v2Checkpoint' = 'supported',
  'delta.parquet.compression.codec' = 'zstd',
  'delta.parquet.format.version' = '2.12.0',
  'delta.parquet.format.version.afe.internal' = '2.12.0')"""),
    ],
}


# --- Frammenti SQL della view di overview (notebook 03_Views_Overview) ---
# Un frammento per fonte (11 colonne in ordine fisso: data_movimento, tipo,
# livello, fonte, categoria, sottocategoria, fornitore, descrizione,
# importo_eur, riferimento, file_path) con {cat} parametrico e la tabella
# cur STANDARD referenziata (sostituita a runtime col nome del config).
_FRAMMENTI: dict[str, dict] = {
    "luce": {
        "tables": ["bollette_luce_header"],
        "sql": """  SELECT data_fattura AS data_movimento, 'uscita' AS tipo, 'documento' AS livello, 'bollette_luce' AS fonte,
         'Luce' AS categoria, NULL AS sottocategoria, fornitore,
         concat('Fattura ', numero_fattura) AS descrizione,
         importo_totale_da_pagare_eur AS importo_eur, numero_fattura AS riferimento, file_path
  FROM {cat}.cur.bollette_luce_header""",
    },
    "gas": {
        "tables": ["bollette_gas_header"],
        "sql": """  SELECT data_fattura AS data_movimento, 'uscita' AS tipo, 'documento' AS livello, 'bollette_gas' AS fonte,
         'Gas' AS categoria, NULL AS sottocategoria, fornitore,
         concat('Fattura ', numero_fattura) AS descrizione,
         importo_totale_da_pagare_eur AS importo_eur, numero_fattura AS riferimento, file_path
  FROM {cat}.cur.bollette_gas_header""",
    },
    "acqua": {
        "tables": ["bollette_acqua_header"],
        "sql": """  SELECT data_fattura AS data_movimento, 'uscita' AS tipo, 'documento' AS livello, 'bollette_acqua' AS fonte,
         'Acqua' AS categoria, NULL AS sottocategoria, fornitore,
         concat('Fattura ', numero_fattura) AS descrizione,
         importo_totale_da_pagare_eur AS importo_eur, numero_fattura AS riferimento, file_path
  FROM {cat}.cur.bollette_acqua_header""",
    },
    "tari": {
        "tables": ["bollette_tari_header"],
        "sql": """  SELECT data_avviso AS data_movimento, 'uscita' AS tipo, 'documento' AS livello, 'bollette_tari' AS fonte,
         'TARI' AS categoria, NULL AS sottocategoria, fornitore,
         concat('Avviso TARI ', anno_riferimento) AS descrizione,
         importo_totale_da_pagare_eur AS importo_eur, numero_avviso AS riferimento, file_path
  FROM {cat}.cur.bollette_tari_header""",
    },
    "condominio": {
        "tables": ["spese_condominio_header"],
        "sql": """  SELECT data_documento AS data_movimento, 'uscita' AS tipo, 'documento' AS livello, 'spese_condominio' AS fonte,
         'Condominio' AS categoria, NULL AS sottocategoria, fornitore,
         concat('Gestione ', gestione_tipo, ' ',
                cast(coalesce(year(gestione_periodo_inizio), year(data_documento)) AS string)) AS descrizione,
         importo_totale_da_pagare_eur AS importo_eur, gestione_tipo AS riferimento, file_path
  FROM {cat}.cur.spese_condominio_header""",
    },
    "aci": {
        "tables": ["costi_aci_header"],
        "sql": """  SELECT data_versamento AS data_movimento, 'uscita' AS tipo, 'documento' AS livello, 'costi_aci' AS fonte,
         'Bolli veicoli' AS categoria, NULL AS sottocategoria, fornitore,
         concat(causale_versamento, ' - targa ', targa) AS descrizione,
         importo_totale_da_pagare_eur AS importo_eur, targa AS riferimento, file_path
  FROM {cat}.cur.costi_aci_header""",
    },
    "internet": {
        "tables": ["bollette_internet_header"],
        "sql": """  SELECT data_fattura AS data_movimento, 'uscita' AS tipo, 'documento' AS livello, 'bollette_internet' AS fonte,
         'Internet' AS categoria, NULL AS sottocategoria, fornitore,
         concat('Fattura ', numero_fattura) AS descrizione,
         importo_totale_da_pagare_eur AS importo_eur, numero_fattura AS riferimento, file_path
  FROM {cat}.cur.bollette_internet_header""",
    },
    "assicurazioni": {
        "tables": ["polizze_assicurazioni_header"],
        "sql": """  SELECT data_documento AS data_movimento, 'uscita' AS tipo, 'documento' AS livello, 'polizze_assicurazioni' AS fonte,
         'Assicurazioni' AS categoria, NULL AS sottocategoria, fornitore,
         concat('Polizza ', tipo_polizza, coalesce(concat(' n. ', numero_polizza), '')) AS descrizione,
         importo_totale_da_pagare_eur AS importo_eur, numero_polizza AS riferimento, file_path
  FROM {cat}.cur.polizze_assicurazioni_header""",
    },
    "stipendio": {
        "tables": ["entrate_stipendio_header"],
        "sql": """  SELECT COALESCE(periodo_data,
                  make_date(anno, CASE mese_numero WHEN 13 THEN 12 WHEN 14 THEN 6 ELSE mese_numero END, 1)) AS data_movimento,
         'entrata' AS tipo, 'documento' AS livello, 'stipendio' AS fonte,
         'Stipendio' AS categoria, NULL AS sottocategoria, datore_lavoro AS fornitore,
         periodo_paga AS descrizione, netto_in_busta_eur AS importo_eur,
         periodo_paga AS riferimento, file_path
  FROM {cat}.cur.entrate_stipendio_header""",
    },
    "estratti_conto": {
        "tables": ["estratti_conto_movimenti"],
        "sql": """  SELECT m.data_operazione AS data_movimento,
         CASE WHEN m.uscita_eur IS NOT NULL THEN 'uscita' ELSE 'entrata' END AS tipo,
         'movimento_bancario' AS livello, 'estratti_conto' AS fonte,
         'Movimenti bancari' AS categoria,
         CASE
           WHEN instr(m.descrizione, ' - ') > 0
             THEN trim(split_part(m.descrizione, ' - ', 1))
           ELSE trim(regexp_replace(
                  coalesce(
                    nullif(regexp_extract(m.descrizione, '^(.*?)(?=[ ]*(Ordinante|Beneficiario|Causale|AREA SEPA|[(]NOP|DEBITORE|Valuta|RECUPERO|Prg))', 1), ''),
                    nullif(regexp_extract(m.descrizione, '^(.*?)(?=[ ]*[(]NOP)', 1), ''),
                    substring(m.descrizione, 1, 40)
                  ), ' +', ' '))
         END AS sottocategoria,
         m.fornitore,
         m.descrizione,
         COALESCE(m.uscita_eur, m.entrata_eur) AS importo_eur,
         date_format(m.data_riferimento, 'dd/MM/yyyy') AS riferimento, m.file_path
  FROM {cat}.cur.estratti_conto_movimenti m
  WHERE m.uscita_eur IS NOT NULL OR m.entrata_eur IS NOT NULL""",
    },
}

# Quale nome-tabella del config sostituisce la tabella standard del
# frammento (header per le fonti documento, dettaglio/movimenti per gli
# estratti conto) — come il notebook 03.
_MAIN_TABLE_KEY = {
    "luce": "header_table", "gas": "header_table", "acqua": "header_table",
    "tari": "header_table", "condominio": "header_table", "aci": "header_table",
    "internet": "header_table", "assicurazioni": "header_table",
    "stipendio": "header_table", "estratti_conto": "dettaglio_table",
}


def _cur_esiste(cat: str, tabella: str) -> bool:
    """True se <cat>.cur.<tabella> esiste (information_schema del catalog)."""
    righe = run_query(
        f"SELECT 1 AS ok FROM {cat}.information_schema.tables "
        f"WHERE table_schema = 'cur' AND table_name = '{_esc(tabella)}'"
    )
    return bool(righe)


def _config_fonte(cat: str, fonte: str) -> dict:
    """Riga config della fonte del cliente con uc_catalog = cat ({} se assente:
    es. onboarding di un cliente le cui righe fonti non sono ancora scritte)."""
    righe = run_query(
        f"SELECT f.raw_table, f.header_table, f.dettaglio_table, f.fornitore_col "
        f"FROM {CONFIG_SCHEMA}.fonti_cliente f "
        f"JOIN {CONFIG_SCHEMA}.clienti c ON c.cliente_id = f.cliente_id "
        f"WHERE c.uc_catalog = '{_esc(cat)}' AND f.fonte = '{_esc(fonte)}' LIMIT 1"
    )
    return dict(righe[0]) if righe else {}


def _fonti_attive_config(cat: str) -> dict[str, dict]:
    """{fonte: {header_table, dettaglio_table}} delle fonti ATTIVE del cliente
    con uc_catalog = cat (stessa lettura del notebook 03)."""
    righe = run_query(
        f"SELECT f.fonte, f.header_table, f.dettaglio_table "
        f"FROM {CONFIG_SCHEMA}.fonti_cliente f "
        f"JOIN {CONFIG_SCHEMA}.clienti c ON c.cliente_id = f.cliente_id "
        f"WHERE c.uc_catalog = '{_esc(cat)}' AND f.attivo = true"
    )
    return {r["fonte"]: dict(r) for r in righe}


def provisiona_cliente(uc_catalog: str, admin: str) -> dict:
    """Provisioning idempotente del catalog di un cliente.

    Crea (IF NOT EXISTS) il catalog con gli schemi raw/cur/staging e il volume
    staging.uploads, poi GRANT ALL PRIVILEGES sul catalog all'admin
    (best-effort: il job ETL gira come utente admin, senza questo grant non
    può scrivere raw/cur — si logga un warning e il risultato riporta
    grant_etl=False). Ritorna {catalog, schemi, volume, grant_etl}.
    """
    cat = (uc_catalog or "").strip()
    if not cat:
        raise ValueError("uc_catalog mancante")
    # Catalog: il service principal dell'app deve avere CREATE CATALOG sul
    # metastore; il fallimento per permessi ha un messaggio dedicato.
    try:
        run_query(
            f"CREATE CATALOG IF NOT EXISTS {cat} "
            f"COMMENT 'Catalog del cliente {cat} (provisioning automatico dall''admin UI)'"
        )
    except Exception as exc:
        msg = str(exc).lower()
        if any(s in msg for s in ("permission", "privilege", "denied", "unauthorized", "access")):
            raise RuntimeError(
                "creazione del catalog fallita per permessi: il service principal "
                "non ha CREATE CATALOG sul metastore: serve un grant una tantum "
                "all'amministratore del workspace"
            ) from exc
        raise RuntimeError(f"creazione del catalog '{cat}' fallita: {exc}") from exc
    schemi = []
    for schema in ("raw", "cur", "staging"):
        try:
            run_query(f"CREATE SCHEMA IF NOT EXISTS {cat}.{schema}")
            schemi.append(f"{cat}.{schema}")
        except Exception as exc:
            raise RuntimeError(
                f"creazione dello schema {cat}.{schema} fallita: {exc}"
            ) from exc
    volume = f"{cat}.staging.uploads"
    try:
        run_query(
            f"CREATE VOLUME IF NOT EXISTS {volume} "
            f"COMMENT 'Inbox PDF caricati dall''app (per fonte)'"
        )
    except Exception as exc:
        raise RuntimeError(f"creazione del volume {volume} fallita: {exc}") from exc
    grant_etl = False
    try:
        # Il job ETL gira come utente admin: senza questo grant non può
        # scrivere le raw/cur del nuovo cliente.
        run_query(f"GRANT ALL PRIVILEGES ON CATALOG {cat} TO `{admin}`")
        grant_etl = True
    except Exception:
        logger.warning(
            "GRANT del catalog '%s' all'admin '%s' fallito (best-effort): il job "
            "ETL non potrà scrivere raw/cur finché non sarà concesso",
            cat, admin, exc_info=True,
        )
    return {"catalog": cat, "schemi": schemi, "volume": volume, "grant_etl": grant_etl}


def provisiona_fonte(uc_catalog: str, fonte: str) -> dict:
    """Provisioning idempotente di una fonte: tabella raw + tabelle cur
    (nomi della riga config del cliente, fallback agli standard) e
    aggiornamento della view di overview. Ritorna {tabelle, view}."""
    cat = (uc_catalog or "").strip()
    if fonte not in FONTI_SUPPORTATE:
        raise ValueError(f"fonte non supportata: {fonte!r}")
    if not cat:
        raise ValueError("uc_catalog mancante")
    cfg = _config_fonte(cat, fonte)
    tabelle = []
    # Tabella raw (schema standard NB01, nome dal config o standard).
    raw_reale = (cfg.get("raw_table") or "").strip() or _RAW_STD[fonte]
    try:
        run_query(_ddl_raw(cat, raw_reale))
    except Exception as exc:
        raise RuntimeError(
            f"creazione della tabella {cat}.raw.{raw_reale} fallita: {exc}"
        ) from exc
    tabelle.append(f"{cat}.raw.{raw_reale}")
    # Tabelle cur dal registro DDL (header + dettaglio; per gli estratti
    # conto la dettaglio è estratti_conto_movimenti).
    for std, campo, ddl in _DDL_CUR[fonte]:
        reale = (cfg.get(campo) or "").strip() or std
        sql = ddl.replace("{cat}", cat)
        if reale != std:
            # il FQN compare solo nella prima riga del DDL
            sql = sql.replace(f"{cat}.cur.{std}", f"{cat}.cur.{reale}")
        try:
            run_query(sql)
        except Exception as exc:
            raise RuntimeError(
                f"creazione della tabella {cat}.cur.{reale} fallita: {exc}"
            ) from exc
        tabelle.append(f"{cat}.cur.{reale}")
    view = aggiorna_view_overview(cat)
    return {"tabelle": tabelle, "view": view}


def aggiorna_view_overview(uc_catalog: str) -> bool:
    """Ricrea <cat>.cur.vw_overview_entrate_uscite SOLO se cambia la firma.

    Replica il notebook 03_Views_Overview: UNION dei frammenti delle fonti
    ATTIVE nel config del cliente e con tabella cur esistente (nome tabella
    dal config); la firma di confronto è l'insieme delle tabelle cur
    referenziate (SHOW CREATE TABLE sulla view esistente + regex). Se non c'è
    nessuna fonte disponibile ritorna False SENZA creare nulla.
    """
    cat = (uc_catalog or "").strip()
    if not cat:
        return False
    try:
        attive = _fonti_attive_config(cat)
    except Exception as exc:
        raise RuntimeError(
            f"lettura del config delle fonti del cliente '{cat}' fallita: {exc}"
        ) from exc
    incluse, frammenti, tabelle = [], [], []
    for fonte in FONTI_SUPPORTATE:  # ordine fisso dell'UNION (notebook 03)
        fcfg = attive.get(fonte)
        if fcfg is None:
            continue
        reg = _FRAMMENTI[fonte]
        std = reg["tables"][0]
        reale = (fcfg.get(_MAIN_TABLE_KEY[fonte]) or "").strip() or std
        try:
            esiste = _cur_esiste(cat, reale)
        except Exception as exc:
            raise RuntimeError(
                f"verifica delle tabelle cur di '{cat}' fallita: {exc}"
            ) from exc
        if not esiste:
            logger.info("View overview di '%s': fonte '%s' esclusa (tabella cur "
                        "assente: %s)", cat, fonte, reale)
            continue
        sql = reg["sql"].replace("{cat}", cat)
        if reale != std:
            sql = sql.replace(f"{cat}.cur.{std}", f"{cat}.cur.{reale}")
        incluse.append(fonte)
        frammenti.append(sql)
        tabelle.append(f"{cat}.cur.{reale}")
    if not incluse:
        logger.info("View overview di '%s': nessuna fonte disponibile, nessuna "
                    "creazione", cat)
        return False
    view = f"{cat}.cur.vw_overview_entrate_uscite"
    tabelle = sorted(set(tabelle))
    # CONDIZIONALE: la view legge le tabelle cur a ogni query, va ricreata
    # solo se cambia la DEFINIZIONE (insieme delle tabelle referenziate).
    try:
        view_esiste = _cur_esiste(cat, "vw_overview_entrate_uscite")
        if view_esiste:
            stmt = run_query(f"SHOW CREATE TABLE {view}")[0]["createtab_stmt"].replace("`", "")
            rx = re.compile(rf"{re.escape(cat)}\.cur\.[a-zA-Z_0-9]+")
            esistenti = sorted(set(rx.findall(stmt)) - {view})
            if esistenti == tabelle:
                logger.info("View %s invariata (fonti: %s): nessuna ricreazione",
                            view, ", ".join(incluse))
                return False
    except Exception as exc:
        raise RuntimeError(
            f"confronto della firma della view {view} fallito: {exc}"
        ) from exc
    unione = "\n\n  UNION ALL\n".join(frammenti)
    try:
        run_query(f"""CREATE OR REPLACE VIEW {view}
COMMENT 'Overview standard entrate/uscite del framework Finanze (fonti incluse: {', '.join(incluse)})'
AS
SELECT
  t.data_movimento,
  year(t.data_movimento)  AS anno,
  month(t.data_movimento) AS mese,
  element_at(array('Gennaio','Febbraio','Marzo','Aprile','Maggio','Giugno',
                   'Luglio','Agosto','Settembre','Ottobre','Novembre','Dicembre'),
             month(t.data_movimento)) AS mese_nome,
  quarter(t.data_movimento) AS trimestre,
  t.tipo,
  t.livello,
  t.fonte,
  t.categoria,
  t.sottocategoria,
  t.fornitore,
  t.descrizione,
  CAST(t.importo_eur AS DECIMAL(12,2)) AS importo_eur,
  CAST(CASE WHEN t.tipo = 'uscita' THEN -t.importo_eur ELSE t.importo_eur END AS DECIMAL(12,2)) AS importo_con_segno,
  t.riferimento,
  t.file_path
FROM (
{unione}
) t
""")
    except Exception as exc:
        raise RuntimeError(f"ricreazione della view {view} fallita: {exc}") from exc
    logger.info("View %s ricreata con le fonti: %s", view, ", ".join(incluse))
    return True
