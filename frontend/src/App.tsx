import React, { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { Bar, Doughnut, Line } from './charts'
import type { ChartData, ChartOptions } from './charts'
import {
  clearClientCache,
  deleteClientCache,
  ensureClientCache,
  loadCachedJson,
} from './lib/clientCache'
import { Select } from './components/Select'
import { FocusTrap } from './components/FocusTrap'
import { OfflineBanner } from './components/QueryState'
import { useQueryClient } from '@tanstack/react-query'
import { apiFetch } from './lib/api'
import { esportaExcel, esportaPdfUi } from './lib/export'
import {
  useAbbonamento,
  useAdminCheck,
  useFonti,
  useProfiloCheck,
  useRevisioneCount,
  useSessione,
} from './hooks/queries'
import type {
  ApiResponse,
  Bolletta,
  EstrattiContoResponse,
  Movimento,
  StipendioResponse,
  Voce,
  VocePaga,
} from './types'
import {
  catColorOf,
  eur,
  decFmt,
  dateFmt,
  granKey,
  granLabel,
  kwhFmt,
  MESI,
  meseDi,
  monthLabel,
  num,
  oreFmt,
  PALETTE,
  smcFmt,
  stipendioPeriodoLabel,
} from './lib/format'
import type { Gran } from './lib/format'
import './App.css'

type Tipo =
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
const CONFIG: Record<'luce' | 'gas' | 'acqua' | 'tari' | 'condominio' | 'aci' | 'internet' | 'assicurazioni', TipoConfig> = {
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

function Dashboard({ tipo }: { tipo: 'luce' | 'gas' | 'acqua' | 'tari' | 'condominio' | 'aci' | 'internet' | 'assicurazioni' }) {
  const cfg = CONFIG[tipo]
  const [data, setData] = useState<ApiResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selFornitori, setSelFornitori] = useState<string[]>([])
  const [selForniture, setSelForniture] = useState<string[]>([])
  const [selAnni, setSelAnni] = useState<string[]>([])
  const [expanded, setExpanded] = useState<string | null>(null)
  const [meseConfronto, setMeseConfronto] = useState('')
  const [annoConfronto, setAnnoConfronto] = useState('')
  // Filtri della sola tabella documenti (KPI, trend e anomalie non cambiano).
  const [colDal, setColDal] = useState('')
  const [colAl, setColAl] = useState('')
  const [colCerca, setColCerca] = useState('')
  const [colMin, setColMin] = useState('')
  const [colMax, setColMax] = useState('')
  // Stato pagamento: righe in aggiornamento (Set di file_path, così click
  // rapidi su più documenti procedono in parallelo senza rubarsi lo spinner)
  // e stato del pulsante "Conferma tutti i pagamenti" della fonte.
  const [statoBusy, setStatoBusy] = useState<Set<string>>(new Set())
  const inVoloStatoRef = useRef<Set<string>>(new Set())
  const [confermaTuttiBusy, setConfermaTuttiBusy] = useState(false)
  const [confermaTuttiMsg, setConfermaTuttiMsg] = useState<string | null>(null)
  // Anomalie verificate dall'utente ("non è un problema, non mostrarla più"):
  // Set di chiavi fonte|bk|tipo caricate da /api/anomalie; null = non ancora
  // caricate (nel dubbio si mostrano tutte), Set vuoto = nessuna esclusione.
  const [anomVerificate, setAnomVerificate] = useState<Set<string> | null>(null)
  const [anomBusy, setAnomBusy] = useState<Set<string>>(new Set())
  const inVoloAnomRef = useRef<Set<string>>(new Set())
  // Versione delle mutazioni locali andate a buon fine (pagamenti): una fetch
  // partita PRIMA di un click non può sovrascrivere lo stato aggiornato
  // localmente quando la sua risposta — uno snapshot pre-click — arriva DOPO
  // (race fetch-stale: il pulsante sembrava "tornare indietro").
  const mutVersionRef = useRef(0)
  // Errore dell'ultima verifica anomalia, mostrato sulla card: prima un
  // fallimento del salvataggio era del tutto invisibile (sembrava che il
  // pulsante non facesse nulla) — ora si vede il motivo (status HTTP e detail).
  const [anomErrore, setAnomErrore] = useState<string | null>(null)
  const [mostraVerificate, setMostraVerificate] = useState(false)
  // Budget di QUESTA fonte (da /api/budget?fonte=tipo): card con speso,
  // residuo, utilizzo e stato per il mese di riferimento della fonte.
  const [budgetRighe, setBudgetRighe] = useState<BudgetRow[] | null>(null)
  const [budgetInput, setBudgetInput] = useState('')
  const [budgetMsg, setBudgetMsg] = useState<string | null>(null)
  const [budgetBusy, setBudgetBusy] = useState(false)
  // Guardia sincrona anti doppio click sul salvataggio del budget.
  const budgetInVoloRef = useRef(false)

  // Chiave anomalia per il confronto con /api/anomalie: fonte + bk + tipo.
  const anomKey = (bk: string | null | undefined, tipoAnomalia: string) =>
    `${tipo}|${bk ?? ''}|${tipoAnomalia}`

  // Stato pagamento (da_pagare | pagato_dichiarato | pagato_verificato) via
  // /api/pagamenti: aggiornamento locale della riga (il backend invalida la
  // cache della fonte), nessun reload della pagina.
  const impostaStato = async (b: Bolletta, stato: string) => {
    if (!b.bk) return
    if (inVoloStatoRef.current.has(b.file_path)) return
    inVoloStatoRef.current.add(b.file_path)
    setStatoBusy((s) => new Set(s).add(b.file_path))
    try {
      const r = await fetch('/api/pagamenti', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bk: b.bk, fonte: tipo, stato }),
      })
      if (r.ok) {
        deleteClientCache(`/api/bollette?tipo=${tipo}`)
        deleteClientCache('/api/scadenze')
        mutVersionRef.current += 1
        const oggi = new Date().toISOString().slice(0, 10)
        setData((d) =>
          d
            ? {
                ...d,
                header: d.header.map((h) =>
                  h.file_path === b.file_path
                    ? {
                        ...h,
                        stato_pagamento: stato,
                        data_pagamento: stato === 'da_pagare' ? null : oggi,
                      }
                    : h,
                ),
              }
            : d,
        )
      }
    } finally {
      inVoloStatoRef.current.delete(b.file_path)
      setStatoBusy((s) => {
        const n = new Set(s)
        n.delete(b.file_path)
        return n
      })
    }
  }

  // "Conferma tutti i pagamenti" della fonte: POST /api/pagamenti/conferma-tutti
  // segna come pagati (dichiarati, data di oggi) TUTTI i documenti confermati
  // della fonte; l'aggiornamento locale vale per tutta la pagina (card, badge
  // e prossima scadenza), senza reload.
  const confermaTuttiPagamenti = async () => {
    setConfermaTuttiBusy(true)
    setConfermaTuttiMsg(null)
    try {
      const r = await fetch('/api/pagamenti/conferma-tutti', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fonte: tipo }),
      })
      const j: { confermati?: number; detail?: string } = await r.json().catch(() => ({}))
      if (r.ok) {
        deleteClientCache(`/api/bollette?tipo=${tipo}`)
        deleteClientCache('/api/scadenze')
        mutVersionRef.current += 1
      }
      if (!r.ok) {
        setConfermaTuttiMsg(`⚠️ salvataggio non riuscito (HTTP ${r.status}${j?.detail ? `: ${j.detail}` : ''})`)
        return
      }
      const oggi = new Date().toISOString().slice(0, 10)
      setData((d) =>
        d
          ? {
              ...d,
              header: d.header.map((h) =>
                h.bk ? { ...h, stato_pagamento: 'pagato_dichiarato', data_pagamento: oggi } : h,
              ),
            }
          : d,
      )
      setConfermaTuttiMsg(`✅ ${j.confermati ?? 0} documenti segnati come pagati`)
    } catch (e) {
      setConfermaTuttiMsg(`⚠️ errore di rete: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setConfermaTuttiBusy(false)
    }
  }

  // Marca/ripristina un'anomalia verificata via /api/anomalie (persistente per
  // bk+fonte+tipo, sopravvive ai run ETL perché la bk è stabile): aggiornamento
  // locale del Set, nessun reload della pagina. Se il salvataggio fallisce è
  // VISIBILE sulla card (status HTTP + detail del backend): prima era silenzioso.
  const toggleAnomalia = async (b: Bolletta, tipoAnomalia: string, verificata: boolean) => {
    if (!b.bk) {
      setAnomErrore('documento senza business key: verifica non salvabile')
      return
    }
    const key = `${b.file_path}|${tipoAnomalia}`
    if (inVoloAnomRef.current.has(key)) return
    inVoloAnomRef.current.add(key)
    setAnomBusy((s) => new Set(s).add(key))
    setAnomErrore(null)
    try {
      const r = await fetch('/api/anomalie', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bk: b.bk, fonte: tipo, tipo: tipoAnomalia, verificata }),
      })
      if (r.ok) {
        deleteClientCache('/api/anomalie')
        setAnomVerificate((s) => {
          const nuovo = new Set(s ?? [])
          const key = anomKey(b.bk, tipoAnomalia)
          if (verificata) nuovo.add(key)
          else nuovo.delete(key)
          return nuovo
        })
      } else {
        const j: { detail?: string } = await r.json().catch(() => ({}))
        setAnomErrore(`salvataggio non riuscito (HTTP ${r.status}${j?.detail ? `: ${j.detail}` : ''})`)
      }
    } catch (e) {
      setAnomErrore(`errore di rete: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      inVoloAnomRef.current.delete(key)
      setAnomBusy((s) => {
        const n = new Set(s)
        n.delete(key)
        return n
      })
    }
  }

  const load = (refresh = false) => {
    // Versione al lancio: se una mutazione locale (pagamento) va a buon fine
    // mentre questa fetch è in volo, la risposta — uno snapshot PRE-click —
    // viene scartata invece di sovrascrivere lo stato aggiornato localmente.
    const versione = mutVersionRef.current
    void loadCachedJson<ApiResponse>(
      `/api/bollette?tipo=${tipo}${refresh ? '&refresh=true' : ''}`,
      `/api/bollette?tipo=${tipo}`,
      (value) => {
        if (mutVersionRef.current === versione) setData(value)
      },
      setLoading,
      setError,
      refresh,
    )
  }

  useEffect(() => {
    load(bustCache())
    // Anomalie verificate: in caso di errore resta un Set vuoto → nessuna
    // esclusione, tutte le anomalie restano visibili (fail-safe). La risposta
    // si applica SOLO se non ci sono già verifiche locali: se arriva DOPO un
    // click dell'utente (fetch lenta) sovrascriverebbe il Set e l'anomalia
    // appena verificata ricomparirebbe (race).
    void ensureClientCache<{ righe?: { bk: string | null; fonte: string; tipo_anomalia: string }[] }>('/api/anomalie')
      .then((j) =>
        setAnomVerificate((s) =>
          s
            ? s
            : new Set((j.righe ?? []).map((r) => `${r.fonte}|${r.bk ?? ''}|${r.tipo_anomalia}`)),
        ),
      )
      .catch(() => setAnomVerificate((s) => s ?? new Set()))
    // Budget della fonte (errore non bloccante: la card mostra n.d.)
    void ensureClientCache<{ righe?: BudgetRow[] }>(`/api/budget?fonte=${tipo}`)
      .then((j) => setBudgetRighe(j.righe ?? []))
      .catch(() => setBudgetRighe([]))
  }, [])

  // Raggruppamento dei documenti: per fornitore (default) o per la chiave
  // alternativa del tipo (es. targa per ACI)
  const gruppoFn = cfg.gruppo ?? ((b: Bolletta) => b.fornitore)
  const fornitori = useMemo(
    () => [...new Set((data?.header ?? []).map((b) => gruppoFn(b)))].sort(),
    [data],
  )

  // Forniture distinte della fonte (POD, immobile, condominio, polizza...):
  // seconda riga di chip + filtro, mostrata SOLO se ce n'è più di una.
  const fornituraFn = cfg.fornitura
  const forniture = useMemo(
    () =>
      fornituraFn
        ? [...new Set((data?.header ?? []).map((b) => fornituraFn(b)))].sort()
        : [],
    [data, fornituraFn],
  )
  const mostraForniture = forniture.length > 1
  const colorForFornitura = (name: string): string =>
    PALETTE[forniture.indexOf(name) % PALETTE.length]

  const anni = useMemo(
    () =>
      [...new Set((data?.header ?? []).map((b) => (b.periodo_inizio || b.data_fattura || '').slice(0, 4)))]
        .filter((a) => a.length === 4)
        .sort(),
    [data],
  )

  // Default: al primo caricamento dei dati sono selezionati gli ULTIMI 2
  // anni disponibili; gli anni più vecchi restano raggiungibili dai chip
  // (desselezionare tutti i chip = nessun filtro, tutti gli anni).
  const anniDefaultRef = useRef(false)
  useEffect(() => {
    if (!anniDefaultRef.current && anni.length) {
      anniDefaultRef.current = true
      setSelAnni(anni.slice(-2))
    }
  }, [anni])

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
          (!fornituraFn ||
            selForniture.length === 0 ||
            selForniture.includes(fornituraFn(b))) &&
          (selAnni.length === 0 ||
            selAnni.includes((b.periodo_inizio || b.data_fattura || '').slice(0, 4))),
      ),
    [data, selFornitori, selForniture, selAnni],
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

  // Confronto periodi (KPI dettaglio utenza): ultimo mese con dati vs mese
  // precedente e stesso mese dell'anno prima, separando SPESA, CONSUMO e
  // PREZZO MEDIO — così l'utente capisce se paga più perché consuma più o
  // perché è aumentato il prezzo. Periodo mancante o consumo assente → n.d.,
  // mai 0 € inventato.
  const confronto = useMemo(() => {
    const annuale = ['tari', 'condominio', 'aci', 'acqua', 'assicurazioni'].includes(tipo)
    const perMese = new Map<string, { eur: number; consumo: number }>()
    filtered.forEach((b) => {
      const key = (b.periodo_inizio || b.data_fattura || '').slice(0, annuale ? 4 : 7)
      if (!key) return
      const cur = perMese.get(key) || { eur: 0, consumo: 0 }
      cur.eur += num(b.importo_totale_da_pagare_eur)
      cur.consumo += cfg.consumo(b)
      perMese.set(key, cur)
    })
    const chiavi = [...perMese.keys()].sort()
    const defaultKey = chiavi[chiavi.length - 1]
    if (!defaultKey) return null
    const lastKey = annuale
      ? annoConfronto && perMese.has(annoConfronto)
        ? annoConfronto
        : defaultKey
      : meseConfronto && perMese.has(meseConfronto)
        ? meseConfronto
        : defaultKey
    const [annoUltimo, meseUltimo] = lastKey.split('-').map(Number)
    const chiavePrec = annuale
      ? String(annoUltimo - 1)
      : meseUltimo === 1
        ? `${annoUltimo - 1}-12`
        : `${annoUltimo}-${String(meseUltimo - 1).padStart(2, '0')}`
    const chiaveYoy = annuale ? chiavePrec : `${annoUltimo - 1}-${String(meseUltimo).padStart(2, '0')}`
    const last = perMese.get(lastKey)!
    const prev = perMese.get(chiavePrec) ?? null
    const yoy = perMese.get(chiaveYoy) ?? null
    const prezzo = (v: { eur: number; consumo: number } | null | undefined) =>
      v && v.consumo > 0 ? v.eur / v.consumo : null
    return {
      lastKey,
      defaultKey,
      annuale,
      mesi: chiavi,
      last,
      prev,
      yoy,
      spesa: {
        last: last.eur,
        dPrev: deltaEuro(last.eur, prev?.eur),
        dYoy: deltaEuro(last.eur, yoy?.eur),
      },
      consumo: {
        last: last.consumo,
        dPrev: deltaEuro(last.consumo, prev?.consumo ?? null),
        dYoy: deltaEuro(last.consumo, yoy?.consumo ?? null),
      },
      prezzo: {
        last: prezzo(last),
        dPrev: deltaEuroOpt(prezzo(last), prezzo(prev)),
        dYoy: deltaEuroOpt(prezzo(last), prezzo(yoy)),
      },
    }
  }, [filtered, cfg, meseConfronto, annoConfronto, tipo])

  // Mantiene il periodo scelto se resta disponibile, altrimenti l'ultimo con dati.
  useEffect(() => {
    if (!confronto) return
    if (confronto.annuale) {
      if (!annoConfronto || !confronto.mesi.includes(annoConfronto))
        setAnnoConfronto(confronto.defaultKey)
      return
    }
    if (!meseConfronto || !confronto.mesi.includes(meseConfronto))
      setMeseConfronto(confronto.defaultKey)
  }, [confronto, meseConfronto, annoConfronto])

  // Stato pagamenti della fonte (documenti filtrati): quanti e quanti euro da
  // pagare (scadute comprese) e quanti già segnati pagati. SOLO lo stato
  // pagamento decide se un documento è pagato. Alimenta la card con il
  // "Conferma tutti i pagamenti".
  const pagamentiFonte = useMemo(() => {
    const daPagare = filtered.filter((b) => (b.stato_pagamento || 'da_pagare') === 'da_pagare')
    const pagati = filtered.filter((b) => (b.stato_pagamento || 'da_pagare') !== 'da_pagare')
    const totDaPagare = daPagare.reduce((s, b) => s + num(b.importo_totale_da_pagare_eur), 0)
    return { daPagare: daPagare.length, pagati: pagati.length, totDaPagare }
  }, [filtered])

  // Prossima scadenza dell'utenza: la scadenza FUTURA non pagata più vicina;
  // se non ce ne sono, la scaduta più recente (giorni negativi). SOLO lo
  // stato pagamento decide se un documento è pagato: una scadenza passata
  // non pagata è SCADUTA e resta tra i documenti da pagare.
  const prossimaScadenza = useMemo(() => {
    const oggi = new Date().toISOString().slice(0, 10)
    const daPagare = filtered
      .filter(
        (b) => b.data_scadenza_pagamento && (b.stato_pagamento || 'da_pagare') === 'da_pagare',
      )
      .sort((a, b) =>
        (a.data_scadenza_pagamento || '').localeCompare(b.data_scadenza_pagamento || ''),
      )
    const future = daPagare.find((b) => (b.data_scadenza_pagamento || '') >= oggi)
    const b = future ?? daPagare[daPagare.length - 1]
    if (!b || !b.data_scadenza_pagamento) return null
    const giorni = Math.ceil(
      (new Date(b.data_scadenza_pagamento).getTime() - Date.now()) / 86400000,
    )
    return { b, giorni, scaduta: giorni < 0 }
  }, [filtered])

  // Anomalie della fonte (KPI dettaglio): REGOLE AD-HOC PER FONTE (cfg.anomalie),
  // non più le stesse per tutte. luce/gas/acqua: duplicati + consumo oltre la
  // soglia× mediana + periodo di fatturazione irregolare + dati mancanti
  // (mandatory_ok=false). Fonti senza consumo né cadenza regolare (TARI,
  // condominio, ACI, assicurazioni): SOLO duplicati e dati mancanti. Ogni
  // anomalia porta il MOTIVO esplicito (valori a confronto e regola applicata).
  const anomalieTutte = useMemo(() => {
    const out: { b: Bolletta; tipo: string; motivo: string }[] = []
    const regole = cfg.anomalie ?? {}
    const usaDuplicati = regole.duplicati !== false
    const usaMandatory = regole.mandatory !== false
    // Soglia consumo per fonte; default 2,5× mediana per le fonti con consumo,
    // regola spenta per quelle senza (senzaConsumo).
    const sogliaConsumo = regole.consumoMaxX !== undefined ? regole.consumoMaxX : cfg.senzaConsumo ? null : 2.5
    // Intervallo giorni del periodo per fonte; null = regola spenta (rate
    // annuali, premi, bolli: un periodo lungo è la norma, non un'anomalia).
    const periodo: [number, number] | null =
      regole.periodoGiorni !== undefined ? regole.periodoGiorni : cfg.senzaConsumo ? null : [15, 110]
    const visti = new Map<string, Bolletta>()
    for (const b of usaDuplicati ? filtered : []) {
      const k = `${b.fornitore}|${num(b.importo_totale_da_pagare_eur).toFixed(2)}|${b.periodo_inizio || ''}`
      const prima = visti.get(k)
      if (prima) {
        out.push({
          b,
          tipo: 'Possibile duplicata',
          motivo: `Stesso fornitore, stesso importo (${eur(num(b.importo_totale_da_pagare_eur))}) e stesso periodo di fatturazione del documento ${prima.numero_fattura || 'precedente'} del ${dateFmt(prima.data_fattura)}: possibile PDF caricato due volte. Verifica i PDF: se sono documenti distinti, marca l'anomalia come verificata.`,
        })
      } else visti.set(k, b)
    }
    const consumi = filtered.map(cfg.consumo).filter((v) => v > 0).sort((a, b) => a - b)
    const mediana = consumi.length ? consumi[Math.floor(consumi.length / 2)] : 0
    if (mediana > 0 && sogliaConsumo !== null) {
      for (const b of filtered) {
        const c = cfg.consumo(b)
        if (c > mediana * sogliaConsumo)
          out.push({
            b,
            tipo: 'Consumo anomalo',
            motivo: `Il consumo è ${cfg.fmt(c)} ${cfg.unita}, pari a ${(c / mediana).toFixed(1).replace('.', ',')}× la mediana della fonte (${cfg.fmt(mediana)} ${cfg.unita}); la regola di questa fonte scatta sopra ${String(sogliaConsumo).replace('.', ',')}× la mediana. Verifica che il periodo fatturato non sia doppio o che non ci sia un errore di lettura del contatore.`,
          })
      }
    }
    for (const b of filtered) {
      const giorni = giorniFatturati(b)
      if (periodo && b.periodo_inizio && b.periodo_fine && (giorni === null || giorni < periodo[0] || giorni > periodo[1]))
        out.push({
          b,
          tipo: 'Periodo di fatturazione irregolare',
          motivo:
            giorni === null
              ? 'Le date del periodo fatturato non sono leggibili: il confronto con le altre bollette non è attendibile.'
              : `Il periodo fatturato copre ${giorni} giorni, fuori dall'intervallo atteso per questa fonte (la regola scatta sotto ${periodo[0]} o sopra ${periodo[1]}): possibile fattura bimestrale/annuale o date estratte male dal PDF.`,
        })
      if (usaMandatory && b.mandatory_ok === false)
        out.push({
          b,
          tipo: "Dati mancanti nell'estrazione",
          motivo: `L'estrattore non ha trovato campi obbligatori (${b.mandatory_missing || 'elenco non disponibile'}): i KPI di questo documento potrebbero essere incompleti.`,
        })
    }
    return out
  }, [filtered, cfg])

  // Verificate = scelte dell'utente ("non è un problema"), persistite in
  // staging.anomalie_verificate per fonte+bk+tipo e ripristinabili; restano
  // fuori dalle aperte e dal ⚠️ nelle righe della tabella. Mentre anomVerificate
  // è null (caricamento) si mostrano tutte (fail-safe, niente lampeggi).
  const anomalie = useMemo(
    () => anomalieTutte.filter((a) => !anomVerificate?.has(anomKey(a.b.bk, a.tipo))).slice(0, 8),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [anomalieTutte, anomVerificate, tipo],
  )
  const anomalieVerificateLista = useMemo(
    () => anomalieTutte.filter((a) => anomVerificate?.has(anomKey(a.b.bk, a.tipo))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [anomalieTutte, anomVerificate, tipo],
  )

  const anomaliePaths = useMemo(() => new Set(anomalie.map((a) => a.b.file_path)), [anomalie])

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

  // Budget della fonte per il periodo di riferimento: mese per le fonti
  // periodiche, ANNO per ACI/Acqua/Assicurazioni/condominio/TARI. Speso,
  // residuo e utilizzo sono calcolati sui documenti della stessa fonte nel
  // periodo scelto; il budget complessivo mensile (fonte 'totale') resta in Overview.
  const budgetFonte = useMemo(() => {
    if (!months.length) return null
    const annuale = Boolean(confronto?.annuale)
    let chiave: string
    let anno: number
    let mese: number
    let speso: number
    if (annuale) {
      chiave = confronto!.lastKey
      anno = Number(chiave)
      mese = 0
      speso = months
        .filter(([k]) => k.slice(0, 4) === chiave)
        .reduce((s, [, v]) => s + v.eur, 0)
    } else {
      ;[chiave] = months[months.length - 1]
      ;[anno, mese] = chiave.split('-').map(Number)
      speso = months[months.length - 1][1].eur
    }
    const riga = (budgetRighe ?? []).find(
      (r) => Number(r.anno) === anno && Number(r.mese) === (annuale ? 0 : mese),
    )
    const budgetEur = riga ? num(riga.budget_eur) : null
    const utilizzo = budgetEur !== null && budgetEur > 0 ? (speso / budgetEur) * 100 : null
    return {
      annuale,
      chiave,
      anno,
      mese,
      budgetEur,
      speso,
      residuo: budgetEur !== null ? budgetEur - speso : null,
      utilizzo,
      stato:
        utilizzo === null
          ? null
          : utilizzo > 100
            ? 'superato'
            : utilizzo >= 80
              ? 'vicino al limite'
              : 'sotto budget',
    }
  }, [months, budgetRighe, confronto])

  // Salvataggio/azzera del budget della fonte via /api/budget (fonte=tipo).
  const salvaBudgetFonte = async (valRaw?: string) => {
    if (!budgetFonte || budgetInVoloRef.current) return
    budgetInVoloRef.current = true
    const { anno, mese } = budgetFonte
    const val = (valRaw ?? budgetInput).trim()
    setBudgetBusy(true)
    setBudgetMsg(null)
    try {
      const r = await fetch('/api/budget', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          anno,
          mese,
          fonte: tipo,
          annuale: budgetFonte.annuale,
          budget_eur: val === '' ? null : Number(val.replace(',', '.')),
        }),
      })
      const j: { budget_eur?: number | null; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setBudgetMsg(`❌ ${j.detail ?? `errore ${r.status}`}`)
        return
      }
      deleteClientCache(`/api/budget?fonte=${tipo}`)
      setBudgetRighe((b) => [
        ...(b ?? []).filter((x) => !(Number(x.anno) === anno && Number(x.mese) === mese)),
        ...(j.budget_eur != null
          ? [{ fonte: tipo, anno, mese, budget_eur: j.budget_eur!, modificato_da: null, modificato_at: null }]
          : []),
      ])
      setBudgetInput('')
      setBudgetMsg(j.budget_eur != null ? '✅ Budget salvato' : '✅ Budget rimosso')
    } catch {
      setBudgetMsg('❌ errore di rete')
    } finally {
      budgetInVoloRef.current = false
      setBudgetBusy(false)
    }
  }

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

  // Ciambella per fornitura quando la fonte ne ha più di una (più utile del
  // fornitore, che resta comunque filtrabile con i chip della prima riga)
  const perFornitura = useMemo(
    () =>
      mostraForniture && fornituraFn
        ? forniture
            .map((f) => ({
              name: f,
              value: filtered
                .filter((b) => fornituraFn(b) === f)
                .reduce((s, b) => s + num(b.importo_totale_da_pagare_eur), 0),
            }))
            .filter((d) => d.value > 0)
        : perFornitore,
    [mostraForniture, forniture, filtered, fornituraFn, perFornitore],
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

  // Linea del prezzo medio per unità (€/kWh, €/Smc, €/m³) sul trend: separa la
  // dinamica del costo da quella del consumo (terzo asse, scala autonoma).
  // Mesi senza consumo → niente punto (nessun prezzo inventato).
  const prezziDataset = cfg.senzaConsumo
    ? []
    : [
        {
          type: 'line' as const,
          label: `Prezzo medio (€/${cfg.unita})`,
          data: months.map(([, v]) => (v.consumo > 0 ? v.eur / v.consumo : null)),
          borderColor: '#4bc0c0',
          backgroundColor: '#4bc0c0',
          yAxisID: 'y2',
          tension: 0.3,
          pointRadius: 3,
          borderDash: [3, 3],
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
      ...prezziDataset,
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
              ctx.datasetIndex === 0
                ? eur(ctx.parsed.y)
                : (ctx.dataset.label ?? '').startsWith('Prezzo')
                  ? `€ ${decFmt(ctx.parsed.y)}${cfg.unita}`
                  : `${cfg.fmt(ctx.parsed.y)} ${cfg.unita}`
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
      ...(cfg.senzaConsumo
        ? {}
        : {
            y2: {
              type: 'linear' as const,
              position: 'right' as const,
              title: { display: true, text: `Prezzo medio (€/${cfg.unita})` },
              grid: { drawOnChartArea: false },
            },
          }),
    },
  }

  // Legenda della ciambella a destra del grafico (non sopra); tooltip con
  // importo e percentuale sul totale della fonte (mix fornitore/fornitura).
  const fornitoreOptions = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { position: 'right' as const },
      tooltip: {
        callbacks: {
          label: (ctx: { label?: string; parsed: number }) => {
            const tot = perFornitura.reduce((s, d) => s + d.value, 0)
            const pct = tot > 0 ? (ctx.parsed / tot) * 100 : null
            return ` ${ctx.label}: ${eur(ctx.parsed)}${pct !== null ? ` (${pct.toFixed(1)}%)` : ''}`
          },
        },
      },
    },
  }

  const fornitoriData = {
    labels: perFornitura.map((d) => d.name),
    datasets: [
      {
        data: perFornitura.map((d) => d.value),
        backgroundColor: perFornitura.map((d) =>
          mostraForniture ? colorForFornitura(d.name) : colorFor(d.name),
        ),
        borderWidth: 1,
        sliceValues: true,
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

  const iso = (d: Date) => d.toISOString().slice(0, 10)
  const setPeriodoColonna = (da: Date, al: Date) => {
    setColDal(iso(da))
    setColAl(iso(al))
  }
  const setImportiColonna = (min: string, max: string) => {
    setColMin(min)
    setColMax(max)
  }
  const colFiltriAttivi =
    colDal !== '' || colAl !== '' || colCerca.trim() !== '' || colMin.trim() !== '' || colMax.trim() !== ''
  const azzeraFiltriColonna = () => {
    setColDal('')
    setColAl('')
    setColCerca('')
    setColMin('')
    setColMax('')
  }
  const bolletteFiltrate = useMemo(
    () =>
      filtered.filter((b) => {
        const data = (b.data_fattura || '').slice(0, 10)
        if ((colDal && data < colDal) || (colAl && data > colAl)) return false
        const cerca = colCerca.trim().toLowerCase()
        if (
          cerca &&
          ![b.fornitore, b.numero_fattura, b.file_name]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
            .includes(cerca)
        )
          return false
        const imp = num(b.importo_totale_da_pagare_eur)
        if ((colMin && imp < Number(colMin)) || (colMax && imp > Number(colMax))) return false
        return true
      }),
    [filtered, colDal, colAl, colCerca, colMin, colMax],
  )
  const sortedBollette = useMemo(
    () => [...bolletteFiltrate].sort((a, b) => (b.data_fattura || '').localeCompare(a.data_fattura || '')),
    [bolletteFiltrate],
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
                    : tipo === 'assicurazioni'
                    ? 'polizze'
                    : 'bollette'
                } · ${filteredDetail.length} ${tipo === 'condominio' ? 'rate' : 'voci di costo'}`}
          </p>
        </div>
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
            {mostraForniture && (
              <div className="filter-group">
                <span className="filter-label">{cfg.fornituraLabel ?? 'Fornitura'}</span>
                {forniture.map((f) => (
                  <Chip
                    key={f}
                    active={selForniture.includes(f)}
                    color={colorForFornitura(f)}
                    onClick={() => toggle(selForniture, setSelForniture, f)}
                  >
                    {f}
                  </Chip>
                ))}
                {selForniture.length > 0 && (
                  <button className="clear" onClick={() => setSelForniture([])}>
                    ✕
                  </button>
                )}
              </div>
            )}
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
            {/* Conteggio documenti: nascosto per acqua, tari, condominio, aci e
                assicurazioni (richiesta 14/12/2026: duplicava il conteggio del
                sottotitolo) */}
            {!['acqua', 'tari', 'condominio', 'aci', 'assicurazioni'].includes(tipo) && (
              <div className="kpi">
                <span className="kpi-label">{tipo === 'internet' ? 'Fatture' : 'Bollette'}</span>
                <span className="kpi-value">{kpis.n}</span>
              </div>
            )}
            <div className="kpi">
              <span className="kpi-label">Spesa media</span>
              <span className="kpi-value">{kpis.avgBolletta !== null ? eur(kpis.avgBolletta) : '—'}</span>
            </div>
          </section>

          {(prossimaScadenza ||
                pagamentiFonte.daPagare > 0 ||
                pagamentiFonte.pagati > 0 ||
                confronto || budgetFonte || anomalie.length > 0 || anomalieVerificateLista.length > 0 || (data && filtered.length === 0)) && (
            <section className="hero-grid source-hero-grid">
              {prossimaScadenza && (
                <div className={`kpi kpi-hero${prossimaScadenza.scaduta ? ' kpi-hero-bad' : ''}`}>
                  <span className="kpi-label" title="Il documento da pagare con la scadenza più vicina; se non ce ne sono di future, la scaduta più recente. Solo lo stato pagamento decide se è pagata">Prossima scadenza</span>
                  <span className="kpi-value">{eur(num(prossimaScadenza.b.importo_totale_da_pagare_eur))}</span>
                  <span className="kpi-sub">{prossimaScadenza.b.fornitore || '—'}</span>
                  <span className="kpi-sub">
                    {dateFmt(prossimaScadenza.b.data_scadenza_pagamento)} ·{' '}
                    {prossimaScadenza.scaduta
                      ? `⚠️ scaduta da ${Math.abs(prossimaScadenza.giorni)} giorni`
                      : `tra ${prossimaScadenza.giorni} giorni`}
                  </span>
                </div>
              )}
              {(pagamentiFonte.daPagare > 0 || pagamentiFonte.pagati > 0) && (
                <div className="kpi kpi-hero">
                  <span
                    className="kpi-label"
                    title="Documenti di questa fonte: ancora da pagare (scadute comprese, non ancora segnati pagati) vs già segnati come pagati"
                  >
                    Stato pagamenti
                  </span>
                  <span className="kpi-value">
                    {pagamentiFonte.daPagare} <span className="kpi-unit">da pagare</span>
                  </span>
                  <span className="kpi-sub">
                    {eur(pagamentiFonte.totDaPagare)} da pagare · {pagamentiFonte.pagati} già pagati
                  </span>
                  <button
                    className="etl-btn rev-btn"
                    disabled={confermaTuttiBusy || pagamentiFonte.daPagare === 0}
                    onClick={() => void confermaTuttiPagamenti()}
                    title="Segna come pagati TUTTI i documenti di questa fonte (pagata: dichiarata, con la data di oggi)"
                  >
                    {confermaTuttiBusy ? '⏳ Confermo…' : '✓ Conferma tutti i pagamenti'}
                  </button>
                  {confermaTuttiMsg && <span className="kpi-sub">{confermaTuttiMsg}</span>}
                </div>
              )}
              {(anomalie.length > 0 || anomalieVerificateLista.length > 0) && (
                <div className="kpi kpi-hero kpi-hero-wide">
                  <span
                    className="kpi-label"
                    title="Anomalie aperte con regole ad-hoc per questa fonte: doppioni, consumi oltre la soglia, periodi irregolari, dati mancanti — solo quelle che hanno senso per la fonte. Ogni voce spiega perché; '✓ Verificata' la nasconde (ripristinabile)."
                  >
                    Anomalie aperte ({anomalie.length})
                  </span>
                  {anomErrore && <span className="kpi-sub text-bad">⚠️ {anomErrore}</span>}
                  {anomalie.map((a, i) => (
                    <div key={`a-${a.b.file_path}-${i}`} className="anomalia-item">
                      <div className="anomalia-testo" onClick={() => setExpanded(a.b.file_path)} title="Clic per aprire il documento">
                        <span className="alert-prio">⚠️</span> <b>{a.tipo}</b> — {a.b.fornitore || '—'} · {dateFmt(a.b.data_fattura)}
                        <div className="anomalia-motivo">{a.motivo}</div>
                      </div>
                      {a.b.bk && (
                        <button
                          className="etl-btn rev-btn anomalia-btn"
                          disabled={anomBusy.has(`${a.b.file_path}|${a.tipo}`)}
                          onClick={() => void toggleAnomalia(a.b, a.tipo, true)}
                          title="Nasconde questa anomalia (ho verificato: non è un problema). Ripristinabile dall'elenco sotto."
                        >
                          {anomBusy.has(`${a.b.file_path}|${a.tipo}`) ? '⏳' : '✓ Verificata'}
                        </button>
                      )}
                    </div>
                  ))}
                  {anomalieVerificateLista.length > 0 && (
                    <div className="anomalia-verificate">
                      <button className="anomalia-toggle" onClick={() => setMostraVerificate(!mostraVerificate)}>
                        {mostraVerificate ? '▾' : '▸'} {anomalieVerificateLista.length} anomal{anomalieVerificateLista.length === 1 ? 'ia verificata' : 'ie verificate'} (nascoste)
                      </button>
                      {mostraVerificate &&
                        anomalieVerificateLista.map((a, i) => (
                          <div key={`v-${a.b.file_path}-${i}`} className="anomalia-item anomalia-item-verificata">
                            <div className="anomalia-testo" onClick={() => setExpanded(a.b.file_path)} title="Clic per aprire il documento">
                              <span className="alert-prio">✅</span> <b>{a.tipo}</b> — {a.b.fornitore || '—'} · {dateFmt(a.b.data_fattura)}
                              <div className="anomalia-motivo">{a.motivo}</div>
                            </div>
                            {a.b.bk && (
                              <button
                                className="etl-btn rev-btn rev-btn-reject anomalia-btn"
                                disabled={anomBusy.has(`${a.b.file_path}|${a.tipo}`)}
                                onClick={() => void toggleAnomalia(a.b, a.tipo, false)}
                                title="Rimette l'anomalia tra quelle aperte"
                              >
                                {anomBusy.has(`${a.b.file_path}|${a.tipo}`) ? '⏳' : '↺ Ripristina'}
                              </button>
                            )}
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              )}
              {budgetFonte && (
                <div className="kpi kpi-hero">
                  <span
                    className="kpi-label"
                    title={
                      budgetFonte.annuale
                        ? `Budget di questa fonte per ${budgetFonte.chiave}: residuo, utilizzo e stato rispetto alla spesa della fonte nello stesso anno.`
                        : `Budget di questa fonte per ${monthLabel(budgetFonte.chiave)}: residuo, utilizzo e stato rispetto alla spesa della fonte nello stesso mese. Il budget complessivo del mese si imposta nella Overview.`
                    }
                  >
                    Budget {budgetFonte.annuale ? budgetFonte.chiave : monthLabel(budgetFonte.chiave)}
                  </span>
                  {budgetFonte.budgetEur !== null ? (
                    <>
                      <span className="kpi-value">{eur(budgetFonte.budgetEur)}</span>
                      <span className="kpi-sub">
                        speso {eur(budgetFonte.speso)} · residuo {eur(budgetFonte.residuo ?? 0)}
                      </span>
                      <span
                        className={`kpi-sub ${
                          budgetFonte.stato === 'superato'
                            ? 'text-bad'
                            : budgetFonte.stato === 'vicino al limite'
                              ? 'text-warn'
                              : 'text-good'
                        }`}
                      >
                        utilizzo {budgetFonte.utilizzo !== null ? `${budgetFonte.utilizzo.toFixed(1)}%` : 'n.d.'} —{' '}
                        {budgetFonte.stato}
                      </span>
                      <div
                        className={`barra-budget${
                          budgetFonte.stato === 'superato'
                            ? ' barra-budget-over'
                            : budgetFonte.stato === 'vicino al limite'
                              ? ' barra-budget-warn'
                              : ''
                        }`}
                      >
                        <div style={{ width: `${Math.min(100, budgetFonte.utilizzo ?? 0)}%` }} />
                      </div>
                    </>
                  ) : (
                    <span className="kpi-value kpi-value-sm">Non impostato</span>
                  )}
                  <div className="budget-edit">
                    <input
                      value={budgetInput}
                      onChange={(e) => setBudgetInput(e.target.value)}
                      placeholder={budgetFonte.annuale ? 'budget € / anno' : 'budget € / mese'}
                      inputMode="decimal"
                    />
                    <button
                      className="etl-btn rev-btn"
                      disabled={budgetBusy || budgetInput.trim() === ''}
                      onClick={() => void salvaBudgetFonte()}
                    >
                      {budgetBusy ? '⏳' : 'Salva'}
                    </button>
                    {budgetFonte.budgetEur !== null && (
                      <button
                        className="etl-btn rev-btn rev-btn-reject"
                        disabled={budgetBusy}
                        onClick={() => void salvaBudgetFonte('')}
                      >
                        Azzera
                      </button>
                    )}
                  </div>
                  {budgetMsg && <span className="kpi-sub">{budgetMsg}</span>}
                </div>
              )}
              {confronto && (
                <div className="kpi kpi-hero kpi-hero-wide kpi-hero-confronto">
                  <div className="confronto-head">
                    <span
                      className="kpi-label"
                      title={confronto.annuale
                        ? "Anno selezionato: spesa, consumo e prezzo medio rispetto all'anno precedente. n.d. = periodo o consumo assente."
                        : "Mese selezionato: spesa, consumo e prezzo medio rispetto al mese precedente e allo stesso mese dell'anno prima. n.d. = periodo o consumo assente."}
                    >
                      {confronto.annuale ? 'Confronto anni' : 'Confronto periodi'}
                    </span>
                    {confronto.annuale ? (
                      <Select
                        value={confronto.lastKey}
                        options={confronto.mesi.map((a) => ({ value: a, label: a }))}
                        onChange={(v) => setAnnoConfronto(String(v))}
                        ariaLabel="Anno di riferimento della fonte"
                      />
                    ) : (
                      <Select
                        value={confronto.lastKey}
                        options={confronto.mesi.map((m) => ({ value: m, label: monthLabel(m) }))}
                        onChange={(v) => setMeseConfronto(String(v))}
                        ariaLabel="Mese di riferimento della fonte"
                      />
                    )}
                  </div>
                  <div className="table-wrapper">
                  <table className="confronto-table">
                    <thead>
                      <tr>
                        <th></th>
                        <th className="right">{confronto.annuale ? 'Anno' : 'Ultimo'}</th>
                        {!confronto.annuale && (
                          <>
                            <th className="right">Mese prec.</th>
                            <th className="right">Δ MoM</th>
                          </>
                        )}
                        <th className="right">Anno prec.</th>
                        <th className="right">Δ YoY</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td>Spesa</td>
                        <td className="right">{eur(confronto.spesa.last)}</td>
                        {!confronto.annuale && (
                          <>
                            <td className="right">{confronto.prev ? eur(confronto.prev.eur) : 'n.d.'}</td>
                            <td className="right"><Delta d={confronto.spesa.dPrev} /></td>
                          </>
                        )}
                        <td className="right">{confronto.yoy ? eur(confronto.yoy.eur) : 'n.d.'}</td>
                        <td className="right"><Delta d={confronto.spesa.dYoy} /></td>
                      </tr>
                      {!cfg.senzaConsumo && (
                        <tr>
                          <td>Consumo ({cfg.unita})</td>
                          <td className="right">{cfg.fmt(confronto.consumo.last)}</td>
                          {!confronto.annuale && (
                            <>
                              <td className="right">{confronto.prev && confronto.prev.consumo > 0 ? cfg.fmt(confronto.prev.consumo) : 'n.d.'}</td>
                              <td className="right"><Delta d={confronto.consumo.dPrev} /></td>
                            </>
                          )}
                          <td className="right">{confronto.yoy && confronto.yoy.consumo > 0 ? cfg.fmt(confronto.yoy.consumo) : 'n.d.'}</td>
                          <td className="right"><Delta d={confronto.consumo.dYoy} /></td>
                        </tr>
                      )}
                      {!cfg.senzaConsumo && (
                        <tr>
                          <td>Prezzo medio ({cfg.unitaPrezzo})</td>
                          <td className="right">{confronto.prezzo.last !== null ? decFmt(confronto.prezzo.last) : 'n.d.'}</td>
                          {!confronto.annuale && (
                            <>
                              <td className="right">{confronto.prev && confronto.prev.consumo > 0 ? decFmt(confronto.prev.eur / confronto.prev.consumo) : 'n.d.'}</td>
                              <td className="right"><Delta d={confronto.prezzo.dPrev} /></td>
                            </>
                          )}
                          <td className="right">{confronto.yoy && confronto.yoy.consumo > 0 ? decFmt(confronto.yoy.eur / confronto.yoy.consumo) : 'n.d.'}</td>
                          <td className="right"><Delta d={confronto.prezzo.dYoy} /></td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                  </div>
                </div>
              )}
              {data && filtered.length === 0 && (
                <div className="kpi kpi-hero kpi-hero-wide">
                  <span className="kpi-label">Nessun documento</span>
                  <span className="kpi-sub">
                    Nessun documento confermato corrisponde ai filtri attivi. I PDF caricati compaiono in questa pagina solo dopo l'elaborazione e la conferma nella coda 🧾 Da revisionare.
                  </span>
                </div>
              )}
            </section>
          )}

          <section className="grid">
            <div className="card card-wide">
              <h3>Trend mensile — importo{cfg.senzaConsumo ? '' : ', consumo e prezzo medio'}</h3>
              <div className="chart-container">
                <Bar data={trendData as unknown as ChartData<'bar'>} options={trendOptions as unknown as ChartOptions<'bar'>} />
              </div>
            </div>
            <div className="card">
              <h3>{mostraForniture ? 'Spesa per fornitura' : cfg.gruppoChartLabel ?? 'Spesa per fornitore'}</h3>
              <div className="chart-container">
                {perFornitore.length > 0 ? <Doughnut data={fornitoriData} options={fornitoreOptions} /> : <p className="empty">Nessun dato</p>}
              </div>
            </div>
            <div className="card">
              <h3>{tipo === 'condominio' ? 'Top rate' : 'Top voci di costo'}</h3>
              <div className="chart-container">
                {topVoci.length > 0 ? <Bar data={vociData as unknown as ChartData<'bar'>} options={vociOptions as unknown as ChartOptions<'bar'>} /> : <p className="empty">Nessun dato</p>}
              </div>
            </div>
          </section>

          <section className="card">
            <h3>{tipo === 'condominio' ? 'Documenti' : tipo === 'aci' ? 'Ricevute' : tipo === 'assicurazioni' ? 'Polizze' : tipo === 'internet' ? 'Fatture' : 'Bollette'} <span className="hint">(clicca una riga per {tipo === 'condominio' ? 'rate e dettagli' : 'voci di costo e dettagli'})</span></h3>
            <div className="table-filters">
              <label className="table-filter">
                <span>Dal</span>
                <input type="date" value={colDal} onChange={(e) => setColDal(e.target.value)} />
              </label>
              <label className="table-filter">
                <span>Al</span>
                <input type="date" value={colAl} onChange={(e) => setColAl(e.target.value)} />
              </label>
              <label className="table-filter table-filter-wide">
                <span>Ricerca</span>
                <input
                  type="search"
                  value={colCerca}
                  onChange={(e) => setColCerca(e.target.value)}
                  placeholder="Fornitore, fattura o file"
                />
              </label>
              <label className="table-filter">
                <span>Importo min (€)</span>
                <input type="number" step="0.01" value={colMin} onChange={(e) => setColMin(e.target.value)} placeholder="0" />
              </label>
              <label className="table-filter">
                <span>Importo max (€)</span>
                <input type="number" step="0.01" value={colMax} onChange={(e) => setColMax(e.target.value)} placeholder="0" />
              </label>
              <div className="quick-filters">
                <span className="quick-label">Rapidi</span>
                <button onClick={() => setPeriodoColonna(new Date(new Date().getFullYear(), new Date().getMonth(), 1), new Date())}>Mese corrente</button>
                <button onClick={() => setPeriodoColonna(new Date(Date.now() - 29 * 86400000), new Date())}>Ultimi 30 giorni</button>
                <button onClick={() => setPeriodoColonna(new Date(new Date().getFullYear() - 1, 0, 1), new Date())}>Ultimi 12 mesi</button>
                <button onClick={() => setImportiColonna('', '50')}>Fino a 50 €</button>
                <button onClick={() => setImportiColonna('50', '200')}>50–200 €</button>
                <button onClick={() => setImportiColonna('200', '')}>Oltre 200 €</button>
              </div>
              <button className="filter-reset" onClick={azzeraFiltriColonna} disabled={!colFiltriAttivi}>
                ✕ Azzera filtri
              </button>
            </div>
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
                    <th>Stato Pagamento</th>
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
                          <td className="wrap">
                            <span className="badge" style={{ background: colorFor(gruppoFn(b)) }}>
                              {gruppoFn(b)}
                            </span>
                          </td>
                          <td className="wrap">{tipo === 'condominio' ? b.tipo_documento : b.numero_fattura}</td>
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
                          <td className="right strong">{eur(num(b.importo_totale_da_pagare_eur))}{' '}
                            {b.mandatory_ok === false && (
                              <span className="qa-badge" title={`Campi obbligatori mancanti: ${b.mandatory_missing || '—'}`}>⚠️</span>
                            )}</td>
                          <td className="wrap">
                            <span className="nw">{dateFmt(b.data_scadenza_pagamento)}</span>
                            {anomaliePaths.has(b.file_path) && (
                              <span className="anomalia-flag" title="Documento con anomalie: vedi la sezione Anomalie aperte"> ⚠️</span>
                            )}
                          </td>
                          <td className="wrap">
                            {b.stato_pagamento !== undefined && b.stato_pagamento !== 'da_pagare' ? (
                              <span
                                className="badge-stato badge-pagata"
                                title={`Segnata come pagata (${b.stato_pagamento === 'pagato_verificato' ? 'verificata' : 'dichiarata'}${b.data_pagamento ? ` il ${String(b.data_pagamento).slice(0, 10)}` : ''})`}
                              >
                                ✓ pagata
                              </span>
                            ) : (
                              <span
                                className="badge-stato badge-da-pagare"
                                title={
                                  b.data_scadenza_pagamento && b.data_scadenza_pagamento < new Date().toISOString().slice(0, 10)
                                    ? 'Scadenza passata e non ancora pagata: il documento resta tra i da pagare'
                                    : 'Non ancora segnata come pagata'
                                }
                              >
                                Da Pagare
                              </span>
                            )}
                          </td>
                          <td>
                            <a
                              className="doc-link"
                              href={b.file_path}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={
                                b.mandatory_ok === false
                                  ? `⚠️ Campi obbligatori mancanti: ${b.mandatory_missing || '—'} · ${b.file_name || 'Documento'}`
                                  : b.file_name || 'Documento'
                              }
                              onClick={(e) => e.stopPropagation()}
                            >
                              📄
                            </a>
                          </td>
                        </tr>
                        {isOpen && (
                          <tr className="detail-row">
                            <td colSpan={10}>
                              <div className="detail">
                                <div className="meta-grid">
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
                                    </>
                                  )}
                                  {tipo === 'tari' && (
                                    <>
                                      <div><b>Anno:</b> {b.anno_riferimento ?? '—'}</div>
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
                                      <div><b>Unità immobiliare:</b> {b.unita_immobiliare_codice || '—'}</div>
                                      <div><b>Tipo documento:</b> {b.tipo_documento || '—'}</div>
                                      <div><b>Gestione:</b> {b.gestione_tipo || '—'}</div>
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
                                      <div><b>Immatricolazione:</b> {dateFmt(b.data_immatricolazione ?? null)}</div>
                                      <div><b>Validità:</b> {b.validita_mesi ? `${b.validita_mesi} mesi` : '—'}</div>
                                      <div><b>Tassa:</b> {eur(num(b.tassa_eur))}</div>
                                      <div><b>Sanzioni:</b> {eur(num(b.sanzioni_eur))}</div>
                                      <div><b>Interessi:</b> {eur(num(b.interessi_eur))}</div>
                                    </>
                                  )}
                                  {tipo === 'internet' && (
                                    <>
                                      <div><b>Fornitura:</b> {b.codice_fornitura || '—'}</div>
                                      <div><b>Servizio:</b> {b.tipo_servizio || '—'}</div>
                                      <div><b>Indirizzo fornitura:</b> {b.indirizzo_fornitura || '—'}</div>
                                    </>
                                  )}
                                  {tipo === 'assicurazioni' && (
                                    <>
                                      <div><b>Tipo documento:</b> {b.tipo_documento || '—'}</div>
                                      <div><b>Tipo polizza:</b> {b.tipo_polizza || '—'}</div>
                                      <div><b>Numero polizza:</b> {b.numero_polizza || '—'}</div>
                                      <div><b>Targa:</b> {b.targa || '—'}</div>
                                      <div><b>Frequenza pagamento:</b> {b.frequenza_pagamento || '—'}</div>
                                      <div><b>Effetto:</b> {dateFmt(b.data_effetto ?? null)}</div>
                                      <div><b>Scadenza copertura:</b> {dateFmt(b.data_scadenza ?? null)}</div>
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
                                  {(() => {
                                    const varz = variazioniBolletta(
                                      b,
                                      data?.header ?? [],
                                      (x) => (fornituraFn ? fornituraFn(x) : gruppoFn(x)),
                                    )
                                    return (
                                      <>
                                        <div>
                                          <b>Giorni fatturati:</b>{' '}
                                          {varz.giorni !== null ? `${varz.giorni} giorni` : 'dato non disponibile'}
                                          {varz.giorni !== null && (varz.giorni < 15 || varz.giorni > 110) && (
                                            <span className="hint"> · periodo irregolare</span>
                                          )}
                                        </div>
                                        {varz.prec && (
                                          <div>
                                            <b>vs prec. ({dateFmt(varz.prec.b.data_fattura)}):</b> <Delta d={varz.prec.d} />
                                            {varz.prec.indicativo && <span className="hint"> · periodi di durata diversa: confronto indicativo</span>}
                                          </div>
                                        )}
                                        {varz.yoy && (
                                          <div>
                                            <b>vs stesso periodo anno prec.:</b> <Delta d={varz.yoy.d} />
                                            {varz.yoy.indicativo && <span className="hint"> · periodi di durata diversa: confronto indicativo</span>}
                                          </div>
                                        )}
                                      </>
                                    )
                                  })()}
                                  <div>
                                    <b>Stato pagamento:</b>{' '}
                                    {b.stato_pagamento === 'pagato_dichiarato' || b.stato_pagamento === 'pagato_verificato' ? (
                                      <span className="badge-stato badge-pagata">
                                        ✓ {b.stato_pagamento === 'pagato_verificato' ? 'pagata e verificata' : 'pagata (dichiarata)'}
                                        {b.data_pagamento ? ` il ${String(b.data_pagamento).slice(0, 10)}` : ''}
                                      </span>
                                    ) : (
                                      <span className="badge-stato badge-da-pagare">da pagare</span>
                                    )}
                                    {b.bk && (
                                      <>
                                        {' '}
                                        {b.stato_pagamento !== undefined && b.stato_pagamento !== 'da_pagare' ? (
                                          <button
                                            className="etl-btn rev-btn rev-btn-reject"
                                            disabled={statoBusy.has(b.file_path)}
                                            onClick={() => void impostaStato(b, 'da_pagare')}
                                          >
                                            {statoBusy.has(b.file_path) ? '⏳' : '↺ Da pagare'}
                                          </button>
                                        ) : (
                                          <button
                                            className="etl-btn rev-btn"
                                            disabled={statoBusy.has(b.file_path)}
                                            onClick={() => void impostaStato(b, 'pagato_dichiarato')}
                                          >
                                            {statoBusy.has(b.file_path) ? '⏳' : '✓ Segna pagata'}
                                          </button>
                                        )}
                                      </>
                                    )}
                                  </div>
                                  <div>
                                    <b>File:</b>{' '}
                                    <a className="doc-link" href={b.file_path} target="_blank" rel="noopener noreferrer">
                                      {b.file_name || '—'}
                                    </a>
                                  </div>
                                  <div>
                                    <b>Revisione:</b>{' '}
                                    {b.stato_revisione === 'confermato'
                                      ? '✅ Confermato'
                                      : b.stato_revisione === 'rigettato'
                                        ? '❌ Rigettato'
                                        : '⏳ Da revisionare'}
                                    {b.confermato_da ? ` · da ${b.confermato_da}` : ''}
                                    {b.confermato_at ? ` · il ${String(b.confermato_at).slice(0, 10)}` : ''}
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
  const [colDal, setColDal] = useState('')
  const [colAl, setColAl] = useState('')
  const [colCerca, setColCerca] = useState('')
  const [colMin, setColMin] = useState('')
  const [colMax, setColMax] = useState('')

  const load = (refresh = false) => {
    void loadCachedJson<StipendioResponse>(
      `/api/bollette?tipo=stipendio${refresh ? '&refresh=true' : ''}`,
      `/api/bollette?tipo=stipendio`,
      setData,
      setLoading,
      setError,
      refresh,
    )
  }

  useEffect(() => {
    load(bustCache())
  }, [])

  const anni = useMemo(
    () => [...new Set((data?.header ?? []).map((b) => String(b.anno)))].sort(),
    [data],
  )

  // Default: al primo caricamento dei dati sono selezionati gli ULTIMI 2
  // anni disponibili; gli anni più vecchi restano raggiungibili dai chip
  // (desselezionare tutti i chip = nessun filtro, tutti gli anni).
  const anniDefaultRef = useRef(false)
  useEffect(() => {
    if (!anniDefaultRef.current && anni.length) {
      anniDefaultRef.current = true
      setSelAnni(anni.slice(-2))
    }
  }, [anni])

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
        sliceValues: true,
      },
    ],
  }

  const composizioneOptions = {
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

  const iso = (d: Date) => d.toISOString().slice(0, 10)
  const setPeriodoColonna = (da: Date, al: Date) => {
    setColDal(iso(da))
    setColAl(iso(al))
  }
  const colFiltriAttivi =
    colDal !== '' || colAl !== '' || colCerca.trim() !== '' || colMin.trim() !== '' || colMax.trim() !== ''
  const azzeraFiltriColonna = () => {
    setColDal('')
    setColAl('')
    setColCerca('')
    setColMin('')
    setColMax('')
  }
  const busteFiltrate = useMemo(
    () =>
      filtered.filter((b) => {
        const data = (b.periodo_data || '').slice(0, 10)
        if ((colDal && data < colDal) || (colAl && data > colAl)) return false
        const cerca = colCerca.trim().toLowerCase()
        if (
          cerca &&
          ![b.datore_lavoro, b.azienda, b.periodo_paga]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
            .includes(cerca)
        )
          return false
        const netto = num(b.netto_in_busta_eur)
        if ((colMin && netto < Number(colMin)) || (colMax && netto > Number(colMax))) return false
        return true
      }),
    [filtered, colDal, colAl, colCerca, colMin, colMax],
  )
  const sortedBuste = useMemo(
    () =>
      [...busteFiltrate].sort(
        (a, b) =>
          (b.anno ?? 0) - (a.anno ?? 0) ||
          meseDi(b.mese_numero ?? 0) - meseDi(a.mese_numero ?? 0),
      ),
    [busteFiltrate],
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
          <h1>🧑‍💼 Dashboard Stipendio</h1>
          <p className="subtitle">
            {loading
              ? 'Caricamento...'
              : `${filtered.length} buste paga · ${filteredDetail.length} voci`}
          </p>
        </div>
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
                <Bar data={trendData as unknown as ChartData<'bar'>} options={trendOptions as unknown as ChartOptions<'bar'>} />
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
                {topVoci.length > 0 ? <Bar data={vociData as unknown as ChartData<'bar'>} options={vociOptions as unknown as ChartOptions<'bar'>} /> : <p className="empty">Nessun dato</p>}
              </div>
            </div>
          </section>

          <section className="card">
            <h3>Buste paga <span className="hint">(clicca una riga per le voci e i dettagli)</span></h3>
            <div className="table-filters">
              <label className="table-filter">
                <span>Dal</span>
                <input type="date" value={colDal} onChange={(e) => setColDal(e.target.value)} />
              </label>
              <label className="table-filter">
                <span>Al</span>
                <input type="date" value={colAl} onChange={(e) => setColAl(e.target.value)} />
              </label>
              <label className="table-filter table-filter-wide">
                <span>Ricerca</span>
                <input
                  type="search"
                  value={colCerca}
                  onChange={(e) => setColCerca(e.target.value)}
                  placeholder="Datore, azienda o periodo"
                />
              </label>
              <label className="table-filter">
                <span>Netto min (€)</span>
                <input type="number" step="0.01" value={colMin} onChange={(e) => setColMin(e.target.value)} placeholder="0" />
              </label>
              <label className="table-filter">
                <span>Netto max (€)</span>
                <input type="number" step="0.01" value={colMax} onChange={(e) => setColMax(e.target.value)} placeholder="0" />
              </label>
              <div className="quick-filters">
                <span className="quick-label">Rapidi</span>
                <button onClick={() => setPeriodoColonna(new Date(new Date().getFullYear(), new Date().getMonth(), 1), new Date())}>Mese corrente</button>
                <button onClick={() => setPeriodoColonna(new Date(Date.now() - 29 * 86400000), new Date())}>Ultimi 30 giorni</button>
                <button onClick={() => setPeriodoColonna(new Date(new Date().getFullYear() - 1, 0, 1), new Date())}>Ultimi 12 mesi</button>
              </div>
              <button className="filter-reset" onClick={azzeraFiltriColonna} disabled={!colFiltriAttivi}>
                ✕ Azzera filtri
              </button>
            </div>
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
                          <td className="wrap">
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
                          <td className="right strong">{eur(num(b.netto_in_busta_eur))}{' '}
                            {b.mandatory_ok === false && (
                              <span className="qa-badge" title={`Campi obbligatori mancanti: ${b.mandatory_missing || '—'}`}>⚠️</span>
                            )}</td>
                          <td>
                            <a
                              className="doc-link"
                              href={b.file_path}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={
                                b.mandatory_ok === false
                                  ? `⚠️ Campi obbligatori mancanti: ${b.mandatory_missing || '—'} · ${b.file_name || 'Documento'}`
                                  : b.file_name || 'Documento'
                              }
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
                                  <div>
                                    <b>Revisione:</b>{' '}
                                    {b.stato_revisione === 'confermato'
                                      ? '✅ Confermato'
                                      : b.stato_revisione === 'rigettato'
                                        ? '❌ Rigettato'
                                        : '⏳ Da revisionare'}
                                    {b.confermato_da ? ` · da ${b.confermato_da}` : ''}
                                    {b.confermato_at ? ` · il ${String(b.confermato_at).slice(0, 10)}` : ''}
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
  const [colDal, setColDal] = useState('')
  const [colAl, setColAl] = useState('')
  const [colDesc, setColDesc] = useState('')
  const [colMin, setColMin] = useState('')
  const [colMax, setColMax] = useState('')

  const load = (refresh = false) => {
    void loadCachedJson<EstrattiContoResponse>(
      `/api/bollette?tipo=estratti_conto${refresh ? '&refresh=true' : ''}`,
      `/api/bollette?tipo=estratti_conto`,
      setData,
      setLoading,
      setError,
      refresh,
    )
  }

  useEffect(() => {
    load(bustCache())
  }, [])

  const annoDi = (iso: string | null): string =>
    iso ? String(new Date(iso).getFullYear()) : ''

  const anni = useMemo(
    () =>
      [...new Set((data?.dettaglio ?? []).map((mv) => annoDi(mv.data_operazione)).filter(Boolean))].sort(),
    [data],
  )

  // Default: al primo caricamento dei dati sono selezionati gli ULTIMI 2
  // anni disponibili; gli anni più vecchi restano raggiungibili dai chip
  // (desselezionare tutti i chip = nessun filtro, tutti gli anni).
  const anniDefaultRef = useRef(false)
  useEffect(() => {
    if (!anniDefaultRef.current && anni.length) {
      anniDefaultRef.current = true
      setSelAnni(anni.slice(-2))
    }
  }, [anni])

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
  // I filtri colonna agiscono solo sulla tabella, come in Overview.
  const impMovimento = (mv: Movimento): number =>
    Math.max(Math.abs(num(mv.uscita_eur)), Math.abs(num(mv.entrata_eur)))
  const movFiltrate = useMemo(
    () =>
      filteredMov.filter(
        (mv) =>
          (colDal === '' || (mv.data_operazione || '').slice(0, 10) >= colDal) &&
          (colAl === '' || (mv.data_operazione || '').slice(0, 10) <= colAl) &&
          (colDesc.trim() === '' || (mv.descrizione || '').toLowerCase().includes(colDesc.trim().toLowerCase())) &&
          (colMin === '' || impMovimento(mv) >= Number(colMin)) &&
          (colMax === '' || impMovimento(mv) <= Number(colMax)),
      ),
    [filteredMov, colDal, colAl, colDesc, colMin, colMax],
  )
  const sortedMov = useMemo(
    () =>
      [...movFiltrate].sort(
        (a, b) =>
          (b.data_operazione || '').localeCompare(a.data_operazione || '') ||
          (a.movimento_ordine ?? 0) - (b.movimento_ordine ?? 0),
      ),
    [movFiltrate],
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
        sliceValues: true,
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

  const tipoConto = data?.header?.[0]?.tipo_conto || null

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>🏦 Dashboard Estratti Conto</h1>
          <p className="subtitle">
            {loading
              ? 'Caricamento...'
              : `${tipoConto || 'Estratti conto'} · ${filteredHeader.length} estratti · ${filteredMov.length} movimenti`}
          </p>
        </div>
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
                <Bar data={trendData as unknown as ChartData<'bar'>} options={trendOptions as unknown as ChartOptions<'bar'>} />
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
            <div className="table-filters">
              <label className="table-filter">
                <span>Dal</span>
                <input type="date" value={colDal} onChange={(e) => { setColDal(e.target.value); setPage(1) }} />
              </label>
              <label className="table-filter">
                <span>Al</span>
                <input type="date" value={colAl} onChange={(e) => { setColAl(e.target.value); setPage(1) }} />
              </label>
              <label className="table-filter table-filter-wide">
                <span>Descrizione</span>
                <input
                  type="search"
                  value={colDesc}
                  onChange={(e) => { setColDesc(e.target.value); setPage(1) }}
                  placeholder="Cerca nel movimento"
                />
              </label>
              <label className="table-filter">
                <span>Importo min (€)</span>
                <input type="number" step="0.01" value={colMin} onChange={(e) => { setColMin(e.target.value); setPage(1) }} placeholder="0" />
              </label>
              <label className="table-filter">
                <span>Importo max (€)</span>
                <input type="number" step="0.01" value={colMax} onChange={(e) => { setColMax(e.target.value); setPage(1) }} placeholder="0" />
              </label>
              <button
                className="filter-reset"
                onClick={() => {
                  setColDal('')
                  setColAl('')
                  setColDesc('')
                  setColMin('')
                  setColMax('')
                  setPage(1)
                }}
                disabled={colDal === '' && colAl === '' && colDesc.trim() === '' && colMin.trim() === '' && colMax.trim() === ''}
              >
                ✕ Azzera filtri
              </button>
            </div>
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
                        <td className="wrap" title={desc}>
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
                <Select
                  value={pageSize}
                  options={[
                    ...[10, 25, 50, 100, 250].map((n) => ({ value: n, label: String(n) })),
                    { value: 999999, label: 'Tutti' },
                  ]}
                  onChange={(v) => {
                    setPageSize(Number(v))
                    setPage(1)
                  }}
                  ariaLabel="Numero di righe per pagina"
                />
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

// Riga di /api/scadenze: documento confermato con scadenza e stato
// pagamento 'da_pagare'. Solo lo stato pagamento decide se è pagata: una
// scadenza passata non pagata è SCADUTA e resta tra i documenti da pagare.
interface ScadenzaRow {
  bk: string | null
  fonte: string
  fornitore: string | null
  numero: string | null
  data_documento: string | null
  scadenza: string | null
  importo_eur: number | string | null
}

// Riga di /api/budget: budget mensile impostato dall'utente (per fonte:
// 'totale' = complessivo del mese, altrimenti la singola fonte).
interface BudgetRow {
  fonte?: string | null
  anno: number | string
  mese: number | string
  budget_eur: number | string
  modificato_da: string | null
  modificato_at: string | null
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
  polizze_assicurazioni: { label: 'Assicurazioni', icona: '🛡️', pagina: 'assicurazioni' },
  stipendio: { label: 'Stipendio', icona: '🧑‍💼', pagina: 'stipendio' },
  estratti_conto: { label: 'Estratti Conto', icona: '🏦', pagina: 'estratti_conto' },
}

// Popup "Da pagare / scadute" (clic sull'omonima card hero dell'Overview):
// elenco dei documenti con scadenza a venire e di quelli scaduti, nessuno
// segnato pagato (solo lo stato pagamento decide). Ogni riga è cliccabile e
// porta alla dashboard della fonte (drill-down, come gli alert); ogni riga
// può anche essere segnata pagata al volo (✓ Pagata: stato dichiarato, data
// di oggi assegnata dal backend).
function ScadenzePanel({
  future,
  scadute,
  onClose,
  onNavigate,
  onSegnaPagata,
}: {
  future: ScadenzaRow[]
  scadute: ScadenzaRow[]
  onClose: () => void
  onNavigate: (t: Tipo) => void
  onSegnaPagata: (p: ScadenzaRow) => Promise<boolean>
}) {
  // Busy per SINGOLA riga (Set): click rapidi su più scadenze procedono in
  // parallelo senza rubarsi lo spinner; guardia sincrona anti doppio click
  // (lo stato React arriva troppo tardi rispetto a click velocissimi).
  const [busy, setBusy] = useState<Set<string>>(new Set())
  const inVoloRef = useRef<Set<string>>(new Set())
  const [msg, setMsg] = useState<string | null>(null)

  const giorni = (iso: string | null): number | null =>
    iso ? Math.ceil((new Date(iso).getTime() - Date.now()) / 86400000) : null

  // Segna pagata una riga del popup: disabilita il bottone finché la chiamata
  // è in volo; in caso di errore mostra un messaggio dentro il popup.
  const segnaPagata = async (p: ScadenzaRow) => {
    const key = `${p.fonte}|${p.bk}`
    if (inVoloRef.current.has(key)) return
    inVoloRef.current.add(key)
    setMsg(null)
    setBusy((s) => new Set(s).add(key))
    try {
      const ok = await onSegnaPagata(p)
      if (!ok) setMsg('⚠️ salvataggio non riuscito: riprova')
    } finally {
      inVoloRef.current.delete(key)
      setBusy((s) => {
        const n = new Set(s)
        n.delete(key)
        return n
      })
    }
  }

  const elenco = (lista: ScadenzaRow[], fmtGiorni: (g: number) => string) => (
    <div className="table-wrapper">
    <table className="rev-table">
      <thead>
        <tr>
          <th>Fonte</th>
          <th>Fornitore</th>
          <th>Numero</th>
          <th>Scadenza</th>
          <th className="right">Importo</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        {lista.map((p, i) => {
          const fi = FONTE_INFO[p.fonte]
          const g = giorni(p.scadenza)
          const key = `${p.fonte}|${p.bk}`
          return (
            <tr
              key={`${p.fonte}-${p.bk ?? p.numero ?? ''}-${p.scadenza ?? ''}-${i}`}
              style={{ cursor: 'pointer' }}
              title="Clic per aprire la dashboard della fonte"
              onClick={() => onNavigate((fi?.pagina ?? p.fonte) as Tipo)}
            >
              <td>{fi ? `${fi.icona} ${fi.label}` : p.fonte}</td>
              <td>{p.fornitore ?? '—'}</td>
              <td>{p.numero ?? '—'}</td>
              <td>
                <span className="nw">
                  {p.scadenza ? p.scadenza.slice(0, 10) : '—'}
                  {g !== null ? ` · ${fmtGiorni(g)}` : ''}
                </span>
              </td>
              <td className="right">{eur(num(p.importo_eur))}</td>
              {p.bk ? (
                <td>
                  <button
                    className="etl-btn rev-btn"
                    disabled={busy.has(key)}
                    title="Segna come pagata (dichiarata, con la data di oggi)"
                    onClick={(e) => {
                      e.stopPropagation()
                      void segnaPagata(p)
                    }}
                  >
                    {busy.has(key) ? '⏳' : '✓ Pagata'}
                  </button>
                </td>
              ) : (
                <td></td>
              )}
            </tr>
          )
        })}
      </tbody>
    </table>
    </div>
  )

  return (
    <div className="etl-overlay" onClick={onClose}>
      <div className="etl-modal etl-modal-wide" onClick={(e) => e.stopPropagation()}>
        <div className="etl-head">
          <h2>📅 Da pagare / scadute</h2>
          <button className="etl-close" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="etl-section">
          <p className="etl-hint">
            Documenti con scadenza a venire e documenti scaduti, nessuno dei due
            segnato pagato. Clic su una riga per aprire la dashboard della fonte;
            "✓ Pagata" lo segna pagato (dichiarato, con la data di oggi).
          </p>
          {msg && <p className="etl-msg etl-err">{msg}</p>}
          {future.length === 0 && scadute.length === 0 && (
            <div className="etl-done">✅ Nessun documento da pagare o scaduto.</div>
          )}
          {future.length > 0 && (
            <>
              <h3>Da pagare ({future.length})</h3>
              {elenco(future, (g) => (g <= 7 ? `⏰ tra ${g} giorni` : `tra ${g} giorni`))}
            </>
          )}
          {scadute.length > 0 && (
            <>
              <h3>Scadute ({scadute.length})</h3>
              {elenco(scadute, (g) => `⚠️ scaduta da ${Math.abs(g)} giorni`)}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

// (scaricaBlob / esportaExcel / esportaPdfUi sono ora in lib/export.ts —
// html2canvas e jspdf restano import dinamici lì, fuori dal bundle iniziale.)

// Delta assoluto (€) e percentuale tra due periodi: abs null solo se il periodo
// di riferimento non esiste, pct null anche con base zero (niente divisione
// per zero, niente "0 €" al posto del dato mancante). Implementazione unica
// riusata da overview e dettaglio.
interface DeltaEuro {
  abs: number | null
  pct: number | null
}
const deltaEuro = (attuale: number, riferimento: number | null | undefined): DeltaEuro =>
  riferimento === null || riferimento === undefined
    ? { abs: null, pct: null }
    : {
        abs: attuale - riferimento,
        pct: riferimento === 0 ? null : ((attuale - riferimento) / Math.abs(riferimento)) * 100,
      }

// Come deltaEuro ma con il valore attuale anch'esso opzionale (es. prezzo
// medio quando il consumo manca): nessun confronto calcolabile → n.d.
const deltaEuroOpt = (attuale: number | null, riferimento: number | null): DeltaEuro =>
  attuale === null ? { abs: null, pct: null } : deltaEuro(attuale, riferimento)

// Delta renderizzato con freccia, segno, Δ€ e Δ%: il colore non è l'unica
// informazione (freccia ↑/↓ + segno + testo). goodUp inverte il giudizio
// (es. per le entrate un aumento è positivo).
function Delta({ d, goodUp = false }: { d: DeltaEuro; goodUp?: boolean }) {
  if (d.abs === null) return <span className="delta-nd">n.d.</span>
  const up = d.abs > 0
  const cls = d.abs === 0 ? 'delta-flat' : up === goodUp ? 'delta-good' : 'delta-bad'
  const freccia = d.abs === 0 ? '→' : up ? '↑' : '↓'
  const segno = d.abs > 0 ? '+' : ''
  const pct = d.pct === null ? '' : ` (${d.pct > 0 ? '+' : ''}${d.pct.toFixed(1)}%)`
  return (
    <span className={cls}>
      {freccia} {segno}
      {eur(d.abs)}
      {pct}
    </span>
  )
}

// Giorni fatturati dal periodo (null se le date mancano o non sono leggibili).
const giorniFatturati = (b: { periodo_inizio?: string | null; periodo_fine?: string | null }): number | null => {
  if (!b.periodo_inizio || !b.periodo_fine) return null
  const ms = new Date(b.periodo_fine).getTime() - new Date(b.periodo_inizio).getTime()
  if (Number.isNaN(ms)) return null
  return Math.round(ms / 86400000) + 1
}

// Variazioni di una bolletta rispetto alla precedente della stessa fornitura
// e allo stesso periodo dell'anno prima (Δ€ e Δ%, mai stime): se i periodi a
// confronto hanno durate molto diverse il confronto è segnalato indicativo.
const variazioniBolletta = (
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

type TipoFilter = 'tutti' | 'entrata' | 'uscita'
// Ordinamento per colonna della tabella dettaglio Overview
type SortKey = 'data_movimento' | 'categoria' | 'descrizione' | 'importo_eur'
type SortDir = 'asc' | 'desc'

// Confronto multi-periodo custom (backend routers/confronto.py): totali per
// periodo e breakdown per fonte o categoria, già aggregati dal server.
interface ConfrontoVoce {
  fonte?: string | null
  categoria?: string | null
  entrate: number
  uscite: number
  n: number
}
interface ConfrontoPeriodoPayload {
  id: number
  label: string
  da: string
  a: string
  entrate: number
  uscite: number
  risparmio: number
  n: number
  voci: ConfrontoVoce[]
}
interface ConfrontoResponse {
  periodi: ConfrontoPeriodoPayload[]
  raggruppa?: string
  generated_at?: string
}
// Default del confronto custom: due range di 3 mesi — gli ultimi 3 mesi
// completi e gli stessi 3 mesi dell'anno prima (es. set 2026 – nov 2026 vs
// set 2025 – nov 2025). Formato backend: range YYYY-MM..YYYY-MM, virgole.
const defaultPeriodiConfronto = (): string => {
  const p = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  // ultimo mese completato: primo giorno del mese corrente meno 1 mese
  const ultimo = new Date()
  ultimo.setDate(1)
  ultimo.setMonth(ultimo.getMonth() - 1)
  const sposta = (mesi: number) => {
    const x = new Date(ultimo)
    x.setMonth(x.getMonth() + mesi)
    return p(x)
  }
  return `${sposta(-2)}..${sposta(0)},${sposta(-14)}..${sposta(-12)}`
}

// Righe del selettore del confronto custom: 'da' obbligatorio, 'a' opzionale
// (se manca o coincide è un mese singolo). La serializzazione produce il
// formato del backend (routers/confronto.py): 'YYYY-MM' o 'YYYY-MM..YYYY-MM',
// più periodi separati da virgola; un range inserito al contrario viene
// normalizzato in ordine crescente.
interface PeriodoConfrontoInput {
  da: string
  a: string
}
const serializePeriodiConfronto = (righe: PeriodoConfrontoInput[]): string =>
  righe
    .filter((r) => r.da)
    .map((r) => {
      if (!r.a || r.a === r.da) return r.da
      const [x, y] = [r.da, r.a].sort()
      return `${x}..${y}`
    })
    .join(',')
// Budget consuntivo per fonte (backend routers/budget.py): budget impostato
// vs speso reale, finestra del mese o dell'anno per le fonti annuali.
interface BudgetConsumoTotale {
  budget_eur: number | null
  speso_eur: number | null
  residuo_eur: number | null
  utilizzo_pct: number | null
  stato: string
}
interface BudgetConsumoRiga {
  fonte: string
  tipo: string
  budget_eur: number | null
  speso_eur: number | null
  residuo_eur: number | null
  utilizzo_pct: number | null
  stato: string
}
interface BudgetConsumoResponse {
  anno: number
  mese: number
  totale: BudgetConsumoTotale
  righe: BudgetConsumoRiga[]
}
// Obiettivi di risparmio (backend routers/obiettivi.py): il progresso è il
// netto cumulato (entrate − uscite) dalla data_inizio, calcolato dal server.
interface Obiettivo {
  id: string
  nome: string
  importo_target_eur: number
  data_inizio: string
  data_target: string
  note?: string | null
  risparmiato_eur: number
  n_movimenti: number
  pct: number | null
  stato: string
}
interface ObiettiviResponse {
  righe: Obiettivo[]
  n: number
  aggiornato_a: string
}
// Etichette leggibili degli stati che i router inviano.
const STATO_LABEL: Record<string, string> = {
  senza_budget: 'senza budget',
  sotto: 'sotto budget',
  vicino: 'vicino al limite',
  superato: 'superato',
  raggiunto: 'raggiunto',
  scaduto: 'scaduto',
  in_corso: 'in corso',
}

function OverviewDashboard({
  onNavigate,
  daRevisionare,
  onOpenRevisione,
}: {
  onNavigate: (t: Tipo) => void
  daRevisionare: number | null
  onOpenRevisione: () => void
}) {
  const [data, setData] = useState<OverviewResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selAnni, setSelAnni] = useState<string[]>([])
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
  // Mese di riferimento del confronto periodi: il mese corrente è solo il
  // default e l'utente può selezionare qualunque mese con dati.
  const [meseConfronto, setMeseConfronto] = useState('')
  // Popup dell'elenco "Da pagare / scadute" (clic sulla card omonima in hero).
  const [scadenzeOpen, setScadenzeOpen] = useState(false)
  // Scadenze dei documenti (prossima scadenza, da pagare/scadute): caricate
  // insieme all'overview; le scadute restano visibili.
  const [scadenzeRows, setScadenzeRows] = useState<ScadenzaRow[] | null>(null)
  // Confronto multi-periodo custom: righe di periodi (fino a 4, come il
  // backend), raggruppamento e stato. Il default è lo stesso della prima
  // chiamata: due range di 3 mesi (ultimi 3 mesi completi e stessi 3 mesi
  // dell'anno prima).
  const [confrontoPeriodi, setConfrontoPeriodi] = useState<PeriodoConfrontoInput[]>(() =>
    defaultPeriodiConfronto().split(',').map((per) => {
      const [da, a] = per.split('..')
      return { da: da ?? '', a: a ?? '' }
    })
  )
  const [confrontoRaggruppa, setConfrontoRaggruppa] = useState<'fonte' | 'categoria'>('fonte')
  const [confrontoDati, setConfrontoDati] = useState<ConfrontoResponse | null>(null)
  const [confrontoLoading, setConfrontoLoading] = useState(false)
  const [confrontoErrore, setConfrontoErrore] = useState<string | null>(null)
  // Blocco "Confronto periodi custom": chiuso di default, si apre col toggle
  // nella card; i 2 periodi preimpostati restano in memoria anche chiuso.
  const [confrontoCustomOpen, setConfrontoCustomOpen] = useState(false)
  // Budget consuntivo: mese di riferimento (default mese corrente).
  const [budgetAnno, setBudgetAnno] = useState(() => new Date().getFullYear())
  const [budgetMese, setBudgetMese] = useState(() => new Date().getMonth() + 1)
  const [budgetConsumo, setBudgetConsumo] = useState<BudgetConsumoResponse | null>(null)
  const [budgetLoading, setBudgetLoading] = useState(false)
  const [budgetErrore, setBudgetErrore] = useState<string | null>(null)
  // Obiettivi di risparmio: elenco + form di creazione.
  const [obiettiviDati, setObiettiviDati] = useState<ObiettiviResponse | null>(null)
  const [obiettiviLoading, setObiettiviLoading] = useState(false)
  const [obiettiviErrore, setObiettiviErrore] = useState<string | null>(null)
  const [obiettivoNome, setObiettivoNome] = useState('')
  const [obiettivoImporto, setObiettivoImporto] = useState('')
  const [obiettivoData, setObiettivoData] = useState('')
  const [obiettiviBusy, setObiettiviBusy] = useState(false)
  // Notifica toast delle azioni sugli obiettivi (creazione/eliminazione):
  // non è più testo inline nella card, fluttua in basso a destra e scompare
  // da sola dopo 4 secondi; la variante errore è rossa.
  const [obiettiviMsg, setObiettiviMsg] = useState<string | null>(null)
  const [obiettiviMsgTipo, setObiettiviMsgTipo] = useState<'ok' | 'err'>('ok')
  const obiettiviMsgTimer = useRef<number | null>(null)
  const notificaObiettivi = (msg: string, tipo: 'ok' | 'err' = 'ok') => {
    setObiettiviMsg(msg)
    setObiettiviMsgTipo(tipo)
    if (obiettiviMsgTimer.current) window.clearTimeout(obiettiviMsgTimer.current)
    obiettiviMsgTimer.current = window.setTimeout(() => setObiettiviMsg(null), 4000)
  }
  useEffect(() => {
    // alla chiusura della vista non deve restare un timer appeso
    return () => {
      if (obiettiviMsgTimer.current) window.clearTimeout(obiettiviMsgTimer.current)
    }
  }, [])

  const load = (refresh = false) => {
    void loadCachedJson<OverviewResponse>(
      `/api/overview${refresh ? '?refresh=true' : ''}`,
      '/api/overview',
      setData,
      setLoading,
      setError,
      refresh,
    )
  }

  useEffect(() => {
    load(bustCache())
    // Scadenze: KPI indipendente, un errore non blocca l'overview.
    void ensureClientCache<{ righe?: ScadenzaRow[] }>('/api/scadenze')
      .then((j) => setScadenzeRows(j.righe ?? []))
      .catch(() => setScadenzeRows(null))
  }, [])

  // Confronto multi-periodo custom: l'aggregazione è del server (un solo
  // statement SQL sulla view overview); la cache client è per URL completa
  // (periodi e raggruppa inclusi), TTL 5 minuti come le altre dashboard.
  const caricaConfronto = (per: string, raggruppa: 'fonte' | 'categoria') => {
    const p = per.trim()
    if (!p) return
    setConfrontoLoading(true)
    setConfrontoErrore(null)
    void ensureClientCache<ConfrontoResponse>(
      `/api/confronto?periodi=${encodeURIComponent(p)}&raggruppa=${raggruppa}`,
    )
      .then((j) => setConfrontoDati(j))
      .catch((e) => {
        setConfrontoDati(null)
        setConfrontoErrore(e instanceof Error ? e.message : 'errore caricamento confronto')
      })
      .finally(() => setConfrontoLoading(false))
  }
  useEffect(() => {
    caricaConfronto(defaultPeriodiConfronto(), 'fonte')
  }, [])

  // Righe del selettore dei periodi custom: modifica di un campo, aggiunta
  // (massimo 4, come il backend) e rimozione (minimo 1). La serializzazione
  // avviene al click su Confronta o sui chip di raggruppamento.
  const setPeriodoConfronto = (i: number, campo: 'da' | 'a', v: string) =>
    setConfrontoPeriodi((righe) => righe.map((r, j) => (j === i ? { ...r, [campo]: v } : r)))
  const aggiungiPeriodoConfronto = () =>
    setConfrontoPeriodi((righe) => (righe.length < 4 ? [...righe, { da: '', a: '' }] : righe))
  const rimuoviPeriodoConfronto = (i: number) =>
    setConfrontoPeriodi((righe) => (righe.length > 1 ? righe.filter((_, j) => j !== i) : righe))

  // Budget consuntivo per fonte del mese scelto.
  const caricaBudgetConsumo = (anno: number, mese: number) => {
    setBudgetLoading(true)
    setBudgetErrore(null)
    void ensureClientCache<BudgetConsumoResponse>(`/api/budget/consumo?anno=${anno}&mese=${mese}`)
      .then((j) => setBudgetConsumo(j))
      .catch((e) => {
        setBudgetConsumo(null)
        setBudgetErrore(e instanceof Error ? e.message : 'errore caricamento consuntivo')
      })
      .finally(() => setBudgetLoading(false))
  }

  // Obiettivi di risparmio (elenco con progresso aggiornato a oggi).
  const caricaObiettivi = () => {
    setObiettiviLoading(true)
    setObiettiviErrore(null)
    void ensureClientCache<ObiettiviResponse>('/api/obiettivi')
      .then((j) => setObiettiviDati(j))
      .catch((e) => {
        setObiettiviDati(null)
        setObiettiviErrore(e instanceof Error ? e.message : 'errore caricamento obiettivi')
      })
      .finally(() => setObiettiviLoading(false))
  }
  useEffect(() => {
    caricaBudgetConsumo(budgetAnno, budgetMese)
    caricaObiettivi()
  }, [])

  // Mutazioni obiettivi: la cache client della lista si rimuove e si ricarica
  // (la cache di 5 minuti non deve mostrare l'elenco pre-mutazione).
  const creaObiettivo = async () => {
    const nome = obiettivoNome.trim()
    const target = num(obiettivoImporto)
    if (!nome || !obiettivoData || target <= 0) {
      notificaObiettivi('nome, importo e data target sono obbligatori', 'err')
      return
    }
    setObiettiviBusy(true)
    setObiettiviMsg(null)
    try {
      await apiFetch('/api/obiettivi', {
        method: 'POST',
        body: { nome, importo_target_eur: target, data_target: obiettivoData },
      })
      deleteClientCache('/api/obiettivi')
      setObiettivoNome('')
      setObiettivoImporto('')
      setObiettivoData('')
      notificaObiettivi('obiettivo creato')
      caricaObiettivi()
    } catch (e) {
      notificaObiettivi(
        e instanceof Error ? e.message : 'errore creazione obiettivo',
        'err'
      )
    } finally {
      setObiettiviBusy(false)
    }
  }
  const eliminaObiettivo = async (id: string) => {
    setObiettiviBusy(true)
    setObiettiviMsg(null)
    try {
      await apiFetch(`/api/obiettivi?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
      deleteClientCache('/api/obiettivi')
      caricaObiettivi()
    } catch (e) {
      notificaObiettivi(
        e instanceof Error ? e.message : 'errore eliminazione obiettivo',
        'err'
      )
    } finally {
      setObiettiviBusy(false)
    }
  }

  // Budget consuntivo: riepilogo complessivo a mini-card (budget, speso,
  // residuo, utilizzo con barra colorata per stato), poi la tabella per fonte
  // con barra di utilizzo e stato in pill.
  const renderBudgetConsumo = () => {
    const bdati = budgetConsumo
    if (!bdati) return null
    const tot = bdati.totale
    const pillCls = (stato: string) =>
      stato === 'superato' ? 'bad' : stato === 'vicino' ? 'warn' : stato === 'sotto' ? 'ok' : 'mute'
    const barCls = (stato: string) =>
      stato === 'superato' ? 'barra-budget-over' : stato === 'vicino' ? 'barra-budget-warn' : ''
    const pctBar = (pct: number | null) => `${Math.min(100, Math.max(0, pct ?? 0))}%`
    return (
      <>
        <div className="budget-totale">
          <div className="budget-totale-item">
            <span>
              Budget — {MESI[bdati.mese - 1]} {bdati.anno}
            </span>
            <b>{tot.budget_eur !== null ? eur(tot.budget_eur) : 'n.d.'}</b>
          </div>
          <div className="budget-totale-item">
            <span>Speso</span>
            <b>{eur(tot.speso_eur ?? 0)}</b>
          </div>
          <div className="budget-totale-item">
            <span>Residuo</span>
            <b>{tot.residuo_eur !== null ? eur(tot.residuo_eur) : '—'}</b>
          </div>
          <div className="budget-totale-item">
            <span>Utilizzo</span>
            <b>{tot.utilizzo_pct !== null ? `${decFmt(tot.utilizzo_pct, 1)}%` : 'n.d.'}</b>
            {tot.utilizzo_pct !== null && (
              <div className={`barra-budget ${barCls(tot.stato)}`}>
                <div style={{ width: pctBar(tot.utilizzo_pct) }} />
              </div>
            )}
            <span className="hint">{STATO_LABEL[tot.stato] ?? tot.stato}</span>
          </div>
        </div>
        <div className="table-wrapper">
          <table className="bollette-table">
            <thead>
              <tr>
                <th>Fonte</th>
                <th>Finestra</th>
                <th className="right">Budget</th>
                <th className="right">Speso</th>
                <th className="right">Residuo</th>
                <th>Utilizzo</th>
                <th>Stato</th>
              </tr>
            </thead>
            <tbody>
              {bdati.righe.map((r) => (
                <tr key={r.fonte}>
                  <td className="wrap">{r.fonte}</td>
                  <td>{r.tipo === 'annuale' ? 'anno' : 'mese'}</td>
                  <td className="right">{r.budget_eur !== null ? eur(r.budget_eur) : 'n.d.'}</td>
                  <td className="right">{r.speso_eur !== null ? eur(r.speso_eur) : 'n.d.'}</td>
                  <td className="right">{r.residuo_eur !== null ? eur(r.residuo_eur) : '—'}</td>
                  <td>
                    <span className="hint nw">
                      {r.utilizzo_pct !== null ? `${decFmt(r.utilizzo_pct, 1)}%` : '—'}
                    </span>
                    {r.utilizzo_pct !== null && (
                      <div className={`barra-budget ${barCls(r.stato)}`}>
                        <div style={{ width: pctBar(r.utilizzo_pct) }} />
                      </div>
                    )}
                  </td>
                  <td>
                    <span className={`admin-pill ${pillCls(r.stato)}`}>{STATO_LABEL[r.stato] ?? r.stato}</span>
                  </td>
                </tr>
              ))}
              {!bdati.righe.length && (
                <tr>
                  <td colSpan={7}>nessun budget né spesa nel mese</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </>
    )
  }

  // Obiettivi di risparmio: barra di progresso con percentuale (colore per
  // stato), stato in pill e azione di eliminazione per riga.
  const renderObiettivi = () => {
    const odati = obiettiviDati
    if (!odati || !odati.righe.length) return null
    const pill = (stato: string) =>
      stato === 'raggiunto' ? 'ok' : stato === 'scaduto' ? 'bad' : 'brand'
    const coloreBarra = (stato: string) =>
      stato === 'raggiunto' ? '#10b981' : stato === 'scaduto' ? '#ef4444' : '#6366f1'
    return (
      <div className="table-wrapper">
        <table className="bollette-table">
          <thead>
            <tr>
              <th>Obiettivo</th>
              <th className="right">Target</th>
              <th className="right">Risparmiato</th>
              <th>Progresso</th>
              <th>Entro</th>
              <th>Stato</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {odati.righe.map((o) => (
              <tr key={o.id}>
                <td className="wrap">{o.nome}</td>
                <td className="right">{eur(o.importo_target_eur)}</td>
                <td className="right">{eur(o.risparmiato_eur)}</td>
                <td className="obiettivo-progresso">
                  <span className="hint nw">{o.pct !== null ? `${decFmt(o.pct, 1)}%` : 'n.d.'}</span>
                  <div className="barra-obiettivo">
                    <div
                      style={{
                        width: `${Math.min(100, Math.max(0, o.pct ?? 0))}%`,
                        background: coloreBarra(o.stato),
                      }}
                    />
                  </div>
                </td>
                <td className="nw">{dateFmt(o.data_target)}</td>
                <td>
                  <span className={`admin-pill ${pill(o.stato)}`}>{STATO_LABEL[o.stato] ?? o.stato}</span>
                </td>
                <td>
                  <button
                    type="button"
                    className="filter-reset confronto-periodo-del"
                    disabled={obiettiviBusy}
                    onClick={() => void eliminaObiettivo(o.id)}
                    aria-label={`Elimina obiettivo ${o.nome}`}
                    title="Elimina obiettivo"
                  >
                    ✕
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  // Tabelle del confronto (totali per periodo + breakdown voci): funzione di
  // render locale per il narrowing TS su confrontoDati senza closure annidate.
  // Periodo senza dati (n = 0) → 'n.d.', come il MoM/YoY: nessun 0 € inventato.
  const renderConfronto = () => {
    const cdati = confrontoDati
    if (!cdati || !cdati.periodi.length) return null
    const per = cdati.periodi
    const prim = per[0]
    const ult = per[per.length - 1]
    const chiave: 'fonte' | 'categoria' = cdati.raggruppa === 'categoria' ? 'categoria' : 'fonte'
    const val = (p: ConfrontoPeriodoPayload, campo: 'entrate' | 'uscite' | 'risparmio') =>
      p.n > 0 ? p[campo] : null
    const voceUscite = (p: ConfrontoPeriodoPayload, k: string): number | null =>
      p.voci.find((v) => String(v[chiave] ?? '') === k)?.uscite ?? null
    const chiavi: string[] = []
    for (const p of per)
      for (const v of p.voci) {
        const k = String(v[chiave] ?? '')
        if (k && !chiavi.includes(k)) chiavi.push(k)
      }
    chiavi.sort()
    return (
      <>
        <div className="table-wrapper">
          <table className="bollette-table">
            <thead>
              <tr>
                <th></th>
                {per.map((p) => (
                  <th key={p.id}>{p.label}</th>
                ))}
                {per.length > 1 && <th className="right">Δ ultimo vs primo</th>}
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['Entrate', 'entrate', true],
                  ['Uscite', 'uscite', false],
                  ['Risparmio', 'risparmio', true],
                ] as [string, 'entrate' | 'uscite' | 'risparmio', boolean][]
              ).map(([label, campo, goodUp]) => (
                <tr key={campo}>
                  <td>{label}</td>
                  {per.map((p) => (
                    <td key={p.id}>{val(p, campo) === null ? 'n.d.' : eur(p[campo])}</td>
                  ))}
                  {per.length > 1 && (
                    <td className="right">
                      <Delta d={deltaEuroOpt(val(ult, campo), val(prim, campo))} goodUp={goodUp} />
                    </td>
                  )}
                </tr>
              ))}
              <tr>
                <td>Documenti</td>
                {per.map((p) => (
                  <td key={p.id}>{p.n > 0 ? p.n : 'n.d.'}</td>
                ))}
                {per.length > 1 && <td></td>}
              </tr>
            </tbody>
          </table>
        </div>
        <h4 style={{ margin: '1rem 0 0.25rem' }}>
          Uscite per {chiave} <span className="hint">Δ = ultimo periodo vs primo</span>
        </h4>
        <div className="table-wrapper">
          <table className="bollette-table">
            <thead>
              <tr>
                <th>{chiave === 'categoria' ? 'Categoria' : 'Fonte'}</th>
                {per.map((p) => (
                  <th key={p.id} className="right">
                    {p.label}
                  </th>
                ))}
                {per.length > 1 && <th className="right">Δ uscite</th>}
              </tr>
            </thead>
            <tbody>
              {chiavi.map((k) => (
                <tr key={k}>
                  <td>{k}</td>
                  {per.map((p) => {
                    const u = voceUscite(p, k)
                    return <td key={p.id}>{u === null ? 'n.d.' : eur(u)}</td>
                  })}
                  {per.length > 1 && (
                    <td className="right">
                      <Delta d={deltaEuroOpt(voceUscite(ult, k), voceUscite(prim, k))} />
                    </td>
                  )}
                </tr>
              ))}
              {!chiavi.length && (
                <tr>
                  <td colSpan={per.length + 2}>nessun dato nei periodi richiesti</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </>
    )
  }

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

  // Default: al primo caricamento dei dati sono selezionati gli ULTIMI 2
  // anni disponibili; gli anni più vecchi restano raggiungibili dai chip
  // (desselezionare tutti i chip = nessun filtro, tutti gli anni).
  const anniDefaultRef = useRef(false)
  useEffect(() => {
    if (!anniDefaultRef.current && anni.length) {
      anniDefaultRef.current = true
      setSelAnni(anni.slice(-2))
    }
  }, [anni])

  const categorieTutte = useMemo(
    () =>
      [...new Set((data?.righe ?? []).filter((r) => r.livello === 'documento').map((r) => r.categoria))].sort(
        (a, b) => a.localeCompare(b),
      ),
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

  // Valori ammissibili nel dropdown di categoria della tabella di dettaglio.
  const categorieFiltro = useMemo(
    () =>
      [
        ...new Set(
          (data?.righe ?? []).filter((r) => r.livello === 'documento').map((r) => badgeCat(r)).filter(Boolean),
        ),
      ].sort((a, b) => a.localeCompare(b, 'it')),
    [data],
  )

  const iso = (d: Date) => d.toISOString().slice(0, 10)
  const setPeriodoColonna = (da: Date, al: Date) => {
    setColDal(iso(da))
    setColAl(iso(al))
    setPage(1)
  }
  const setImportiColonna = (min: string, max: string) => {
    setColMin(min)
    setColMax(max)
    setPage(1)
  }

  const filtered = useMemo(
    () =>
      (data?.righe ?? []).filter(
        (r) =>
          (selAnni.length === 0 || selAnni.includes(String(r.anno ?? ''))) &&
          r.livello === 'documento' &&
          (selTipo === 'tutti' || r.tipo === selTipo) &&
          (selCat.length === 0 || selCat.includes(r.categoria)),
      ),
    [data, selAnni, selTipo, selCat],
  )

  // Confronto periodi (MoM/YoY): il MESE PRECEDENTE a quello corrente è il
  // default e l'utente può cambiarlo. Calcolato sulle righe già filtrate,
  // e usa esclusivamente i documenti confermati, senza sovrapposizioni
  // con i movimenti bancari.
  const mom = useMemo(() => {
    const base = filtered
    const perMese = new Map<string, { anno: number; mese: number; entrate: number; uscite: number; esiste: boolean }>()
    for (const r of base) {
      const anno = Number(r.anno)
      const mese = Number(r.mese)
      if (!anno || !mese) continue
      const chiave = `${anno}-${String(mese).padStart(2, '0')}`
      const voce = perMese.get(chiave) ?? { anno, mese, entrate: 0, uscite: 0, esiste: true }
      const imp = Math.abs(num(r.importo_eur))
      if (r.tipo === 'entrata') voce.entrate += imp
      else if (r.tipo === 'uscita') voce.uscite += imp
      perMese.set(chiave, voce)
    }
    const ora = new Date()
    const chiaveCorrente = `${ora.getFullYear()}-${String(ora.getMonth() + 1).padStart(2, '0')}`
    const [annoCorrente, meseCorrente] = chiaveCorrente.split('-').map(Number)
    const chiaveDefault =
      meseCorrente === 1
        ? `${annoCorrente - 1}-12`
        : `${annoCorrente}-${String(meseCorrente - 1).padStart(2, '0')}`
    const defaultKey = chiaveDefault
    // Il mese default DEVE restare selezionabile anche se non ha dati: in quel
    // caso i valori del mese e i delta mostrano n.d. invece di inventare 0 €.
    if (!perMese.has(defaultKey)) {
      const [annoDefault, meseDefault] = defaultKey.split('-').map(Number)
      perMese.set(defaultKey, { anno: annoDefault, mese: meseDefault, entrate: 0, uscite: 0, esiste: false })
    }
    const lastKey = meseConfronto && perMese.has(meseConfronto) ? meseConfronto : defaultKey
    const last = perMese.get(lastKey)!
    const chiavi = [...perMese.keys()].sort()
    const [annoUltimo, meseUltimo] = lastKey.split('-').map(Number)
    const chiavePrec =
      meseUltimo === 1
        ? `${annoUltimo - 1}-12`
        : `${annoUltimo}-${String(meseUltimo - 1).padStart(2, '0')}`
    const chiaveYoY = `${annoUltimo - 1}-${String(meseUltimo).padStart(2, '0')}`
    const prev = perMese.get(chiavePrec) ?? null
    const yoy = perMese.get(chiaveYoY) ?? null
    const netto = (v: { entrate: number; uscite: number }) => v.entrate - v.uscite
    return {
      last,
      lastKey,
      isCorrente: lastKey === chiaveCorrente,
      defaultKey,
      mesi: chiavi,
      prev,
      yoy,
      dPrev: {
        entrate: deltaEuroOpt(last.esiste ? last.entrate : null, prev?.entrate ?? null),
        uscite: deltaEuroOpt(last.esiste ? last.uscite : null, prev?.uscite ?? null),
        netto: deltaEuroOpt(last.esiste ? netto(last) : null, prev ? netto(prev) : null),
      },
      dYoy: {
        entrate: deltaEuroOpt(last.esiste ? last.entrate : null, yoy?.entrate ?? null),
        uscite: deltaEuroOpt(last.esiste ? last.uscite : null, yoy?.uscite ?? null),
        netto: deltaEuroOpt(last.esiste ? netto(last) : null, yoy ? netto(yoy) : null),
      },
    }
  }, [filtered, meseConfronto])

  // Mantiene la scelta utente se il mese resta disponibile; altrimenti usa il
  // default (mese precedente a quello corrente).
  useEffect(() => {
    if (mom && (!meseConfronto || !mom.mesi.includes(meseConfronto))) setMeseConfronto(mom.defaultKey)
  }, [mom, meseConfronto])

  // --- KPI hero: prossima scadenza, da pagare, top aumenti, alert, ---
  // --- qualità dato (fonti: /api/scadenze, revisione) ---

  // Scadenze da /api/scadenze: l'endpoint esclude solo i documenti segnati
  // pagati — una scadenza passata non pagata è SCADUTA e resta tra i da
  // pagare. Qui si dividono in future e scadute; la "prossima" è la futura
  // più vicina, oppure (se non ce ne sono) la scaduta più recente.
  const scadenze = useMemo(() => {
    if (!scadenzeRows) return null
    const oggiISO = new Date().toISOString().slice(0, 10)
    const ordinati = [...scadenzeRows].sort((a, b) => (a.scadenza || '').localeCompare(b.scadenza || ''))
    const future = ordinati.filter((p) => (p.scadenza || '') >= oggiISO)
    // scadute dalla più recente alla più vecchia (per alert e "prossima")
    const scadute = [...ordinati].reverse().filter((p) => (p.scadenza || '') < oggiISO)
    const prossima = future[0] ?? scadute[0] ?? null
    const giorni = (iso: string | null): number | null =>
      iso ? Math.ceil((new Date(iso).getTime() - Date.now()) / 86400000) : null
    const tot = (rs: ScadenzaRow[]) => rs.reduce((s, p) => s + num(p.importo_eur), 0)
    return {
      prossima,
      giorniProssima: giorni(prossima?.scadenza ?? null),
      future,
      scadute,
      inScadenza: future.filter((p) => {
        const g = giorni(p.scadenza)
        return g !== null && g >= 0 && g <= 7
      }),
      totDaPagare: tot(future),
      totScadute: tot(scadute),
    }
  }, [scadenzeRows])

  // Segna pagato un documento dal popup scadenze: come impostaStato nelle
  // dashboard fonte (POST /api/pagamenti, stato dichiarato, data assegnata
  // dal backend); poi invalida le cache colpite e toglie la riga dal popup
  // (il memo scadenze si ricalcola sulle scadenzeRows aggiornate).
  const segnaPagataScadenza = async (p: ScadenzaRow): Promise<boolean> => {
    try {
      const r = await fetch('/api/pagamenti', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bk: p.bk, fonte: p.fonte, stato: 'pagato_dichiarato' }),
      })
      if (!r.ok) return false
      const fonteTipo = (FONTE_INFO[p.fonte]?.pagina ?? p.fonte) as Tipo
      deleteClientCache(`/api/bollette?tipo=${fonteTipo}`)
      deleteClientCache('/api/scadenze')
      setScadenzeRows((rs) => (rs ?? []).filter((x) => !(x.fonte === p.fonte && x.bk === p.bk)))
      return true
    } catch {
      return false
    }
  }

  // Top 3 aumenti: categorie con la maggiore crescita della spesa (€) tra il
  // mese di riferimento e il mese precedente (livello documento, uscite).
  const topAumenti = useMemo(() => {
    if (!mom || !mom.last.esiste) return []
    const prevKey = mom.prev
      ? `${mom.prev.anno}-${String(mom.prev.mese).padStart(2, '0')}`
      : null
    const perCatMese = new Map<string, Map<string, number>>()
    for (const r of filtered) {
      if (r.livello !== 'documento' || r.tipo !== 'uscita') continue
      const chiave = `${r.anno}-${String(Number(r.mese)).padStart(2, '0')}`
      if (chiave !== mom.lastKey && chiave !== prevKey) continue
      const per = perCatMese.get(r.categoria) ?? new Map<string, number>()
      per.set(chiave, (per.get(chiave) || 0) + num(r.importo_eur))
      perCatMese.set(r.categoria, per)
    }
    return [...perCatMese.entries()]
      .map(([cat, per]) => {
        const attuale = per.get(mom.lastKey) ?? 0
        const precedente = prevKey ? per.get(prevKey) ?? 0 : null
        return { cat, attuale, precedente, d: deltaEuro(attuale, precedente) }
      })
      .filter((x) => x.d.abs !== null && x.d.abs! > 0)
      .sort((a, b) => (b.d.abs ?? 0) - (a.d.abs ?? 0))
      .slice(0, 3)
  }, [filtered, mom])

  // Possibili bollette duplicate: stesso fornitore e importo nello stesso mese
  // (documenti, fonti pagabili). Click → dashboard della fonte.
  const doppioni = useMemo(() => {
    if (!scadenzeRows) return []
    const visti = new Map<string, ScadenzaRow>()
    const out: { a: ScadenzaRow; b: ScadenzaRow }[] = []
    for (const p of scadenzeRows) {
      if (p.fonte === 'estratti_conto' || p.fonte === 'stipendio') continue
      if (num(p.importo_eur) <= 0) continue
      const k = `${p.fonte}|${p.fornitore}|${num(p.importo_eur).toFixed(2)}|${(p.data_documento || '').slice(0, 7)}`
      const primo = visti.get(k)
      if (primo) out.push({ a: primo, b: p })
      else visti.set(k, p)
    }
    return out
  }, [scadenzeRows])

  // Alert aperti (KPI 7): priorità alta/media/bassa, clic → dettaglio della
  // bolletta o dell'utenza coinvolta (drill-down alla fonte o alla coda di
  // revisione). Tipologie: scadute, scadenze ravvicinate, possibili doppioni,
  // aumenti anomali, PDF da revisionare.
  const alertList = useMemo(() => {
    const out: { prio: 'alta' | 'media' | 'bassa'; testo: string; title: string; onClick: () => void }[] = []
    if (scadenze) {
      for (const p of scadenze.scadute.slice(0, 3))
        out.push({
          prio: 'alta',
          testo: `Scaduta: ${p.fornitore || p.fonte} · ${eur(num(p.importo_eur))} · ${p.scadenza}`,
          title: 'Documento da pagare con scadenza passata: clic per aprire la fonte',
          onClick: () => onNavigate(p.fonte as Tipo),
        })
      for (const p of scadenze.inScadenza.slice(0, 3))
        out.push({
          prio: 'media',
          testo: `Scadenza ravvicinata: ${p.fornitore || p.fonte} · ${eur(num(p.importo_eur))} · ${p.scadenza}`,
          title: 'Scadenza entro 7 giorni: clic per aprire la fonte',
          onClick: () => onNavigate(p.fonte as Tipo),
        })
    }
    for (const d of doppioni)
      out.push({
        prio: 'alta',
        testo: `Possibile doppione: ${d.a.fornitore || d.a.fonte} · ${eur(num(d.a.importo_eur))} · ${String(d.a.data_documento || '').slice(0, 10)}`,
        title: 'Stesso fornitore, importo e mese: verificare i PDF',
        onClick: () => onNavigate(d.a.fonte as Tipo),
      })
    for (const t of topAumenti.filter((x) => x.d.pct !== null && x.d.pct! > 50).slice(0, 2))
      out.push({
        prio: 'media',
        testo: `Aumento anomalo: ${t.cat} +${t.d.pct!.toFixed(0)}%`,
        title: 'Categoria con crescita oltre il 50% rispetto al mese precedente: clic per filtrarla',
        onClick: () => {
          setSelCat([t.cat])
          setPage(1)
        },
      })
    if ((daRevisionare ?? 0) > 0)
      out.push({
        prio: 'bassa',
        testo: `${daRevisionare} PDF estratti in attesa di conferma`,
        title: 'Documenti non ancora confermati: non compaiono nelle dashboard',
        onClick: onOpenRevisione,
      })
    return out
  }, [scadenze, doppioni, topAumenti, daRevisionare, onNavigate, onOpenRevisione])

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

  // KPI dei totali: calcolati sempre sulle righe coerenti con l'anno corrente
  // (filtro esplicito e normalizzato) oltre a tipo e categoria già applicati.
  const kpis = useMemo(() => {
    const righeAnno = filtered.filter(
      (r) => selAnni.length === 0 || selAnni.includes(String(r.anno ?? '').trim()),
    )
    const entrate = righeAnno.reduce((s, r) => s + (r.tipo === 'entrata' ? num(r.importo_eur) : 0), 0)
    const uscite = righeAnno.reduce((s, r) => s + (r.tipo === 'uscita' ? num(r.importo_eur) : 0), 0)
    return { entrate, uscite, netto: entrate - uscite, n: righeAnno.length }
  }, [filtered, selAnni])

  const kpiAnniLabel = selAnni.length ? selAnni.join(', ') : 'tutti'

  const periodoRange = useMemo(() => {
    const ds = ((data?.righe ?? []).map((r) => r.data_movimento).filter(Boolean) as string[]).sort()
    if (ds.length === 0) return null
    return { da: ds[0], a: ds[ds.length - 1] }
  }, [data])

  // Trend entrate/uscite per periodo alla granularità scelta;
  // la linea Netto è la differenza del periodo. La chiave del periodo serve al
  // confronto con l'anno precedente (linea YoY).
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
    return [...per.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([key, v]) => ({ key, ...v }))
  }, [filtered, gran])

  // Uscite dello stesso periodo dell'anno precedente, se disponibile: linea
  // tratteggiata allineata periodo per periodo per il confronto YoY (mesi
  // senza l'anno prima → niente punto, nessun valore inventato).
  const usciteYoy = useMemo(() => {
    const per = new Map(periodi.map((p) => [p.key, p.uscite]))
    return periodi.map((p) => {
      const parti = p.key.split('-')
      const kPrec =
        gran === 'anno' ? String(Number(parti[0]) - 1) : `${Number(parti[0]) - 1}-${parti[1]}`
      return per.has(kPrec) ? per.get(kPrec)! : null
    })
  }, [periodi, gran])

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
      {
        type: 'line' as const,
        label: 'Uscite anno precedente (€)',
        data: usciteYoy,
        borderColor: '#f7786b',
        backgroundColor: '#f7786b',
        tension: 0.3,
        pointRadius: 2,
        borderDash: [6, 4],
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

  // Breakdown per il tooltip del line chart: ogni periodo mostra il totale e
  // l'importo di ogni categoria, così l'hover esplica le spese singole.
  const speseDettaglio = useMemo(() => {
    const per = new Map<string, Map<string, number>>()
    for (const r of filtered) {
      if (!r.data_movimento) continue
      if (r.tipo !== (catMode === 'uscite' ? 'uscita' : 'entrata')) continue
      const key = granKey(r.data_movimento, gran)
      const cat = r.categoria || 'Non classificato'
      const categorie = per.get(key) ?? new Map<string, number>()
      categorie.set(cat, (categorie.get(cat) ?? 0) + num(r.importo_eur))
      per.set(key, categorie)
    }
    return per
  }, [filtered, catMode, gran])

  const lineData = {
    labels: periodi.map((t) => t.label),
    datasets: [
      {
        label: catMode === 'uscite' ? 'Uscite (€)' : 'Entrate (€)',
        data: periodi.map((t) => (catMode === 'uscite' ? t.uscite : t.entrate)),
        borderColor: catMode === 'uscite' ? '#f7786b' : '#4bc0c0',
        backgroundColor: catMode === 'uscite' ? 'rgba(247,120,107,0.12)' : 'rgba(75,192,112,0.12)',
        fill: true,
        tension: 0.35,
        pointRadius: 3,
      },
    ],
  }

  const lineOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index' as const, intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          label: (ctx: { dataset: { label?: string }; parsed: { y: number | null }; dataIndex: number }) => {
            const periodo = periodi[ctx.dataIndex]
            const dettaglio = [...(speseDettaglio.get(periodo?.key ?? '') ?? [])].sort((a, b) => b[1] - a[1])
            if (!periodo || !dettaglio.length)
              return ` ${ctx.dataset.label ?? ''}: ${ctx.parsed.y != null ? eur(ctx.parsed.y) : '—'}`
            return [
              ` Totale: ${eur(periodo[catMode === 'uscite' ? 'uscite' : 'entrate'])}`,
              ...dettaglio.map(([cat, value]) => ` • ${cat}: ${eur(value)}`),
            ]
          },
        },
      },
    },
    scales: {
      y: { beginAtZero: true, title: { display: true, text: 'Euro' } },
    },
  }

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
        sliceValues: true,
      },
    ],
  }

  // Click su una fetta della ciambella = drill-down: filtra il dettaglio su
  // quella categoria (toggle, come i chip). Tooltip con € e % sul totale.
  const catOptions = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { position: 'right' as const },
      tooltip: {
        callbacks: {
          label: (ctx: { label?: string; parsed: number }) => {
            const tot = catTop.reduce((s, d) => s + d.value, 0)
            const pct = tot > 0 ? (ctx.parsed / tot) * 100 : null
            return ` ${ctx.label}: ${eur(ctx.parsed)}${pct !== null ? ` (${pct.toFixed(1)}%)` : ''}`
          },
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

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>📈 Overview Entrate e Uscite</h1>
          <p className="subtitle">
            {loading
              ? 'Caricamento...'
              : `${filtered.length} righe · Documenti${
                  periodoRange ? ` · ${dateFmt(periodoRange.da)} → ${dateFmt(periodoRange.a)}` : ''
                }`}
          </p>
        </div>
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

          {/* KPI hero: i 4 numeri chiave (spesa del mese, prossima scadenza, da
              pagare/scadute, budget) + top aumenti, alert e qualità dato —
              visibili senza scroll, con confronto o stato, mai valori 0 €
              inventati (n.d. se il dato manca). */}
          {mom && (
            <section className="hero-grid">
              <div className="kpi kpi-hero">
                <span
                  className="kpi-label"
                  title="Spesa (uscite) del mese corrente tra i documenti confermati; se il mese corrente non ha ancora dati, l'ultimo mese con dati"
                >
                  Spesa {mom.isCorrente ? 'mese corrente' : `mese ${monthLabel(mom.lastKey)}`}
                </span>
                <span className="kpi-value">{mom.last.esiste ? eur(mom.last.uscite) : 'n.d.'}</span>
                <span className="kpi-sub">
                  vs mese prec.: <Delta d={mom.dPrev.uscite} />
                </span>
                <span className="kpi-sub">
                  vs anno prec.: <Delta d={mom.dYoy.uscite} />
                </span>
              </div>
              {scadenze &&
                (scadenze.prossima ? (
                  <div
                    className={`kpi kpi-hero kpi-click${(scadenze.giorniProssima ?? 0) < 0 ? ' kpi-hero-bad' : ''}`}
                    onClick={() => scadenze.prossima && onNavigate(scadenze.prossima.fonte as Tipo)}
                    title="Clic per aprire la dashboard della fonte"
                  >
                    <span className="kpi-label" title="Il documento da pagare con la scadenza più vicina; se non ce ne sono di future, la scaduta più recente. Solo lo stato pagamento decide se è pagata">
                      Prossima scadenza
                    </span>
                    <span className="kpi-value">{eur(num(scadenze.prossima.importo_eur))}</span>
                    <span className="kpi-sub">{scadenze.prossima.fornitore || '—'}</span>
                    <span className="kpi-sub">
                      {dateFmt(scadenze.prossima.scadenza)} ·{' '}
                      {(scadenze.giorniProssima ?? 0) < 0
                        ? `⚠️ scaduta da ${Math.abs(scadenze.giorniProssima ?? 0)} giorni`
                        : `tra ${scadenze.giorniProssima ?? 0} giorni`}
                    </span>
                  </div>
                ) : (
                  <div className="kpi kpi-hero">
                    <span className="kpi-label">Prossima scadenza</span>
                    <span className="kpi-value kpi-value-sm">Nessuna</span>
                    <span className="kpi-sub">nessun documento da pagare con scadenza</span>
                  </div>
                ))}
              {scadenze && (
                <div
                  className="kpi kpi-hero kpi-click"
                  onClick={() => setScadenzeOpen(true)}
                  title="Clic per l'elenco dei documenti da pagare e scadute"
                >
                  <span
                    className="kpi-label"
                    title="Documenti da pagare con scadenza a venire e documenti scaduti (nessuno dei due segnato pagato): solo lo stato pagamento decide se un documento è pagato"
                  >
                    Da pagare / scadute
                  </span>
                  <span className="kpi-value">
                    {scadenze.future.length} <span className="kpi-unit">da pagare</span>
                  </span>
                  <span className="kpi-sub">{eur(scadenze.totDaPagare)} da pagare</span>
                  {scadenze.scadute.length > 0 ? (
                    <span className="kpi-sub text-bad">
                      ⚠️ {scadenze.scadute.length} scadute · {eur(scadenze.totScadute)}
                    </span>
                  ) : (
                    <span className="kpi-sub text-good">✓ nessuna scaduta</span>
                  )}
                  {scadenze.inScadenza.length > 0 && (
                    <span className="kpi-sub text-warn">
                      ⏰ {scadenze.inScadenza.length} in scadenza entro 7 giorni
                    </span>
                  )}
                </div>
              )}
              <div className="kpi kpi-hero">
                <span
                  className="kpi-label"
                  title="Le tre categorie con la maggiore crescita della spesa rispetto al mese precedente (livello documento)"
                >
                  Top 3 aumenti (vs mese prec.)
                </span>
                {topAumenti.length === 0 ? (
                  <span className="kpi-value kpi-value-sm">Nessun aumento</span>
                ) : (
                  topAumenti.map((t) => (
                    <span className="kpi-sub" key={t.cat}>
                      <b>{t.cat}</b>: {t.precedente !== null ? eur(t.precedente) : 'n.d.'} → {eur(t.attuale)}{' '}
                      <Delta d={t.d} />
                    </span>
                  ))
                )}
              </div>
              <div className="kpi kpi-hero">
                <span
                  className="kpi-label"
                  title="Anomalie aperte: scadute, scadenze ravvicinate, possibili doppioni, aumenti anomali, PDF da revisionare. Clic per aprire il dettaglio."
                >
                  Alert aperti ({alertList.length})
                </span>
                {alertList.length === 0 ? (
                  <span className="kpi-value kpi-value-sm">Nessun alert</span>
                ) : (
                  alertList.slice(0, 6).map((a, i) => (
                    <button key={i} className="alert-item" onClick={a.onClick} title={a.title}>
                      <span className="alert-prio">{a.prio === 'alta' ? '🔴' : a.prio === 'media' ? '🟠' : '🟡'}</span>{' '}
                      {a.testo}
                    </button>
                  ))
                )}
              </div>
              <div className="kpi kpi-hero">
                <span
                  className="kpi-label"
                  title="Qualità del dato, non spese: documenti estratti in attesa di conferma e righe caricate"
                >
                  Stato elaborazione documenti
                </span>
                <span className="kpi-value">
                  {daRevisionare ?? '—'} <span className="kpi-unit">da revisionare</span>
                </span>
                {(daRevisionare ?? 0) > 0 ? (
                  <button className="etl-btn rev-btn" onClick={onOpenRevisione}>
                    🧾 Apri coda di revisione
                  </button>
                ) : (
                  <span className="kpi-sub text-good">✓ nessun documento in attesa di conferma</span>
                )}
                <span className="kpi-sub">
                  {kpis.n} documenti/movimenti caricati
                  {data?.generated_at ? ` · aggiornato ${new Date(data.generated_at).toLocaleString('it-IT')}` : ''}
                </span>
              </div>
            </section>
          )}

          {scadenzeOpen && scadenze && (
            <ScadenzePanel
              future={scadenze.future}
              scadute={scadenze.scadute}
              onClose={() => setScadenzeOpen(false)}
              onNavigate={onNavigate}
              onSegnaPagata={segnaPagataScadenza}
            />
          )}

          <section className="kpis">
            <div className="kpi">
              <span className="kpi-label" title={`Anni inclusi: ${kpiAnniLabel}`}>
                Entrate totali · anni {kpiAnniLabel}
              </span>
              <span className="kpi-value">{eur(kpis.entrate)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label" title={`Anni inclusi: ${kpiAnniLabel}`}>
                Uscite totali · anni {kpiAnniLabel}
              </span>
              <span className="kpi-value">{eur(kpis.uscite)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label" title={`Anni inclusi: ${kpiAnniLabel}`}>
                Netto · anni {kpiAnniLabel}
              </span>
              <span className="kpi-value">{eur(kpis.netto)}</span>
            </div>
          </section>

          {mom && (
            <section className="card confronto-card">
              <div className="confronto-head">
                <h3>
                  Confronto periodi — {monthLabel(mom.lastKey)}{' '}
                  <span className="hint">vs mese precedente e stesso mese dell'anno prima (Δ€ e Δ%)</span>
                </h3>
                <div className="confronto-head-controls">
                  <label className="month-picker">
                    <span>Mese di riferimento</span>
                    <Select
                      value={mom.lastKey}
                      options={mom.mesi.map((k) => ({ value: k, label: monthLabel(k) }))}
                      onChange={(v) => setMeseConfronto(String(v))}
                      ariaLabel="Mese di riferimento del confronto"
                    />
                  </label>
                  <button
                    type="button"
                    className={`confronto-toggle ${confrontoCustomOpen ? 'open' : ''}`}
                    onClick={() => setConfrontoCustomOpen((v) => !v)}
                    aria-expanded={confrontoCustomOpen}
                    aria-controls="confronto-custom"
                  >
                    Periodi custom
                    <svg viewBox="0 0 12 12" aria-hidden="true">
                      <path
                        d="M2.5 4.5 6 8l3.5-3.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                      />
                    </svg>
                  </button>
                </div>
              </div>
              <div className="table-wrapper">
              <table className="bollette-table">
                <thead>
                  <tr>
                    <th></th>
                    <th>Mese di riferimento</th>
                    <th>Mese prec.</th>
                    <th>Δ MoM</th>
                    <th>Anno prima</th>
                    <th>Δ YoY</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Entrate</td>
                    <td>{mom.last.esiste ? eur(mom.last.entrate) : 'n.d.'}</td>
                    <td>{mom.prev ? eur(mom.prev.entrate) : 'n.d.'}</td>
                    <td>
                      <Delta d={mom.dPrev.entrate} goodUp />
                    </td>
                    <td>{mom.yoy ? eur(mom.yoy.entrate) : 'n.d.'}</td>
                    <td>
                      <Delta d={mom.dYoy.entrate} goodUp />
                    </td>
                  </tr>
                  <tr>
                    <td>Uscite</td>
                    <td>{mom.last.esiste ? eur(mom.last.uscite) : 'n.d.'}</td>
                    <td>{mom.prev ? eur(mom.prev.uscite) : 'n.d.'}</td>
                    <td>
                      <Delta d={mom.dPrev.uscite} />
                    </td>
                    <td>{mom.yoy ? eur(mom.yoy.uscite) : 'n.d.'}</td>
                    <td>
                      <Delta d={mom.dYoy.uscite} />
                    </td>
                  </tr>
                  <tr>
                    <td>Netto</td>
                    <td>{mom.last.esiste ? eur(mom.last.entrate - mom.last.uscite) : 'n.d.'}</td>
                    <td>{mom.prev ? eur(mom.prev.entrate - mom.prev.uscite) : 'n.d.'}</td>
                    <td>
                      <Delta d={mom.dPrev.netto} goodUp />
                    </td>
                    <td>{mom.yoy ? eur(mom.yoy.entrate - mom.yoy.uscite) : 'n.d.'}</td>
                    <td>
                      <Delta d={mom.dYoy.netto} goodUp />
                    </td>
                  </tr>
                </tbody>
              </table>
              </div>
              {confrontoCustomOpen && (
              <div className="confronto-sub" id="confronto-custom">
                <div className="confronto-sub-head">
                  <h4>
                    Confronto periodi custom{' '}
                    <span className="hint">fino a 4 periodi: un mese o un range di mesi</span>
                  </h4>
                  <div className="confronto-controls">
                    <Chip
                      active={confrontoRaggruppa === 'fonte'}
                      onClick={() => {
                        setConfrontoRaggruppa('fonte')
                        caricaConfronto(serializePeriodiConfronto(confrontoPeriodi), 'fonte')
                      }}
                    >
                      Fonte
                    </Chip>{' '}
                    <Chip
                      active={confrontoRaggruppa === 'categoria'}
                      onClick={() => {
                        setConfrontoRaggruppa('categoria')
                        caricaConfronto(serializePeriodiConfronto(confrontoPeriodi), 'categoria')
                      }}
                    >
                      Categoria
                    </Chip>{' '}
                    <button
                      type="button"
                      className="etl-btn"
                      onClick={() =>
                        caricaConfronto(serializePeriodiConfronto(confrontoPeriodi), confrontoRaggruppa)
                      }
                      disabled={confrontoLoading || !confrontoPeriodi.some((r) => r.da)}
                    >
                      {confrontoLoading ? 'Calcolo…' : 'Confronta'}
                    </button>
                  </div>
                </div>
                <div className="confronto-periodi">
                  {confrontoPeriodi.map((p, i) => (
                    <div className="confronto-periodo" key={i}>
                      <span className="confronto-periodo-n" aria-hidden="true">
                        {i + 1}
                      </span>
                      <input
                        type="month"
                        value={p.da}
                        onChange={(e) => setPeriodoConfronto(i, 'da', e.target.value)}
                        aria-label={`Periodo ${i + 1}: mese iniziale`}
                      />
                      <span className="confronto-periodo-sep" aria-hidden="true">
                        →
                      </span>
                      <input
                        type="month"
                        value={p.a}
                        onChange={(e) => setPeriodoConfronto(i, 'a', e.target.value)}
                        aria-label={`Periodo ${i + 1}: mese finale (opzionale)`}
                        title="Opzionale: vuoto = mese singolo"
                      />
                      <button
                        type="button"
                        className="filter-reset confronto-periodo-del"
                        onClick={() => rimuoviPeriodoConfronto(i)}
                        disabled={confrontoPeriodi.length <= 1}
                        aria-label={`Rimuovi periodo ${i + 1}`}
                        title="Rimuovi periodo"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                  <button
                    type="button"
                    className="etl-btn confronto-periodo-add"
                    onClick={aggiungiPeriodoConfronto}
                    disabled={confrontoPeriodi.length >= 4}
                  >
                    + Aggiungi periodo
                  </button>
                </div>
                {confrontoErrore && <p className="hint">{confrontoErrore}</p>}
                {renderConfronto()}
              </div>
              )}
            </section>
          )}

          <section className="card confronto-card">
            <div className="confronto-head">
              <h3>
                Budget vs speso{' '}
                <span className="hint">consuntivo per fonte; le fonti annuali confrontano l'intero anno</span>
              </h3>
              <div className="budget-picker">
                <label className="month-picker">
                  <span>Anno</span>
                  <Select
                    value={budgetAnno}
                    options={Array.from({ length: 6 }, (_, i) => {
                      const y = new Date().getFullYear() - i
                      return { value: y, label: String(y) }
                    })}
                    onChange={(v) => {
                      const a = Number(v)
                      setBudgetAnno(a)
                      caricaBudgetConsumo(a, budgetMese)
                    }}
                    ariaLabel="Anno del consuntivo budget"
                  />
                </label>
                <label className="month-picker">
                  <span>Mese</span>
                  <Select
                    value={budgetMese}
                    options={MESI.map((m, i) => ({ value: i + 1, label: m }))}
                    onChange={(v) => {
                      const m = Number(v)
                      setBudgetMese(m)
                      caricaBudgetConsumo(budgetAnno, m)
                    }}
                    ariaLabel="Mese del consuntivo budget"
                  />
                </label>
              </div>
            </div>
            {budgetErrore && <p className="hint">{budgetErrore}</p>}
            {budgetLoading && !budgetConsumo && <p className="hint">calcolo in corso…</p>}
            {renderBudgetConsumo()}
          </section>

          <section className="card confronto-card">
            <div className="confronto-head">
              <h3>
                Obiettivi di risparmio{' '}
                <span className="hint">
                  il progresso è il netto cumulato (entrate − uscite) dalla data di inizio
                </span>
              </h3>
            </div>
            <div className="obiettivi-form">
              <label className="obiettivi-field obiettivi-field-nome">
                <span>Nome</span>
                <input
                  type="text"
                  value={obiettivoNome}
                  onChange={(e) => setObiettivoNome(e.target.value)}
                  placeholder="es. Fondo emergenza"
                />
              </label>
              <label className="obiettivi-field obiettivi-field-importo">
                <span>Target €</span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={obiettivoImporto}
                  onChange={(e) => setObiettivoImporto(e.target.value)}
                  placeholder="es. 5000"
                />
              </label>
              <label className="obiettivi-field obiettivi-field-data">
                <span>Entro il</span>
                <input
                  type="date"
                  value={obiettivoData}
                  onChange={(e) => setObiettivoData(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="etl-btn"
                onClick={() => void creaObiettivo()}
                disabled={obiettiviBusy}
              >
                {obiettiviBusy ? '…' : 'Aggiungi'}
              </button>
            </div>
            {obiettiviErrore && <p className="hint">{obiettiviErrore}</p>}
            {obiettiviMsg && (
              <div
                className={`toast ${obiettiviMsgTipo === 'err' ? 'toast-err' : ''}`}
                role="status"
                aria-live="polite"
              >
                {obiettiviMsg}
              </div>
            )}
            {obiettiviLoading && !obiettiviDati && <p className="hint">caricamento…</p>}
            {renderObiettivi()}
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
                <Bar data={trendData as unknown as ChartData<'bar'>} options={trendOptions as unknown as ChartOptions<'bar'>} />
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
            </div>
            <div className="card">
              <h3>
                Andamento {catMode === 'uscite' ? 'uscite' : 'entrate'}{' '}
                <span className="hint">per {gran}</span>
              </h3>
              <div className="chart-container">
                {periodi.length > 0 ? (
                  <Line data={lineData} options={lineOptions} />
                ) : (
                  <p className="empty">Nessun dato</p>
                )}
              </div>
            </div>
          </section>

          <section className="card">
            <h3>
              Dettaglio{' '}
              <span className="hint">
                ({sorted.length} righe — clicca le intestazioni per ordinare; clicca la categoria
                per aprire la dashboard dedicata)
              </span>
            </h3>
            <div className="table-filters">
              <label className="table-filter">
                <span>Dal</span>
                <input type="date" value={colDal} onChange={(e) => { setColDal(e.target.value); setPage(1) }} />
              </label>
              <label className="table-filter">
                <span>Al</span>
                <input type="date" value={colAl} onChange={(e) => { setColAl(e.target.value); setPage(1) }} />
              </label>
              <label className="table-filter">
                <span>Categoria</span>
                <Select
                  value={colCat}
                  options={[{ value: '', label: 'Tutte le categorie' }, ...categorieFiltro.map((c) => ({ value: c, label: c }))]}
                  onChange={(v) => { setColCat(String(v)); setPage(1) }}
                  ariaLabel="Filtro categoria"
                />
              </label>
              <label className="table-filter table-filter-wide">
                <span>Descrizione</span>
                <input
                  type="search"
                  value={colDesc}
                  onChange={(e) => { setColDesc(e.target.value); setPage(1) }}
                  placeholder="Cerca nel dettaglio"
                />
              </label>
              <label className="table-filter">
                <span>Importo min (€)</span>
                <input type="number" step="0.01" value={colMin} onChange={(e) => { setColMin(e.target.value); setPage(1) }} placeholder="0" />
              </label>
              <label className="table-filter">
                <span>Importo max (€)</span>
                <input type="number" step="0.01" value={colMax} onChange={(e) => { setColMax(e.target.value); setPage(1) }} placeholder="0" />
              </label>
              <div className="quick-filters">
                <span className="quick-label">Rapidi</span>
                <button onClick={() => setPeriodoColonna(new Date(new Date().getFullYear(), new Date().getMonth(), 1), new Date())}>Mese corrente</button>
                <button onClick={() => setPeriodoColonna(new Date(Date.now() - 29 * 86400000), new Date())}>Ultimi 30 giorni</button>
                <button onClick={() => setPeriodoColonna(new Date(new Date().getFullYear() - 1, 0, 1), new Date())}>Ultimi 12 mesi</button>
                <button onClick={() => setImportiColonna('', '50')}>Fino a 50 €</button>
                <button onClick={() => setImportiColonna('50', '200')}>50–200 €</button>
                <button onClick={() => setImportiColonna('200', '')}>Oltre 200 €</button>
              </div>
              <button className="filter-reset" onClick={azzeraFiltriColonna} disabled={!colFiltriAttivi}>
                ✕ Azzera filtri
              </button>
            </div>
            <div className="table-wrapper">
              <table className="bollette-table overview-detail-table">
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
                </thead>
                <tbody>
                  {righePagina.map((r, idx) => {
                    const fi = FONTE_INFO[r.fonte]
                    const desc = r.descrizione || '—'
                    return (
                      <tr key={`${pagina}-${idx}-${r.file_path}`}>
                        <td>{dateFmt(r.data_movimento)}</td>
                        <td className="wrap">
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
                        <td className="wrap" title={desc}>{desc.length > 80 ? desc.slice(0, 80) + '…' : desc}</td>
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
                <Select
                  value={pageSize}
                  options={[
                    ...[10, 25, 50, 100, 250].map((n) => ({ value: n, label: String(n) })),
                    { value: 999999, label: 'Tutti' },
                  ]}
                  onChange={(v) => {
                    setPageSize(Number(v))
                    setPage(1)
                  }}
                  ariaLabel="Numero di righe per pagina"
                />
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

// Fonti attive del cliente: risposta di /api/fonti (backend). Le chiavi di
// "fonti" nel config JSON del cliente definiscono le fonti attive, con
// dashboard=true se l'app ha una pagina dedicata.
interface FontiResponse {
  cliente: string
  descrizione?: string | null
  fonti: { fonte: string; attiva: boolean; dashboard: boolean }[]
  piano?: {
    piano_id?: string | null
    nome?: string | null
    max_fonti?: number | string | null
    max_storico_mesi?: number | string | null
  } | null
  fonti_attive?: number
  fonti_eccessive?: number
}

// Voci di sidebar fuori da CONFIG (componenti dedicati, non TipoConfig):
// metadati comuni per renderizzare Stipendio ed Estratti Conto nella stessa
// map della sidebar, nell'ordine del config cliente.
const NAV_EXTRA: Record<'stipendio' | 'estratti_conto', { icona: string; navLabel: string; titolo: string }> = {
  stipendio: { icona: '🧑‍💼', navLabel: 'Stipendio', titolo: 'Dashboard Stipendio' },
  estratti_conto: { icona: '🏦', navLabel: 'Estratti Conto', titolo: 'Dashboard Estratti Conto' },
}

// Metadati di sidebar per un Tipo: il TipoConfig per i tipi in CONFIG, i
// metadati NAV_EXTRA per Stipendio/Estratti Conto, null se non è una voce di
// sidebar (il && nel render fa scomparire la voce dalla barra).
const navMetaOf = (t: Tipo): { icona: string; navLabel: string; titolo: string } | null =>
  t in CONFIG
    ? CONFIG[t as keyof typeof CONFIG]
    : NAV_EXTRA[t as 'stipendio' | 'estratti_conto'] ?? null

// Fallback se /api/fonti non risponde: tutte le fonti con dashboard dedicata.
const DEFAULT_NAV: Tipo[] = [
  'luce', 'gas', 'acqua', 'tari', 'condominio', 'aci',
  'internet', 'assicurazioni',
  'stipendio', 'estratti_conto',
]

// Fonti della sidebar persistenti tra i reload (localStorage, anche tra tab
// e sessioni del browser): il primo render ha già la navigazione corretta del
// cliente e /api/fonti la riconferma/aggiorna in background — niente lampo del
// fallback DEFAULT_NAV nemmeno al primo tab nuovo.
const NAV_FONTI_KEY = 'nav_fonti'

function readNavFontiCache(): Tipo[] | null {
  try {
    const raw = localStorage.getItem(NAV_FONTI_KEY)
    if (!raw) return null
    const v: unknown = JSON.parse(raw)
    return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')
      ? (v as Tipo[])
      : null
  } catch {
    return null
  }
}

function writeNavFontiCache(fonti: Tipo[]): void {
  try {
    localStorage.setItem(NAV_FONTI_KEY, JSON.stringify(fonti))
  } catch {
    /* localStorage non disponibile: si ricade sul fallback */
  }
}

// --- Elaborazione ETL: run job con barra di avanzamento + refresh forzato ---
const FONTE_LABELS: Record<string, string> = {
  luce: '⚡ Luce',
  gas: '🔥 Gas',
  acqua: '💧 Acqua',
  tari: '♻️ TARI',
  condominio: '🏢 Condominio',
  aci: '🚗 ACI',
  internet: '🌐 Internet',
  assicurazioni: '🛡️ Assicurazioni',
  stipendio: '🧑‍💼 Stipendio',
  estratti_conto: '🏦 Estratti Conto',
}

// Cache bust dopo un run ETL: il primo caricamento dopo il reload usa
// refresh=true (le cache lato backend durano 5 minuti).
const bustCache = (): boolean => {
  if (sessionStorage.getItem('etl_refresh') === '1') {
    sessionStorage.removeItem('etl_refresh')
    return true
  }
  return false
}

interface EtlTask {
  task_key: string
  label: string
  state: string
}

interface EtlRun {
  run_id: number
  state: string
  running: boolean
  progress: number
  tasks: EtlTask[]
  new_data?: string[] | null
}

interface RevisioneDoc {
  // bk = business key del documento (identità di business, non il path):
  // la conferma viaggia su di essa — un doc ricaricato da un path diverso
  // resta confermato.
  bk: string | null
  file_path: string
  fonte: string
  fornitore: string | null
  numero: string | null
  data_documento: string | null
  importo_eur: number | string | null
}

// Pannello Esporta: PDF cattura la dashboard corrente, Excel esporta i dati
// delle fonti selezionate e "entrambi" scarica i due file. La selezione fonti
// riguarda solo Excel; il PDF è fedele alla pagina aperta in quel momento.
function ExportPanel({
  onClose,
  fontiDisponibili,
}: {
  onClose: () => void
  fontiDisponibili: Tipo[]
}) {
  const [selezionate, setSelezionate] = useState<string[]>(fontiDisponibili.slice())
  const [formato, setFormato] = useState<'pdf' | 'xlsx' | 'entrambi'>('pdf')
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const esporta = async () => {
    setBusy(true)
    setMsg(null)
    try {
      if (formato === 'pdf' || formato === 'entrambi') await esportaPdfUi()
      if (formato === 'xlsx' || formato === 'entrambi') {
        if (!selezionate.length) throw new Error('seleziona almeno una fonte per Excel')
        const fogli: { nome: string; righe: Record<string, unknown>[] }[] = []
        for (const f of selezionate) {
          const j = await apiFetch<{ header?: Record<string, unknown>[] }>(
            `/api/bollette?tipo=${encodeURIComponent(f)}`,
          )
          if (j.header?.length) {
            fogli.push({ nome: FONTE_LABELS[f] ?? f, righe: j.header })
          }
        }
        if (!fogli.length) {
          setMsg('ℹ️ Nessun documento confermato nelle fonti selezionate: niente da esportare in Excel')
          if (formato === 'entrambi') return
        } else {
          await esportaExcel(fogli, 'fonti')
        }
      }
      setMsg('✅ Esportazione completata')
    } catch (e) {
      setMsg(`❌ ${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="etl-overlay" onClick={onClose}>
      <FocusTrap
        className="etl-modal"
        onEsc={onClose}
        labelledBy="export-titolo"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="etl-head">
          <h2 id="export-titolo">📤 Esporta</h2>
          <button className="etl-close" onClick={onClose}>✕</button>
        </div>

        <div className="etl-section">
          <h3>Formato</h3>
          <Select
            value={formato}
            ariaLabel="Formato di esportazione"
            options={[
              { value: 'pdf', label: 'PDF (screenshot UI)' },
              { value: 'xlsx', label: 'Excel' },
              { value: 'entrambi', label: 'PDF e Excel' },
            ]}
            onChange={(v) => setFormato(v as 'pdf' | 'xlsx' | 'entrambi')}
          />
          <h3>Fonti Excel</h3>
          <p className="etl-hint">
            PDF: screenshot della dashboard aperta, impaginato su A4.
            Excel: un foglio per fonte selezionata (solo documenti confermati).
          </p>
          <div className="etl-row etl-chips">
            {fontiDisponibili.map((f) => (
              <Chip
                key={f}
                active={selezionate.includes(f)}
                onClick={() =>
                  setSelezionate((s) => (s.includes(f) ? s.filter((x) => x !== f) : [...s, f]))
                }
              >
                {FONTE_LABELS[f] ?? f}
              </Chip>
            ))}
          </div>
          {msg && <p className="etl-msg">{msg}</p>}
          <button
            className="etl-btn"
            onClick={esporta}
            disabled={busy || ((formato === 'xlsx' || formato === 'entrambi') && !selezionate.length)}
          >
            {busy ? '⏳ Esportazione…' : '📥 Esporta'}
          </button>
        </div>
      </FocusTrap>
    </div>
  )
}

function EtlPanel({
  onClose,
  fontiDisponibili,
  tipo,
  onRefresh,
}: {
  onClose: () => void
  fontiDisponibili: Tipo[]
  tipo: Tipo
  onRefresh: () => void
}) {
  const [selezionate, setSelezionate] = useState<string[]>([])
  const [avvio, setAvvio] = useState<string | null>(null)
  const [run, setRun] = useState<EtlRun | null>(null)
  const [autoMsg, setAutoMsg] = useState<string | null>(null)
  // Guardia sincrona anti doppio click: "Avvia elaborazione" lancia un job
  // Databricks (NON idempotente) e lo stato React arriva troppo tardi rispetto
  // a click velocissimi — senza guardia partivano DUE run in parallelo.
  const avvioInVoloRef = useRef(false)
  const [avviando, setAvviando] = useState(false)
  // Polling di avanzamento: tenuto in ref per fermarlo se il pannello viene
  // chiuso mentre il run è ancora in corso (niente timer orfani in background).
  const pollTimerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (pollTimerRef.current !== null) window.clearInterval(pollTimerRef.current)
    },
    [],
  )

  const faseLabel = (st: string): string => {
    if (st === 'PENDING' || st === 'BLOCKED' || st === 'QUEUED') return '⏳ in attesa'
    if (st === 'RUNNING') return '⏱️ in corso'
    if (st === 'SUCCESS') return '✅ completata'
    if (st === 'FAILED' || st === 'TIMEDOUT' || st === 'INTERNAL_ERROR') return '❌ fallita'
    if (st === 'SKIPPED') return '➖ saltata'
    return st
  }

  const avvia = async () => {
    if (!selezionate.length || avvioInVoloRef.current) return
    avvioInVoloRef.current = true
    setAvviando(true)
    setAvvio(null)
    setAutoMsg(null)
    let runId = 0
    try {
      const r = await fetch('/api/etl/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fonti: selezionate }),
      })
      const j: { run_id?: number; detail?: string } = await r.json()
      if (!r.ok || !j.run_id) {
        setAvvio(j.detail ?? `errore ${r.status}`)
        return
      }
      runId = j.run_id
      setRun({ run_id: runId, state: 'PENDING', running: true, progress: 0, tasks: [] })
    } catch {
      setAvvio('errore di rete')
      return
    } finally {
      avvioInVoloRef.current = false
      setAvviando(false)
    }
    const timer = window.setInterval(async () => {
      try {
        const sr = await fetch(`/api/etl/runs/${runId}`)
        const sj: EtlRun = await sr.json()
        if (sr.ok) setRun(sj)
        if (!sj.running) {
          window.clearInterval(timer)
          pollTimerRef.current = null
          // Refresh automatico SOLO se il run ha caricato nuovi dati (new_data =
          // confronto pre/post-run sulle raw, backend). La cache backend è già
          // invalidata per le fonti toccate: remontare la pagina basta, senza
          // consumare la quota dei refresh manuali.
          const nuove = sj.new_data ?? []
          if (sj.state === 'SUCCESS' && nuove.length > 0) {
            const labels = nuove.map((f) => FONTE_LABELS[f] ?? f).join(', ')
            if (tipo === 'overview' || nuove.includes(tipo)) {
              onRefresh()
              setAutoMsg(`🔄 Nuovi dati (${labels}): pagina aggiornata automaticamente`)
            } else {
              setAutoMsg(`ℹ️ Nuovi dati in ${labels}: pagina corrente non interessata`)
            }
          } else if (sj.state === 'SUCCESS') {
            setAutoMsg('ℹ️ Nessun nuovo dato caricato: nessun aggiornamento necessario')
          }
        }
      } catch {
        /* nuovo tentativo al prossimo tick */
      }
    }, 4000)
    pollTimerRef.current = timer
  }

  const completato = run && !run.running

  return (
    <div className="etl-overlay" onClick={onClose}>
      <div className="etl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="etl-head">
          <h2>⚙️ Elaborazione dati</h2>
          <button className="etl-close" onClick={onClose}>✕</button>
        </div>

        <div className="etl-section">
          <h3>Elabora</h3>
          <p className="etl-hint">
            Elabora i nuovi documenti delle fonti selezionate. Al termine, se
            arrivano nuovi dati, la pagina si aggiorna da sola.
          </p>
          <div className="etl-row etl-chips">
            {fontiDisponibili.map((f) => (
              <Chip
                key={f}
                active={selezionate.includes(f)}
                onClick={() =>
                  setSelezionate((s) => (s.includes(f) ? s.filter((x) => x !== f) : [...s, f]))
                }
              >
                {FONTE_LABELS[f] ?? f}
              </Chip>
            ))}
          </div>
          {avvio && <p className="etl-msg etl-err">{avvio}</p>}
          {!run && (
            <button className="etl-btn" onClick={avvia} disabled={!selezionate.length || avviando}>
              {avviando ? '⏳ Avvio…' : '▶ Avvia elaborazione'}
            </button>
          )}
        </div>

        {run && (
          <div className="etl-section">
            <h3>Avanzamento (run {run.run_id})</h3>
            <div className="etl-progress">
              <div className="etl-progress-bar" style={{ width: `${run.progress}%` }} />
            </div>
            <ul className="etl-tasks">
              {run.tasks.map((t) => (
                <li key={t.task_key}>
                  {t.label} — {faseLabel(t.state)}
                </li>
              ))}
            </ul>
            {autoMsg && <p className="etl-msg">{autoMsg}</p>}
            {completato && run.state === 'SUCCESS' && (
              <div className="etl-done">✅ Elaborazione completata.</div>
            )}
            {completato && run.state !== 'SUCCESS' && (
              <div className="etl-done etl-err">❌ Run terminato ({run.state}) — controllare i run del job.</div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function FontiPanel({
  initialStato,
  onClose,
  onFontiChanged,
}: {
  initialStato?: FontiResponse | null
  onClose: () => void
  onFontiChanged: () => void
}) {
  const [stato, setStato] = useState<FontiResponse | null>(initialStato ?? null)
  const [errore, setErrore] = useState<string | null>(null)
  // Busy per SINGOLA fonte (Set): click ravvicinati su più fonti procedono in
  // parallelo e ogni riga mostra solo il proprio stato di attesa (prima un
  // solo booleano per tutta la tabella con ricarica completa a ogni click).
  const [busy, setBusy] = useState<Set<string>>(new Set())
  // Guardia sincrona anti doppio click: lo stato React arriva troppo tardi
  // rispetto a click velocissimi sulla stessa riga.
  const inVoloRef = useRef<Set<string>>(new Set())
  // Notifica al padre (sidebar + refresh dashboard) RAGGRUPPATA: più click
  // ravvicinati = UN solo refresh pesante invece di uno per click.
  const notificaTimer = useRef<number | null>(null)

  const carica = () =>
    fetch('/api/fonti')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`API error ${r.status}`))))
      .then((f: FontiResponse) => setStato(f))
      .catch(() => setErrore('config fonti non raggiungibile'))

  useEffect(() => {
    if (stato === null) carica()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const notificaCambiata = () => {
    if (notificaTimer.current !== null) window.clearTimeout(notificaTimer.current)
    notificaTimer.current = window.setTimeout(() => {
      notificaTimer.current = null
      onFontiChanged()
    }, 600)
  }

  // Toggle OTTIMISTICO: la riga cambia stato SUBITO al click, senza attendere
  // il round trip POST + GET /api/fonti di prima (fonti_attive/eccessive
  // ricalcolati in locale). Il POST viaggia in parallelo; solo un suo
  // fallimento risincronizza dal backend (carica) e mostra il motivo.
  const toggle = async (fonte: string, attiva: boolean) => {
    if (inVoloRef.current.has(fonte)) return
    inVoloRef.current.add(fonte)
    setBusy((s) => new Set(s).add(fonte))
    setErrore(null)
    setStato((s) => {
      if (!s) return s
      const fonti = s.fonti.map((f) =>
        f.fonte === fonte ? { ...f, attiva, dashboard: attiva } : f,
      )
      const attive = Math.max(0, (s.fonti_attive ?? 0) + (attiva ? 1 : -1))
      const max = s.piano?.max_fonti
      return {
        ...s,
        fonti,
        fonti_attive: attive,
        fonti_eccessive: max != null ? Math.max(0, attive - Number(max)) : 0,
      }
    })
    try {
      const r = await fetch('/api/fonti/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fonte, attiva }),
      })
      if (!r.ok) {
        const j: { detail?: string } = await r.json().catch(() => ({}))
        setErrore(j.detail ?? `errore ${r.status}`)
        await carica()
        return
      }
      notificaCambiata()
    } catch {
      setErrore('errore di rete')
      await carica()
    } finally {
      inVoloRef.current.delete(fonte)
      setBusy((s) => {
        const n = new Set(s)
        n.delete(fonte)
        return n
      })
    }
  }

  const attive = stato?.fonti_attive ?? 0
  const eccessive = stato?.fonti_eccessive ?? 0
  return (
    <div className="etl-overlay" onClick={onClose}>
      <div className="etl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="etl-head">
          <h2>🔌 Gestione fonti</h2>
          <button className="etl-close" onClick={onClose}>✕</button>
        </div>
        <div className="etl-section">
          <p className="etl-hint">
            Attiva o disattiva le fonti del tuo cliente. La disattivazione non
            cancella i dati; le fonti disattivate possono essere riattivate entro
            il limite del piano.
          </p>
          {stato?.piano && (
            <div className="fonti-piano">
              <b>Piano {stato.piano.nome ?? stato.piano.piano_id}</b>
              <span>{attive} / {stato.piano.max_fonti ?? '—'} fonti attive</span>
              <span>Storico visibile: {stato.piano.max_storico_mesi ?? '—'} mesi</span>
            </div>
          )}
          {eccessive > 0 && (
            <div className="fonti-downgrade">
              ⚠️ Hai {eccessive} fonti in eccesso rispetto al piano: disattivale per
              continuare a usare l'app senza limitazioni di navigazione.
            </div>
          )}
          {errore && <p className="etl-msg etl-err">{errore}</p>}
          {stato === null ? (
            <p className="etl-msg">Caricamento…</p>
          ) : (
            <div className="table-wrapper">
              <table className="rev-table">
                <thead>
                  <tr>
                    <th>Fonte</th>
                    <th>Stato</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {stato.fonti.map((f) => (
                    <tr key={f.fonte}>
                      <td>{FONTE_LABELS[f.fonte] ?? f.fonte}</td>
                      <td>
                        <span className={`admin-pill ${f.attiva ? 'ok' : 'bad'}`}>
                          {f.attiva ? 'Attiva' : 'Disattivata'}
                        </span>
                      </td>
                      <td>
                        <button
                          className="etl-btn"
                          disabled={busy.has(f.fonte)}
                          onClick={() => void toggle(f.fonte, !f.attiva)}
                        >
                          {busy.has(f.fonte) ? '…' : f.attiva ? 'Disattiva' : 'Attiva'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function RevisionPanel({
  onClose,
  onChanged,
}: {
  onClose: () => void
  onChanged: (n: number) => void
}) {
  const [righe, setRighe] = useState<RevisioneDoc[] | null>(null)
  const [errore, setErrore] = useState<string | null>(null)
  // Busy per SINGOLO documento (Set): prima un solo booleano disabilitava TUTTI
  // i bottoni per l'intero round trip, e i click rapidi sulle altre righe
  // venivano ingoiati. Ora ogni riga aspetta solo se stessa.
  const [busy, setBusy] = useState<Set<string>>(new Set())
  // "Conferma tutti": operazione di massa, blocca la tabella mentre vola.
  const [busyTutti, setBusyTutti] = useState(false)
  // Guardia sincrona anti doppio click (lo stato React arriva troppo tardi
  // rispetto a click velocissimi sulla stessa riga).
  const inVoloRef = useRef<Set<string>>(new Set())
  // Specchio sempre aggiornato delle righe: i conteggi del badge non passano
  // più per closures stalle di conferme ravvicinate.
  const righeRef = useRef<RevisioneDoc[] | null>(null)

  useEffect(() => {
    setErrore(null)
    fetch('/api/revisione')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`API error ${r.status}`))))
      .then((j: { righe?: RevisioneDoc[]; n?: number }) => {
        setRighe(j.righe ?? [])
        onChanged(j.n ?? 0)
      })
      .catch(() => setErrore('coda di revisione non raggiungibile'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    righeRef.current = righe
  }, [righe])

  // Conferma/rigetta con RIMOZIONE OTTIMISTICA immediata: la riga sparisce al
  // click, il POST viaggia in parallelo e il badge è ricalcolato dallo
  // specchio ref — più decisioni rapide non si aspettano tra loro e il
  // conteggio resta corretto. Se il POST fallisce la riga torna in lista
  // con il motivo in chiaro (niente righe perse in silenzio).
  const decidi = async (doc: RevisioneDoc, url: string) => {
    const key = doc.file_path
    if (inVoloRef.current.has(key)) return
    inVoloRef.current.add(key)
    setBusy((s) => new Set(s).add(key))
    setErrore(null)
    const applica = (lista: RevisioneDoc[]) => {
      righeRef.current = lista
      setRighe(lista)
      onChanged(lista.length)
    }
    applica((righeRef.current ?? []).filter((d) => d.file_path !== doc.file_path))
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conferme: [{ bk: doc.bk, fonte: doc.fonte, file_path: doc.file_path }] }),
      })
      if (!r.ok) {
        const j: { detail?: string } = await r.json().catch(() => ({}))
        setErrore(j.detail ?? `errore ${r.status}`)
        // decisione NON salvata: rimetti la riga in coda
        if (!(righeRef.current ?? []).some((d) => d.file_path === doc.file_path))
          applica([doc, ...(righeRef.current ?? [])])
        return
      }
    } catch {
      setErrore('errore di rete')
      if (!(righeRef.current ?? []).some((d) => d.file_path === doc.file_path))
        applica([doc, ...(righeRef.current ?? [])])
    } finally {
      inVoloRef.current.delete(key)
      setBusy((s) => {
        const n = new Set(s)
        n.delete(key)
        return n
      })
    }
  }

  const conferma = (doc: RevisioneDoc) => decidi(doc, '/api/revisione/conferma')
  const rigetta = (doc: RevisioneDoc) => decidi(doc, '/api/revisione/rigetta')

  const confermaTutti = async () => {
    setBusyTutti(true)
    try {
      const r = await fetch('/api/revisione/conferma', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tutti: true }),
      })
      if (!r.ok) {
        const j: { detail?: string } = await r.json().catch(() => ({}))
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setRighe([])
      righeRef.current = []
      onChanged(0)
    } catch {
      setErrore('errore di rete')
    } finally {
      setBusyTutti(false)
    }
  }

  return (
    <div className="etl-overlay" onClick={onClose}>
      <div className="etl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="etl-head">
          <h2>🧾 Da revisionare</h2>
          <button className="etl-close" onClick={onClose}>✕</button>
        </div>

        <div className="etl-section">
          <p className="etl-hint">
            Documenti estratti dall'ETL in attesa di decisione: finché non
            sono confermati NON compaiono nelle dashboard. Conferma → compare;
            Rigetta → escluso dalle dashboard (i dati restano nel database).
          </p>
          {errore && <p className="etl-msg etl-err">{errore}</p>}
          {righe === null ? (
            <p className="etl-msg">Caricamento…</p>
          ) : righe.length === 0 ? (
            <div className="etl-done">✅ Nessun documento da revisionare.</div>
          ) : (
            <>
              <div className="table-wrapper">
              <table className="rev-table">
                <thead>
                  <tr>
                    <th>Fonte</th>
                    <th>Fornitore</th>
                    <th>Numero</th>
                    <th>Data</th>
                    <th>Importo</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {righe.map((d) => (
                    <tr key={d.file_path}>
                      <td>{FONTE_LABELS[d.fonte] ?? d.fonte}</td>
                      <td>{d.fornitore ?? '—'}</td>
                      <td>{d.numero ?? '—'}</td>
                      <td>{d.data_documento ? d.data_documento.slice(0, 10) : '—'}</td>
                      <td>{d.importo_eur != null ? eur(num(d.importo_eur)) : '—'}</td>
                      <td>
                        <button
                          className="etl-btn rev-btn"
                          disabled={busyTutti || busy.has(d.file_path)}
                          onClick={() => conferma(d)}
                        >
                          {busy.has(d.file_path) ? '⏳' : '✓ Conferma'}
                        </button>{' '}
                        <button
                          className="etl-btn rev-btn rev-btn-reject"
                          disabled={busyTutti || busy.has(d.file_path)}
                          onClick={() => rigetta(d)}
                        >
                          {busy.has(d.file_path) ? '⏳' : '✕ Rigetta'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
              <button className="etl-btn" disabled={busyTutti} onClick={confermaTutti}>
                {busyTutti ? '⏳ Confermo…' : `✓ Conferma tutti (${righe.length})`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

// Campo password moderno con toggle occhio: mostra/nasconde il valore in
// chiaro temporaneamente (stessa UX della pagina di login).
function PasswordToggleInput(props: {
  value: string
  onChange: (v: string) => void
  show: boolean
  onToggle: () => void
  placeholder?: string
  autoComplete?: string
}) {
  return (
    <div className="pwd-field">
      <input
        className="profilo-input"
        type={props.show ? 'text' : 'password'}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder}
        autoComplete={props.autoComplete ?? 'off'}
      />
      <button
        type="button"
        className={`pwd-toggle${props.show ? ' on' : ''}`}
        onClick={props.onToggle}
        title={props.show ? 'Nascondi password' : 'Mostra password in chiaro'}
        aria-label={props.show ? 'Nascondi password' : 'Mostra password in chiaro'}
      >
        {props.show ? '🙈' : '👁'}
      </button>
    </div>
  )
}

// Profilo personale (self-service): dati del proprio account e cambio
// della propria password di accesso esterno (con verifica dell'attuale).
interface ProfiloInfo {
  utente: string
  cliente_id?: string | null
  cliente_nome?: string | null
  cliente_stato?: string | null
  accesso_esterno?: boolean | number | null
  piano_id?: string | null
  valido_dal?: string | null
  valido_al?: string | null
  stato_abb?: string | null
  user_auth?: boolean
  nome_persona?: string | null
  cognome?: string | null
  email_personale?: string | null
  telefono?: string | null
  indirizzo?: string | null
}

function ProfiloPanel({ onClose }: { onClose: () => void }) {
  const [info, setInfo] = useState<ProfiloInfo | null>(null)
  const [errore, setErrore] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [attuale, setAttuale] = useState('')
  const [nuova, setNuova] = useState('')
  const [conferma, setConferma] = useState('')
  const [busy, setBusy] = useState(false)
  // Guardia sincrona: un doppio click su "Salva password" partiva DUE POST;
  // il secondo falliva la verifica (la password era già cambiata) e copriva
  // il messaggio di successo con un errore fuorviante.
  const inVoloRef = useRef(false)
  const [contatti, setContatti] = useState<Record<string, string>>({})
  const [pwdShow, setPwdShow] = useState<Record<string, boolean>>({})

  useEffect(() => {
    setErrore(null)
    fetch('/api/profilo')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`API error ${r.status}`))))
      .then((j: ProfiloInfo) => setInfo(j))
      .catch(() => setErrore('profilo non raggiungibile'))
  }, [])

  // precompila il form dei dati personali quando arriva il profilo
  useEffect(() => {
    if (info)
      setContatti({
        nome_persona: info.nome_persona ?? '',
        cognome: info.cognome ?? '',
        email_personale: info.email_personale ?? '',
        telefono: info.telefono ?? '',
        indirizzo: info.indirizzo ?? '',
      })
  }, [info])

  const cambiaPassword = async () => {
    if (inVoloRef.current) return
    inVoloRef.current = true
    setBusy(true)
    setErrore(null)
    setMsg(null)
    try {
      const r = await fetch('/api/profilo/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password_attuale: attuale, password_nuova: nuova }),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setMsg('✅ Password aggiornata: le altre sessioni sono state disconnesse')
      setAttuale('')
      setNuova('')
      setConferma('')
      setInfo((i) => (i ? { ...i, accesso_esterno: true } : i))
    } catch {
      setErrore('errore di rete')
    } finally {
      inVoloRef.current = false
      setBusy(false)
    }
  }

  const salvaContatti = async () => {
    if (inVoloRef.current) return
    inVoloRef.current = true
    setBusy(true)
    setErrore(null)
    setMsg(null)
    try {
      const r = await fetch('/api/profilo/contatti', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(contatti),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setInfo((i) => (i ? { ...i, ...contatti } : i))
      setMsg('✅ Dati personali aggiornati')
    } catch {
      setErrore('errore di rete')
    } finally {
      inVoloRef.current = false
      setBusy(false)
    }
  }

  const esci = async () => {
    try {
      await fetch('/api/logout', { method: 'POST' })
    } catch {
      /* il redirect gestisce tutto */
    }
    window.location.assign('/login?esci=1')
  }

  const nuovaOk = nuova.length >= 8 && nuova === conferma
  const primaPassword = !info?.accesso_esterno
  const nomeMostrato =
    info?.nome_persona || info?.cognome
      ? `${info?.nome_persona ?? ''} ${info?.cognome ?? ''}`.trim()
      : info?.utente ?? ''
  const iniziali = (nomeMostrato || '?')
    .split(/\s+/)
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase()

  return (
    <div className="etl-overlay" onClick={onClose}>
      <div className="etl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="etl-head">
          <h2>👤 Profilo</h2>
          <button className="etl-close" onClick={onClose}>✕</button>
        </div>

        {errore && !info && (
          <div className="etl-section">
            <p className="etl-msg etl-err">{errore}</p>
          </div>
        )}

        {!info ? (
          <div className="etl-section">
            <p className="etl-msg">Caricamento…</p>
          </div>
        ) : (
          <>
            <div className="profilo-hero">
              <div className="profilo-avatar">{iniziali || '👤'}</div>
              <div>
                <div className="profilo-hero-name">{nomeMostrato}</div>
                <div className="profilo-hero-sub">
                  {info.cliente_nome || info.cliente_id}
                  {info.piano_id ? ` · piano ${info.piano_id}` : ''}
                </div>
              </div>
            </div>

            {errore && info && <p className="etl-msg etl-err">{errore}</p>}
            {msg && <p className="etl-msg">{msg}</p>}

            <div className="etl-section">
              <h3>Account</h3>
              <div className="profilo-info">
                <div className="profilo-info-row">
                  <span className="k">Email / utenza</span>
                  <span className="v wrap">{info.utente}</span>
                </div>
                <div className="profilo-info-row">
                  <span className="k">Cliente</span>
                  <span className="v">
                    {info.cliente_nome || info.cliente_id}
                    {info.cliente_stato && info.cliente_stato !== 'attivo'
                      ? ` (${info.cliente_stato})`
                      : ''}
                  </span>
                </div>
                <div className="profilo-info-row">
                  <span className="k">Piano</span>
                  <span className="v">
                    {info.piano_id
                      ? `${info.piano_id}${
                          info.valido_dal && info.valido_al
                            ? ` · valido ${info.valido_dal} → ${info.valido_al}`
                            : ''
                        }`
                      : 'nessun abbonamento attivo'}
                  </span>
                </div>
                <div className="profilo-info-row">
                  <span className="k">Accesso esterno</span>
                  <span className="v">
                    <span className={`profilo-chip${info.accesso_esterno ? ' on' : ''}`}>
                      {info.accesso_esterno ? '✅ password impostata' : '— nessuna password'}
                    </span>
                  </span>
                </div>
              </div>
            </div>

            <div className="etl-section">
              <h3>Dati personali</h3>
              <p className="etl-hint">
                Nome, cognome e recapiti del cliente (usati per la gestione
                dell'account e per il supporto). Campo vuoto = cancella il valore.
              </p>
              <div className="profilo-grid">
                <label className="profilo-field">
                  <span className="profilo-label">Nome</span>
                  <input
                    className="profilo-input"
                    type="text"
                    value={contatti.nome_persona ?? ''}
                    onChange={(e) => setContatti((c) => ({ ...c, nome_persona: e.target.value }))}
                    autoComplete="given-name"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Cognome</span>
                  <input
                    className="profilo-input"
                    type="text"
                    value={contatti.cognome ?? ''}
                    onChange={(e) => setContatti((c) => ({ ...c, cognome: e.target.value }))}
                    autoComplete="family-name"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Email personale</span>
                  <input
                    className="profilo-input"
                    type="email"
                    value={contatti.email_personale ?? ''}
                    onChange={(e) => setContatti((c) => ({ ...c, email_personale: e.target.value }))}
                    autoComplete="email"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Telefono</span>
                  <input
                    className="profilo-input"
                    type="tel"
                    value={contatti.telefono ?? ''}
                    onChange={(e) => setContatti((c) => ({ ...c, telefono: e.target.value }))}
                    autoComplete="tel"
                  />
                </label>
                <label className="profilo-field full">
                  <span className="profilo-label">Indirizzo di residenza</span>
                  <input
                    className="profilo-input"
                    type="text"
                    value={contatti.indirizzo ?? ''}
                    onChange={(e) => setContatti((c) => ({ ...c, indirizzo: e.target.value }))}
                    autoComplete="street-address"
                  />
                </label>
                <button
                  className="profilo-save full"
                  disabled={busy}
                  onClick={() => void salvaContatti()}
                >
                  {busy ? '⏳ Salvataggio…' : '💾 Salva dati personali'}
                </button>
              </div>
            </div>

            <div className="etl-section">
              <h3>{primaPassword ? 'Imposta password di accesso esterno' : 'Cambia password'}</h3>
              <p className="etl-hint">
                {primaPassword
                  ? 'Non hai ancora una password per il login esterno: impostala qui per accedere anche dall’hosting esterno.'
                  : 'La nuova password sostituisce l’attuale e disconnette le altre sessioni; questa resta attiva.'}
              </p>
              <div className="profilo-grid">
                {!primaPassword && (
                  <label className="profilo-field full">
                    <span className="profilo-label">Password attuale</span>
                    <PasswordToggleInput
                      value={attuale}
                      onChange={setAttuale}
                      show={pwdShow.attuale ?? false}
                      onToggle={() =>
                        setPwdShow((s) => ({ ...s, attuale: !(s.attuale ?? false) }))
                      }
                      autoComplete="current-password"
                    />
                  </label>
                )}
                <label className="profilo-field">
                  <span className="profilo-label">Nuova password</span>
                  <PasswordToggleInput
                    value={nuova}
                    onChange={setNuova}
                    show={pwdShow.nuova ?? false}
                    onToggle={() => setPwdShow((s) => ({ ...s, nuova: !(s.nuova ?? false) }))}
                    autoComplete="new-password"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Ripeti la nuova password</span>
                  <PasswordToggleInput
                    value={conferma}
                    onChange={setConferma}
                    show={pwdShow.conferma ?? false}
                    onToggle={() =>
                      setPwdShow((s) => ({ ...s, conferma: !(s.conferma ?? false) }))
                    }
                    autoComplete="new-password"
                  />
                </label>
                {nuova.length > 0 && (
                  <div className="profilo-checks full">
                    <span className={nuova.length >= 8 ? 'ok' : ''}>
                      {nuova.length >= 8 ? '✅' : '⬜'} almeno 8 caratteri
                    </span>
                    <span className={conferma.length > 0 && nuova === conferma ? 'ok' : ''}>
                      {conferma.length > 0 && nuova === conferma ? '✅' : '⬜'} le password coincidono
                    </span>
                  </div>
                )}
                <button
                  className="profilo-save full"
                  disabled={busy || !nuovaOk}
                  onClick={() => void cambiaPassword()}
                >
                  {busy ? '⏳ Salvataggio…' : '🔑 Salva password'}
                </button>
              </div>
            </div>

            {info.user_auth && (
              <div className="etl-section">
                <h3>Sessione</h3>
                <p className="etl-hint">
                  Disconnette l’utente su questo browser (login esterno).
                </p>
                <button className="profilo-logout" onClick={() => void esci()}>
                  Esci (logout)
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

// Sezione admin (visibile solo se l'identità è in APP_ADMINS, lato backend):
// elenco degli account dei clienti con generazione (password casuale
// mostrata UNA volta) e modifica della password di accesso esterno.
interface UtenteAdmin {
  identita: string
  cliente_id: string
  cliente_nome?: string | null
  nome_persona?: string | null
  cognome?: string | null
  email_personale?: string | null
  telefono?: string | null
  indirizzo?: string | null
  accesso_esterno?: boolean | number | null
  piano_id?: string | null
  valido_dal?: string | null
  valido_al?: string | null
  stato_abb?: string | null
  abbonamento_attivo?: boolean | number | null
  bloccato?: boolean | number | null
  bloccato_il?: string | null
  bloccato_da?: string | null
}

interface ClienteAdmin {
  cliente_id: string
  nome?: string | null
  stato?: string | null
  piano_id?: string | null
  valido_dal?: string | null
  valido_al?: string | null
  stato_abb?: string | null
  abbonamento_attivo?: boolean | number | null
}

interface PianoAdmin {
  piano_id: string
  nome?: string | null
  attivo?: boolean | number | null
}

// Cambio password isolato per utente: il valore digitato governa direttamente
// l'abilitazione del salvataggio manuale, indipendentemente dalla coda di caricamento.
function AdminPasswordRow({
  identita,
  busy,
  onGenera,
  onSalva,
}: {
  identita: string
  busy: boolean
  onGenera: () => void
  onSalva: (password: string) => void
}) {
  const [password, setPassword] = useState('')
  const [show, setShow] = useState(false)
  const validita = Math.max(0, 8 - password.trim().length)

  return (
    <div className="admin-password-row">
      <PasswordToggleInput
        value={password}
        onChange={setPassword}
        show={show}
        onToggle={() => setShow((v) => !v)}
        placeholder="Digita la nuova password (min 8)"
      />
      <button
        type="button"
        className="etl-btn"
        disabled={busy}
        onClick={onGenera}
        title="Crea una password casuale"
      >
        {busy ? '…' : 'Genera'}
      </button>
      <button
        type="button"
        className="etl-btn success"
        disabled={busy || password.trim().length < 8}
        title={password.trim().length < 8 ? `Servono almeno 8 caratteri (mancano ${validita})` : 'Salva la password digitata'}
        onClick={() => onSalva(password.trim())}
      >
        {busy ? '…' : 'Salva password'}
      </button>
      {password.length > 0 && password.trim().length < 8 && (
        <span className="admin-password-hint">Ancora {validita} caratteri per il salvataggio</span>
      )}
      <span className="admin-password-hint admin-password-id">{identita}</span>
    </div>
  )
}

function AdminUtentiPanel({ onExit }: { onExit: () => void }) {
  const [righe, setRighe] = useState<UtenteAdmin[] | null>(null)
  const [errore, setErrore] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  // Guardia sincrona per-key anti doppio click: le operazioni admin NON sono
  // tutte idempotenti — es. "Genera password" crea DUE password diverse e il
  // DB tiene l'ultima mentre la UI mostra la prima (password mostrata ≠
  // password salvata). Lo stato React arriva troppo tardi rispetto a click
  // velocissimi sulla stessa riga, quindi la guardia vive in un ref.
  const inVoloRef = useRef<Set<string>>(new Set())

  const prendi = (k: string): boolean => {
    if (inVoloRef.current.has(k)) return false
    inVoloRef.current.add(k)
    return true
  }

  const rilascia = (k: string): void => {
    inVoloRef.current.delete(k)
  }
  const [msg, setMsg] = useState<string | null>(null)
  const [generata, setGenerata] = useState<{ identita: string; password: string } | null>(null)
  const [clienti, setClienti] = useState<ClienteAdmin[]>([])
  const [me, setMe] = useState<string | null>(null)
  const [nuovoEmail, setNuovoEmail] = useState('')
  const [nuovoCliente, setNuovoCliente] = useState('')
  const [nuovaPwd, setNuovaPwd] = useState('')
  const [confermaElimina, setConfermaElimina] = useState<string | null>(null)
  const [showNuovaPwd, setShowNuovaPwd] = useState(false)
  const [piani, setPiani] = useState<PianoAdmin[]>([])
  const [rinnovoAperto, setRinnovoAperto] = useState<string | null>(null)
  const [passwordAperto, setPasswordAperto] = useState<string | null>(null)
  const [rinnovoAl, setRinnovoAl] = useState<Record<string, string>>({})
  const [rinnovoPiano, setRinnovoPiano] = useState<Record<string, string>>({})
  const [tab, setTab] = useState<'clienti' | 'utenti'>('clienti')
  const [clienteRicerca, setClienteRicerca] = useState('')
  const [clienteStatoFiltro, setClienteStatoFiltro] = useState<'tutti' | 'attivi' | 'sospesi'>('tutti')
  const [clientePagina, setClientePagina] = useState(1)
  const [utenteRicerca, setUtenteRicerca] = useState('')
  const [utenteStatoFiltro, setUtenteStatoFiltro] = useState<'tutti' | 'attivi' | 'sospesi'>('tutti')
  const [utentePagina, setUtentePagina] = useState(1)
  const [nuovoClienteNome, setNuovoClienteNome] = useState('')
  const [nuovoClienteCatalog, setNuovoClienteCatalog] = useState('')
  const [nuovoClienteDrive, setNuovoClienteDrive] = useState('')
  const [nuovoClienteEmail, setNuovoClienteEmail] = useState('')
  const [nuovoClientePwd, setNuovoClientePwd] = useState('')
  const [showNuovoClientePwd, setShowNuovoClientePwd] = useState(false)
  const [nuovoClienteAl, setNuovoClienteAl] = useState(
    () => new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10),
  )

  const clientiFiltrati = useMemo(() => {
    const termine = clienteRicerca.trim().toLowerCase()
    return clienti
      .filter((c) => {
        if (clienteStatoFiltro === 'attivi' && c.stato !== 'attivo') return false
        if (clienteStatoFiltro === 'sospesi' && c.stato === 'attivo') return false
        if (!termine) return true
        return (c.nome || '').toLowerCase().includes(termine) || c.cliente_id.toLowerCase().includes(termine)
      })
      .sort((a, b) => {
        const attivoA = a.stato === 'attivo' ? 0 : 1
        const attivoB = b.stato === 'attivo' ? 0 : 1
        if (attivoA !== attivoB) return attivoA - attivoB
        return (a.nome || a.cliente_id).localeCompare(b.nome || b.cliente_id, 'it')
      })
  }, [clienti, clienteRicerca, clienteStatoFiltro])
  const clientiPerPagina = 10
  const pagineClienti = Math.max(1, Math.ceil(clientiFiltrati.length / clientiPerPagina))
  const paginaClientiAttuale = Math.min(clientePagina, pagineClienti)
  const clientiInPagina = clientiFiltrati.slice(
    (paginaClientiAttuale - 1) * clientiPerPagina,
    paginaClientiAttuale * clientiPerPagina,
  )

  const utentiFiltrati = useMemo(() => {
    const termine = utenteRicerca.trim().toLowerCase()
    return (righe ?? [])
      .filter((u) => {
        if (utenteStatoFiltro === 'attivi' && u.bloccato) return false
        if (utenteStatoFiltro === 'sospesi' && !u.bloccato) return false
        if (!termine) return true
        const valori = [
          u.identita,
          u.cliente_id,
          u.cliente_nome,
          u.nome_persona,
          u.cognome,
          u.email_personale,
        ]
        return valori.some((v) => (v || '').toLowerCase().includes(termine))
      })
      .sort((a, b) =>
        (a.cliente_id || '').localeCompare(b.cliente_id || '', 'it') ||
        a.identita.localeCompare(b.identita, 'it')
      )
  }, [righe, utenteRicerca, utenteStatoFiltro])
  const utentiPerPagina = 10
  const pagineUtenti = Math.max(1, Math.ceil(utentiFiltrati.length / utentiPerPagina))
  const paginaUtentiAttuale = Math.min(utentePagina, pagineUtenti)
  const utentiInPagina = utentiFiltrati.slice(
    (paginaUtentiAttuale - 1) * utentiPerPagina,
    paginaUtentiAttuale * utentiPerPagina,
  )

  const ricarica = () => {
    setErrore(null)
    fetch('/api/admin/utenti')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`API error ${r.status}`))))
      .then(
        (j: {
          righe?: UtenteAdmin[]
          clienti?: ClienteAdmin[]
          piani?: PianoAdmin[]
          me?: string | null
        }) => {
          setRighe(j.righe ?? [])
          setClienti(j.clienti ?? [])
          setPiani(j.piani ?? [])
          setMe(j.me ?? null)
        },
      )
      .catch(() => setErrore('elenco utenti non raggiungibile'))
  }

  useEffect(() => {
    ricarica()
  }, [])

  const salva = async (identita: string, password: string | null) => {
    if (!prendi(identita)) return
    setBusy(identita)
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const r = await fetch('/api/admin/utenti/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(password ? { identita, password } : { identita }),
      })
      const j: { ok?: boolean; generata?: boolean; password?: string | null; detail?: string } =
        await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      if (j.generata && j.password) setGenerata({ identita, password: j.password })
      else setMsg(`✅ Password impostata per ${identita}`)
      setRighe((rs) =>
        (rs ?? []).map((u) => (u.identita === identita ? { ...u, accesso_esterno: true } : u)),
      )
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia(identita)
      setBusy(null)
    }
  }

  const copia = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setMsg('📋 Password copiata negli appunti')
    } catch {
      setMsg(null)
    }
  }

  const impersona = async (identita: string) => {
    if (!prendi(identita)) return
    setBusy(identita)
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const r = await fetch('/api/admin/impersona', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identita }),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      // ricarica l'app: da qui si naviga come l'utente assistito
      window.location.assign('/')
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia(identita)
      setBusy(null)
    }
  }

  const creaUtente = async () => {
    if (!prendi('nuovo')) return
    setBusy('nuovo')
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const r = await fetch('/api/admin/utenti', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identita: nuovoEmail.trim(),
          cliente_id: nuovoCliente,
          password: nuovaPwd.trim() || null,
        }),
      })
      const j: { ok?: boolean; generata?: boolean; password?: string | null; detail?: string } =
        await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      if (j.generata && j.password) {
        setGenerata({ identita: nuovoEmail.trim(), password: j.password })
      } else {
        setMsg(`✅ Utente ${nuovoEmail.trim()} creato`)
      }
      setNuovoEmail('')
      setNuovaPwd('')
      ricarica()
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia('nuovo')
      setBusy(null)
    }
  }

  const creaCliente = async () => {
    if (!prendi('nuovo-cliente')) return
    setBusy('nuovo-cliente')
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const r = await fetch('/api/admin/clienti', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nome: nuovoClienteNome.trim(),
          uc_catalog: nuovoClienteCatalog.trim(),
          drive_connection: nuovoClienteDrive.trim() || null,
          identita: nuovoClienteEmail.trim() || null,
          password: nuovoClienteEmail.trim() ? nuovoClientePwd.trim() || null : null,
          valido_al: nuovoClienteAl,
        }),
      })
      const j: {
        ok?: boolean
        cliente_id?: string
        identita?: string | null
        generata?: boolean
        password?: string | null
        detail?: string
      } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      if (j.generata && j.password && j.identita) {
        setGenerata({ identita: j.identita, password: j.password })
      }
      setMsg(
        `✅ Cliente ${j.cliente_id} creato${j.identita ? ` con account ${j.identita}` : ''}`,
      )
      setNuovoClienteNome('')
      setNuovoClienteCatalog('')
      setNuovoClienteDrive('')
      setNuovoClienteEmail('')
      setNuovoClientePwd('')
      ricarica()
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia('nuovo-cliente')
      setBusy(null)
    }
  }

  const elimina = async (identita: string) => {
    if (!prendi(identita)) return
    setBusy(identita)
    setErrore(null)
    setMsg(null)
    setConfermaElimina(null)
    try {
      const r = await fetch('/api/admin/utenti/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identita }),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setMsg(`🗑️ Utente ${identita} eliminato`)
      ricarica()
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia(identita)
      setBusy(null)
    }
  }

  const bloccaUtente = async (identita: string, bloccato: boolean) => {
    setBusy(identita)
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const r = await fetch('/api/admin/utenti/blocca', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identita, bloccato }),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setMsg(
        bloccato
          ? `🟠 Account ${identita} sospeso`
          : `✅ Account ${identita} riattivato`,
      )
      ricarica()
    } catch {
      setErrore('errore di rete')
    } finally {
      setBusy(null)
    }
  }

  // Azioni per cliente: rinnovo piano, sospendi/riattiva abbonamento e
  // sospendi/riattiva l'intero cliente (gestione accesso all'app).
  const azioneCliente = async (
    cliente_id: string,
    azione: 'rinnova' | 'sospendi' | 'riattiva' | 'cliente_attiva' | 'cliente_sospende',
    valido_al?: string,
    piano_id?: string,
  ) => {
    const k = `${cliente_id}:${azione}`
    if (!prendi(k)) return
    setBusy(k)
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const url =
        azione === 'cliente_attiva' || azione === 'cliente_sospende'
          ? '/api/admin/clienti/stato'
          : '/api/admin/abbonamenti'
      const body: Record<string, string> =
        azione === 'cliente_attiva' || azione === 'cliente_sospende'
          ? {
              cliente_id,
              stato: azione === 'cliente_attiva' ? 'attivo' : 'sospeso',
            }
          : {
              cliente_id,
              azione,
              ...(azione === 'rinnova' ? { valido_al: valido_al ?? '' } : {}),
              ...(azione === 'rinnova' && piano_id ? { piano_id } : {}),
            }
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setMsg(
        azione === 'rinnova'
          ? `📅 Piano del cliente ${cliente_id} rinnovato fino al ${valido_al}`
          : azione === 'sospendi'
            ? `⏸️ Abbonamento del cliente ${cliente_id} sospeso`
            : azione === 'riattiva'
              ? `▶️ Abbonamento del cliente ${cliente_id} riattivato`
              : azione === 'cliente_attiva'
                ? `✅ Cliente ${cliente_id} riattivato`
                : `🟠 Cliente ${cliente_id} sospeso`,
      )
      setRinnovoAperto(null)
      ricarica()
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia(k)
      setBusy(null)
    }
  }

  return (
    <div className="admin-workspace">
      <div className="admin-page">
        <div className="admin-header">
          <div>
            <h2>Gestione clienti e utenti</h2>
            <p>Onboarding, credenziali, abbonamenti e accesso</p>
          </div>
          <button className="admin-back" onClick={onExit}>
            ← Torna alle dashboard
          </button>
        </div>

        <div className="admin-tabs" role="tablist">
          <button
            role="tab"
            className={tab === 'clienti' ? 'admin-tab active' : 'admin-tab'}
            onClick={() => setTab('clienti')}
          >
            Clienti
          </button>
          <button
            role="tab"
            className={tab === 'utenti' ? 'admin-tab active' : 'admin-tab'}
            onClick={() => setTab('utenti')}
          >
            Utenti
          </button>
        </div>
        <div className="admin-guida" role="note">
          <b>Cliente</b> è l'organizzazione con il proprio catalogo e abbonamento;{' '}
          <b>utente</b> è la persona che accede con credenziali e vede i dati di un cliente.
          Usa <b>Clienti</b> per onboarding, piano e sospensione dell'organizzazione;
          usa <b>Utenti</b> per account, password, impersonazione e blocco dell'accesso.
        </div>

        {errore && <div className="admin-alert error">{errore}</div>}
        {generata && (
          <div className="admin-alert success">
            <div>
              <b>Password di {generata.identita}</b>
              <code>{generata.password}</code>
              <span>Copiala ora: non verrà mostrata di nuovo.</span>
            </div>
            <button className="etl-btn" onClick={() => void copia(generata.password)}>
              Copia
            </button>
          </div>
        )}
        {msg && <div className="admin-alert info">{msg}</div>}

        {tab === 'clienti' ? (
          <>
            <section className="admin-card create-card">
              <div className="admin-card-head">
                <h3>Nuovo cliente</h3>
                <span>Registra il cliente e, facoltativamente, il suo primo account</span>
              </div>
              <div className="admin-form-grid">
                <label className="profilo-field">
                  <span className="profilo-label">Nome visibile</span>
                  <input
                    className="profilo-input"
                    value={nuovoClienteNome}
                    onChange={(e) => setNuovoClienteNome(e.target.value)}
                    placeholder="Es. Rossi S.r.l."
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Catalogo Unity</span>
                  <input
                    className="profilo-input"
                    value={nuovoClienteCatalog}
                    onChange={(e) => setNuovoClienteCatalog(e.target.value)}
                    placeholder="workspace"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Connessione Google Drive</span>
                  <input
                    className="profilo-input"
                    value={nuovoClienteDrive}
                    onChange={(e) => setNuovoClienteDrive(e.target.value)}
                    placeholder="google_drive_connection_cliente"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Accesso fino al</span>
                  <input
                    className="profilo-input"
                    type="date"
                    value={nuovoClienteAl}
                    onChange={(e) => setNuovoClienteAl(e.target.value)}
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Email primo account (facoltativa)</span>
                  <input
                    className="profilo-input"
                    type="email"
                    value={nuovoClienteEmail}
                    onChange={(e) => setNuovoClienteEmail(e.target.value)}
                    placeholder="admin@client.it"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Password (facoltativa)</span>
                  <PasswordToggleInput
                    value={nuovoClientePwd}
                    onChange={setNuovoClientePwd}
                    show={showNuovoClientePwd}
                    onToggle={() => setShowNuovoClientePwd((v) => !v)}
                    placeholder="vuota = generata"
                  />
                </label>
              </div>
              <div className="admin-action-row">
                <p>
                  ID assegnato automaticamente dal nome visibile. Catalogo e fonti dati devono essere già predisposti; il cliente nasce attivo con abbonamento Base.
                </p>
                <button
                  className="profilo-save"
                  disabled={
                    busy === 'nuovo-cliente' ||
                    !nuovoClienteNome.trim() ||
                    !nuovoClienteCatalog.trim() ||
                    !nuovoClienteAl
                  }
                  onClick={() => void creaCliente()}
                >
                  {busy === 'nuovo-cliente' ? 'Creazione…' : 'Crea cliente'}
                </button>
              </div>
            </section>

            <section className="admin-card admin-clienti">
              <div className="admin-clienti-toolbar">
                <div className="admin-clienti-search">
                  <input
                    className="profilo-input"
                    value={clienteRicerca}
                    onChange={(e) => {
                      setClienteRicerca(e.target.value)
                      setClientePagina(1)
                    }}
                    placeholder="Cerca cliente per nome o ID…"
                    type="search"
                    autoComplete="off"
                  />
                  <select
                    className="profilo-input"
                    value={clienteStatoFiltro}
                    onChange={(e) => {
                      setClienteStatoFiltro(e.target.value as 'tutti' | 'attivi' | 'sospesi')
                      setClientePagina(1)
                    }}
                  >
                    <option value="tutti">Tutti i clienti</option>
                    <option value="attivi">Solo attivi</option>
                    <option value="sospesi">Solo sospesi</option>
                  </select>
                </div>
                <span className="admin-clienti-count">
                  {clientiFiltrati.length} di {clienti.length} clienti
                </span>
              </div>
              {clientiFiltrati.length === 0 ? (
                <div className="admin-empty">Nessun cliente corrisponde ai filtri.</div>
              ) : (
                <div className="admin-clienti-scroll">
                  <table className="admin-clienti-table">
                    <thead>
                      <tr>
                        <th scope="col">Cliente</th>
                        <th scope="col">Stato</th>
                        <th scope="col">Abbonamento</th>
                        <th scope="col">Stato Abbonamento</th>
                        <th scope="col">Validità</th>
                        <th scope="col">Azioni</th>
                      </tr>
                    </thead>
                    <tbody>
                      {clientiInPagina.map((c) => {
                        const kSosp = `${c.cliente_id}:sospendi`
                        const kRiatt = `${c.cliente_id}:riattiva`
                        const kRinn = `${c.cliente_id}:rinnova`
                        const kCliS = `${c.cliente_id}:cliente_sospende`
                        const kCliA = `${c.cliente_id}:cliente_attiva`
                        return (
                          <Fragment key={c.cliente_id}>
                            <tr>
                              <td>
                                <b>{c.nome || c.cliente_id}</b>
                                <span className="entity-sub">{c.cliente_id}</span>
                              </td>
                              <td>
                                <span className={`admin-pill ${c.stato === 'attivo' ? 'ok' : 'bad'}`}>
                                  {c.stato === 'attivo' ? 'Attivo' : 'Sospeso'}
                                </span>
                              </td>
                              <td>{piani.find((p) => p.piano_id === c.piano_id)?.nome || c.piano_id || '—'}</td>
                              <td>
                                <span className={`admin-pill ${c.abbonamento_attivo ? 'ok' : 'warn'}`}>
                                  {c.abbonamento_attivo ? 'Attivo' : 'Non attivo'}
                                </span>
                              </td>
                              <td className="admin-clienti-date">
                                {c.valido_dal && c.valido_al ? `${c.valido_dal} → ${c.valido_al}` : '—'}
                              </td>
                              <td>
                                <div className="admin-clienti-actions">
                                  {rinnovoAperto === c.cliente_id ? (
                                    <button className="etl-btn" onClick={() => setRinnovoAperto(null)}>
                                      Annulla
                                    </button>
                                  ) : (
                                    <button
                                      className="etl-btn success"
                                      disabled={busy === kRinn}
                                      title="Rinnova l'abbonamento"
                                      onClick={() => {
                                        setRinnovoAperto(c.cliente_id)
                                        setRinnovoAl((m) => ({
                                          ...m,
                                          [c.cliente_id]: c.valido_al ?? new Date().toISOString().slice(0, 10),
                                        }))
                                        setRinnovoPiano((m) => ({ ...m, [c.cliente_id]: c.piano_id ?? '' }))
                                      }}
                                    >
                                      Rinnova/Estendi Abbonamento
                                    </button>
                                  )}
                                  {c.stato_abb === 'attivo' || c.abbonamento_attivo ? (
                                    <button
                                      className="etl-btn warn"
                                      disabled={busy === kSosp}
                                      title="Sospendi l'abbonamento"
                                      onClick={() => void azioneCliente(c.cliente_id, 'sospendi')}
                                    >
                                      {busy === kSosp ? '…' : 'Sospendi Abbonamento'}
                                    </button>
                                  ) : (
                                    <button
                                      className="etl-btn success"
                                      disabled={busy === kRiatt}
                                      title="Riattiva l'abbonamento"
                                      onClick={() => void azioneCliente(c.cliente_id, 'riattiva')}
                                    >
                                      {busy === kRiatt ? '…' : 'Riattiva Abbonamento'}
                                    </button>
                                  )}
                                  {c.stato === 'attivo' ? (
                                    <button
                                      className="etl-btn warn"
                                      disabled={busy === kCliS}
                                      title="Sospendi il cliente"
                                      onClick={() => void azioneCliente(c.cliente_id, 'cliente_sospende')}
                                    >
                                      {busy === kCliS ? '…' : 'Sospendi Cliente'}
                                    </button>
                                  ) : (
                                    <button
                                      className="etl-btn success"
                                      disabled={busy === kCliA}
                                      title="Riattiva il cliente"
                                      onClick={() => void azioneCliente(c.cliente_id, 'cliente_attiva')}
                                    >
                                      {busy === kCliA ? '…' : 'Riattiva Cliente'}
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                            {rinnovoAperto === c.cliente_id && (
                              <tr className="admin-clienti-rinnovo">
                                <td colSpan={6}>
                                  <div className="admin-form-inline">
                                    <label className="profilo-field">
                                      <span className="profilo-label">Valido fino al</span>
                                      <input
                                        className="profilo-input"
                                        type="date"
                                        value={rinnovoAl[c.cliente_id] ?? ''}
                                        onChange={(e) =>
                                          setRinnovoAl((m) => ({ ...m, [c.cliente_id]: e.target.value }))
                                        }
                                      />
                                    </label>
                                    <label className="profilo-field">
                                      <span className="profilo-label">Piano</span>
                                      <select
                                        className="profilo-input"
                                        value={rinnovoPiano[c.cliente_id] ?? ''}
                                        onChange={(e) =>
                                          setRinnovoPiano((m) => ({ ...m, [c.cliente_id]: e.target.value }))
                                        }
                                      >
                                        <option value="">— invariato —</option>
                                        {piani
                                          .filter((p) => p.attivo === true || p.attivo === 1)
                                          .map((p) => (
                                            <option key={p.piano_id} value={p.piano_id}>
                                              {p.nome || p.piano_id}
                                            </option>
                                          ))}
                                      </select>
                                    </label>
                                    <button
                                      className="profilo-save"
                                      disabled={busy === kRinn || !(rinnovoAl[c.cliente_id] ?? '').trim()}
                                      onClick={() =>
                                        void azioneCliente(
                                          c.cliente_id,
                                          'rinnova',
                                          (rinnovoAl[c.cliente_id] ?? '').trim(),
                                          (rinnovoPiano[c.cliente_id] ?? '').trim() || undefined,
                                        )
                                      }
                                    >
                                      {busy === kRinn ? '…' : 'Applica'}
                                    </button>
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
              )}
              {pagineClienti > 1 && (
                <div className="admin-clienti-pager">
                  <button
                    className="etl-btn"
                    disabled={paginaClientiAttuale === 1}
                    onClick={() => setClientePagina(paginaClientiAttuale - 1)}
                  >
                    ← Precedente
                  </button>
                  <span>Pagina {paginaClientiAttuale} di {pagineClienti}</span>
                  <button
                    className="etl-btn"
                    disabled={paginaClientiAttuale === pagineClienti}
                    onClick={() => setClientePagina(paginaClientiAttuale + 1)}
                  >
                    Successiva →
                  </button>
                </div>
              )}
            </section>
          </>
        ) : (
          <>
            <section className="admin-card create-card">
              <div className="admin-card-head">
                <h3>Nuovo utente</h3>
                <span>Aggiungi un account a un cliente già registrato</span>
              </div>
              <div className="admin-form-grid">
                <label className="profilo-field">
                  <span className="profilo-label">Email / utenza</span>
                  <input
                    className="profilo-input"
                    type="email"
                    value={nuovoEmail}
                    onChange={(e) => setNuovoEmail(e.target.value)}
                    placeholder="nuovo.utente@email.it"
                    autoComplete="off"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Cliente</span>
                  <select
                    className="profilo-input"
                    value={nuovoCliente}
                    onChange={(e) => setNuovoCliente(e.target.value)}
                  >
                    <option value="">— scegli —</option>
                    {clienti
                      .filter((c) => c.stato === 'attivo')
                      .map((c) => (
                        <option key={c.cliente_id} value={c.cliente_id}>
                          {c.nome || c.cliente_id}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Password (facoltativa)</span>
                  <PasswordToggleInput
                    value={nuovaPwd}
                    onChange={setNuovaPwd}
                    show={showNuovaPwd}
                    onToggle={() => setShowNuovaPwd((v) => !v)}
                    placeholder="vuota = generata"
                  />
                </label>
              </div>
              <div className="admin-action-row">
                <p>Minimo 8 caratteri; lasciando vuoto il campo viene generata una password temporanea.</p>
                <button
                  className="profilo-save"
                  disabled={busy === 'nuovo' || !nuovoEmail.trim() || !nuovoCliente}
                  onClick={() => void creaUtente()}
                >
                  {busy === 'nuovo' ? 'Creazione…' : 'Crea utente'}
                </button>
              </div>
            </section>

            <section className="admin-card admin-clienti">
              <div className="admin-clienti-toolbar">
                <div className="admin-clienti-search">
                  <input
                    className="profilo-input"
                    value={utenteRicerca}
                    onChange={(e) => {
                      setUtenteRicerca(e.target.value)
                      setUtentePagina(1)
                    }}
                    placeholder="Cerca per email, cliente, nome o cognome…"
                    type="search"
                    autoComplete="off"
                  />
                  <select
                    className="profilo-input"
                    value={utenteStatoFiltro}
                    onChange={(e) => {
                      setUtenteStatoFiltro(e.target.value as 'tutti' | 'attivi' | 'sospesi')
                      setUtentePagina(1)
                    }}
                  >
                    <option value="tutti">Tutti gli utenti</option>
                    <option value="attivi">Solo attivi</option>
                    <option value="sospesi">Solo sospesi</option>
                  </select>
                </div>
                <span className="admin-clienti-count">
                  {utentiFiltrati.length} di {(righe ?? []).length} utenti
                </span>
              </div>

              {righe === null ? (
              <p className="etl-msg">Caricamento utenti…</p>
            ) : utentiFiltrati.length === 0 ? (
              <div className="admin-empty">Nessun utente corrisponde ai filtri.</div>
            ) : (
              <div className="admin-clienti-scroll">
                <table className="admin-clienti-table">
                  <thead>
                    <tr>
                      <th scope="col">Utente</th>
                      <th scope="col">Cliente</th>
                      <th scope="col">Stato</th>
                      <th scope="col">Accesso</th>
                      <th scope="col">Scadenza</th>
                      <th scope="col">Azioni</th>
                    </tr>
                  </thead>
                  <tbody>
                    {utentiInPagina.map((u) => {
                      return (
                        <Fragment key={u.identita}>
                          <tr>
                            <td>
                              <b>{u.identita}</b>
                              {(u.nome_persona || u.cognome) && (
                                <span className="entity-sub">
                                  {[u.nome_persona, u.cognome].filter(Boolean).join(' ')}
                                </span>
                              )}
                            </td>
                            <td>
                              <b>{u.cliente_nome || u.cliente_id}</b>
                              <span className="entity-sub">{u.cliente_id}</span>
                            </td>
                            <td>
                              <span className={`admin-pill ${u.bloccato ? 'bad' : 'ok'}`}>
                                {u.bloccato ? 'Sospeso' : 'Attivo'}
                              </span>
                            </td>
                            <td>{u.accesso_esterno ? 'Password configurata' : 'Nessuna password'}</td>
                            <td className="admin-clienti-date">{u.valido_al || '—'}</td>
                            <td>
                              <div className="admin-clienti-actions">
                                {passwordAperto === u.identita ? (
                                  <button
                                    className="etl-btn"
                                    disabled={busy === u.identita}
                                    onClick={() => setPasswordAperto(null)}
                                  >
                                    Annulla
                                  </button>
                                ) : (
                                  <button
                                    className="etl-btn"
                                    disabled={busy === u.identita}
                                    title="Cambia o genera la password"
                                    onClick={() => setPasswordAperto(u.identita)}
                                  >
                                    Cambia/Genera password
                                  </button>
                                )}
                                <button
                                  className="etl-btn"
                                  disabled={busy === u.identita || !u.accesso_esterno}
                                  onClick={() => void impersona(u.identita)}
                                  title="Sessione di supporto con i dati di questo cliente"
                                >
                                  Accedi come
                                </button>
                                {me === u.identita ? (
                                  <button className="etl-btn" disabled title="Non puoi bloccare il tuo account">
                                    Blocco non disponibile
                                  </button>
                                ) : u.bloccato ? (
                                  <button
                                    className="etl-btn"
                                    disabled={busy === u.identita}
                                    onClick={() => void bloccaUtente(u.identita, false)}
                                  >
                                    {busy === u.identita ? '…' : 'Sblocca utente'}
                                  </button>
                                ) : (
                                  <button
                                    className="etl-btn warn"
                                    disabled={busy === u.identita}
                                    onClick={() => void bloccaUtente(u.identita, true)}
                                  >
                                    {busy === u.identita ? '…' : 'Blocca utente'}
                                  </button>
                                )}
                                {me === u.identita ? (
                                  <button className="etl-btn" disabled title="Non puoi eliminare il tuo account">
                                    Eliminazione non disponibile
                                  </button>
                                ) : confermaElimina === u.identita ? (
                                  <>
                                    <button
                                      className="etl-btn danger"
                                      disabled={busy === u.identita}
                                      onClick={() => void elimina(u.identita)}
                                    >
                                      {busy === u.identita ? '…' : 'Conferma eliminazione'}
                                    </button>
                                    <button className="etl-btn" onClick={() => setConfermaElimina(null)}>
                                      Annulla
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    className="etl-btn danger"
                                    disabled={busy === u.identita}
                                    onClick={() => setConfermaElimina(u.identita)}
                                  >
                                    Elimina utente
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                          {passwordAperto === u.identita && (
                            <tr className="admin-clienti-rinnovo">
                              <td colSpan={6}>
                                <AdminPasswordRow
                                  identita={u.identita}
                                  busy={busy === u.identita}
                                  onGenera={() => void salva(u.identita, null)}
                                  onSalva={(pwd) => void salva(u.identita, pwd)}
                                />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {pagineUtenti > 1 && (
              <div className="admin-clienti-pager">
                <button
                  className="etl-btn"
                  disabled={paginaUtentiAttuale === 1}
                  onClick={() => setUtentePagina(paginaUtentiAttuale - 1)}
                >
                  ← Precedente
                </button>
                <span>Pagina {paginaUtentiAttuale} di {pagineUtenti}</span>
                <button
                  className="etl-btn"
                  disabled={paginaUtentiAttuale === pagineUtenti}
                  onClick={() => setUtentePagina(paginaUtentiAttuale + 1)}
                >
                  Successiva →
                </button>
              </div>
            )}
            </section>
          </>
        )}
      </div>
    </div>
  )
}

// Precarica i dati in background quando l'utente si prepara a navigare:
// hover/focus, senza attendere il click e senza bloccare l'interfaccia.
function prewarmPage(t: Tipo) {
  if (t === 'overview') {
    void ensureClientCache('/api/overview').catch(() => {})
    void ensureClientCache('/api/scadenze').catch(() => {})
    return
  }
  if (t === 'stipendio' || t === 'estratti_conto') {
    void ensureClientCache(`/api/bollette?tipo=${t}`).catch(() => {})
    return
  }
  void ensureClientCache(`/api/bollette?tipo=${t}`).catch(() => {})
  void ensureClientCache('/api/anomalie').catch(() => {})
  void ensureClientCache(`/api/budget?fonte=${t}`).catch(() => {})
}

function App() {
  const queryClient = useQueryClient()
  // Voci della sidebar: solo le fonti attive del cliente (config nel volume
  // config/clienti, lo stesso JSON dei notebook del framework ETL).
  const [navFonti, setNavFonti] = useState<Tipo[]>(() => readNavFontiCache() ?? DEFAULT_NAV)
  // True se /api/fonti non risponde E non c'è una lista nota in localStorage:
  // la navigazione resta quella predefinita (tutte le fonti con dashboard) e
  // va segnalato all'utente.
  const [fontiFallback, setFontiFallback] = useState(false)
  const [fontiOpen, setFontiOpen] = useState(false)

  // Fonti attive + stato piano via TanStack Query (cache con
  // stale-while-revalidate e retry al posto dell'effetto con fetch raw).
  const fontiQ = useFonti()
  const fontiStato = fontiQ.data ?? null

  // Derivazione della sidebar dal payload: salvata anche in localStorage così
  // la navigazione è subito corretta al caricamento successivo.
  useEffect(() => {
    const f = fontiQ.data
    if (!f) return
    const attive = (f.fonti ?? [])
      .filter((x) => x.dashboard)
      .map((x) => x.fonte as Tipo)
    setNavFonti(attive)
    writeNavFontiCache(attive)
  }, [fontiQ.data])
  useEffect(() => {
    // Con una lista già nota (localStorage) la navigazione resta valida:
    // il banner avvisa solo chi non ha mai ricevuto il config del cliente.
    if (fontiQ.isError && !readNavFontiCache()) setFontiFallback(true)
  }, [fontiQ.isError])
  const [tipo, setTipo] = useState<Tipo>('overview')
  // Remonta la dashboard attiva dopo un run ETL con nuovi dati (refresh
  // automatico: la cache backend è già invalidata per le fonti toccate)
  const [refreshTick, setRefreshTick] = useState(0)
  const [etlOpen, setEtlOpen] = useState(false)
  const [revOpen, setRevOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [adminOpen, setAdminOpen] = useState(false)
  const [profiloOpen, setProfiloOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)

  // Query di stato dell'app (TanStack Query): badge revisione (queryKey sul
  // refreshTick così si ricalcola dopo un run ETL), probe admin/profilo,
  // banner impersonazione e gate abbonamento (fail-open: errore = null).
  // Rimpiazzano i cinque useEffect con fetch raw: cache, retry e abort
  // automatici, nessuno stato intermedio a mano.
  const revCount = useRevisioneCount(refreshTick).data?.n ?? null
  const isAdmin = useAdminCheck().data ?? false
  const impersonato = useSessione().data?.impersonato ?? null
  const hasProfilo = useProfiloCheck().data ?? false
  const abbonamento = useAbbonamento().data ?? null

  // Navigazione mobile: il menu resta un pannello a scomparsa e non scorre
  // il contenuto sotto il vetro. Escape e overlay hanno lo stesso effetto.
  useEffect(() => {
    if (!mobileMenuOpen) return
    document.body.style.overflow = 'hidden'
    const chiudi = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false)
    }
    window.addEventListener('keydown', chiudi)
    return () => {
      document.body.style.overflow = ''
      window.removeEventListener('keydown', chiudi)
    }
  }, [mobileMenuOpen])

  // Un run ETL con nuovi dati invalida le cache lato client (clientCache per
  // le dashboard e TanStack Query per badge/abbonamento/fonti): la dashboard
  // rimontata non deve mostrare il payload precedente.
  useEffect(() => {
    if (refreshTick) {
      clearClientCache()
      void queryClient.invalidateQueries()
    }
  }, [refreshTick])

  // (Badge revisione, probe admin, sessione, profilo e gate abbonamento sono
  // ora query TanStack — vedi useRevisioneCount/useAdminCheck/useSessione/
  // useProfiloCheck/useAbbonamento in hooks/queries.ts.)

  const ricontrollaAbbonamento = () => {
    void queryClient.invalidateQueries({ queryKey: ['abbonamento'] })
  }

  // Logout attendibile: la POST deve completare PRIMA del redirect, altrimenti
  // la navigazione abortisce la richiesta e la sessione (o l'impersonazione)
  // resta valida e /login rimanda indietro all'app. ?esci=1 forza /login a
  // mostrarsi SEMPRE, anche se residuasse una sessione.
  const esciApp = async () => {
    try {
      await fetch('/api/logout', { method: 'POST' })
    } catch {
      /* il redirect a /login gestisce comunque l'uscita */
    }
    window.location.assign('/login?esci=1')
  }

  // Popup di blocco: abbonamento scaduto/non attivo → l'app non è utilizzabile.
  if (abbonamento && !abbonamento.attivo) {
    const dettaglio =
      abbonamento.motivo === 'scaduto'
        ? `Il piano «${abbonamento.piano_id ?? '—'}» è scaduto il ${abbonamento.valido_al ?? '—'}.`
        : abbonamento.motivo === 'non_iniziato'
          ? `Il piano «${abbonamento.piano_id ?? '—'}» non è ancora attivo: inizia il ${abbonamento.valido_dal ?? '—'}.`
          : abbonamento.motivo === 'nessun_abbonamento'
            ? 'Nessun abbonamento configurato per questo cliente.'
            : abbonamento.motivo === 'account_bloccato'
              ? 'Il tuo account è stato sospeso dall’amministrazione: contatta l’assistenza per riattivare l’accesso.'
              : `Il piano «${abbonamento.piano_id ?? '—'}» non è attivo (stato: ${abbonamento.stato ?? '—'}).`
    return (
      <div className="abbonamento-block">
        <div className="abbonamento-card">
          <div className="abbonamento-icon">🔒</div>
          <h1>Abbonamento non attivo</h1>
          <p>
            {dettaglio}
            <br />
            Rinnova l'abbonamento per riattivare le dashboard. I tuoi dati
            restano al sicuro.
          </p>
          <div className="abbonamento-actions">
            <button className="profilo-save" onClick={ricontrollaAbbonamento}>
              🔄 Ricontrolla
            </button>
            {abbonamento.user_auth && (
              <button className="profilo-logout" onClick={esciApp}>
                Esci
              </button>
            )}
          </div>
        </div>
      </div>
    )
  }

  const terminaImpersonazione = async () => {
    try {
      await fetch('/api/admin/impersona/stop', { method: 'POST' })
    } catch {
      /* il reload rimuove comunque il banner */
    }
    window.location.assign('/')
  }

  return (
    <div className="shell">
      <header className="mobile-shell-bar">
        <span className="mobile-brand">🪙 Finanze</span>
        <button
          type="button"
          className="mobile-menu-btn"
          aria-label="Apri menu di navigazione"
          aria-expanded={mobileMenuOpen}
          onClick={() => setMobileMenuOpen((v) => !v)}
        >
          ☰
        </button>
      </header>
      {mobileMenuOpen && (
        <div className="mobile-menu-overlay" onClick={() => setMobileMenuOpen(false)} aria-hidden="true" />
      )}
      <aside
        className={`sidebar${collapsed ? ' sidebar-collapsed' : ''}${mobileMenuOpen ? ' mobile-open' : ''}`}
      >
        <div className="sidebar-header">
          <span className="sidebar-logo">🪙</span>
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
            className={`nav-item${!adminOpen && tipo === 'overview' ? ' nav-item-active' : ''}`}
            onClick={() => {
              setAdminOpen(false)
              setTipo('overview')
              setMobileMenuOpen(false)
            }}
            onPointerEnter={() => prewarmPage('overview')}
            onFocus={() => prewarmPage('overview')}
            title="Overview Entrate e Uscite"
          >
            <span className="nav-icon">📈</span>
            <span className="nav-label">Overview</span>
          </button>
          {navFonti.map((t) => navMetaOf(t) && (


            <button
              key={t}
              className={`nav-item${!adminOpen && tipo === t ? ' nav-item-active' : ''}`}
              onClick={() => {
                setAdminOpen(false)
                setTipo(t)
                setMobileMenuOpen(false)
              }}
              onPointerEnter={() => prewarmPage(t)}
              onFocus={() => prewarmPage(t)}
              title={navMetaOf(t)!.titolo}
            >
              <span className="nav-icon">{navMetaOf(t)!.icona}</span>
              <span className="nav-label">{navMetaOf(t)!.navLabel}</span>
            </button>
          ))}


        </nav>
        <div className={`nav-group${menuOpen ? ' nav-group-open' : ''}`}>
          <button
            className={`nav-item nav-etl nav-group-toggle${menuOpen ? ' nav-item-active' : ''}`}
            onClick={() => setMenuOpen(!menuOpen)}
            title="Azioni: revisione documenti, esportazione, elaborazione ETL, profilo, gestione utenti e uscita"
            aria-expanded={menuOpen}
          >
            <span className="nav-icon">☰</span>
            <span className="nav-label">
              Azioni
              {revCount != null && revCount > 0 && !menuOpen && (
                <span className="rev-badge">{revCount}</span>
              )}
            </span>
            <span className="nav-caret">{menuOpen ? '▾' : '▸'}</span>
          </button>
          {menuOpen && (
            <div className="nav-group-items">
              <button
                className="nav-item nav-etl"
                onClick={() => {
                  setMobileMenuOpen(false)
                  setRevOpen(true)
                }}
                title="Documenti estratti in attesa di conferma: finché non sono confermati non compaiono nelle dashboard (i rigettati restano esclusi)"
              >
                <span className="nav-icon">🧾</span>
                <span className="nav-label">
                  Da revisionare
                  {revCount != null && revCount > 0 && <span className="rev-badge">{revCount}</span>}
                </span>
              </button>
              <button
                className={`nav-item nav-etl${exportOpen ? ' nav-item-active' : ''}`}
                onClick={() => {
                  setMobileMenuOpen(false)
                  setExportOpen(true)
                }}
                title="Esporta la dashboard corrente in PDF, i dati in Excel o entrambi"
              >
                <span className="nav-icon">📤</span>
                <span className="nav-label">Esporta</span>
              </button>
              <button
                className={`nav-item nav-etl${etlOpen ? ' nav-item-active' : ''}`}
                onClick={() => {
                  setMobileMenuOpen(false)
                  setEtlOpen(true)
                }}
                title="Lancia l'elaborazione ETL (01 Estrazione → 02 Trasformazione; la view è allineata in coda al 02)"
              >
                <span className="nav-icon">⚙️</span>
                <span className="nav-label">Elaborazione</span>
              </button>
              <button
                className={`nav-item nav-etl${fontiOpen ? ' nav-item-active' : ''}`}
                onClick={() => {
                  setMobileMenuOpen(false)
                  setFontiOpen(true)
                }}
                title="Attiva e disattiva le fonti del tuo cliente; il limite attivazioni dipende dal piano"
              >
                <span className="nav-icon">🔌</span>
                <span className="nav-label">Fonti</span>
              </button>
              {isAdmin && (
                <button
                  className={`nav-item nav-etl${adminOpen ? ' nav-item-active' : ''}`}
                  onClick={() => {
                    setMobileMenuOpen(false)
                    setAdminOpen(true)
                  }}
                  title="Pagina dedicata alla gestione di clienti, utenti, abbonamenti e credenziali (solo admin)"
                >
                  <span className="nav-icon">🛠️</span>
                  <span className="nav-label">Gestione</span>
                </button>
              )}
              {hasProfilo && (
                <button
                  className={`nav-item nav-etl${profiloOpen ? ' nav-item-active' : ''}`}
                  onClick={() => {
                    setMobileMenuOpen(false)
                    setProfiloOpen(true)
                  }}
                  title="I dati del tuo account: cliente, piano e gestione della tua password"
                >
                  <span className="nav-icon">👤</span>
                  <span className="nav-label">Profilo</span>
                </button>
              )}
              <button
                className="nav-item nav-etl"
                onClick={esciApp}
                title="Esci dall'app: chiude la sessione e torna alla pagina di accesso"
              >
                <span className="nav-icon">🚪</span>
                <span className="nav-label">Esci</span>
              </button>
            </div>
          )}
        </div>
      </aside>
      <main className="content">
        <OfflineBanner />
        {impersonato && (
          <div
            style={{
              margin: '0 0 8px 0',
              padding: '6px 10px',
              background: '#e2f0ff',
              borderRadius: 6,
              fontSize: 13,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            🎭 <span>Accesso assistito: stai vedendo i dati di <b>{impersonato.utente}</b>
            {impersonato.admin ? ` (attivato dall'admin ${impersonato.admin})` : ''}.</span>
            <button className="etl-btn" onClick={() => void terminaImpersonazione()}>
              Termina
            </button>
          </div>
        )}
        {fontiFallback && (
          <div
            style={{
              margin: '0 0 8px 0',
              padding: '6px 10px',
              background: '#fff3cd',
              borderRadius: 6,
              fontSize: 13,
            }}
          >
            ⚠️ Config fonti non raggiungibile: navigazione predefinita (le fonti attive del cliente non sono state caricate).
          </div>
        )}
        {(fontiStato?.fonti_eccessive ?? 0) > 0 && (
          <div className="fonti-downgrade-banner">
            <span>
              ⚠️ Il tuo piano {fontiStato?.piano?.nome ?? fontiStato?.piano?.piano_id} consente {fontiStato?.piano?.max_fonti} fonti attive, ma ne hai {fontiStato?.fonti_attive}. Disattiva {fontiStato?.fonti_eccessive} fonti in eccesso per continuare a usare l'app.
            </span>
            <button className="etl-btn" onClick={() => setFontiOpen(true)}>
              Gestisci fonti
            </button>
          </div>
        )}
        {adminOpen ? (
          <AdminUtentiPanel onExit={() => setAdminOpen(false)} />
        ) : tipo === 'overview' ? (
          <OverviewDashboard
            key={`overview-${refreshTick}`}
            onNavigate={setTipo}
            daRevisionare={revCount}
            onOpenRevisione={() => setRevOpen(true)}
          />
        ) : tipo === 'stipendio' ? (
          <StipendioDashboard key={`stipendio-${refreshTick}`} />
        ) : tipo === 'estratti_conto' ? (
          <EstrattiContoDashboard key={`estratti_conto-${refreshTick}`} />
        ) : (
          <Dashboard key={`${tipo}-${refreshTick}`} tipo={tipo} />
        )}
      </main>
      {exportOpen && (
        <ExportPanel onClose={() => setExportOpen(false)} fontiDisponibili={navFonti} />
      )}
      {etlOpen && (
        <EtlPanel
          onClose={() => setEtlOpen(false)}
          fontiDisponibili={navFonti}
          tipo={tipo}
          onRefresh={() => setRefreshTick((t) => t + 1)}
        />
      )}
      {revOpen && (
        <RevisionPanel
          onClose={() => setRevOpen(false)}
          onChanged={() => void queryClient.invalidateQueries({ queryKey: ['revisione'] })}
        />
      )}
      {fontiOpen && (
        <FontiPanel
          initialStato={fontiStato}
          onClose={() => setFontiOpen(false)}
          onFontiChanged={() => {
            void queryClient.invalidateQueries({ queryKey: ['fonti'] })
            setRefreshTick((t) => t + 1)
          }}
        />
      )}
      {profiloOpen && <ProfiloPanel onClose={() => setProfiloOpen(false)} />}
    </div>
  )
}

export default App 