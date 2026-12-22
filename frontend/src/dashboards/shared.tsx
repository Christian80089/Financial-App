// Simboli condivisi tra App.tsx (shell) e le dashboard estratte in questa
// cartella (Dashboard, OverviewDashboard): configurazione per fonte
// (TipoConfig/CONFIG), delta di confronto, variazioni bolletta, giorni
// fatturati e BudgetRow. Estratti da App.tsx nel refactor del bundle.

import type { Bolletta } from '../types'
import { eur, kwhFmt, num, smcFmt } from '../lib/format'

export interface TipoConfig {
  icona: string
  navLabel: string
  titolo: string
  unita: string
  unitaPrezzo: string
  fonte: string
  consumo: (b: Bolletta) => number
  // Per gas e acqua: scissione del consumo in effettivo/stimato (per il trend)
  effettivo?: (b: Bolletta) => number
  stimato?: (b: Bolletta) => number
  // Solo per la TARI: nessuna linea di consumo nel trend (tributo fisso per superficie)
  senzaConsumo?: boolean
  // Etichetta alternativa per il KPI "Consumo totale" (es. "Superficie tassata")
  consumoLabel?: string
  // Raggruppamento alternativo al fornitore per filtri, colori e grafico a
  // ciambella (per ACI la spesa si raggruppa per targa/veicolo)
  gruppo?: (b: Bolletta) => string
  gruppoLabel?: string
  gruppoChartLabel?: string
  // Filtro per SINGOLA FORNITURA (seconda riga di chip): identificativo della
  // fornitura/utenza (POD, immobile, condominio, polizza...) — mostrato solo
  // quando la fonte ha più forniture distinte.
  fornitura?: (b: Bolletta) => string
  fornituraLabel?: string
  consumoAnnuo: (b: Bolletta) => string
  fmt: (v: number) => string
  // Regole anomalia AD-HOC della fonte. Senza questa chiave valgono i default
  // per la forma della fonte: duplicati e mandatory per tutte; consumo e
  // periodo SOLO per le fonti con consumo periodico (non senzaConsumo).
  // consumoMaxX = soglia × mediana (null = regola spenta);
  // periodoGiorni = [min, max] giorni del periodo fatturato (null = spenta).
  anomalie?: {
    duplicati?: boolean
    consumoMaxX?: number | null
    periodoGiorni?: [number, number] | null
    mandatory?: boolean
  }
}

// Config per tipo: la dashboard è unica, parametrizzata su luce/gas/acqua/tari.
// Per il gas il consumo fatturato del periodo è effettivo + stimato (dipende
// dalla tipologia di lettura del contatore, di solito è valorizzato solo uno).
// Per l'acqua il consumo fatturato è il totale consumi fatturati della bolletta.
// Per la TARI "consumo" = superficie tassata in mq (prezzo medio €/mq); il trend
// mostra solo gli importi, senza linea di consumo.
export const CONFIG: Record<'luce' | 'gas' | 'acqua' | 'tari' | 'condominio' | 'aci' | 'internet' | 'assicurazioni', TipoConfig> = {
  luce: {
    icona: '⚡',
    navLabel: 'Luce',
    titolo: 'Dashboard Bollette Luce',
    unita: 'kWh',
    unitaPrezzo: '€/kWh',
    fonte: 'workspace.cur.bollette_luce_header / _dettaglio',
    consumo: (b) => num(b.consumo_fatturato_kwh),
    consumoAnnuo: (b) =>
      b.consumo_annuo_kwh ? `${kwhFmt(num(b.consumo_annuo_kwh))} kWh` : '—',
    fmt: kwhFmt,
    fornitura: (b) => b.codice_pod || '—',
    fornituraLabel: 'POD',
    // Anomalie ad-hoc: bolletta mensile/bimestrale con consumo → tutte e
    // quattro le regole, consumo oltre 2,5× la mediana, periodo 15-110 giorni.
    anomalie: { consumoMaxX: 2.5, periodoGiorni: [15, 110] },
  },
  gas: {
    icona: '🔥',
    navLabel: 'Gas',
    titolo: 'Dashboard Bollette Gas',
    unita: 'Smc',
    unitaPrezzo: '€/Smc',
    fonte: 'workspace.cur.bollette_gas_header / _dettaglio',
    consumo: (b) =>
      num(b.consumo_fatturato_effettivo_smc) + num(b.consumo_fatturato_stimato_smc),
    effettivo: (b) => num(b.consumo_fatturato_effettivo_smc),
    stimato: (b) => num(b.consumo_fatturato_stimato_smc),
    consumoAnnuo: (b) =>
      b.consumo_annuo_stimato_smc ? `${smcFmt(num(b.consumo_annuo_stimato_smc))} Smc` : '—',
    fmt: smcFmt,
    fornitura: (b) => b.codice_pod || '—',
    fornituraLabel: 'POD',
    // Anomalie ad-hoc: bolletta mensile/bimestrale con consumo in Smc →
    // tutte e quattro le regole, consumo oltre 2,5× la mediana, 15-110 giorni.
    anomalie: { consumoMaxX: 2.5, periodoGiorni: [15, 110] },
  },
  acqua: {
    icona: '💧',
    navLabel: 'Acqua',
    titolo: 'Dashboard Bollette Acqua',
    unita: 'mc',
    unitaPrezzo: '€/mc',
    fonte: 'workspace.cur.bollette_acqua_header / _dettaglio',
    consumo: (b) => num(b.consumo_totale_fatturato_mc),
    effettivo: (b) => num(b.consumo_fatturato_effettivo_mc),
    stimato: (b) => num(b.consumo_fatturato_stimato_mc),
    consumoAnnuo: (b) =>
      b.consumo_medio_annuo_stimato_mc ? `${smcFmt(num(b.consumo_medio_annuo_stimato_mc))} mc` : '—',
    fmt: smcFmt,
    fornitura: (b) => b.indirizzo_fornitura || b.matricola_contatore || '—',
    fornituraLabel: 'Fornitura',
    // Anomalie ad-hoc: bolletta bimestrale con consumo in mc → tutte e quattro
    // le regole, consumo oltre 2,5× la mediana, periodo 15-110 giorni.
    anomalie: { consumoMaxX: 2.5, periodoGiorni: [15, 110] },
  },
  tari: {
    icona: '♻️',
    navLabel: 'TARI',
    titolo: 'Dashboard TARI',
    unita: 'mq',
    unitaPrezzo: '€/mq',
    fonte: 'workspace.cur.bollette_tari_header / _dettaglio',
    consumo: (b) => num(b.superficie_mq),
    senzaConsumo: true,
    consumoLabel: 'Superficie tassata',
    consumoAnnuo: (b) => (b.numero_rate ? `${b.numero_rate} rate` : '—'),
    fmt: (v) => `${Math.round(v)}`,
    fornitura: (b) => b.indirizzo_immobile || b.codice_utenza || '—',
    fornituraLabel: 'Immobile',
    // Anomalie ad-hoc: rate di un tributo ANNUALE su immobile → niente regole
    // su consumo e periodo (il periodo lungo è la norma, non un'anomalia):
    // SOLO duplicati e dati mancanti.
    anomalie: { consumoMaxX: null, periodoGiorni: null },
  },
  // Condominio: solleciti/avvisi di pagamento oneri condominiali. Non c'è un
  // consumo (quota millesimi): niente linea di consumo nel trend, il KPI mostra
  // il numero totale di rate dei documenti filtrati.
  condominio: {
    icona: '🏢',
    navLabel: 'Condominio',
    titolo: 'Dashboard Spese Condominio',
    unita: 'rate',
    unitaPrezzo: '€/rata',
    fonte: 'workspace.cur.spese_condominio_header / _dettaglio',
    consumo: () => 0,
    senzaConsumo: true,
    consumoLabel: 'Rate totali',
    consumoAnnuo: () => '—',
    fmt: (v) => `${Math.round(v)}`,
    fornitura: (b) => b.ente || '—',
    fornituraLabel: 'Condominio',
    // Anomalie ad-hoc: rate/oneri di condominio non periodici → SOLO
    // duplicati e dati mancanti.
    anomalie: { consumoMaxX: null, periodoGiorni: null },
  },
  // ACI: attestazioni di versamento del bollo auto. Il "consumo" è la validità
  // in mesi dei bolli pagati (KPI Validità bolli, prezzo medio €/mese);
  // niente linea di consumo nel trend; raggruppamento per targa (veicolo).
  aci: {
    icona: '🚗',
    navLabel: 'ACI',
    titolo: 'Dashboard Costi ACI Veicoli',
    unita: 'mesi',
    unitaPrezzo: '€/mese',
    fonte: 'workspace.cur.costi_aci_header / _dettaglio',
    consumo: (b) => num(b.validita_mesi),
    senzaConsumo: true,
    consumoLabel: 'Validità bolli',
    consumoAnnuo: () => '—',
    fmt: (v) => `${Math.round(v)}`,
    gruppo: (b) => b.targa || '—',
    gruppoLabel: 'Targa',
    gruppoChartLabel: 'Spesa per veicolo',
    // Anomalie ad-hoc: bollo ANNUALE per veicolo → SOLO duplicati e dati
    // mancanti (periodo lungo = norma, non anomalia).
    anomalie: { consumoMaxX: null, periodoGiorni: null },
  },
  // Internet: fatture di connettività (fibra/telefonia). Niente consumo fisico:
  // trend solo importi (senzaConsumo); il KPI "consumo" conta i documenti
  // (1 per fattura); raggruppamento per fornitura (codice contratto) così più
  // immobili/forniture dello stesso fornitore restano distinguibili.
  internet: {
    icona: '🌐',
    navLabel: 'Internet',
    titolo: 'Dashboard Bollette Internet',
    unita: 'fatture',
    unitaPrezzo: '€/fattura',
    fonte: 'workspace.cur.bollette_internet_header / _dettaglio',
    consumo: () => 1,
    senzaConsumo: true,
    consumoLabel: 'Fatture',
    consumoAnnuo: () => '—',
    fmt: (v) => `${Math.round(v)}`,
    fornitura: (b) => b.codice_fornitura || '—',
    fornituraLabel: 'Fornitura',
    // Anomalie ad-hoc: fattura mensile fissa (niente consumo) → duplicati,
    // periodo 15-110 giorni, dati mancanti.
    anomalie: { consumoMaxX: null, periodoGiorni: [15, 110] },
  },
  // Assicurazioni: polizze/quietanze/rate. Trend solo importi; raggruppamento
  // per tipo di polizza (RC auto, casa, vita, ...).
  assicurazioni: {
    icona: '🛡️',
    navLabel: 'Assicurazioni',
    titolo: 'Dashboard Assicurazioni',
    unita: 'polizze',
    unitaPrezzo: '€/polizza',
    fonte: 'workspace.cur.polizze_assicurazioni_header / _dettaglio',
    consumo: () => 1,
    senzaConsumo: true,
    consumoLabel: 'Polizze',
    consumoAnnuo: () => '—',
    fmt: (v) => `${Math.round(v)}`,
    gruppo: (b) => b.tipo_polizza || '—',
    gruppoLabel: 'Tipo polizza',
    gruppoChartLabel: 'Spesa per tipo',
    fornitura: (b) => b.numero_polizza || '—',
    fornituraLabel: 'Polizza',
    // Anomalie ad-hoc: premi/rate non periodici → SOLO duplicati e dati
    // mancanti.
    anomalie: { consumoMaxX: null, periodoGiorni: null },
  },
}

// Delta assoluto (€) e percentuale tra due periodi: abs null solo se il periodo
// di riferimento non esiste, pct null anche con base zero (niente divisione
// per zero, niente "0 €" al posto del dato mancante). Implementazione unica
// riusata da overview e dettaglio.
export interface DeltaEuro {
  abs: number | null
  pct: number | null
}
export const deltaEuro = (attuale: number, riferimento: number | null | undefined): DeltaEuro =>
  riferimento === null || riferimento === undefined
    ? { abs: null, pct: null }
    : {
        abs: attuale - riferimento,
        pct: riferimento === 0 ? null : ((attuale - riferimento) / Math.abs(riferimento)) * 100,
      }

// Come deltaEuro ma con il valore attuale anch'esso opzionale (es. prezzo
// medio quando il consumo manca): nessun confronto calcolabile → n.d.
export const deltaEuroOpt = (attuale: number | null, riferimento: number | null): DeltaEuro =>
  attuale === null ? { abs: null, pct: null } : deltaEuro(attuale, riferimento)

// Delta renderizzato con freccia, segno, Δ assoluto e Δ%: il colore non è
// l'unica informazione (freccia ↑/↓ + segno + testo). goodUp inverte il
// giudizio (es. per le entrate un aumento è positivo). fmt formatta il Δ
// assoluto: default eur (€); passare un formato con unità per i delta NON
// in valuta (es. consumi in kWh/Smc, prezzo medio in €/unità).
export function Delta({
  d,
  goodUp = false,
  fmt,
}: {
  d: DeltaEuro
  goodUp?: boolean
  fmt?: (v: number) => string
}) {
  if (d.abs === null) return <span className="delta-nd">n.d.</span>
  const up = d.abs > 0
  const cls = d.abs === 0 ? 'delta-flat' : up === goodUp ? 'delta-good' : 'delta-bad'
  const freccia = d.abs === 0 ? '→' : up ? '↑' : '↓'
  const segno = d.abs > 0 ? '+' : ''
  const pct = d.pct === null ? '' : ` (${d.pct > 0 ? '+' : ''}${d.pct.toFixed(1)}%)`
  return (
    <span className={cls}>
      {freccia} {segno}
      {(fmt ?? eur)(d.abs)}
      {pct}
    </span>
  )
}

// Giorni fatturati dal periodo (null se le date mancano o non sono leggibili).
export const giorniFatturati = (b: { periodo_inizio?: string | null; periodo_fine?: string | null }): number | null => {
  if (!b.periodo_inizio || !b.periodo_fine) return null
  const ms = new Date(b.periodo_fine).getTime() - new Date(b.periodo_inizio).getTime()
  if (Number.isNaN(ms)) return null
  return Math.round(ms / 86400000) + 1
}

// Variazioni di una bolletta rispetto alla precedente della stessa fornitura
// e allo stesso periodo dell'anno prima (Δ€ e Δ%, mai stime): se i periodi a
// confronto hanno durate molto diverse il confronto è segnalato indicativo.
export const variazioniBolletta = (
  b: Bolletta,
  tutte: Bolletta[],
  fornitura: (x: Bolletta) => string,
): {
  prec: { b: Bolletta; d: DeltaEuro; indicativo: boolean } | null
  yoy: { b: Bolletta; d: DeltaEuro; indicativo: boolean } | null
  giorni: number | null
} => {
  const dataDi = (x: Bolletta) => x.data_fattura || x.periodo_inizio || ''
  const serie = tutte
    .filter((x) => fornitura(x) === fornitura(b) && x.file_path !== b.file_path)
    .sort((x, y) => dataDi(x).localeCompare(dataDi(y)))
  const dataB = dataDi(b)
  const prec = [...serie].reverse().find((x) => dataDi(x) <= dataB) ?? null
  const my = b.periodo_inizio?.slice(0, 7) || dataB.slice(0, 7)
  const chiaveYoY = my ? `${Number(my.slice(0, 4)) - 1}${my.slice(4)}` : ''
  const yoy =
    chiaveYoY
      ? serie.find((x) => (x.periodo_inizio || x.data_fattura || '').slice(0, 7) === chiaveYoY) ?? null
      : null
  const imp = num(b.importo_totale_da_pagare_eur)
  const giorni = giorniFatturati(b)
  const durateDiverse = (o: Bolletta | null): boolean => {
    if (!o) return false
    const ggO = giorniFatturati(o)
    return giorni !== null && ggO !== null && Math.abs(giorni - ggO) > 15
  }
  return {
    prec: prec ? { b: prec, d: deltaEuro(imp, num(prec.importo_totale_da_pagare_eur)), indicativo: durateDiverse(prec) } : null,
    yoy: yoy ? { b: yoy, d: deltaEuro(imp, num(yoy.importo_totale_da_pagare_eur)), indicativo: durateDiverse(yoy) } : null,
    giorni,
  }
}

// Riga di /api/budget: budget mensile impostato dall'utente (per fonte:
// 'totale' = complessivo del mese, altrimenti la singola fonte).
export interface BudgetRow {
  fonte?: string | null
  anno: number | string
  mese: number | string
  budget_eur: number | string
  modificato_da: string | null
  modificato_at: string | null
}
