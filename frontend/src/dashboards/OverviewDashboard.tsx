// Estratta da App.tsx: la pagina iniziale dell'app (entrate e uscite da
// tutte le fonti), caricata on demand (React.lazy) da App.tsx con fallback
// di caricamento. Contiene i tipi e gli helper usati SOLO dall'Overview
// (righe, scadenze, confronto periodi, budget consuntivo, obiettivi) e il
// popup "Da pagare / scadute"; i delta di confronto sono in ./shared.tsx,
// i formattatori e le chiavi di granularità (granKey/granLabel) in
// ../lib/format.

import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Bar, Doughnut, Line } from '../charts'
import type { ChartData, ChartOptions } from '../charts'
import { Chip } from '../components/Chip'
import { Select } from '../components/Select'
import { apiFetch } from '../lib/api'
import {
  msgErroreQuery,
  useBudgetConsumo,
  useConfronto,
  useObiettivi,
  useOverview,
  useScadenze,
} from '../hooks/queries'
import type { Tipo } from '../types'
import {
  catColorOf,
  dateFmt,
  decFmt,
  eur,
  granKey,
  granLabel,
  MESI,
  monthLabel,
  num,
} from '../lib/format'
import { CONFIG, Delta, deltaEuro, deltaEuroOpt } from './shared'
import { proiezioneBudget } from '../lib/budget'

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
  // true quando il tetto complessivo non è impostato e il valore è la stima
  // dai budget delle fonti (mensili interi + 1/12 degli annuali)
  derivato?: boolean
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
// Obiettivi di risparmio (backend routers/obiettivi.py): il Risparmiato è
// SEMPRE manuale — somma dei versamenti inseriti dall'utente (nessun
// calcolo dai movimenti del conto).
interface ObiettivoVersamento {
  id: string
  data: string
  importo_eur: number
  note?: string | null
  tipo: string
}
interface Obiettivo {
  id: string
  nome: string
  importo_target_eur: number
  data_inizio: string
  data_target: string
  note?: string | null
  risparmiato_eur: number
  n_versamenti: number
  ultimo_versamento?: string | null
  versamenti: ObiettivoVersamento[]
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

export default function OverviewDashboard({
  onNavigate,
  daRevisionare,
  onOpenRevisione,
}: {
  onNavigate: (t: Tipo) => void
  daRevisionare: number | null
  onOpenRevisione: () => void
}) {
  const queryClient = useQueryClient()
  // Overview via TanStack Query (unica cache client dell'app).
  const ovdQ = useOverview<OverviewResponse>()
  const data = ovdQ.data ?? null
  const loading = ovdQ.isPending && !data
  const error = data ? null : msgErroreQuery(ovdQ.error)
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
  // Scadenze dei documenti (prossima scadenza, da pagare/scadute): query
  // indipendente, un errore non blocca l'overview (rows null → n.d.).
  const scadQ = useScadenze<ScadenzaRow>()
  const scadenzeRows = scadQ.data?.righe ?? null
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
  // Query attiva del confronto (periodi serializzati + raggruppamento): il
  // bottone Confronta e i chip aggiornano questo stato, il fetch è reactive
  // e la chiave cache un periodo alla volta (5 minuti, come prima).
  const [confrontoQuery, setConfrontoQuery] = useState<{
    periodi: string
    raggruppa: 'fonte' | 'categoria'
  }>(() => ({
    periodi: defaultPeriodiConfronto(),
    raggruppa: 'fonte',
  }))
  const confrontoQ = useConfronto<ConfrontoResponse>(
    confrontoQuery.periodi,
    confrontoQuery.raggruppa,
  )
  const confrontoDati = confrontoQ.data ?? null
  const confrontoLoading = confrontoQ.isPending && !!confrontoQuery.periodi
  const confrontoErrore = confrontoDati ? null : msgErroreQuery(confrontoQ.error)
  // Blocco "Confronto periodi custom": chiuso di default, si apre col toggle
  // nella card; i 2 periodi preimpostati restano in memoria anche chiuso.
  const [confrontoCustomOpen, setConfrontoCustomOpen] = useState(false)
  // Budget consuntivo: mese di riferimento (default mese corrente) e
  // ordinamento della tabella per fonte (utilizzo dal più alto, stato
  // critico prima, oppure fonte A-Z).
  const [budgetAnno, setBudgetAnno] = useState(() => new Date().getFullYear())
  const [budgetMese, setBudgetMese] = useState(() => new Date().getMonth() + 1)
  const [budgetOrdina, setBudgetOrdina] = useState<'utilizzo' | 'stato' | 'fonte'>('utilizzo')
  // Consuntivo del mese scelto via TanStack Query: la chiave (anno+mese)
  // riscarica da sola quando cambiano i Select.
  const budgetQ = useBudgetConsumo<BudgetConsumoResponse>(budgetAnno, budgetMese)
  const budgetConsumo = budgetQ.data ?? null
  const budgetLoading = budgetQ.isPending
  const budgetErrore = msgErroreQuery(budgetQ.error)
  // Impostazione del budget complessivo del mese (POST /api/budget senza
  // fonte = 'totale'): il tetto autonomo non è impostabile dalla card di
  // nessuna fonte, senza questo form residuo e utilizzo restano n.d.
  const [budgetTotInput, setBudgetTotInput] = useState('')
  const [budgetTotBusy, setBudgetTotBusy] = useState(false)
  const [budgetTotMsg, setBudgetTotMsg] = useState<string | null>(null)
  // Obiettivi di risparmio (elenco + form di creazione) via TanStack Query:
  // le mutazioni qui sotto invalidano la chiave ['obiettivi'] e l'elenco si
  // ricarica da solo.
  const obiettiviQ = useObiettivi<ObiettiviResponse>()
  const obiettiviDati = obiettiviQ.data ?? null
  const obiettiviLoading = obiettiviQ.isPending
  const obiettiviErrore = msgErroreQuery(obiettiviQ.error)
  const [obiettivoNome, setObiettivoNome] = useState('')
  const [obiettivoImporto, setObiettivoImporto] = useState('')
  const [obiettivoData, setObiettivoData] = useState('')
  const [obiettiviBusy, setObiettiviBusy] = useState(false)
  // Modifica di una riga esistente (✎): null = form in creazione. Il ✎ riempie
  // il form con i valori dell'obiettivo e il bottone diventa Salva; Dal (data
  // inizio), Note e Risparmiato (totale) si editano solo in modifica.
  const [obiettivoEditId, setObiettivoEditId] = useState<string | null>(null)
  const [obiettivoInizio, setObiettivoInizio] = useState('')
  const [obiettivoNote, setObiettivoNote] = useState('')
  // Totale Risparmiato in modifica: vuoto = lascia invariato, numero = totale
  // voluto (il backend scrive la rettifica sul registro dei versamenti).
  const [obiettivoRisparsiato, setObiettivoRisparsiato] = useState('')
  // Importo iniziale alla creazione (opzionale): primo versamento.
  const [obiettivoIniziale, setObiettivoIniziale] = useState('')
  // Versamenti per obiettivo (▸/▾ espande la riga): form di aggiunta con
  // data, importo e nota — il Risparmiato lo decide l'utente.
  const [obiettivoAperto, setObiettivoAperto] = useState<string | null>(null)
  const [versamentoData, setVersamentoData] = useState(() => new Date().toISOString().slice(0, 10))
  const [versamentoImporto, setVersamentoImporto] = useState('')
  const [versamentoNote, setVersamentoNote] = useState('')
  const [versamentoBusy, setVersamentoBusy] = useState(false)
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

  // (Overview e scadenze sono query TanStack: si caricano da sole al mount,
  // con cache 5 minuti e invalidazione coerente dopo ETL/pagamenti.)

  // Righe del selettore dei periodi custom: modifica di un campo, aggiunta
  // (massimo 4, come il backend) e rimozione (minimo 1). La serializzazione
  // avviene al click su Confronta o sui chip di raggruppamento.
  const setPeriodoConfronto = (i: number, campo: 'da' | 'a', v: string) =>
    setConfrontoPeriodi((righe) => righe.map((r, j) => (j === i ? { ...r, [campo]: v } : r)))
  const aggiungiPeriodoConfronto = () =>
    setConfrontoPeriodi((righe) => (righe.length < 4 ? [...righe, { da: '', a: '' }] : righe))
  const rimuoviPeriodoConfronto = (i: number) =>
    setConfrontoPeriodi((righe) => (righe.length > 1 ? righe.filter((_, j) => j !== i) : righe))

  // (Overview, scadenze, confronto, budget consuntivo e obiettivi sono
  // query TanStack: si caricano da sole, la chiave anno+mese riscarica al
  // cambio dei Select e le mutazioni invalidano le chiavi colpite.)

  // Mutazioni obiettivi: la query si invalida e si ricarica da sola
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
      const iniziale = num(obiettivoIniziale)
      await apiFetch('/api/obiettivi', {
        method: 'POST',
        body: {
          nome,
          importo_target_eur: target,
          data_target: obiettivoData,
          risparmiato_iniziale_eur: iniziale > 0 ? iniziale : undefined,
        },
      })
      void queryClient.invalidateQueries({ queryKey: ['obiettivi'] })
      setObiettivoNome('')
      setObiettivoImporto('')
      setObiettivoData('')
      setObiettivoIniziale('')
      notificaObiettivi('obiettivo creato')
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
      void queryClient.invalidateQueries({ queryKey: ['obiettivi'] })
    } catch (e) {
      notificaObiettivi(
        e instanceof Error ? e.message : 'errore eliminazione obiettivo',
        'err'
      )
    } finally {
      setObiettiviBusy(false)
    }
  }
  // ✎ di una riga: il form di creazione si riempie con i valori attuali
  // (nome, target, data target, data inizio, note) e passa in modalità
  // modifica; la riga in modifica è evidenziata e il ✎ resta inattivo.
  const iniziaModifica = (o: Obiettivo) => {
    setObiettivoEditId(o.id)
    setObiettivoNome(o.nome)
    setObiettivoImporto(String(o.importo_target_eur))
    setObiettivoData(o.data_target)
    setObiettivoInizio(o.data_inizio)
    setObiettivoNote(o.note ?? '')
    setObiettivoRisparsiato(String(o.risparmiato_eur))
    setObiettiviMsg(null)
  }
  // Annulla la modifica: form vuoto e bottone torna ad Aggiungi.
  const annullaModifica = () => {
    setObiettivoEditId(null)
    setObiettivoNome('')
    setObiettivoImporto('')
    setObiettivoData('')
    setObiettivoInizio('')
    setObiettivoNote('')
    setObiettivoRisparsiato('')
  }
  // PUT di salvataggio: i campi assenti restano invariati lato backend; la
  // query ['obiettivi'] si invalida e la tabella si ricarica da sola.
  const salvaObiettivo = async () => {
    const id = obiettivoEditId
    const nome = obiettivoNome.trim()
    const target = num(obiettivoImporto)
    if (!id || !nome || !obiettivoData || target <= 0) {
      notificaObiettivi('nome, importo e data target sono obbligatori', 'err')
      return
    }
    setObiettiviBusy(true)
    setObiettiviMsg(null)
    try {
      await apiFetch('/api/obiettivi', {
        method: 'PUT',
        body: {
          id,
          nome,
          importo_target_eur: target,
          data_inizio: obiettivoInizio || undefined,
          data_target: obiettivoData,
          note: obiettivoNote.trim(),
          // Totale Risparmiato voluto: vuoto = invariato, numero = totale
          // (il backend scrive una rettifica nel registro dei versamenti).
          risparmiato_eur: obiettivoRisparsiato.trim() === '' ? undefined : num(obiettivoRisparsiato),
        },
      })
      void queryClient.invalidateQueries({ queryKey: ['obiettivi'] })
      annullaModifica()
      notificaObiettivi('obiettivo aggiornato')
    } catch (e) {
      notificaObiettivi(
        e instanceof Error ? e.message : 'errore modifica obiettivo',
        'err'
      )
    } finally {
      setObiettiviBusy(false)
    }
  }
  // Aggiunta di un versamento (transazione di risparmio) all'obiettivo aperto:
  // il Risparmiato è la somma dei versamenti, niente calcoli automatici.
  const aggiungiVersamento = async (obiettivoId: string) => {
    const imp = num(versamentoImporto)
    if (!imp) {
      notificaObiettivi("l'importo del versamento non può essere 0", 'err')
      return
    }
    setVersamentoBusy(true)
    setObiettiviMsg(null)
    try {
      await apiFetch('/api/obiettivi/versamenti', {
        method: 'POST',
        body: {
          obiettivo_id: obiettivoId,
          data: versamentoData,
          importo_eur: imp,
          note: versamentoNote.trim(),
        },
      })
      void queryClient.invalidateQueries({ queryKey: ['obiettivi'] })
      setVersamentoImporto('')
      setVersamentoNote('')
      notificaObiettivi('versamento aggiunto')
    } catch (e) {
      notificaObiettivi(
        e instanceof Error ? e.message : 'errore aggiunta versamento',
        'err'
      )
    } finally {
      setVersamentoBusy(false)
    }
  }
  const eliminaVersamento = async (id: string) => {
    setVersamentoBusy(true)
    setObiettiviMsg(null)
    try {
      await apiFetch(`/api/obiettivi/versamenti?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
      void queryClient.invalidateQueries({ queryKey: ['obiettivi'] })
    } catch (e) {
      notificaObiettivi(
        e instanceof Error ? e.message : 'errore eliminazione versamento',
        'err'
      )
    } finally {
      setVersamentoBusy(false)
    }
  }

  // Salvataggio/azzera del budget complessivo del mese (fonte 'totale'):
  // dopo il POST la chiave ['budget-consumo', anno, mese] viene invalidata e
  // le mini-card (budget, speso, residuo, utilizzo) si ricalcolano da sole.
  const salvaBudgetTotale = async (valRaw?: string) => {
    if (budgetTotBusy) return
    const val = (valRaw ?? budgetTotInput).trim()
    setBudgetTotBusy(true)
    setBudgetTotMsg(null)
    try {
      const j = await apiFetch<{ budget_eur?: number | null }>('/api/budget', {
        method: 'POST',
        body: {
          anno: budgetAnno,
          mese: budgetMese,
          budget_eur: val === '' ? null : Number(val.replace(',', '.')),
        },
      })
      setBudgetTotInput('')
      setBudgetTotMsg(
        j.budget_eur != null ? '✅ Budget complessivo salvato' : '✅ Budget complessivo rimosso',
      )
      void queryClient.invalidateQueries({ queryKey: ['budget-consumo', budgetAnno, budgetMese] })
    } catch (e) {
      setBudgetTotMsg(`❌ ${e instanceof Error ? e.message : 'errore di rete'}`)
    } finally {
      setBudgetTotBusy(false)
    }
  }

  // Budget consuntivo: riepilogo complessivo del MESE a mini-card (budget,
  // speso, residuo, utilizzo con barra colorata per stato) — distinto dai
  // budget delle singole fonti, non ne è la somma — poi la tabella per fonte
  // con barra di utilizzo, stato in pill, proiezioni del periodo in corso e
  // righe cliccabili (drill-down alla dashboard della fonte).
  const renderBudgetConsumo = () => {
    const bdati = budgetConsumo
    if (!bdati) return null
    const tot = bdati.totale
    const pillCls = (stato: string) =>
      stato === 'superato' ? 'bad' : stato === 'vicino' ? 'warn' : stato === 'sotto' ? 'ok' : 'mute'
    const barCls = (stato: string) =>
      stato === 'superato' ? 'barra-budget-over' : stato === 'vicino' ? 'barra-budget-warn' : ''
    const pctBar = (pct: number | null) => `${Math.min(100, Math.max(0, pct ?? 0))}%`
    // Ordinamento: utilizzo dal più alto (i sforamenti saltano fuori subito),
    // stato (superati, poi vicini, poi senza budget), oppure fonte A-Z.
    const ordineStato: Record<string, number> = { superato: 0, vicino: 1, senza_budget: 2, sotto: 3 }
    const righe = [...bdati.righe].sort((a, b) => {
      if (budgetOrdina === 'fonte') return a.fonte.localeCompare(b.fonte, 'it')
      if (budgetOrdina === 'stato')
        return (
          (ordineStato[a.stato] ?? 9) - (ordineStato[b.stato] ?? 9) ||
          a.fonte.localeCompare(b.fonte, 'it')
        )
      return (b.utilizzo_pct ?? -1) - (a.utilizzo_pct ?? -1) || a.fonte.localeCompare(b.fonte, 'it')
    })
    // Etichetta/icona della fonte (il backend normalizza i nomi allo stile
    // della UI) e drill-down alla dashboard dedicata.
    const cfgFonte = (fonte: string) =>
      (CONFIG as Record<string, { icona: string; navLabel: string } | undefined>)[fonte]
    // Proiezione della riga: stima a fine periodo + importo/giorno residuo,
    // SOLO se il mese/anno selezionato è quello in corso (con giorni restanti).
    const proiezione = (r: BudgetConsumoRiga) =>
      proiezioneBudget({
        speso: r.speso_eur ?? 0,
        budget: r.budget_eur,
        annuale: r.tipo === 'annuale',
        anno: bdati.anno,
        mese: bdati.mese,
      })
    return (
      <>
        <div className="budget-totale">
          <div className="budget-totale-item">
            <span>
              Budget complessivo — {MESI[bdati.mese - 1]} {bdati.anno}
            </span>
            <b>{tot.budget_eur !== null ? eur(tot.budget_eur) : 'n.d.'}</b>
            {tot.derivato && (
              <span className="hint nw">stima dai budget delle fonti (annuali ÷ 12)</span>
            )}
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
        <p className="budget-totale-note hint">
          Il tetto complessivo impostato è autonomo sulle uscite del mese; se non lo imposti, la
          card mostra la stima dai budget delle fonti (mensili + 1/12 degli annuali).
        </p>
        <div className="budget-edit">
          <input
            value={budgetTotInput}
            onChange={(e) => setBudgetTotInput(e.target.value)}
            placeholder={`tetto € su tutte le uscite di ${MESI[bdati.mese - 1]} ${bdati.anno}`}
            inputMode="decimal"
            aria-label="Budget complessivo del mese in euro"
            title="Imposta o azzera il tetto complessivo del mese selezionato (fonte 'totale'): non è la somma dei budget delle fonti"
          />
          <button
            className="etl-btn rev-btn"
            disabled={budgetTotBusy || budgetTotInput.trim() === ''}
            onClick={() => void salvaBudgetTotale()}
          >
            {budgetTotBusy ? '⏳' : 'Imposta'}
          </button>
          {tot.budget_eur !== null && (
            <button
              className="etl-btn rev-btn rev-btn-reject"
              disabled={budgetTotBusy}
              onClick={() => void salvaBudgetTotale('')}
            >
              Azzera
            </button>
          )}
          {budgetTotMsg && <span className="kpi-sub">{budgetTotMsg}</span>}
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
                <th
                  title="Stima della spesa a fine periodo e importo medio ancora spendibile al giorno. Vale solo per il mese in corso ed è una proiezione, non un dato consuntivo."
                >
                  Proiezione
                </th>
              </tr>
            </thead>
            <tbody>
              {righe.map((r) => {
                const cfg = cfgFonte(r.fonte)
                const p = proiezione(r)
                return (
                  <tr
                    key={r.fonte}
                    className={cfg ? 'budget-riga-click' : undefined}
                    style={cfg ? { cursor: 'pointer' } : undefined}
                    title={cfg ? 'Clic per aprire la dashboard della fonte' : undefined}
                    onClick={cfg ? () => onNavigate(r.fonte as Tipo) : undefined}
                  >
                    <td className="wrap">{cfg ? `${cfg.icona} ${cfg.navLabel}` : r.fonte}</td>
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
                    <td>
                      {p ? (
                        <span
                          className="hint nw"
                          title={`Proiezione del periodo in corso (stima, non dato consuntivo): ≈ ${eur(p.stimaFinePeriodo)} a fine periodo, ${eur(p.giornalieroResiduo ?? 0)}/giorno ancora spendibili per ${p.giorniResidui} giorni.`}
                        >
                          ≈ {eur(p.stimaFinePeriodo)}
                          {p.giornalieroResiduo !== null ? ` · ${eur(p.giornalieroResiduo)}/g` : ''}{' '}
                          <span className="hint">(stima)</span>
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                )
              })}
              {!bdati.righe.length && (
                <tr>
                  <td colSpan={8}>nessun budget né spesa nel mese</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </>
    )
  }

  // Obiettivi di risparmio: barra di progresso con percentuale (colore per
  // stato), stato in pill, azioni di modifica (✎, riempie il form sopra) e
  // eliminazione per riga; la riga in modifica è evidenziata. Il ▸ espande i
  // versamenti (transazioni di risparmio) con form di aggiunta ed eliminazione
  // per voce: il Risparmiato è sempre la somma dei versamenti.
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
              <th></th>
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
              <Fragment key={o.id}>
                <tr
                  style={obiettivoEditId === o.id ? { background: '#eef2ff' } : undefined}
                >
                  <td>
                    <button
                      type="button"
                      className="filter-reset confronto-periodo-del"
                      onClick={() => setObiettivoAperto(obiettivoAperto === o.id ? null : o.id)}
                      aria-label={`Versamenti di ${o.nome}`}
                      aria-expanded={obiettivoAperto === o.id}
                      title="Mostra/nascondi i versamenti dell'obiettivo"
                    >
                      {obiettivoAperto === o.id ? '▾' : '▸'}
                    </button>
                  </td>
                  <td className="wrap">{o.nome}</td>
                  <td className="right">{eur(o.importo_target_eur)}</td>
                  <td className="right">
                    <span
                      className="nw"
                      title={`Somma dei versamenti inseriti (${o.n_versamenti} voci): nessun calcolo automatico`}
                    >
                      {eur(o.risparmiato_eur)} <span className="hint">({o.n_versamenti})</span>
                    </span>
                  </td>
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
                      disabled={obiettiviBusy || obiettivoEditId === o.id}
                      onClick={() => iniziaModifica(o)}
                      aria-label={`Modifica obiettivo ${o.nome}`}
                      title="Modifica obiettivo (nome, target, date, note, risparmiato totale)"
                    >
                      ✎
                    </button>{' '}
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
                {obiettivoAperto === o.id && (
                  <tr className="detail-row">
                    <td colSpan={8}>
                      <div className="detail">
                        <div className="obiettivi-form">
                          <label className="obiettivi-field obiettivi-field-data">
                            <span>Data</span>
                            <input
                              type="date"
                              value={versamentoData}
                              onChange={(e) => setVersamentoData(e.target.value)}
                            />
                          </label>
                          <label className="obiettivi-field obiettivi-field-importo">
                            <span>Importo €</span>
                            <input
                              type="number"
                              step="0.01"
                              value={versamentoImporto}
                              onChange={(e) => setVersamentoImporto(e.target.value)}
                              placeholder="es. 200 (negativo = prelievo)"
                              title="Versamento di risparmio: si somma al Risparmiato; un valore negativo è un prelievo"
                            />
                          </label>
                          <label className="obiettivi-field obiettivi-field-nome">
                            <span>Nota</span>
                            <input
                              type="text"
                              value={versamentoNote}
                              onChange={(e) => setVersamentoNote(e.target.value)}
                              placeholder="opzionale"
                            />
                          </label>
                          <button
                            type="button"
                            className="etl-btn"
                            disabled={versamentoBusy || !versamentoImporto.trim()}
                            onClick={() => void aggiungiVersamento(o.id)}
                          >
                            {versamentoBusy ? '…' : '+ Versamento'}
                          </button>
                        </div>
                        <div className="table-wrapper">
                          <table className="bollette-table">
                            <thead>
                              <tr>
                                <th>Data</th>
                                <th className="right">Importo</th>
                                <th>Nota</th>
                                <th></th>
                              </tr>
                            </thead>
                            <tbody>
                              {o.versamenti.map((v) => (
                                <tr key={v.id}>
                                  <td className="nw">{dateFmt(v.data)}</td>
                                  <td className="right">{eur(v.importo_eur)}</td>
                                  <td className="wrap">
                                    {v.tipo === 'rettifica' && (
                                      <span className="hint" title="Voce creata impostando il totale Risparmiato con ✎">rettifica</span>
                                    )}{' '}
                                    {v.tipo === 'iniziale' && (
                                      <span className="hint" title="Importo iniziale dichiarato alla creazione dell'obiettivo">iniziale</span>
                                    )}{' '}
                                    {v.note ?? ''}
                                  </td>
                                  <td>
                                    <button
                                      type="button"
                                      className="filter-reset confronto-periodo-del"
                                      disabled={versamentoBusy}
                                      onClick={() => void eliminaVersamento(v.id)}
                                      aria-label="Elimina versamento"
                                      title="Elimina versamento"
                                    >
                                      ✕
                                    </button>
                                  </td>
                                </tr>
                              ))}
                              {!o.versamenti.length && (
                                <tr>
                                  <td colSpan={4}>nessun versamento: il Risparmiato è 0</td>
                                </tr>
                              )}
                            </tbody>
                          </table>
                        </div>
                        <p className="hint">
                          Il Risparmiato è la somma dei versamenti: lo inserisci tu, nessun calcolo
                          automatico. Per portarlo direttamente a un totale usa ✎ → campo Risparmiato
                          €: viene scritta una rettifica in questo elenco.
                        </p>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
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
      // Chiavi dei mesi di riferimento MoM/YoY: servono nel render per dire
      // QUALE mese manca quando il delta non è calcolabile.
      prevKey: chiavePrec,
      yoyKey: chiaveYoY,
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
      // Le query colpite (bollette della fonte e scadenze) si invalidano e la
      // riga si toglie subito dalla cache: il memo scadenze si ricalcola,
      // il refetch in background porta i dati definitivi dal server.
      void queryClient.invalidateQueries({ queryKey: ['bollette', fonteTipo] })
      void queryClient.invalidateQueries({ queryKey: ['scadenze'] })
      queryClient.setQueryData<{ righe?: ScadenzaRow[] }>(['scadenze'], (d) => ({
        ...d,
        righe: (d?.righe ?? []).filter((x) => !(x.fonte === p.fonte && x.bk === p.bk)),
      }))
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

  if (error)
    return (
      <div className="app">
        <div className="topbar">
          <div>
            <h1>📈 Overview Entrate e Uscite</h1>
            <p className="subtitle">caricamento dati fallito</p>
          </div>
        </div>
        <div className="etl-msg etl-err">⚠️ {error}</div>
      </div>
    )

  if (loading)
    return (
      <div className="app">
        <div className="topbar">
          <div>
            <h1>📈 Overview Entrate e Uscite</h1>
            <p className="subtitle">caricamento…</p>
          </div>
        </div>
        <div className="loading">Caricamento overview da Unity Catalog…</div>
      </div>
    )

  return (
    <div className="app">
      <div className="topbar">
        <div>
          <h1>📈 Overview Entrate e Uscite</h1>
          <p className="subtitle">
            {filtered.length} righe · {periodoRange ? `${dateFmt(periodoRange.da)} — ${dateFmt(periodoRange.a)}` : 'n.d.'}
          </p>
        </div>
      </div>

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

      {/* --- KPI hero: spesa del mese, prossima scadenza, da pagare, --- */}
      {/* --- top aumenti, alert aperti, stato elaborazione PDF --- */}
      <section className="hero-grid">
        {mom && (
          <div className="kpi kpi-hero">
            <span
              className="kpi-label"
              title="Spesa (uscite) del mese corrente tra i documenti confermati; se il mese corrente non ha ancora dati, l'ultimo mese con dati"
            >
              Spesa {mom.isCorrente ? 'mese corrente' : `mese ${monthLabel(mom.lastKey)}`}
            </span>
            <span className="kpi-value">{mom.last.esiste ? eur(mom.last.uscite) : 'n.d.'}</span>
            <span className="kpi-sub">
              vs mese prec.:{' '}
              {mom.dPrev.uscite.abs === null ? (
                <span className="delta-nd">
                  n.d.{' '}
                  {!mom.last.esiste
                    ? '(mese senza dati)'
                    : `(nessun dato a ${monthLabel(mom.prevKey)})`}
                </span>
              ) : (
                <Delta d={mom.dPrev.uscite} />
              )}
            </span>
            <span className="kpi-sub">
              vs anno prec.:{' '}
              {mom.dYoy.uscite.abs === null ? (
                <span className="delta-nd">
                  n.d.{' '}
                  {!mom.last.esiste
                    ? '(mese senza dati)'
                    : `(nessun dato a ${monthLabel(mom.yoyKey)})`}
                </span>
              ) : (
                <Delta d={mom.dYoy.uscite} />
              )}
            </span>
          </div>
        )}

        {scadenze &&
          (scadenze.prossima ? (
            <div
              className={`kpi kpi-hero kpi-click${(scadenze.giorniProssima ?? 0) < 0 ? ' kpi-hero-bad' : ''}`}
              onClick={() => scadenze.prossima && onNavigate(scadenze.prossima.fonte as Tipo)}
              title="Clic per aprire la dashboard della fonte"
            >
              <span
                className="kpi-label"
                title="Il documento da pagare con la scadenza più vicina; se non ce ne sono di future, la scaduta più recente. Solo lo stato pagamento decide se è pagata"
              >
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
          {!mom.last.esiste ? (
            <span className="kpi-value kpi-value-sm">n.d. (mese senza dati)</span>
          ) : !mom.prev ? (
            <span className="kpi-value kpi-value-sm">
              n.d. (nessun dato a {monthLabel(mom.prevKey)})
            </span>
          ) : topAumenti.length === 0 ? (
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
          <span className="kpi-label">Stato elaborazione documenti</span>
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
                value={meseConfronto}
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
                <th>Metrica</th>
                <th className="right">{monthLabel(mom.lastKey)}</th>
                <th className="right">MoM ({monthLabel(mom.prev ? `${mom.prev.anno}-${String(mom.prev.mese).padStart(2, '0')}` : '')})</th>
                <th className="right">YoY ({monthLabel(mom.yoy ? `${mom.yoy.anno}-${String(mom.yoy.mese).padStart(2, '0')}` : '')})</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['Entrate', mom.last.entrate, mom.prev?.entrate ?? null, mom.yoy?.entrate ?? null, true],
                  ['Uscite', mom.last.uscite, mom.prev?.uscite ?? null, mom.yoy?.uscite ?? null, false],
                  ['Netto', mom.last.entrate - mom.last.uscite, mom.prev ? mom.prev.entrate - mom.prev.uscite : null, mom.yoy ? mom.yoy.entrate - mom.yoy.uscite : null, true],
                ] as [string, number | null, number | null, number | null, boolean][]
              ).map(([label, attuale, prec, yoy, goodUp]) => (
                <tr key={label}>
                  <td>{label}</td>
                  <td className="right">{mom.last.esiste ? eur(attuale as number) : 'n.d.'}</td>
                  <td className="right">
                    <span className="hint nw">{prec === null ? 'n.d.' : eur(prec)}</span>{' '}
                    <Delta d={deltaEuroOpt(mom.last.esiste ? (attuale as number) : null, prec)} goodUp={goodUp} />
                  </td>
                  <td className="right">
                    <span className="hint nw">{yoy === null ? 'n.d.' : eur(yoy)}</span>{' '}
                    <Delta d={deltaEuroOpt(mom.last.esiste ? (attuale as number) : null, yoy)} goodUp={goodUp} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {confrontoCustomOpen && (
          <div id="confronto-custom" className="confronto-sub">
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
                    setConfrontoQuery({
                      periodi: serializePeriodiConfronto(confrontoPeriodi),
                      raggruppa: 'fonte',
                    })
                  }}
                >
                  Fonte
                </Chip>{' '}
                <Chip
                  active={confrontoRaggruppa === 'categoria'}
                  onClick={() => {
                    setConfrontoRaggruppa('categoria')
                    setConfrontoQuery({
                      periodi: serializePeriodiConfronto(confrontoPeriodi),
                      raggruppa: 'categoria',
                    })
                  }}
                >
                  Categoria
                </Chip>{' '}
                <button
                  type="button"
                  className="etl-btn"
                  disabled={confrontoLoading || !confrontoPeriodi.some((r) => r.da)}
                  onClick={() =>
                    setConfrontoQuery({
                      periodi: serializePeriodiConfronto(confrontoPeriodi),
                      raggruppa: confrontoRaggruppa,
                    })
                  }
                >
                  {confrontoLoading ? 'Calcolo…' : 'Confronta'}
                </button>
              </div>
            </div>
            <div className="confronto-periodi">
              {confrontoPeriodi.map((r, i) => (
                <div key={i} className="confronto-periodo">
                  <span className="confronto-periodo-n" aria-hidden="true">
                    {i + 1}
                  </span>
                  <input
                    type="month"
                    value={r.da}
                    onChange={(e) => setPeriodoConfronto(i, 'da', e.target.value)}
                    aria-label={`Periodo ${i + 1}: mese iniziale`}
                  />
                  <span className="confronto-periodo-sep" aria-hidden="true">
                    →
                  </span>
                  <input
                    type="month"
                    value={r.a}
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

      <section className="card confronto-card">
        <div className="confronto-head">
          <h3>
            Budget vs speso{' '}
            <span className="hint">
              consuntivo per fonte sul totale di ogni fonte (clic su una riga per aprire la sua
              dashboard); le fonti annuali confrontano l'intero anno
            </span>
          </h3>
          <div className="budget-picker">
            <label className="month-picker">
              <span>Ordina per</span>
              <Select
                value={budgetOrdina}
                options={[
                  { value: 'utilizzo', label: 'Utilizzo (dal più alto)' },
                  { value: 'stato', label: 'Stato (prima i superati)' },
                  { value: 'fonte', label: 'Fonte (A-Z)' },
                ]}
                onChange={(v) => setBudgetOrdina(v as 'utilizzo' | 'stato' | 'fonte')}
                ariaLabel="Ordinamento della tabella budget vs speso"
              />
            </label>
            <label className="month-picker">
              <span>Anno</span>
              <Select
                value={String(budgetAnno)}
                options={Array.from({ length: 6 }, (_, i) => new Date().getFullYear() - i).map((y) => ({
                  value: String(y),
                  label: String(y),
                }))}
                onChange={(v) => setBudgetAnno(Number(v))}
                ariaLabel="Anno del consuntivo budget"
              />
            </label>
            <label className="month-picker">
              <span>Mese</span>
              <Select
                value={String(budgetMese)}
                options={MESI.map((m, i) => ({ value: String(i + 1), label: m }))}
                onChange={(v) => setBudgetMese(Number(v))}
                ariaLabel="Mese del consuntivo budget"
              />
            </label>
          </div>
        </div>
        {budgetErrore && <p className="hint">{budgetErrore}</p>}
        {budgetLoading && <p className="hint">calcolo in corso…</p>}
        {renderBudgetConsumo()}
      </section>

      <section className="card confronto-card">
        <div className="confronto-head">
          <h3>
            Obiettivi di risparmio{' '}
            <span className="hint">il Risparmiato lo inserisci tu: versamenti (▸ per riga) o totale con ✎</span>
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
          {!obiettivoEditId && (
            <label className="obiettivi-field obiettivi-field-importo">
              <span>Risparmiato iniziale €</span>
              <input
                type="number"
                step="0.01"
                min="0"
                value={obiettivoIniziale}
                onChange={(e) => setObiettivoIniziale(e.target.value)}
                placeholder="opzionale"
                title="Primo versamento: il Risparmiato parte da qui (sempre manuale)"
              />
            </label>
          )}
          {obiettivoEditId && (
            <>
              <label className="obiettivi-field obiettivi-field-data">
                <span>Dal</span>
                <input
                  type="date"
                  value={obiettivoInizio}
                  onChange={(e) => setObiettivoInizio(e.target.value)}
                  title="Data di inizio dell'obiettivo (solo riferimento: il Risparmiato è manuale)"
                />
              </label>
              <label className="obiettivi-field obiettivi-field-nome">
                <span>Note</span>
                <input
                  type="text"
                  value={obiettivoNote}
                  onChange={(e) => setObiettivoNote(e.target.value)}
                  placeholder="opzionali"
                />
              </label>
              <label className="obiettivi-field obiettivi-field-importo">
                <span>Risparmiato €</span>
                <input
                  type="number"
                  step="0.01"
                  value={obiettivoRisparsiato}
                  onChange={(e) => setObiettivoRisparsiato(e.target.value)}
                  placeholder="totale attuale"
                  title="Totale Risparmiato voluto: se diverso dall'attuale viene scritta una rettifica nell'elenco dei versamenti; vuoto = lascia invariato"
                />
              </label>
            </>
          )}
          <button
            type="button"
            className="etl-btn"
            onClick={() => void (obiettivoEditId ? salvaObiettivo() : creaObiettivo())}
            disabled={obiettiviBusy || !obiettivoNome.trim() || !obiettivoData}
          >
            {obiettiviBusy ? '…' : obiettivoEditId ? 'Salva' : 'Aggiungi'}
          </button>
          {obiettivoEditId && (
            <button
              type="button"
              className="etl-btn"
              onClick={annullaModifica}
              disabled={obiettiviBusy}
            >
              Annulla
            </button>
          )}
        </div>
        {obiettiviErrore && <p className="hint">{obiettiviErrore}</p>}
        {obiettiviLoading && <p className="hint">caricamento…</p>}
        {obiettiviMsg && (
          <div className={`toast ${obiettiviMsgTipo === 'err' ? 'toast-err' : ''}`} role="status" aria-live="polite">
            {obiettiviMsgTipo === 'err' ? '⚠️ ' : '✓ '}{obiettiviMsg}
          </div>
        )}
        {renderObiettivi()}
      </section>

      <section className="grid">
        <div className="card card-wide">
          <h3>
            Trend per {gran}{' '}
            <span className="hint">(entrata/uscita per periodo, netto e YoY)</span>
          </h3>
          <div className="filter-group">
            {(['mese', 'trimestre', 'anno'] as ('mese' | 'trimestre' | 'anno')[]).map((g) => (
              <Chip key={g} active={gran === g} onClick={() => setGran(g)}>
                {g === 'mese' ? 'Mese' : g === 'trimestre' ? 'Trimestre' : 'Anno'}
              </Chip>
            ))}
          </div>
          <div className="chart-container">
            <Bar data={trendData as ChartData<'bar'>} options={trendOptions as ChartOptions<'bar'>} />
          </div>
        </div>

        <div className="card">
          <h3>Per categoria</h3>
          <div className="filter-group">
            {(['uscite', 'entrate'] as ('uscite' | 'entrate')[]).map((m) => (
              <Chip key={m} active={catMode === m} onClick={() => setCatMode(m)}>
                {m === 'uscite' ? 'Uscite' : 'Entrate'}
              </Chip>
            ))}
          </div>
          {catTop.length > 0 ? (
            <div className="chart-container">
              <Doughnut data={catData as ChartData<'doughnut'>} options={catOptions as ChartOptions<'doughnut'>} />
            </div>
          ) : (
            <div className="empty">Nessun dato</div>
          )}
        </div>

        <div className="card">
          <h3>Andamento</h3>
          <div className="chart-container">
            <Line data={lineData as ChartData<'line'>} options={lineOptions as ChartOptions<'line'>} />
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
            <input
              type="date"
              value={colDal}
              onChange={(e) => { setColDal(e.target.value); setPage(1) }}
            />
          </label>
          <label className="table-filter">
            <span>Al</span>
            <input
              type="date"
              value={colAl}
              onChange={(e) => { setColAl(e.target.value); setPage(1) }}
            />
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
                <th onClick={() => toggleSort('data_movimento')} style={{ cursor: 'pointer' }}>
                  Data {sortKey === 'data_movimento' ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                </th>
                <th onClick={() => toggleSort('categoria')} style={{ cursor: 'pointer' }}>
                  Categoria {sortKey === 'categoria' ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                </th>
                <th onClick={() => toggleSort('descrizione')} style={{ cursor: 'pointer' }}>
                  Descrizione {sortKey === 'descrizione' ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                </th>
                <th className="right" onClick={() => toggleSort('importo_eur')} style={{ cursor: 'pointer' }}>
                  Importo {sortKey === 'importo_eur' ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
                </th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {righePagina.map((r, idx) => {
                const fi = FONTE_INFO[r.fonte]
                const isEntrata = r.tipo === 'entrata'
                return (
                  <tr key={`${pagina}-${idx}-${r.file_path}`}>
                    <td>{dateFmt(r.data_movimento)}</td>
                    <td className="wrap">
                      {fi ? (
                        <button
                          className="badge badge-cat badge-cat-click"
                          style={{ '--c': catColorOf(r.sottocategoria || r.categoria) } as CSSProperties}
                          title="Clic per aprire la dashboard della fonte"
                          onClick={() => onNavigate(fi.pagina)}
                        >
                          <span className="badge-cat-dot" aria-hidden="true" />
                          {fi.icona} {fi.label}
                        </button>
                      ) : (
                        <span
                          className="badge badge-cat"
                          style={{ '--c': catColorOf(r.categoria) } as CSSProperties}
                        >
                          <span className="badge-cat-dot" aria-hidden="true" />
                          {badgeCat(r)}
                        </span>
                      )}
                    </td>
                    <td className="wrap">
                      {(r.descrizione || '').slice(0, 80)}
                      {(r.descrizione || '').length > 80 ? '…' : ''}
                    </td>
                    <td
                      className="right"
                      style={{
                        color: isEntrata ? '#2e9e5b' : '#d63d5e',
                        fontWeight: 600,
                      }}
                    >
                      {isEntrata ? '↑' : '↓'} {eur(num(r.importo_eur))}
                    </td>
                    <td>
                      {r.file_path && (
                        <a className="doc-link" href={r.file_path} target="_blank" rel="noopener noreferrer">
                          📄
                        </a>
                      )}
                    </td>
                  </tr>
                )
              })}
              {!righePagina.length && (
                <tr>
                  <td colSpan={5}>nessuna riga con i filtri correnti</td>
                </tr>
              )}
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
              value={String(pageSize)}
              onChange={(v) => {
                setPageSize(Number(v))
                setPage(1)
              }}
              ariaLabel="Numero di righe per pagina"
            options={[
              [10, '10'],
              [25, '25'],
              [50, '50'],
              [100, '100'],
              [250, '250'],
              [999999, 'Tutti'],
            ].map(([v, l]) => ({ value: String(v), label: String(l) }))}
          />
          </label>
        </div>
      </section>

      <p className="footer">
        Fonte: Unity Catalog — workspace.cur.vw_overview_entrate_uscite
        {data?.generated_at ? ` · generato il ${dateFmt(data.generated_at)}` : ''}
      </p>
    </div>
  )
}
