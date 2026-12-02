import { Fragment, useEffect, useMemo, useState } from 'react'
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  ArcElement,
  BarController,
  LineController,
  DoughnutController,
  Title,
  Tooltip,
  Legend,
} from 'chart.js'
import { Bar, Doughnut } from 'react-chartjs-2'
import './App.css'

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  ArcElement,
  BarController,
  LineController,
  DoughnutController,
  Title,
  Tooltip,
  Legend,
)

interface Bolletta {
  file_path: string
  file_name: string
  fornitore: string
  numero_fattura: string
  codice_fornitura: string
  codice_pod: string
  cliente_nome: string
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
  codice_cliente?: string | null
  tipologia_fattura?: string | null
  tipologia_tariffa?: string | null
  consumo_fatturato_effettivo_mc?: number | string | null
  consumo_fatturato_stimato_mc?: number | string | null
  consumo_totale_fatturato_mc?: number | string | null
  consumo_medio_annuo_stimato_mc?: number | string | null
  // campi specifici TARI (numero_avviso e data_avviso arrivano dal backend
  // aliasati come numero_fattura / data_fattura)
  codice_contribuente?: string | null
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
  // campi specifici condominio (data_documento e gestione_periodo_* arrivano dal
  // backend aliasati come data_fattura / periodo_inizio / periodo_fine)
  ente?: string | null
  amministratore?: string | null
  condominio_indirizzo?: string | null
  destinatario_nome?: string | null
  destinatario_indirizzo?: string | null
  unita_immobiliare_codice?: string | null
  tipo_documento?: string | null
  gestione_tipo?: string | null
  iban?: string | null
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
  nome_offerta: string | null
  metodo_pagamento: string | null
  mercato: string | null
  tipologia_cliente: string | null
}

interface Voce {
  file_path: string
  fornitore: string
  numero_fattura: string
  data_fattura: string | null
  voce_ordine: number | null
  descrizione: string | null
  importo_eur: number | string | null
  quantita: string | null
}

interface ApiResponse {
  header: Bolletta[]
  dettaglio: Voce[]
  generated_at: string
}

interface BustaPaga {
  file_path: string
  file_name: string
  datore_lavoro: string
  azienda: string | null
  dipendente_nome: string | null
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
}

interface VocePaga {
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

interface StipendioResponse {
  header: BustaPaga[]
  dettaglio: VocePaga[]
  generated_at: string
}

// Estratti conto (ING Conto Corrente Arancio): header = un estratto,
// dettaglio = un movimento (uscita o entrata).
interface EstrattoConto {
  file_path: string
  file_name: string
  fornitore: string
  banca: string | null
  tipo_conto: string | null
  intestatario: string | null
  indirizzo_intestatario: string | null
  numero_conto: string | null
  abi: string | null
  cab: string | null
  iban: string | null
  bic: string | null
  frequenza: string | null
  data_riferimento: string | null
  data_inizio_movimenti: string | null
  data_fine_movimenti: string | null
  saldo_iniziale_eur: number | string | null
  saldo_finale_eur: number | string | null
  n_movimenti: number | null
}

interface Movimento {
  file_path: string
  fornitore: string
  numero_conto: string | null
  data_riferimento: string | null
  movimento_ordine: number | null
  data_operazione: string | null
  data_valuta: string | null
  uscita_eur: number | string | null
  entrata_eur: number | string | null
  descrizione: string | null
}

interface EstrattiContoResponse {
  header: EstrattoConto[]
  dettaglio: Movimento[]
  generated_at: string
}

const PALETTE = ['#ff6384', '#36a2eb', '#ffce56', '#4bc0c0', '#9966ff']

const num = (v: number | string | null | undefined): number =>
  v === null || v === undefined ? 0 : typeof v === 'number' ? v : parseFloat(v) || 0

const eur = (v: number): string =>
  new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' }).format(v)

// Numeri decimali con separatore italiano (virgola), es. 10,868 — per i KPI di
// prezzo medio e le colonne prezzo in tabella (prima erano con toFixed, col punto)
const decFmt = (v: number, decimals = 3): string =>
  new Intl.NumberFormat('it-IT', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(v)

const kwhFmt = (v: number): string => new Intl.NumberFormat('it-IT').format(Math.round(v))

const smcFmt = (v: number): string =>
  new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 }).format(v)

const dateFmt = (s: string | null): string =>
  s
    ? new Date(s).toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: 'numeric' })
    : '—'

const monthLabel = (key: string): string => {
  const [y, m] = key.split('-')
  return `${m}/${y.slice(2)}`
}

const MESI = [
  'Gennaio', 'Febbraio', 'Marzo', 'Aprile', 'Maggio', 'Giugno',
  'Luglio', 'Agosto', 'Settembre', 'Ottobre', 'Novembre', 'Dicembre',
]

// Etichetta compatta per il trend stipendio: '11/26'. Tredicesima e
// quattordicesima rientrano nei mesi di dicembre e giugno (vedi meseDi).
const stipendioPeriodoLabel = (key: string): string => {
  const [y, m] = key.split('-')
  return `${m}/${y.slice(2)}`
}

// Tredicesima (mese 13) e quattordicesima (mese 14) rientrano rispettivamente
// nei mesi di dicembre (12) e giugno (6): nel trend si sommano a quei mesi e
// nella tabella le buste sono ordinate accanto ad essi. NB: i valori numerici
// dall'API arrivano come stringhe JSON, quindi il confronto passa per Number().
const meseDi = (m: number | string): number => {
  const n = Number(m)
  return n === 13 ? 12 : n === 14 ? 6 : n
}

const oreFmt = (v: number): string =>
  new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 }).format(v)

// Chiave del trimestre per gli estratti conto (es. 2025-3), usata dalla
// granularità 'trimestre' di granKey qui sotto.
const trimestreKey = (iso: string): string => {
  const d = new Date(iso)
  return `${d.getFullYear()}-${Math.floor(d.getMonth() / 3)}`
}

// Granularità del trend degli estratti conto: da giorno fino ad anno.
type Gran = 'giorno' | 'mese' | 'trimestre' | 'anno'

// Chiave del bucket del trend alla granularità scelta; l'ordinamento
// lessicografico della chiave coincide con quello cronologico.
const granKey = (iso: string, gran: Gran): string => {
  if (gran === 'anno') return String(new Date(iso).getFullYear())
  if (gran === 'mese') {
    const d = new Date(iso)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  }
  if (gran === 'trimestre') return trimestreKey(iso)
  return iso.slice(0, 10) // giorno: YYYY-MM-DD
}

// Etichetta compatta del bucket a partire dalla chiave: 28/11/26 (giorno),
// 11/26 (mese), T4 25 (trimestre), 2025 (anno).
const granLabel = (key: string, gran: Gran): string => {
  if (gran === 'anno') return key
  if (gran === 'mese') return monthLabel(key)
  if (gran === 'trimestre') {
    const [y, q] = key.split('-')
    return `T${Number(q) + 1} ${y.slice(2)}`
  }
  const [y, m, d] = key.split('-')
  return `${d}/${m}/${y.slice(2)}`
}

// Palette per le categorie di movimento degli estratti conto; il colore è
// deterministico dalla categoria (stesso colore in badge e ciambella).
const EC_PALETTE = [
  '#ff6384', '#36a2eb', '#ffce56', '#4bc0c0', '#9966ff',
  '#ff9f40', '#4dc3a7', '#a78bfa', '#f7786b',
]

const catColorOf = (cat: string): string => {
  let h = 0
  for (let i = 0; i < cat.length; i++) h = (h * 31 + cat.charCodeAt(i)) >>> 0
  return EC_PALETTE[h % EC_PALETTE.length]
}

type Tipo =
  | 'overview'
  | 'luce'
  | 'gas'
  | 'acqua'
  | 'tari'
  | 'condominio'
  | 'aci'
  | 'stipendio'
  | 'estratti_conto'

interface TipoConfig {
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
  consumoAnnuo: (b: Bolletta) => string
  fmt: (v: number) => string
}

// Config per tipo: la dashboard è unica, parametrizzata su luce/gas/acqua/tari.
// Per il gas il consumo fatturato del periodo è effettivo + stimato (dipende
// dalla tipologia di lettura del contatore, di solito è valorizzato solo uno).
// Per l'acqua il consumo fatturato è il totale consumi fatturati della bolletta.
// Per la TARI "consumo" = superficie tassata in mq (prezzo medio €/mq); il trend
// mostra solo gli importi, senza linea di consumo.
const CONFIG: Record<'luce' | 'gas' | 'acqua' | 'tari' | 'condominio' | 'aci', TipoConfig> = {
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
  },
}

function Chip({
  active,
  color,
  onClick,
  children,
}: {
  active: boolean
  color?: string
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      className={`chip${active ? ' chip-active' : ''}`}
      style={active && color ? { borderColor: color, color: color } : undefined}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

function Dashboard({ tipo }: { tipo: 'luce' | 'gas' | 'acqua' | 'tari' | 'condominio' | 'aci' }) {
  const cfg = CONFIG[tipo]
  const [data, setData] = useState<ApiResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selFornitori, setSelFornitori] = useState<string[]>([])
  const [selAnni, setSelAnni] = useState<string[]>([])
  const [expanded, setExpanded] = useState<string | null>(null)

  const load = (refresh = false) => {
    setLoading(true)
    setError(null)
    fetch(`/api/bollette?tipo=${tipo}${refresh ? '&refresh=true' : ''}`)
      .then((r) => {
        if (!r.ok) throw new Error(`API error ${r.status}`)
        return r.json()
      })
      .then((json: ApiResponse) => {
        setData(json)
        setLoading(false)
      })
      .catch((e) => {
        console.error('Error:', e)
        setError(String(e))
        setLoading(false)
      })
  }

  useEffect(() => {
    load()
  }, [])

  // Raggruppamento dei documenti: per fornitore (default) o per la chiave
  // alternativa del tipo (es. targa per ACI)
  const gruppoFn = cfg.gruppo ?? ((b: Bolletta) => b.fornitore)
  const fornitori = useMemo(
    () => [...new Set((data?.header ?? []).map((b) => gruppoFn(b)))].sort(),
    [data],
  )

  const anni = useMemo(
    () =>
      [...new Set((data?.header ?? []).map((b) => (b.periodo_inizio || b.data_fattura || '').slice(0, 4)))]
        .filter((a) => a.length === 4)
        .sort(),
    [data],
  )

  const colorFor = (name: string): string =>
    PALETTE[fornitori.indexOf(name) % PALETTE.length]

  const toggle = (list: string[], setList: (v: string[]) => void, value: string) => {
    setList(list.includes(value) ? list.filter((v) => v !== value) : [...list, value])
  }

  const filtered = useMemo(
    () =>
      (data?.header ?? []).filter(
        (b) =>
          (selFornitori.length === 0 || selFornitori.includes(gruppoFn(b))) &&
          (selAnni.length === 0 ||
            selAnni.includes((b.periodo_inizio || b.data_fattura || '').slice(0, 4))),
      ),
    [data, selFornitori, selAnni],
  )

  const filteredPaths = useMemo(() => new Set(filtered.map((b) => b.file_path)), [filtered])

  const filteredDetail = useMemo(
    () => (data?.dettaglio ?? []).filter((v) => filteredPaths.has(v.file_path)),
    [data, filteredPaths],
  )

  const kpis = useMemo(() => {
    const totEur = filtered.reduce((s, b) => s + num(b.importo_totale_da_pagare_eur), 0)
    // Per il condominio il "consumo" è il numero di rate dei documenti filtrati
    const totConsumo =
      tipo === 'condominio'
        ? filteredDetail.length
        : filtered.reduce((s, b) => s + cfg.consumo(b), 0)
    return {
      totEur,
      totConsumo,
      n: filtered.length,
      avgPrice: totConsumo > 0 ? totEur / totConsumo : null,
      avgBolletta: filtered.length > 0 ? totEur / filtered.length : null,
    }
  }, [filtered, filteredDetail, cfg, tipo])

  const months = useMemo(() => {
    const m = new Map<
      string,
      { eur: number; consumo: number; effettivo: number; stimato: number }
    >()
    filtered.forEach((b) => {
      const key = (b.periodo_inizio || b.data_fattura || '').slice(0, 7)
      if (!key) return
      const cur = m.get(key) || { eur: 0, consumo: 0, effettivo: 0, stimato: 0 }
      cur.eur += num(b.importo_totale_da_pagare_eur)
      cur.consumo += cfg.consumo(b)
      // Per il gas tiene traccia separatamente di effettivo e stimato;
      // per la luce vale l'intero consumo come "effettivo" e nessuno stimato.
      cur.effettivo += cfg.effettivo ? cfg.effettivo(b) : cfg.consumo(b)
      cur.stimato += cfg.stimato ? cfg.stimato(b) : 0
      m.set(key, cur)
    })
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [filtered, cfg])

  const perFornitore = useMemo(
    () =>
      fornitori
        .map((f) => ({
          name: f,
          value: filtered
            .filter((b) => gruppoFn(b) === f)
            .reduce((s, b) => s + num(b.importo_totale_da_pagare_eur), 0),
        }))
        .filter((d) => d.value > 0),
    [filtered, fornitori],
  )

  const topVoci = useMemo(() => {
    const m = new Map<string, number>()
    filteredDetail.forEach((v) => {
      const key = v.descrizione || '(senza descrizione)'
      m.set(key, (m.get(key) || 0) + num(v.importo_eur))
    })
    return [...m.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([label, value]) => ({ label, value }))
  }, [filteredDetail])

  const vociPerFattura = (filePath: string): Voce[] =>
    (data?.dettaglio ?? [])
      .filter((v) => v.file_path === filePath)
      .sort((a, b) => (a.voce_ordine ?? 0) - (b.voce_ordine ?? 0))

  // Se il tipo distingue effettivo/stimato (gas) il trend mostra due linee:
  // effettivo in continua, stimato in tratteggio. Altrimenti una linea unica.
  const consumiDatasets = cfg.senzaConsumo
    ? []
    : cfg.stimato
    ? [
        {
          type: 'line' as const,
          label: `Consumo effettivo (${cfg.unita})`,
          data: months.map(([, v]) => v.effettivo),
          borderColor: '#ff6384',
          backgroundColor: '#ff6384',
          yAxisID: 'y1',
          tension: 0.3,
          pointRadius: 3,
        },
        {
          type: 'line' as const,
          label: `Consumo stimato (${cfg.unita})`,
          data: months.map(([, v]) => v.stimato),
          borderColor: '#ff9f40',
          backgroundColor: '#ff9f40',
          yAxisID: 'y1',
          tension: 0.3,
          pointRadius: 3,
          borderDash: [6, 4],
        },
      ]
    : [
        {
          type: 'line' as const,
          label: `Consumo (${cfg.unita})`,
          data: months.map(([, v]) => v.consumo),
          borderColor: '#ff6384',
          backgroundColor: '#ff6384',
          yAxisID: 'y1',
          tension: 0.3,
          pointRadius: 3,
        },
      ]

  const trendData = {
    labels: months.map(([k]) => monthLabel(k)),
    datasets: [
      {
        type: 'bar' as const,
        label: 'Importo (€)',
        data: months.map(([, v]) => v.eur),
        backgroundColor: 'rgba(54, 162, 235, 0.7)',
        yAxisID: 'y',
      },
      ...consumiDatasets,
    ],
  }

  const trendOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index' as const, intersect: false },
    plugins: {
      legend: { position: 'top' as const },
      tooltip: {
        callbacks: {
          label: (
            ctx: { dataset: { label?: string }; datasetIndex: number; parsed: { y: number } },
          ) =>
            ` ${ctx.dataset.label ?? ''}: ${
              ctx.datasetIndex === 0 ? eur(ctx.parsed.y) : `${cfg.fmt(ctx.parsed.y)} ${cfg.unita}`
            }`,
        },
      },
    },
    scales: {
      y: {
        type: 'linear' as const,
        position: 'left' as const,
        title: { display: true, text: 'Importo (€)' },
        beginAtZero: true,
      },
      y1: {
        type: 'linear' as const,
        position: 'right' as const,
        title: { display: true, text: `Consumo (${cfg.unita})` },
        beginAtZero: true,
        grid: { drawOnChartArea: false },
      },
    },
  }

  const fornitoriData = {
    labels: perFornitore.map((d) => d.name),
    datasets: [
      {
        data: perFornitore.map((d) => d.value),
        backgroundColor: perFornitore.map((d) => colorFor(d.name)),
        borderWidth: 1,
      },
    ],
  }

  const vociData = {
    labels: topVoci.map((v) => v.label),
    datasets: [
      {
        label: 'Totale (€)',
        data: topVoci.map((v) => v.value),
        backgroundColor: 'rgba(153, 102, 255, 0.7)',
      },
    ],
  }

  const vociOptions = {
    indexAxis: 'y' as const,
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          label: (ctx: { parsed: { x: number } }) => ` ${eur(ctx.parsed.x)}`,
        },
      },
    },
    scales: {
      x: { beginAtZero: true, title: { display: true, text: 'Totale (€)' } },
    },
  }

  const sortedBollette = useMemo(
    () => [...filtered].sort((a, b) => (b.data_fattura || '').localeCompare(a.data_fattura || '')),
    [filtered],
  )

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>
            {cfg.icona} {cfg.titolo}
          </h1>
          <p className="subtitle">
            {loading
              ? 'Caricamento...'
              : `${filtered.length} ${
                  tipo === 'tari'
                    ? 'avvisi'
                    : tipo === 'condominio'
                    ? 'documenti'
                    : tipo === 'aci'
                    ? 'ricevute'
                    : 'bollette'
                } · ${filteredDetail.length} ${tipo === 'condominio' ? 'rate' : 'voci di costo'}`}
          </p>
        </div>
        <button className="refresh" onClick={() => load(true)} disabled={loading}>
          ↻ Aggiorna
        </button>
      </header>

      {error && (
        <div className="error">
          Errore nel caricamento dati: {error}
        </div>
      )}

      {loading && !data ? (
        <div className="loading">Caricamento bollette da Unity Catalog…</div>
      ) : (
        <>
          <section className="filters">
            <div className="filter-group">
              <span className="filter-label">{cfg.gruppoLabel ?? 'Fornitore'}</span>
              {fornitori.map((f) => (
                <Chip
                  key={f}
                  active={selFornitori.includes(f)}
                  color={colorFor(f)}
                  onClick={() => toggle(selFornitori, setSelFornitori, f)}
                >
                  {f}
                </Chip>
              ))}
              {selFornitori.length > 0 && (
                <button className="clear" onClick={() => setSelFornitori([])}>
                  ✕
                </button>
              )}
            </div>
            <div className="filter-group">
              <span className="filter-label">Anno</span>
              {anni.map((a) => (
                <Chip
                  key={a}
                  active={selAnni.includes(a)}
                  onClick={() => toggle(selAnni, setSelAnni, a)}
                >
                  {a}
                </Chip>
              ))}
              {selAnni.length > 0 && (
                <button className="clear" onClick={() => setSelAnni([])}>
                  ✕
                </button>
              )}
            </div>
          </section>

          <section className="kpis">
            <div className="kpi">
              <span className="kpi-label">Spesa totale</span>
              <span className="kpi-value">{eur(kpis.totEur)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">{cfg.consumoLabel ?? 'Consumo totale'}</span>
              <span className="kpi-value">
                {cfg.fmt(kpis.totConsumo)} {cfg.unita}
              </span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Prezzo medio</span>
              <span className="kpi-value">
                {kpis.avgPrice !== null ? `${decFmt(kpis.avgPrice)} ${cfg.unitaPrezzo}` : '—'}
              </span>
            </div>
            <div className="kpi">
              <span className="kpi-label">{tipo === 'condominio' ? 'Documenti' : tipo === 'aci' ? 'Ricevute' : 'Bollette'}</span>
              <span className="kpi-value">{kpis.n}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Spesa media</span>
              <span className="kpi-value">{kpis.avgBolletta !== null ? eur(kpis.avgBolletta) : '—'}</span>
            </div>
          </section>

          <section className="grid">
            <div className="card card-wide">
              <h3>Trend mensile — importo e consumo</h3>
              <div className="chart-container">
                <Bar data={trendData} options={trendOptions} />
              </div>
            </div>
            <div className="card">
              <h3>{cfg.gruppoChartLabel ?? 'Spesa per fornitore'}</h3>
              <div className="chart-container">
                {perFornitore.length > 0 ? <Doughnut data={fornitoriData} /> : <p className="empty">Nessun dato</p>}
              </div>
            </div>
            <div className="card">
              <h3>{tipo === 'condominio' ? 'Top rate' : 'Top voci di costo'}</h3>
              <div className="chart-container">
                {topVoci.length > 0 ? <Bar data={vociData} options={vociOptions} /> : <p className="empty">Nessun dato</p>}
              </div>
            </div>
          </section>

          <section className="card">
            <h3>{tipo === 'condominio' ? 'Documenti' : tipo === 'aci' ? 'Ricevute' : 'Bollette'} <span className="hint">(clicca una riga per {tipo === 'condominio' ? 'rate e dettagli' : 'voci di costo e dettagli'})</span></h3>
            <div className="table-wrapper">
              <table className="bollette-table">
                <thead>
                  <tr>
                    <th>Fornitore</th>
                    <th>Fattura</th>
                    <th>Data</th>
                    <th>Periodo</th>
                    <th className="right">{cfg.unita}</th>
                    <th className="right">{cfg.unitaPrezzo}</th>
                    <th className="right">Importo</th>
                    <th>Scadenza</th>
                    <th>Doc</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedBollette.map((b) => {
                    const consumo = cfg.consumo(b)
                    const prezzo = consumo > 0
                      ? num(b.importo_totale_da_pagare_eur) / consumo
                      : null
                    const isOpen = expanded === b.file_path
                    return (
                      <Fragment key={b.file_path}>
                        <tr
                          className={`row${isOpen ? ' row-open' : ''}`}
                          onClick={() => setExpanded(isOpen ? null : b.file_path)}
                        >
                          <td>
                            <span className="badge" style={{ background: colorFor(gruppoFn(b)) }}>
                              {gruppoFn(b)}
                            </span>
                          </td>
                          <td>{tipo === 'condominio' ? b.tipo_documento : b.numero_fattura}</td>
                          <td>{dateFmt(b.data_fattura)}</td>
                          <td>
                            {tipo === 'aci'
                              ? b.validita_mesi
                                ? `${b.validita_mesi} mesi`
                                : '—'
                              : `${dateFmt(b.periodo_inizio)} → ${dateFmt(b.periodo_fine)}`}
                          </td>
                          <td className="right">{consumo > 0 ? cfg.fmt(consumo) : '—'}</td>
                          <td className="right">{prezzo !== null ? decFmt(prezzo) : '—'}</td>
                          <td className="right strong">{eur(num(b.importo_totale_da_pagare_eur))}</td>
                          <td>{dateFmt(b.data_scadenza_pagamento)}</td>
                          <td>
                            <a
                              className="doc-link"
                              href={b.file_path}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={b.file_name || 'Documento'}
                              onClick={(e) => e.stopPropagation()}
                            >
                              📄
                            </a>
                          </td>
                        </tr>
                        {isOpen && (
                          <tr className="detail-row">
                            <td colSpan={9}>
                              <div className="detail">
                                <div className="meta-grid">
                                  <div><b>Cliente:</b> {b.cliente_nome || b.destinatario_nome || '—'}</div>
                                  {(tipo === 'luce' || tipo === 'gas') && (
                                    <>
                                      <div><b>POD:</b> {b.codice_pod || '—'}</div>
                                      <div><b>Fornitura:</b> {b.codice_fornitura || '—'}</div>
                                    </>
                                  )}
                                  {tipo === 'luce' && (
                                    <div><b>Potenza:</b> {b.potenza_impegnata_kw ? `${num(b.potenza_impegnata_kw)} kW` : '—'}</div>
                                  )}
                                  {tipo === 'gas' && (
                                    <>
                                      <div><b>Categoria uso:</b> {b.categoria_uso || '—'}</div>
                                      <div><b>Matricola contatore:</b> {b.matricola_contatore || '—'}</div>
                                    </>
                                  )}
                                  {tipo === 'acqua' && (
                                    <>
                                      <div><b>Tipologia:</b> {b.tipologia_fattura || '—'}</div>
                                      <div><b>Tariffa:</b> {b.tipologia_tariffa || '—'}</div>
                                      <div><b>Matricola contatore:</b> {b.matricola_contatore || '—'}</div>
                                      <div><b>Cliente n.:</b> {b.codice_cliente || '—'}</div>
                                    </>
                                  )}
                                  {tipo === 'tari' && (
                                    <>
                                      <div><b>Anno:</b> {b.anno_riferimento ?? '—'}</div>
                                      <div><b>Contribuente n.:</b> {b.codice_contribuente || '—'}</div>
                                      <div><b>Utenza n.:</b> {b.codice_utenza || '—'}</div>
                                      <div><b>Categoria:</b> {b.categoria_utenza || '—'}</div>
                                      <div><b>Immobile:</b> {b.indirizzo_immobile || '—'}</div>
                                      <div><b>Dati catastali:</b> {b.dati_catastali || '—'}</div>
                                      <div><b>Superficie:</b> {b.superficie_mq ? `${b.superficie_mq} mq · ${b.giorni ?? '—'} giorni` : '—'}</div>
                                      <div><b>Riduzioni:</b> {b.riduzioni || '—'}</div>
                                      <div><b>Quota Tari:</b> {eur(num(b.quota_tari_eur))}</div>
                                      <div><b>Quota TEFA:</b> {eur(num(b.quota_tefa_eur))}</div>
                                    </>
                                  )}
                                  {tipo === 'condominio' && (
                                    <>
                                      <div><b>Condominio:</b> {b.ente || '—'}</div>
                                      <div><b>Amministratore:</b> {b.amministratore || '—'}</div>
                                      <div><b>Indirizzo:</b> {b.condominio_indirizzo || '—'}</div>
                                      <div><b>Destinatario:</b> {b.destinatario_nome || '—'}</div>
                                      <div><b>Unità immobiliare:</b> {b.unita_immobiliare_codice || '—'}</div>
                                      <div><b>Tipo documento:</b> {b.tipo_documento || '—'}</div>
                                      <div><b>Gestione:</b> {b.gestione_tipo || '—'}</div>
                                      <div><b>IBAN:</b> {b.iban || '—'}</div>
                                    </>
                                  )}
                                  {tipo === 'aci' && (
                                    <>
                                      <div><b>Targa:</b> {b.targa || '—'}</div>
                                      <div><b>Veicolo:</b> {b.tipo_veicolo || '—'}</div>
                                      <div><b>Alimentazione:</b> {b.alimentazione || '—'}</div>
                                      <div><b>Classe:</b> {b.classe_ambientale || '—'}{b.potenza_kw ? ` · ${b.potenza_kw} kW` : ''}</div>
                                      <div><b>Causale:</b> {b.causale_versamento || '—'}</div>
                                      <div><b>Regione:</b> {b.regione || '—'}</div>
                                      <div><b>Esattore:</b> {b.ufficio_esattore || '—'}</div>
                                      <div><b>Identificativo bollo:</b> {b.identificativo_bollo || '—'}</div>
                                      <div><b>Immatricolazione:</b> {dateFmt(b.data_immatricolazione)}</div>
                                      <div><b>Validità:</b> {b.validita_mesi ? `${b.validita_mesi} mesi` : '—'}</div>
                                      <div><b>Tassa:</b> {eur(num(b.tassa_eur))}</div>
                                      <div><b>Sanzioni:</b> {eur(num(b.sanzioni_eur))}</div>
                                      <div><b>Interessi:</b> {eur(num(b.interessi_eur))}</div>
                                    </>
                                  )}
                                  {(tipo === 'luce' || tipo === 'gas') && (
                                    <>
                                      <div><b>Offerta:</b> {b.nome_offerta || '—'}</div>
                                      <div><b>Scadenza offerta:</b> {dateFmt(b.data_scadenza_offerta)}</div>
                                    </>
                                  )}
                                  <div><b>Pagamento:</b> {b.metodo_pagamento || '—'}</div>
                                  {(tipo === 'luce' || tipo === 'gas') && <div><b>Mercato:</b> {b.mercato || '—'}</div>}
                                  {tipo !== 'tari' && tipo !== 'condominio' && tipo !== 'aci' && (
                                    <div><b>Consumo annuo{tipo === 'gas' ? ' stimato' : tipo === 'acqua' ? ' medio stimato' : ''}:</b> {cfg.consumoAnnuo(b)}</div>
                                  )}
                                  <div>
                                    <b>File:</b>{' '}
                                    <a className="doc-link" href={b.file_path} target="_blank" rel="noopener noreferrer">
                                      {b.file_name || '—'}
                                    </a>
                                  </div>
                                </div>
                                <table className="voci-table">
                                  <thead>
                                    <tr>
                                      <th>#</th>
                                      <th>{tipo === 'condominio' ? 'Rata' : 'Voce di costo'}</th>
                                        <th>{tipo === 'condominio' ? 'Scadenza' : 'Quantità'}</th>
                                      <th className="right">Importo</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {vociPerFattura(b.file_path).map((v) => (
                                      <tr key={`${b.file_path}-${v.voce_ordine}`}>
                                        <td>{v.voce_ordine}</td>
                                        <td>{v.descrizione || '—'}</td>
                                        <td>{v.quantita || '—'}</td>
                                        <td className="right">{eur(num(v.importo_eur))}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <footer className="footer">
            Fonte: Unity Catalog — {cfg.fonte}
            {data?.generated_at ? ` · aggiornato ${new Date(data.generated_at).toLocaleString('it-IT')}` : ''}
          </footer>
        </>
      )}
    </div>
  )
}

function StipendioDashboard() {
  const [data, setData] = useState<StipendioResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selAnni, setSelAnni] = useState<string[]>([])
  const [vociMode, setVociMode] = useState<'competenze' | 'ritenute'>('competenze')
  const [expanded, setExpanded] = useState<string | null>(null)

  const load = (refresh = false) => {
    setLoading(true)
    setError(null)
    fetch(`/api/bollette?tipo=stipendio${refresh ? '&refresh=true' : ''}`)
      .then((r) => {
        if (!r.ok) throw new Error(`API error ${r.status}`)
        return r.json()
      })
      .then((json: StipendioResponse) => {
        setData(json)
        setLoading(false)
      })
      .catch((e) => {
        console.error('Error:', e)
        setError(String(e))
        setLoading(false)
      })
  }

  useEffect(() => {
    load()
  }, [])

  const anni = useMemo(
    () => [...new Set((data?.header ?? []).map((b) => String(b.anno)))].sort(),
    [data],
  )

  const toggleAnno = (a: string) =>
    setSelAnni(selAnni.includes(a) ? selAnni.filter((v) => v !== a) : [...selAnni, a])

  const filtered = useMemo(
    () =>
      (data?.header ?? []).filter(
        (b) => selAnni.length === 0 || selAnni.includes(String(b.anno)),
      ),
    [data, selAnni],
  )

  const filteredPaths = useMemo(() => new Set(filtered.map((b) => b.file_path)), [filtered])

  const filteredDetail = useMemo(
    () => (data?.dettaglio ?? []).filter((v) => filteredPaths.has(v.file_path)),
    [data, filteredPaths],
  )

  const kpis = useMemo(() => {
    const netto = filtered.reduce((s, b) => s + num(b.netto_in_busta_eur), 0)
    const ritenute = filtered.reduce((s, b) => s + num(b.totale_ritenute_eur), 0)
    const competenze = filtered.reduce((s, b) => s + num(b.totale_competenze_eur), 0)
    return {
      netto,
      ritenute,
      competenze,
      n: filtered.length,
      nettoMedio: filtered.length > 0 ? netto / filtered.length : null,
    }
  }, [filtered])

  // Un punto per periodo (anno-mese); tredicesima e quattordicesima (mese 13/14)
  // confluiscono in dicembre e giugno tramite meseDi.
  const mesi = useMemo(() => {
    const m = new Map<string, { netto: number; ore: number }>()
    filtered.forEach((b) => {
      if (b.anno === null || b.mese_numero === null) return
      const key = `${b.anno}-${String(meseDi(b.mese_numero)).padStart(2, '0')}`
      const cur = m.get(key) || { netto: 0, ore: 0 }
      cur.netto += num(b.netto_in_busta_eur)
      cur.ore += num(b.ore_lavorate)
      m.set(key, cur)
    })
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [filtered])

  // Composizione della busta: netto e dettaglio ritenute dall'header.
  const composizione = useMemo(() => {
    const irpef = filtered.reduce((s, b) => s + num(b.irpef_netta_mensile_eur), 0)
    const reg = filtered.reduce((s, b) => s + num(b.addizionale_regionale_eur), 0)
    const com = filtered.reduce((s, b) => s + num(b.addizionale_comunale_eur), 0)
    const altre = Math.max(0, kpis.ritenute - irpef - reg - com)
    return [
      { name: 'Netto in busta', value: kpis.netto },
      { name: 'IRPEF', value: irpef },
      { name: 'Addiz. regionale', value: reg },
      { name: 'Addiz. comunale', value: com },
      { name: 'Altre ritenute', value: altre },
    ].filter((d) => d.value > 0)
  }, [filtered, kpis])

  const topVoci = useMemo(() => {
    const m = new Map<string, number>()
    filteredDetail.forEach((v) => {
      const key = v.descrizione || '(senza descrizione)'
      const valore = num(vociMode === 'competenze' ? v.competenza_eur : v.ritenuta_eur)
      m.set(key, (m.get(key) || 0) + valore)
    })
    return [...m.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([label, value]) => ({ label, value }))
  }, [filteredDetail, vociMode])

  const vociPerBusta = (filePath: string): VocePaga[] =>
    (data?.dettaglio ?? [])
      .filter((v) => v.file_path === filePath)
      .sort((a, b) => (a.voce_ordine ?? 0) - (b.voce_ordine ?? 0))

  const trendData = {
    labels: mesi.map(([k]) => stipendioPeriodoLabel(k)),
    datasets: [
      {
        type: 'bar' as const,
        label: 'Netto in busta (€)',
        data: mesi.map(([, v]) => v.netto),
        backgroundColor: 'rgba(54, 162, 235, 0.7)',
        yAxisID: 'y',
      },
      {
        type: 'line' as const,
        label: 'Ore lavorate (h)',
        data: mesi.map(([, v]) => v.ore),
        borderColor: '#4bc0c0',
        backgroundColor: '#4bc0c0',
        yAxisID: 'y1',
        tension: 0.3,
        pointRadius: 3,
      },
    ],
  }

  const trendOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index' as const, intersect: false },
    plugins: {
      legend: { position: 'top' as const },
      tooltip: {
        callbacks: {
          label: (
            ctx: { dataset: { label?: string }; datasetIndex: number; parsed: { y: number } },
          ) =>
            ` ${ctx.dataset.label ?? ''}: ${
              ctx.datasetIndex === 0 ? eur(ctx.parsed.y) : `${oreFmt(ctx.parsed.y)} h`
            }`,
        },
      },
    },
    scales: {
      y: {
        type: 'linear' as const,
        position: 'left' as const,
        title: { display: true, text: 'Netto (€)' },
        beginAtZero: true,
      },
      y1: {
        type: 'linear' as const,
        position: 'right' as const,
        title: { display: true, text: 'Ore lavorate (h)' },
        beginAtZero: true,
        grid: { drawOnChartArea: false },
      },
    },
  }

  const composizioneData = {
    labels: composizione.map((d) => d.name),
    datasets: [
      {
        data: composizione.map((d) => d.value),
        backgroundColor: ['#36a2eb', '#ff6384', '#ffce56', '#9966ff', '#4bc0c0'],
        borderWidth: 1,
      },
    ],
  }

  const composizioneOptions = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { position: 'bottom' as const },
      tooltip: {
        callbacks: {
          label: (ctx: { label?: string; parsed: number }) => ` ${ctx.label}: ${eur(ctx.parsed)}`,
        },
      },
    },
  }

  const vociData = {
    labels: topVoci.map((v) => v.label),
    datasets: [
      {
        label: vociMode === 'competenze' ? 'Competenze (€)' : 'Ritenute (€)',
        data: topVoci.map((v) => v.value),
        backgroundColor: 'rgba(153, 102, 255, 0.7)',
      },
    ],
  }

  const vociOptions = {
    indexAxis: 'y' as const,
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          label: (ctx: { parsed: { x: number } }) => ` ${eur(ctx.parsed.x)}`,
        },
      },
    },
    scales: {
      x: {
        beginAtZero: true,
        title: { display: true, text: vociMode === 'competenze' ? 'Competenze (€)' : 'Ritenute (€)' },
      },
    },
  }

  const sortedBuste = useMemo(
    () =>
      [...filtered].sort(
        (a, b) =>
          (b.anno ?? 0) - (a.anno ?? 0) ||
          meseDi(b.mese_numero ?? 0) - meseDi(a.mese_numero ?? 0),
      ),
    [filtered],
  )

  const meseLabel = (m: number | null): string => {
    const n = Number(m)
    if (n === 13) return 'Tredicesima'
    if (n === 14) return 'Quattordicesima'
    if (m === null || n < 1 || n > 12) return '—'
    return MESI[n - 1]
  }

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>💶 Dashboard Stipendio</h1>
          <p className="subtitle">
            {loading
              ? 'Caricamento...'
              : `${filtered.length} buste paga · ${filteredDetail.length} voci`}
          </p>
        </div>
        <button className="refresh" onClick={() => load(true)} disabled={loading}>
          ↻ Aggiorna
        </button>
      </header>

      {error && <div className="error">Errore nel caricamento dati: {error}</div>}

      {loading && !data ? (
        <div className="loading">Caricamento buste paga da Unity Catalog…</div>
      ) : (
        <>
          <section className="filters">
            <div className="filter-group">
              <span className="filter-label">Anno</span>
              {anni.map((a) => (
                <Chip key={a} active={selAnni.includes(a)} onClick={() => toggleAnno(a)}>
                  {a}
                </Chip>
              ))}
              {selAnni.length > 0 && (
                <button className="clear" onClick={() => setSelAnni([])}>
                  ✕
                </button>
              )}
            </div>
          </section>

          <section className="kpis">
            <div className="kpi">
              <span className="kpi-label">Netto totale</span>
              <span className="kpi-value">{eur(kpis.netto)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Competenze totali</span>
              <span className="kpi-value">{eur(kpis.competenze)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Ritenute totali</span>
              <span className="kpi-value">{eur(kpis.ritenute)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Buste</span>
              <span className="kpi-value">{kpis.n}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Netto medio</span>
              <span className="kpi-value">
                {kpis.nettoMedio !== null ? eur(kpis.nettoMedio) : '—'}
              </span>
            </div>
          </section>

          <section className="grid">
            <div className="card card-wide">
              <h3>Trend per periodo — netto e ore lavorate</h3>
              <div className="chart-container">
                <Bar data={trendData} options={trendOptions} />
              </div>
            </div>
            <div className="card">
              <h3>Composizione della busta</h3>
              <div className="chart-container">
                {composizione.length > 0 ? (
                  <Doughnut data={composizioneData} options={composizioneOptions} />
                ) : (
                  <p className="empty">Nessun dato</p>
                )}
              </div>
            </div>
            <div className="card">
              <h3>
                Top voci{' '}
                <span className="hint">
                  <Chip
                    active={vociMode === 'competenze'}
                    onClick={() => setVociMode('competenze')}
                  >
                    Competenze
                  </Chip>{' '}
                  <Chip
                    active={vociMode === 'ritenute'}
                    onClick={() => setVociMode('ritenute')}
                  >
                    Ritenute
                  </Chip>
                </span>
              </h3>
              <div className="chart-container">
                {topVoci.length > 0 ? <Bar data={vociData} options={vociOptions} /> : <p className="empty">Nessun dato</p>}
              </div>
            </div>
          </section>

          <section className="card">
            <h3>Buste paga <span className="hint">(clicca una riga per le voci e i dettagli)</span></h3>
            <div className="table-wrapper">
              <table className="bollette-table">
                <thead>
                  <tr>
                    <th>Periodo</th>
                    <th className="right">Ore</th>
                    <th className="right">Competenze</th>
                    <th className="right">Ritenute</th>
                    <th className="right">Netto</th>
                    <th>Doc</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedBuste.map((b) => {
                    const isOpen = expanded === b.file_path
                    return (
                      <Fragment key={b.file_path}>
                        <tr
                          className={`row${isOpen ? ' row-open' : ''}`}
                          onClick={() => setExpanded(isOpen ? null : b.file_path)}
                        >
                          <td>
                            <span className="badge" style={{ background: '#36a2eb' }}>
                              {b.periodo_paga || '—'}
                            </span>
                          </td>
                          <td className="right">
                            {b.ore_lavorate !== null && num(b.ore_lavorate) > 0
                              ? oreFmt(num(b.ore_lavorate))
                              : '—'}
                          </td>
                          <td className="right">{eur(num(b.totale_competenze_eur))}</td>
                          <td className="right">{eur(num(b.totale_ritenute_eur))}</td>
                          <td className="right strong">{eur(num(b.netto_in_busta_eur))}</td>
                          <td>
                            <a
                              className="doc-link"
                              href={b.file_path}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={b.file_name || 'Documento'}
                              onClick={(e) => e.stopPropagation()}
                            >
                              📄
                            </a>
                          </td>
                        </tr>
                        {isOpen && (
                          <tr className="detail-row">
                            <td colSpan={6}>
                              <div className="detail">
                                <div className="meta-grid">
                                  <div><b>Dipendente:</b> {b.dipendente_nome || '—'}</div>
                                  <div><b>Datore di lavoro:</b> {b.datore_lavoro || '—'}</div>
                                  <div><b>Azienda:</b> {b.azienda || '—'}</div>
                                  <div><b>Mese:</b> {b.anno} · {meseLabel(b.mese_numero)}</div>
                                  <div><b>Giorni lavorati:</b> {b.giorni_lavorati ?? '—'}</div>
                                  <div><b>Giorni retribuiti:</b> {b.giorni_retribuiti ?? '—'}</div>
                                  <div><b>Smart working:</b> {oreFmt(num(b.ore_smart_working))} h</div>
                                  <div><b>Straordinari:</b> {oreFmt(num(b.ore_straordinarie))} h</div>
                                  <div><b>Ferie residue:</b> {oreFmt(num(b.ore_ferie_residue))} h</div>
                                  <div><b>Permessi residui:</b> {oreFmt(num(b.ore_permessi_residui))} h</div>
                                  <div><b>Retribuzione mensile:</b> {eur(num(b.retribuzione_mensile_eur))}</div>
                                  <div><b>TFR mese:</b> {eur(num(b.tfr_mese_eur))}</div>
                                  <div><b>IRPEF netta:</b> {eur(num(b.irpef_netta_mensile_eur))}</div>
                                  <div><b>Addiz. regionale:</b> {eur(num(b.addizionale_regionale_eur))}</div>
                                  <div><b>Addiz. comunale:</b> {eur(num(b.addizionale_comunale_eur))}</div>
                                  <div>
                                    <b>File:</b>{' '}
                                    <a className="doc-link" href={b.file_path} target="_blank" rel="noopener noreferrer">
                                      {b.file_name || '—'}
                                    </a>
                                  </div>
                                </div>
                                <table className="voci-table">
                                  <thead>
                                    <tr>
                                      <th>#</th>
                                      <th>Cod.</th>
                                      <th>Voce</th>
                                      <th className="right">Ore/gg</th>
                                      <th className="right">Dato base</th>
                                      <th className="right">Figurativo</th>
                                      <th className="right">Ritenuta</th>
                                      <th className="right">Competenza</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {vociPerBusta(b.file_path).map((v) => (
                                      <tr key={`${b.file_path}-${v.voce_ordine}`}>
                                        <td>{v.voce_ordine}</td>
                                        <td>{v.codice || '—'}</td>
                                        <td>{v.descrizione || '—'}</td>
                                        <td className="right">
                                          {v.ore_o_giorni !== null ? oreFmt(num(v.ore_o_giorni)) : '—'}
                                        </td>
                                        <td className="right">
                                          {v.dato_base !== null ? oreFmt(num(v.dato_base)) : '—'}
                                        </td>
                                        <td className="right">{eur(num(v.importo_figurativo_eur))}</td>
                                        <td className="right">{eur(num(v.ritenuta_eur))}</td>
                                        <td className="right strong">{eur(num(v.competenza_eur))}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <footer className="footer">
            Fonte: Unity Catalog — workspace.cur.entrate_stipendio_header / _dettaglio
            {data?.generated_at ? ` · aggiornato ${new Date(data.generated_at).toLocaleString('it-IT')}` : ''}
          </footer>
        </>
      )}
    </div>
  )
}

// Dashboard dedicata agli estratti conto bancari (ING Conto Corrente Arancio):
// KPI di saldo/entrate/uscite, trend con granularità giorno/mese/trimestre/anno
// e saldo finale, categorie
// di movimento (ciambella) e lista completa dei movimenti filtrabili per anno.
function EstrattiContoDashboard() {
  const [data, setData] = useState<EstrattiContoResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selAnni, setSelAnni] = useState<string[]>([])
  const [catMode, setCatMode] = useState<'uscite' | 'entrate'>('uscite')
  const [gran, setGran] = useState<Gran>('trimestre')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const [selCat, setSelCat] = useState<string[]>([])

  const load = (refresh = false) => {
    setLoading(true)
    setError(null)
    fetch(`/api/bollette?tipo=estratti_conto${refresh ? '&refresh=true' : ''}`)
      .then((r) => {
        if (!r.ok) throw new Error(`API error ${r.status}`)
        return r.json()
      })
      .then((json: EstrattiContoResponse) => {
        setData(json)
        setLoading(false)
      })
      .catch((e) => {
        console.error('Error:', e)
        setError(String(e))
        setLoading(false)
      })
  }

  useEffect(() => {
    load()
  }, [])

  const annoDi = (iso: string | null): string =>
    iso ? String(new Date(iso).getFullYear()) : ''

  const anni = useMemo(
    () =>
      [...new Set((data?.dettaglio ?? []).map((mv) => annoDi(mv.data_operazione)).filter(Boolean))].sort(),
    [data],
  )

  const toggleAnno = (a: string) => {
    setSelAnni(selAnni.includes(a) ? selAnni.filter((v) => v !== a) : [...selAnni, a])
    setPage(1)
  }

  const filteredHeader = useMemo(
    () =>
      (data?.header ?? []).filter(
        (h) => selAnni.length === 0 || selAnni.includes(annoDi(h.data_riferimento)),
      ),
    [data, selAnni],
  )

  // Categoria del movimento. ING: parte della descrizione prima del separatore
  // ' - '. Deutsche Bank: le descrizioni non usano il separatore (ogni movimento
  // avrebbe una categoria diversa con NOP, negozi e date), quindi vengono
  // normalizzate con regole su parole chiave in macro-categorie condivise con
  // ING (PAGAMENTO CARTA, GIROCONTO, ...) più alcune specifiche DB.
  const catDi = (mv: Movimento): string => {
    const d = (mv.descrizione || '—').trim()
    if (d === '—') return '—'
    if (mv.fornitore === 'Deutsche Bank S.p.A.') {
      const u = d.toUpperCase()
      if (u.includes('GIROCONTO')) return 'GIROCONTO'
      if (u.includes('STORNO') && u.includes('VISA/MAESTRO')) return 'STORNO CARTA'
      if (u.includes('VISA/MAESTRO')) return 'PAGAMENTO CARTA'
      if (u.includes('ADDEBITO BONIFICO')) return 'BONIFICO IN USCITA'
      if (u.startsWith('BONIFICO')) return 'ACCREDITO BONIFICO'
      if (u.includes('EMOLUMENTI') || u.includes('EMOLMENTI')) return 'ACCREDITO STIPENDIO/PENSIONE'
      if (u.includes('ADDEBITO DIRETTO')) return 'ADDEBITO DIRETTO'
      if (u.includes('COMMISSIONI')) return 'COMMISSIONI'
      if (u.includes('COMPETENZE') || u.includes('RECUPERO SPESE') || u.includes('INTERESSI DEBITORI'))
        return 'SPESE E INTERESSI'
      if (u.includes('IMPOSTA DI BOLLO')) return 'IMPOSTA DI BOLLO'
      if (u.includes('ASSEGNI')) return 'ASSEGNI CIRCULARI'
    }
    return d.split(' - ')[0].trim() || '—'
  }

  const categorieTutte = useMemo(
    () => [...new Set((data?.dettaglio ?? []).map((mv) => catDi(mv)))].sort((a, b) => a.localeCompare(b)),
    [data],
  )

  const toggleCat = (c: string) => {
    setSelCat(selCat.includes(c) ? selCat.filter((v) => v !== c) : [...selCat, c])
    setPage(1)
  }

  const filteredMov = useMemo(
    () =>
      (data?.dettaglio ?? []).filter(
        (mv) =>
          (selAnni.length === 0 || selAnni.includes(annoDi(mv.data_operazione))) &&
          (selCat.length === 0 || selCat.includes(catDi(mv))),
      ),
    [data, selAnni, selCat],
  )

  const sortedMov = useMemo(
    () =>
      [...filteredMov].sort(
        (a, b) =>
          (b.data_operazione || '').localeCompare(a.data_operazione || '') ||
          (a.movimento_ordine ?? 0) - (b.movimento_ordine ?? 0),
      ),
    [filteredMov],
  )

  // Paginazione della tabella movimenti: 10 per pagina di default, selettore
  // con 10/25/50/100/250/Tutti; la pagina è riportata al primo quando cambiano
  // filtro anno/categoria o dimensione pagina, e limitata al totale se cambiano i dati.
  const totPagine = Math.max(1, Math.ceil(sortedMov.length / pageSize))
  const pagina = Math.min(page, totPagine)
  const movPagina = sortedMov.slice((pagina - 1) * pageSize, pagina * pageSize)

  const kpis = useMemo(() => {
    const entrate = filteredMov.reduce((s, mv) => s + num(mv.entrata_eur), 0)
    const uscite = filteredMov.reduce((s, mv) => s + num(mv.uscita_eur), 0)
    const ultimo = [...filteredHeader]
      .sort((a, b) => (b.data_riferimento || '').localeCompare(a.data_riferimento || ''))[0]
    return {
      entrate,
      uscite,
      netto: entrate - uscite,
      n: filteredMov.length,
      saldoFinale: ultimo ? num(ultimo.saldo_finale_eur) : null,
    }
  }, [filteredMov, filteredHeader])

  // Un punto per periodo alla granularità scelta (giorno/mese/trimestre/anno):
  // entrate/uscite dei movimenti + saldo finale dell'estratto del periodo
  // (dalla data di riferimento dell'header).
  const periodi = useMemo(() => {
    const per = new Map<string, { label: string; entrate: number; uscite: number; saldo: number | null }>()
    for (const mv of filteredMov) {
      if (!mv.data_operazione) continue
      const key = granKey(mv.data_operazione, gran)
      const cur =
        per.get(key) || { label: granLabel(key, gran), entrate: 0, uscite: 0, saldo: null }
      cur.entrate += num(mv.entrata_eur)
      cur.uscite += num(mv.uscita_eur)
      per.set(key, cur)
    }
    for (const h of filteredHeader) {
      if (!h.data_riferimento) continue
      const cur = per.get(granKey(h.data_riferimento, gran))
      if (cur) cur.saldo = num(h.saldo_finale_eur)
    }
    return [...per.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v)
  }, [filteredMov, filteredHeader, gran])

  const trendData = {
    labels: periodi.map((t) => t.label),
    datasets: [
      {
        type: 'bar' as const,
        label: 'Entrate (€)',
        data: periodi.map((t) => t.entrate),
        backgroundColor: 'rgba(75, 192, 112, 0.7)',
        yAxisID: 'y',
      },
      {
        type: 'bar' as const,
        label: 'Uscite (€)',
        data: periodi.map((t) => t.uscite),
        backgroundColor: 'rgba(255, 99, 132, 0.7)',
        yAxisID: 'y',
      },
      {
        type: 'line' as const,
        label: 'Saldo finale (€)',
        data: periodi.map((t) => t.saldo),
        borderColor: '#36a2eb',
        backgroundColor: '#36a2eb',
        yAxisID: 'y1',
        tension: 0.3,
        pointRadius: 3,
      },
    ],
  }

  const trendOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index' as const, intersect: false },
    plugins: {
      legend: { position: 'top' as const },
      tooltip: {
        callbacks: {
          label: (ctx: { dataset: { label?: string }; parsed: { y: number } }) =>
            ` ${ctx.dataset.label ?? ''}: ${eur(ctx.parsed.y)}`,
        },
      },
    },
    scales: {
      y: {
        position: 'left' as const,
        title: { display: true, text: 'Entrate / Uscite (€)' },
        beginAtZero: true,
      },
      y1: {
        position: 'right' as const,
        title: { display: true, text: 'Saldo (€)' },
        grid: { drawOnChartArea: false },
      },
    },
  }

  const categorie = useMemo(() => {
    const per = new Map<string, number>()
    for (const mv of filteredMov) {
      const imp = catMode === 'uscite' ? num(mv.uscita_eur) : num(mv.entrata_eur)
      if (imp > 0) per.set(catDi(mv), (per.get(catDi(mv)) || 0) + imp)
    }
    const arr = [...per.entries()]
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value)
    const top = arr.slice(0, 8)
    const resto = arr.slice(8).reduce((s, d) => s + d.value, 0)
    if (resto > 0) top.push({ name: 'Altro', value: resto })
    return top
  }, [filteredMov, catMode])

  const categorieData = {
    labels: categorie.map((c) => c.name),
    datasets: [
      {
        data: categorie.map((c) => c.value),
        backgroundColor: categorie.map((c) => catColorOf(c.name)),
      },
    ],
  }

  const categorieOptions = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { position: 'right' as const },
      tooltip: {
        callbacks: {
          label: (ctx: { label?: string; parsed: number }) => ` ${ctx.label}: ${eur(ctx.parsed)}`,
        },
      },
    },
  }

  const iban = data?.header?.[0]?.iban || null
  const tipoConto = data?.header?.[0]?.tipo_conto || null

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>🏦 Dashboard Estratti Conto</h1>
          <p className="subtitle">
            {loading
              ? 'Caricamento...'
              : `${tipoConto || 'Estratti conto'} · ${filteredHeader.length} estratti · ${filteredMov.length} movimenti${iban ? ` · ${iban}` : ''}`}
          </p>
        </div>
        <button className="refresh" onClick={() => load(true)} disabled={loading}>
          ↻ Aggiorna
        </button>
      </header>

      {error && <div className="error">Errore nel caricamento dati: {error}</div>}

      {loading && !data ? (
        <div className="loading">Caricamento estratti conto da Unity Catalog…</div>
      ) : (
        <>
          <section className="filters">
            <div className="filter-group">
              <span className="filter-label">Anno</span>
              {anni.map((a) => (
                <Chip key={a} active={selAnni.includes(a)} onClick={() => toggleAnno(a)}>
                  {a}
                </Chip>
              ))}
              {selAnni.length > 0 && (
                <button
                  className="clear"
                  onClick={() => {
                    setSelAnni([])
                    setPage(1)
                  }}
                >
                  ✕
                </button>
              )}
            </div>
            <div className="filter-group">
              <span className="filter-label">Categoria</span>
              {categorieTutte.map((c) => (
                <Chip
                  key={c}
                  active={selCat.includes(c)}
                  color={catColorOf(c)}
                  onClick={() => toggleCat(c)}
                >
                  {c}
                </Chip>
              ))}
              {selCat.length > 0 && (
                <button
                  className="clear"
                  onClick={() => {
                    setSelCat([])
                    setPage(1)
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          </section>

          <section className="kpis">
            <div className="kpi">
              <span className="kpi-label">Saldo finale</span>
              <span className="kpi-value">
                {kpis.saldoFinale !== null ? eur(kpis.saldoFinale) : '—'}
              </span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Entrate totali</span>
              <span className="kpi-value">{eur(kpis.entrate)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Uscite totali</span>
              <span className="kpi-value">{eur(kpis.uscite)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Netto</span>
              <span className="kpi-value">{eur(kpis.netto)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Movimenti</span>
              <span className="kpi-value">{kpis.n}</span>
            </div>
          </section>

          <section className="grid">
            <div className="card card-wide">
              <h3>
                Trend per {gran} — entrate, uscite e saldo{' '}
                <span className="hint">
                  <Chip active={gran === 'giorno'} onClick={() => setGran('giorno')}>
                    Giorno
                  </Chip>{' '}
                  <Chip active={gran === 'mese'} onClick={() => setGran('mese')}>
                    Mese
                  </Chip>{' '}
                  <Chip active={gran === 'trimestre'} onClick={() => setGran('trimestre')}>
                    Trimestre
                  </Chip>{' '}
                  <Chip active={gran === 'anno'} onClick={() => setGran('anno')}>
                    Anno
                  </Chip>
                </span>
              </h3>
              <div className="chart-container">
                <Bar data={trendData} options={trendOptions} />
              </div>
            </div>
            <div className="card">
              <h3>
                Per categoria{' '}
                <span className="hint">
                  <Chip active={catMode === 'uscite'} onClick={() => setCatMode('uscite')}>
                    Uscite
                  </Chip>{' '}
                  <Chip active={catMode === 'entrate'} onClick={() => setCatMode('entrate')}>
                    Entrate
                  </Chip>
                </span>
              </h3>
              <div className="chart-container">
                {categorie.length > 0 ? (
                  <Doughnut data={categorieData} options={categorieOptions} />
                ) : (
                  <p className="empty">Nessun dato</p>
                )}
              </div>
            </div>
          </section>

          <section className="card">
            <h3>
              Movimenti{' '}
              <span className="hint">({sortedMov.length} totali, i più recenti prima)</span>
            </h3>
            <div className="table-wrapper">
              <table className="bollette-table">
                <thead>
                  <tr>
                    <th>Data</th>
                    <th>Descrizione</th>
                    <th className="right">Uscita</th>
                    <th className="right">Entrata</th>
                    <th>Doc</th>
                  </tr>
                </thead>
                <tbody>
                  {movPagina.map((mv) => {
                    const cat = catDi(mv)
                    const desc = mv.descrizione || '—'
                    return (
                      <tr key={`${mv.file_path}-${mv.movimento_ordine}`}>
                        <td>{dateFmt(mv.data_operazione)}</td>
                        <td title={desc}>
                          <span className="badge" style={{ background: catColorOf(cat) }}>
                            {cat}
                          </span>{' '}
                          {desc.length > 90 ? desc.slice(0, 90) + '…' : desc}
                        </td>
                        <td className="right">{num(mv.uscita_eur) > 0 ? eur(num(mv.uscita_eur)) : '—'}</td>
                        <td className="right strong">{num(mv.entrata_eur) > 0 ? eur(num(mv.entrata_eur)) : '—'}</td>
                        <td>
                          <a
                            className="doc-link"
                            href={mv.file_path}
                            target="_blank"
                            rel="noopener noreferrer"
                            title="Estratto conto PDF"
                            onClick={(e) => e.stopPropagation()}
                          >
                            📄
                          </a>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="pagination">
              <button
                className="page-btn"
                onClick={() => setPage(Math.max(1, pagina - 1))}
                disabled={pagina <= 1}
              >
                ← Precedente
              </button>
              <span className="page-info">
                Pagina {pagina} di {totPagine}
              </span>
              <button
                className="page-btn"
                onClick={() => setPage(Math.min(totPagine, pagina + 1))}
                disabled={pagina >= totPagine}
              >
                Successiva →
              </button>
              <label className="page-size">
                Per pagina:{' '}
                <select
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value))
                    setPage(1)
                  }}
                >
                  {[10, 25, 50, 100, 250].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                  <option value={999999}>Tutti</option>
                </select>
              </label>
            </div>
          </section>

          <footer className="footer">
            Fonte: Unity Catalog — workspace.cur.estratti_conto_header / _movimenti
            {data?.generated_at ? ` · aggiornato ${new Date(data.generated_at).toLocaleString('it-IT')}` : ''}
          </footer>
        </>
      )}
    </div>
  )
}

// --- Overview: entrate e uscite categorizzate da tutte le fonti ---
// View workspace.cur.vw_overview_entrate_uscite: una riga per documento
// (fattura, avviso, busta paga, sollecito, bollo) o movimento bancario.
// Livello 'documento' = documenti senza doppioni bancari;
// 'movimento_bancario' = movimenti ING/Deutsche Bank (i due livelli si
// sovrappongono: le bollette pagate sono anche addebiti bancari).
interface OverviewRow {
  data_movimento: string | null
  anno: number | null
  mese: number | null
  mese_nome: string | null
  trimestre: number | null
  tipo: string
  livello: string
  fonte: string
  categoria: string
  sottocategoria: string | null
  fornitore: string
  descrizione: string | null
  importo_eur: number | string | null
  importo_con_segno: number | string | null
  riferimento: string | null
  file_path: string
}

interface OverviewResponse {
  righe: OverviewRow[]
  generated_at: string
}

// Etichetta, icona e pagina dedicata per ogni fonte: cliccando il badge Fonte
// nella tabella del dettaglio si salta alla dashboard dedicata (drill-down).
const FONTE_INFO: Record<string, { label: string; icona: string; pagina: Tipo }> = {
  bollette_luce: { label: 'Luce', icona: '⚡', pagina: 'luce' },
  bollette_gas: { label: 'Gas', icona: '🔥', pagina: 'gas' },
  bollette_acqua: { label: 'Acqua', icona: '💧', pagina: 'acqua' },
  bollette_tari: { label: 'TARI', icona: '♻️', pagina: 'tari' },
  spese_condominio: { label: 'Condominio', icona: '🏢', pagina: 'condominio' },
  costi_aci: { label: 'ACI', icona: '🚗', pagina: 'aci' },
  stipendio: { label: 'Stipendio', icona: '💶', pagina: 'stipendio' },
  estratti_conto: { label: 'Estratti Conto', icona: '🏦', pagina: 'estratti_conto' },
}

type LivelloFilter = 'documento' | 'movimento_bancario' | 'tutti'
type TipoFilter = 'tutti' | 'entrata' | 'uscita'
// Ordinamento per colonna della tabella dettaglio Overview
type SortKey = 'data_movimento' | 'categoria' | 'descrizione' | 'importo_eur'
type SortDir = 'asc' | 'desc'

function OverviewDashboard({ onNavigate }: { onNavigate: (t: Tipo) => void }) {
  const [data, setData] = useState<OverviewResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selAnni, setSelAnni] = useState<string[]>([])
  const [livello, setLivello] = useState<LivelloFilter>('documento')
  const [selTipo, setSelTipo] = useState<TipoFilter>('tutti')
  const [selCat, setSelCat] = useState<string[]>([])
  const [catMode, setCatMode] = useState<'uscite' | 'entrate'>('uscite')
  const [gran, setGran] = useState<'mese' | 'trimestre' | 'anno'>('mese')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  // Ordinamento e filtri per colonna della tabella dettaglio
  const [sortKey, setSortKey] = useState<SortKey>('data_movimento')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [colDal, setColDal] = useState('')
  const [colAl, setColAl] = useState('')
  const [colCat, setColCat] = useState('')
  const [colDesc, setColDesc] = useState('')
  const [colMin, setColMin] = useState('')
  const [colMax, setColMax] = useState('')

  const load = (refresh = false) => {
    setLoading(true)
    setError(null)
    fetch(`/api/overview${refresh ? '?refresh=true' : ''}`)
      .then((r) => {
        if (!r.ok) throw new Error(`API error ${r.status}`)
        return r.json()
      })
      .then((json: OverviewResponse) => {
        setData(json)
        setLoading(false)
      })
      .catch((e) => {
        console.error('Error:', e)
        setError(String(e))
        setLoading(false)
      })
  }

  useEffect(() => {
    load()
  }, [])

  const toggleAnno = (a: string) => {
    setSelAnni(selAnni.includes(a) ? selAnni.filter((v) => v !== a) : [...selAnni, a])
    setPage(1)
  }

  const toggleCat = (c: string) => {
    setSelCat(selCat.includes(c) ? selCat.filter((v) => v !== c) : [...selCat, c])
    setPage(1)
  }

  const anni = useMemo(
    () =>
      [...new Set((data?.righe ?? []).map((r) => String(r.anno ?? '').trim()).filter(Boolean))].sort(
        (a, b) => a.localeCompare(b),
      ),
    [data],
  )

  const categorieTutte = useMemo(
    () => [...new Set((data?.righe ?? []).map((r) => r.categoria))].sort((a, b) => a.localeCompare(b)),
    [data],
  )

  // Etichetta del badge categoria: sottocategoria bancaria se presente,
  // altrimenti la categoria macro
  const badgeCat = (r: OverviewRow): string => r.sottocategoria || r.categoria

  // Ordinamento della tabella dettaglio per colonna (click sull'intestazione;
  // il primo click ordina, il secondo inverte la direzione)
  const toggleSort = (k: SortKey) => {
    if (sortKey === k) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else {
      setSortKey(k)
      setSortDir(k === 'data_movimento' ? 'desc' : 'asc')
    }
  }

  const colFiltriAttivi =
    colDal !== '' ||
    colAl !== '' ||
    colCat.trim() !== '' ||
    colDesc.trim() !== '' ||
    colMin.trim() !== '' ||
    colMax.trim() !== ''

  const azzeraFiltriColonna = () => {
    setColDal('')
    setColAl('')
    setColCat('')
    setColDesc('')
    setColMin('')
    setColMax('')
    setPage(1)
  }

  const filtered = useMemo(
    () =>
      (data?.righe ?? []).filter(
        (r) =>
          (selAnni.length === 0 || selAnni.includes(String(r.anno ?? ''))) &&
          (livello === 'tutti' || r.livello === livello) &&
          (selTipo === 'tutti' || r.tipo === selTipo) &&
          (selCat.length === 0 || selCat.includes(r.categoria)),
      ),
    [data, selAnni, livello, selTipo, selCat],
  )

  // Filtri per colonna della tabella dettaglio (dal/al per data, testo per
  // categoria e descrizione, min/max per importo). Si combinano con i filtri
  // generali (anno, livello, tipo, categoria) e valgono solo per la tabella.
  const filtratiColonna = useMemo(() => {
    const qCat = colCat.trim().toLowerCase()
    const qDesc = colDesc.trim().toLowerCase()
    return filtered.filter((r) => {
      const d = r.data_movimento || ''
      if (colDal && d < colDal) return false
      if (colAl && d > colAl) return false
      if (qCat && !badgeCat(r).toLowerCase().includes(qCat)) return false
      if (qDesc && !(r.descrizione || '').toLowerCase().includes(qDesc)) return false
      const imp = num(r.importo_eur)
      if (colMin.trim() !== '' && imp < parseFloat(colMin)) return false
      if (colMax.trim() !== '' && imp > parseFloat(colMax)) return false
      return true
    })
  }, [filtered, colDal, colAl, colCat, colDesc, colMin, colMax])

  const sorted = useMemo(() => {
    const dir = sortDir === 'asc' ? 1 : -1
    return [...filtratiColonna].sort((a, b) => {
      if (sortKey === 'importo_eur') return (num(a.importo_eur) - num(b.importo_eur)) * dir
      if (sortKey === 'categoria') return badgeCat(a).localeCompare(badgeCat(b), 'it') * dir
      if (sortKey === 'descrizione')
        return (a.descrizione || '').localeCompare(b.descrizione || '', 'it') * dir
      return (a.data_movimento || '').localeCompare(b.data_movimento || '') * dir
    })
  }, [filtratiColonna, sortKey, sortDir])

  const totPagine = Math.max(1, Math.ceil(sorted.length / pageSize))
  const pagina = Math.min(page, totPagine)
  const righePagina = sorted.slice((pagina - 1) * pageSize, pagina * pageSize)

  const kpis = useMemo(() => {
    const entrate = filtered.reduce((s, r) => s + (r.tipo === 'entrata' ? num(r.importo_eur) : 0), 0)
    const uscite = filtered.reduce((s, r) => s + (r.tipo === 'uscita' ? num(r.importo_eur) : 0), 0)
    return { entrate, uscite, netto: entrate - uscite, n: filtered.length }
  }, [filtered])

  const periodoRange = useMemo(() => {
    const ds = ((data?.righe ?? []).map((r) => r.data_movimento).filter(Boolean) as string[]).sort()
    if (ds.length === 0) return null
    return { da: ds[0], a: ds[ds.length - 1] }
  }, [data])

  // Trend entrate/uscite per periodo alla granularità scelta;
  // la linea Netto è la differenza del periodo.
  const periodi = useMemo(() => {
    const per = new Map<string, { label: string; entrate: number; uscite: number }>()
    for (const r of filtered) {
      if (!r.data_movimento) continue
      const key = granKey(r.data_movimento, gran)
      const cur = per.get(key) || { label: granLabel(key, gran), entrate: 0, uscite: 0 }
      if (r.tipo === 'entrata') cur.entrate += num(r.importo_eur)
      else cur.uscite += num(r.importo_eur)
      per.set(key, cur)
    }
    return [...per.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v)
  }, [filtered, gran])

  const trendData = {
    labels: periodi.map((t) => t.label),
    datasets: [
      {
        type: 'bar' as const,
        label: 'Entrate (€)',
        data: periodi.map((t) => t.entrate),
        backgroundColor: 'rgba(75, 192, 112, 0.7)',
      },
      {
        type: 'bar' as const,
        label: 'Uscite (€)',
        data: periodi.map((t) => t.uscite),
        backgroundColor: 'rgba(255, 99, 132, 0.7)',
      },
      {
        type: 'line' as const,
        label: 'Netto (€)',
        data: periodi.map((t) => t.entrate - t.uscite),
        borderColor: '#9966ff',
        backgroundColor: '#9966ff',
        tension: 0.3,
        pointRadius: 3,
      },
    ],
  }

  const trendOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index' as const, intersect: false },
    plugins: {
      legend: { position: 'top' as const },
      tooltip: {
        callbacks: {
          label: (ctx: { dataset: { label?: string }; parsed: { y: number } }) =>
            ` ${ctx.dataset.label ?? ''}: ${eur(ctx.parsed.y)}`,
        },
      },
    },
    scales: {
      y: { beginAtZero: true, title: { display: true, text: 'Euro' } },
    },
  }

  // Distribuzione per categoria e per fonte alla modalità uscite/entrate.
  const perCategoria = useMemo(() => {
    const per = new Map<string, number>()
    for (const r of filtered) {
      if (r.tipo !== (catMode === 'uscite' ? 'uscita' : 'entrata')) continue
      const imp = num(r.importo_eur)
      if (imp > 0) per.set(r.categoria, (per.get(r.categoria) || 0) + imp)
    }
    return [...per.entries()].map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value)
  }, [filtered, catMode])

  // Sottocategorie (dettaglio dei movimenti bancari): top 8 + resto in 'Altro'
  const perSottocat = useMemo(() => {
    const per = new Map<string, number>()
    for (const r of filtered) {
      if (!r.sottocategoria) continue
      if (r.tipo !== (catMode === 'uscite' ? 'uscita' : 'entrata')) continue
      const imp = num(r.importo_eur)
      if (imp > 0) per.set(r.sottocategoria, (per.get(r.sottocategoria) || 0) + imp)
    }
    return [...per.entries()].map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value)
  }, [filtered, catMode])

  const sottocatTop = useMemo(() => {
    const top = perSottocat.slice(0, 8)
    const resto = perSottocat.slice(8).reduce((s, d) => s + d.value, 0)
    if (resto > 0) top.push({ name: 'Altro', value: resto })
    return top
  }, [perSottocat])

  // Top 8 categorie + resto aggregato in 'Altro'
  const catTop = useMemo(() => {
    const top = perCategoria.slice(0, 8)
    const resto = perCategoria.slice(8).reduce((s, d) => s + d.value, 0)
    if (resto > 0) top.push({ name: 'Altro', value: resto })
    return top
  }, [perCategoria])

  const catData = {
    labels: catTop.map((c) => c.name),
    datasets: [
      {
        data: catTop.map((c) => c.value),
        backgroundColor: catTop.map((c) => catColorOf(c.name)),
      },
    ],
  }

  // Click su una fetta della ciambella = drill-down: filtra il dettaglio su
  // quella categoria (toggle, come i chip).
  const catOptions = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { position: 'right' as const },
      tooltip: {
        callbacks: {
          label: (ctx: { label?: string; parsed: number }) => ` ${ctx.label}: ${eur(ctx.parsed)}`,
        },
      },
    },
    onClick: (_e: unknown, els: { index: number }[]) => {
      const el = els[0]
      if (!el) return
      const name = catTop[el.index]?.name
      if (name && name !== 'Altro') toggleCat(name)
    },
  }

  const sottocatData = {
    labels: sottocatTop.map((c) => c.name),
    datasets: [
      {
        data: sottocatTop.map((c) => c.value),
        backgroundColor: sottocatTop.map((c) => catColorOf(c.name)),
      },
    ],
  }

  const sottocatOptions = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { position: 'right' as const },
      tooltip: {
        callbacks: {
          label: (ctx: { label?: string; parsed: number }) => ` ${ctx.label}: ${eur(ctx.parsed)}`,
        },
      },
    },
  }

  const livelloLabel =
    livello === 'documento'
      ? 'Documenti'
      : livello === 'movimento_bancario'
        ? 'Movimenti bancari'
        : 'Documenti + movimenti bancari'

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>📊 Overview Entrate e Uscite</h1>
          <p className="subtitle">
            {loading
              ? 'Caricamento...'
              : `${filtered.length} righe · ${livelloLabel}${
                  periodoRange ? ` · ${dateFmt(periodoRange.da)} → ${dateFmt(periodoRange.a)}` : ''
                }`}
          </p>
        </div>
        <button className="refresh" onClick={() => load(true)} disabled={loading}>
          ↻ Aggiorna
        </button>
      </header>

      {error && <div className="error">Errore nel caricamento dati: {error}</div>}

      {loading && !data ? (
        <div className="loading">Caricamento overview da Unity Catalog…</div>
      ) : (
        <>
          <section className="filters">
            <div className="filter-group">
              <span className="filter-label">Anno</span>
              {anni.map((a) => (
                <Chip key={a} active={selAnni.includes(a)} onClick={() => toggleAnno(a)}>
                  {a}
                </Chip>
              ))}
              {selAnni.length > 0 && (
                <button
                  className="clear"
                  onClick={() => {
                    setSelAnni([])
                    setPage(1)
                  }}
                >
                  ✕
                </button>
              )}
            </div>
            <div className="filter-group">
              <span className="filter-label">Livello</span>
              <Chip
                active={livello === 'documento'}
                onClick={() => {
                  setLivello('documento')
                  setPage(1)
                }}
              >
                Documenti
              </Chip>
              <Chip
                active={livello === 'movimento_bancario'}
                onClick={() => {
                  setLivello('movimento_bancario')
                  setPage(1)
                }}
              >
                Movimenti bancari
              </Chip>
              <Chip
                active={livello === 'tutti'}
                onClick={() => {
                  setLivello('tutti')
                  setPage(1)
                }}
              >
                Tutti
              </Chip>
            </div>
            <div className="filter-group">
              <span className="filter-label">Tipo</span>
              <Chip
                active={selTipo === 'tutti'}
                onClick={() => {
                  setSelTipo('tutti')
                  setPage(1)
                }}
              >
                Tutti
              </Chip>
              <Chip
                active={selTipo === 'entrata'}
                onClick={() => {
                  setSelTipo('entrata')
                  setPage(1)
                }}
              >
                Entrate
              </Chip>
              <Chip
                active={selTipo === 'uscita'}
                onClick={() => {
                  setSelTipo('uscita')
                  setPage(1)
                }}
              >
                Uscite
              </Chip>
            </div>
            <div className="filter-group">
              <span className="filter-label">Categoria</span>
              {categorieTutte.map((c) => (
                <Chip key={c} active={selCat.includes(c)} color={catColorOf(c)} onClick={() => toggleCat(c)}>
                  {c}
                </Chip>
              ))}
              {selCat.length > 0 && (
                <button
                  className="clear"
                  onClick={() => {
                    setSelCat([])
                    setPage(1)
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          </section>

          {livello === 'tutti' && (
            <p className="hint">
              ⚠️ Documenti e movimenti bancari si sovrappongono: i totali includono i doppioni
              (le bollette pagate compaiono anche come addebiti in banca).
            </p>
          )}

          <section className="kpis">
            <div className="kpi">
              <span className="kpi-label">Entrate totali</span>
              <span className="kpi-value">{eur(kpis.entrate)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Uscite totali</span>
              <span className="kpi-value">{eur(kpis.uscite)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Netto</span>
              <span className="kpi-value">{eur(kpis.netto)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Righe</span>
              <span className="kpi-value">{kpis.n}</span>
            </div>
          </section>

          <section className="grid">
            <div className="card card-wide">
              <h3>
                Trend per {gran} — entrate, uscite e netto{' '}
                <span className="hint">
                  <Chip active={gran === 'mese'} onClick={() => setGran('mese')}>
                    Mese
                  </Chip>{' '}
                  <Chip active={gran === 'trimestre'} onClick={() => setGran('trimestre')}>
                    Trimestre
                  </Chip>{' '}
                  <Chip active={gran === 'anno'} onClick={() => setGran('anno')}>
                    Anno
                  </Chip>
                </span>
              </h3>
              <div className="chart-container">
                <Bar data={trendData} options={trendOptions} />
              </div>
            </div>
            <div className="card">
              <h3>
                Per categoria{' '}
                <span className="hint">
                  <Chip active={catMode === 'uscite'} onClick={() => setCatMode('uscite')}>
                    Uscite
                  </Chip>{' '}
                  <Chip active={catMode === 'entrate'} onClick={() => setCatMode('entrate')}>
                    Entrate
                  </Chip>
                </span>
              </h3>
              <div className="chart-container">
                {catTop.length > 0 ? (
                  <Doughnut data={catData} options={catOptions} />
                ) : (
                  <p className="empty">Nessun dato</p>
                )}
              </div>
              <p className="hint">Clicca una fetta per filtrare il dettaglio</p>
            </div>
            <div className="card">
              <h3>
                Sottocategorie{' '}
                <span className="hint">({catMode === 'uscite' ? 'uscite' : 'entrate'})</span>
              </h3>
              <div className="chart-container">
                {sottocatTop.length > 0 ? (
                  <Doughnut data={sottocatData} options={sottocatOptions} />
                ) : (
                  <p className="empty">Nessun dato</p>
                )}
              </div>
              <p className="hint">Dettaglio dei movimenti bancari</p>
            </div>
          </section>

          <section className="card">
            <h3>
              Dettaglio{' '}
              <span className="hint">
                ({sorted.length} righe — clicca le intestazioni per ordinare, usa le caselle
                sotto le colonne per filtrare; clicca la categoria per aprire la dashboard
                dedicata)
              </span>
            </h3>
            <div className="table-wrapper">
              <table className="bollette-table">
                <thead>
                  <tr>
                    <th
                      style={{ cursor: 'pointer', userSelect: 'none' }}
                      onClick={() => toggleSort('data_movimento')}
                    >
                      Data {sortKey === 'data_movimento' ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                    </th>
                    <th
                      style={{ cursor: 'pointer', userSelect: 'none' }}
                      onClick={() => toggleSort('categoria')}
                    >
                      Categoria {sortKey === 'categoria' ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                    </th>
                    <th
                      style={{ cursor: 'pointer', userSelect: 'none' }}
                      onClick={() => toggleSort('descrizione')}
                    >
                      Descrizione {sortKey === 'descrizione' ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                    </th>
                    <th
                      className="right"
                      style={{ cursor: 'pointer', userSelect: 'none' }}
                      onClick={() => toggleSort('importo_eur')}
                    >
                      Importo {sortKey === 'importo_eur' ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                    </th>
                    <th>Doc</th>
                  </tr>
                  <tr className="col-filters">
                    <td>
                      <input
                        type="date"
                        value={colDal}
                        onChange={(e) => {
                          setColDal(e.target.value)
                          setPage(1)
                        }}
                        title="Dal"
                        style={{ width: '100%', display: 'block', marginBottom: 2, fontSize: 12 }}
                      />
                      <input
                        type="date"
                        value={colAl}
                        onChange={(e) => {
                          setColAl(e.target.value)
                          setPage(1)
                        }}
                        title="Al"
                        style={{ width: '100%', display: 'block', fontSize: 12 }}
                      />
                    </td>
                    <td>
                      <input
                        value={colCat}
                        onChange={(e) => {
                          setColCat(e.target.value)
                          setPage(1)
                        }}
                        placeholder="filtra categoria"
                        title="Testo contenuto nella categoria"
                        style={{ width: '100%', fontSize: 12 }}
                      />
                    </td>
                    <td>
                      <input
                        value={colDesc}
                        onChange={(e) => {
                          setColDesc(e.target.value)
                          setPage(1)
                        }}
                        placeholder="filtra descrizione"
                        title="Testo contenuto nella descrizione"
                        style={{ width: '100%', fontSize: 12 }}
                      />
                    </td>
                    <td className="right">
                      <input
                        type="number"
                        step="0.01"
                        value={colMin}
                        onChange={(e) => {
                          setColMin(e.target.value)
                          setPage(1)
                        }}
                        placeholder="min"
                        title="Importo minimo (€)"
                        style={{ width: 76, fontSize: 12 }}
                      />{' '}
                      <input
                        type="number"
                        step="0.01"
                        value={colMax}
                        onChange={(e) => {
                          setColMax(e.target.value)
                          setPage(1)
                        }}
                        placeholder="max"
                        title="Importo massimo (€)"
                        style={{ width: 76, fontSize: 12 }}
                      />
                    </td>
                    <td>
                      {colFiltriAttivi && (
                        <button className="clear" onClick={azzeraFiltriColonna} title="Azzera i filtri di colonna">
                          ✕
                        </button>
                      )}
                    </td>
                  </tr>
                </thead>
                <tbody>
                  {righePagina.map((r, idx) => {
                    const fi = FONTE_INFO[r.fonte]
                    const desc = r.descrizione || '—'
                    return (
                      <tr key={`${pagina}-${idx}-${r.file_path}`}>
                        <td>{dateFmt(r.data_movimento)}</td>
                        <td>
                          {fi ? (
                            <button
                              className="badge"
                              style={{
                                background: catColorOf(r.sottocategoria || r.categoria),
                                cursor: 'pointer',
                                border: 'none',
                              }}
                              title={`Apri dashboard ${fi.label}`}
                              onClick={() => onNavigate(fi.pagina)}
                            >
                              {fi.icona} {r.sottocategoria || r.categoria}
                            </button>
                          ) : (
                            <span
                              className="badge"
                              style={{ background: catColorOf(r.categoria) }}
                            >
                              {r.categoria}
                            </span>
                          )}
                        </td>
                        <td title={desc}>{desc.length > 80 ? desc.slice(0, 80) + '…' : desc}</td>
                        <td
                          className="right"
                          style={{
                            color: r.tipo === 'entrata' ? '#2e9e5b' : '#d63d5e',
                            fontWeight: 600,
                          }}
                        >
                          {r.tipo === 'entrata' ? '↑ ' : '↓ '}
                          {eur(num(r.importo_eur))}
                        </td>
                        <td>
                          {r.file_path ? (
                            <a
                              className="doc-link"
                              href={r.file_path}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="Documento PDF"
                              onClick={(e) => e.stopPropagation()}
                            >
                              📄
                            </a>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="pagination">
              <button
                className="page-btn"
                onClick={() => setPage(Math.max(1, pagina - 1))}
                disabled={pagina <= 1}
              >
                ← Precedente
              </button>
              <span className="page-info">
                Pagina {pagina} di {totPagine}
              </span>
              <button
                className="page-btn"
                onClick={() => setPage(Math.min(totPagine, pagina + 1))}
                disabled={pagina >= totPagine}
              >
                Successiva →
              </button>
              <label className="page-size">
                Per pagina:{' '}
                <select
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value))
                    setPage(1)
                  }}
                >
                  {[10, 25, 50, 100, 250].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                  <option value={999999}>Tutti</option>
                </select>
              </label>
            </div>
          </section>

          <footer className="footer">
            Fonte: Unity Catalog — workspace.cur.vw_overview_entrate_uscite
            {data?.generated_at ? ` · aggiornato ${new Date(data.generated_at).toLocaleString('it-IT')}` : ''}
          </footer>
        </>
      )}
    </div>
  )
}

function App() {
  const [tipo, setTipo] = useState<Tipo>('overview')
  const [collapsed, setCollapsed] = useState(false)

  return (
    <div className="shell">
      <aside className={`sidebar${collapsed ? ' sidebar-collapsed' : ''}`}>
        <div className="sidebar-header">
          <span className="sidebar-logo">💡</span>
          <span className="sidebar-title">Finanze</span>
          <button
            className="sidebar-toggle"
            onClick={() => setCollapsed(!collapsed)}
            title={collapsed ? 'Espandi pannello' : 'Comprimi pannello'}
          >
            {collapsed ? '»' : '«'}
          </button>
        </div>
        <nav className="sidebar-nav">
          <button
            className={`nav-item${tipo === 'overview' ? ' nav-item-active' : ''}`}
            onClick={() => setTipo('overview')}
            title="Overview Entrate e Uscite"
          >
            <span className="nav-icon">📊</span>
            <span className="nav-label">Overview</span>
          </button>
          {(Object.keys(CONFIG) as Tipo[]).map((t) => (
            <button
              key={t}
              className={`nav-item${tipo === t ? ' nav-item-active' : ''}`}
              onClick={() => setTipo(t)}
              title={CONFIG[t].titolo}
            >
              <span className="nav-icon">{CONFIG[t].icona}</span>
              <span className="nav-label">{CONFIG[t].navLabel}</span>
            </button>
          ))}
          <button
            className={`nav-item${tipo === 'stipendio' ? ' nav-item-active' : ''}`}
            onClick={() => setTipo('stipendio')}
            title="Dashboard Stipendio"
          >
            <span className="nav-icon">💶</span>
            <span className="nav-label">Stipendio</span>
          </button>
          <button
            className={`nav-item${tipo === 'estratti_conto' ? ' nav-item-active' : ''}`}
            onClick={() => setTipo('estratti_conto')}
            title="Dashboard Estratti Conto"
          >
            <span className="nav-icon">🏦</span>
            <span className="nav-label">Estratti Conto</span>
          </button>
        </nav>
      </aside>
      <main className="content">
        {tipo === 'overview' ? (
          <OverviewDashboard key="overview" onNavigate={setTipo} />
        ) : tipo === 'stipendio' ? (
          <StipendioDashboard key="stipendio" />
        ) : tipo === 'estratti_conto' ? (
          <EstrattiContoDashboard key="estratti_conto" />
        ) : (
          <Dashboard key={tipo} tipo={tipo} />
        )}
      </main>
    </div>
  )
}

export default App 