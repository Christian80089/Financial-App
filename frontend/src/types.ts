export interface Bolletta {
  file_path: string
  file_name: string
  fornitore: string
  numero_fattura: string
  codice_fornitura: string
  codice_pod: string
  indirizzo_fatturazione: string
  data_fattura: string | null
  periodo_inizio: string | null
  periodo_fine: string | null
  data_scadenza_pagamento: string | null
  data_scadenza_offerta: string | null
  importo_totale_da_pagare_eur: number | string | null
  // campi specifici luce
  potenza_impegnata_kw?: number | string | null
  consumo_fatturato_kwh?: number | null
  consumo_annuo_kwh?: number | null
  // campi specifici gas
  categoria_uso?: string | null
  matricola_contatore?: string | null
  consumo_fatturato_effettivo_smc?: number | string | null
  consumo_fatturato_stimato_smc?: number | string | null
  consumo_annuo_stimato_smc?: number | string | null
  // campi specifici acqua
  tipologia_fattura?: string | null
  tipologia_tariffa?: string | null
  consumo_fatturato_effettivo_mc?: number | string | null
  consumo_fatturato_stimato_mc?: number | string | null
  consumo_totale_fatturato_mc?: number | string | null
  consumo_medio_annuo_stimato_mc?: number | string | null
  // campi specifici TARI (numero_avviso e data_avviso arrivano dal backend
  // aliasati come numero_fattura / data_fattura)
  codice_utenza?: string | null
  indirizzo_immobile?: string | null
  categoria_utenza?: string | null
  dati_catastali?: string | null
  riduzioni?: string | null
  anno_riferimento?: number | null
  giorni?: number | null
  superficie_mq?: number | null
  numero_rate?: number | null
  quota_tari_eur?: number | string | null
  quota_tefa_eur?: number | string | null
  // campi specifici condominio (data_documento e gestione_periodo_* arrivano
  // dal backend aliasati come data_fattura / periodo_inizio / periodo_fine)
  ente?: string | null
  amministratore?: string | null
  condominio_indirizzo?: string | null
  unita_immobiliare_codice?: string | null
  tipo_documento?: string | null
  gestione_tipo?: string | null
  // campi specifici ACI (data_versamento e data_scadenza_bollo arrivano dal
  // backend aliasati come data_fattura / data_scadenza_pagamento)
  targa?: string | null
  tipo_veicolo?: string | null
  alimentazione?: string | null
  classe_ambientale?: string | null
  potenza_kw?: number | null
  destinazione_uso?: string | null
  causale_versamento?: string | null
  regione?: string | null
  ufficio_esattore?: string | null
  identificativo_bollo?: string | null
  data_immatricolazione?: string | null
  validita_mesi?: number | null
  tassa_eur?: number | string | null
  sanzioni_eur?: number | string | null
  interessi_eur?: number | string | null
  // campi specifici internet
  tipo_servizio?: string | null
  indirizzo_fornitura?: string | null
  // campi specifici assicurazioni (numero_documento e data_documento arrivano
  // dal backend aliasati come numero_fattura / data_fattura)
  tipo_polizza?: string | null
  numero_polizza?: string | null
  frequenza_pagamento?: string | null
  data_effetto?: string | null
  data_scadenza?: string | null
  nome_offerta: string | null
  metodo_pagamento: string | null
  mercato: string | null
  tipologia_cliente: string | null
  // Flag qualità sui campi obbligatori (calcolato in NB01, propagato alle
  // tabelle cur da NB02): false = campi mandatory mancanti nell'estrazione.
  mandatory_ok?: boolean | null
  mandatory_missing?: string | null
  // Stato di revisione (gate bloccante): confermato | rigettato | da_revisionare,
  // con chi e quando (da /api/bollette via staging.revisioni_documenti).
  stato_revisione?: string | null
  confermato_da?: string | null
  confermato_at?: string | null
  // Business key del documento (identità di business: revisioni e anomalie).
  bk?: string | null
  // Stato di pagamento impostato dall'utente (da_pagare | pagato_dichiarato |
  // pagato_verificato, default da_pagare) e data di pagamento dichiarata.
  stato_pagamento?: string | null
  data_pagamento?: string | null
}

export interface Voce {
  file_path: string
  fornitore: string
  numero_fattura: string
  data_fattura: string | null
  voce_ordine: number | null
  descrizione: string | null
  importo_eur: number | string | null
  quantita: string | null
}

export interface ApiResponse {
  header: Bolletta[]
  dettaglio: Voce[]
  generated_at: string
}

export interface BustaPaga {
  file_path: string
  file_name: string
  datore_lavoro: string
  azienda: string | null
  mese_numero: number | null
  anno: number | null
  periodo_paga: string | null
  periodo_data: string | null
  ore_lavorate: number | string | null
  ore_smart_working: number | string | null
  ore_straordinarie: number | string | null
  ore_ferie_residue: number | string | null
  ore_permessi_residui: number | string | null
  giorni_lavorati: number | null
  giorni_retribuiti: number | null
  retribuzione_mensile_eur: number | string | null
  totale_competenze_eur: number | string | null
  totale_ritenute_eur: number | string | null
  netto_in_busta_eur: number | string | null
  irpef_netta_mensile_eur: number | string | null
  addizionale_regionale_eur: number | string | null
  addizionale_comunale_eur: number | string | null
  tfr_mese_eur: number | string | null
  // Flag qualità sui campi obbligatori (calcolato in NB01, propagato alle
  // tabelle cur da NB02): false = campi mandatory mancanti nell'estrazione.
  mandatory_ok?: boolean | null
  mandatory_missing?: string | null
  // Stato di revisione (gate bloccante): confermato | rigettato | da_revisionare,
  // con chi e quando (da /api/bollette via staging.revisioni_documenti).
  stato_revisione?: string | null
  confermato_da?: string | null
  confermato_at?: string | null
}

export interface VocePaga {
  file_path: string
  anno: number | null
  mese_numero: number | null
  voce_ordine: number | null
  codice: string | null
  descrizione: string | null
  ore_o_giorni: number | string | null
  dato_base: number | string | null
  importo_figurativo_eur: number | string | null
  ritenuta_eur: number | string | null
  competenza_eur: number | string | null
}

export interface StipendioResponse {
  header: BustaPaga[]
  dettaglio: VocePaga[]
  generated_at: string
}

// Estratti conto (ING Conto Corrente Arancio): header = un estratto,
// dettaglio = un movimento (uscita o entrata).
export interface EstrattoConto {
  file_path: string
  file_name: string
  fornitore: string
  banca: string | null
  tipo_conto: string | null
  frequenza: string | null
  data_riferimento: string | null
  data_inizio_movimenti: string | null
  data_fine_movimenti: string | null
  saldo_iniziale_eur: number | string | null
  saldo_finale_eur: number | string | null
  n_movimenti: number | null
  // Flag qualità sui campi obbligatori (vedi Bolletta/BustaPaga).
  mandatory_ok?: boolean | null
  mandatory_missing?: string | null
  // Stato di revisione (gate bloccante): confermato | rigettato | da_revisionare.
  stato_revisione?: string | null
  confermato_da?: string | null
  confermato_at?: string | null
}

export interface Movimento {
  file_path: string
  fornitore: string
  data_riferimento: string | null
  movimento_ordine: number | null
  data_operazione: string | null
  data_valuta: string | null
  uscita_eur: number | string | null
  entrata_eur: number | string | null
  descrizione: string | null
}

export interface EstrattiContoResponse {
  header: EstrattoConto[]
  dettaglio: Movimento[]
  generated_at: string
}

// Tipo di pagina/dashboard: overview + le fonti con pagina dedicata (le
// stesse chiavi "fonti" del config cliente; i valori alimentano il parametro
// `tipo` di /api/bollette). Condiviso da App, pannelli modali e hooks.
export type Tipo =
  | 'overview'
  | 'luce'
  | 'gas'
  | 'acqua'
  | 'tari'
  | 'condominio'
  | 'aci'
  | 'internet'
  | 'assicurazioni'
  | 'stipendio'
  | 'estratti_conto'
