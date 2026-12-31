// Estratta da App.tsx: caricata on demand (React.lazy) quando si naviga su
// una delle otto fonti con dashboard dedicata (luce, gas, acqua, TARI,
// condominio, ACI, internet, assicurazioni). CONFIG, delta e variazioni sono
// in ./shared.tsx.

import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Bar, Doughnut } from '../charts'
import type { ChartData, ChartOptions } from '../charts'
import { Chip } from '../components/Chip'
import { Select } from '../components/Select'
import { msgErroreQuery, useAnomalieVerificate, useBollette, useBudgetFonte } from '../hooks/queries'
import type { ApiResponse, Bolletta, Voce } from '../types'
import { dateFmt, decFmt, eur, MESI, monthLabel, num, PALETTE } from '../lib/format'
import { anniBudget, consuntivoBudget, STATO_BUDGET_LABEL } from '../lib/budget'
import { CONFIG, Delta, deltaEuro, deltaEuroOpt, giorniFatturati, variazioniBolletta } from './shared'
import type { BudgetRow } from './shared'

export default function Dashboard({ tipo }: { tipo: 'luce' | 'gas' | 'acqua' | 'tari' | 'condominio' | 'aci' | 'internet' | 'assicurazioni' }) {
  const cfg = CONFIG[tipo]
  const queryClient = useQueryClient()
  // Dati della fonte via TanStack Query (unica cache client dell'app): il
  // remount serve il payload in cache e riscarica in background se stantio.
  const bolQ = useBollette<ApiResponse>(tipo)
  const data = bolQ.data ?? null
  const loading = bolQ.isPending && !data
  const error = data ? null : msgErroreQuery(bolQ.error)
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
  // (Le mutazioni pagamento aggiornano direttamente la cache TanStack con
  // setQueryData: la race fetch-stale del vecchio stato locale non esiste più.)
  // Errore dell'ultima verifica anomalia, mostrato sulla card: prima un
  // fallimento del salvataggio era del tutto invisibile (sembrava che il
  // pulsante non facesse nulla) — ora si vede il motivo (status HTTP e detail).
  const [anomErrore, setAnomErrore] = useState<string | null>(null)
  const [mostraVerificate, setMostraVerificate] = useState(false)
  // Periodo del budget della fonte, ESPLICITO e selezionabile: mese per le
  // fonti mensili, anno per quelle annuali. Default = periodo corrente;
  // MAI dedotto dai dati filtrati o dal confronto.
  const [budgetAnno, setBudgetAnno] = useState(() => new Date().getFullYear())
  const [budgetMese, setBudgetMese] = useState(() => new Date().getMonth() + 1)
  // Budget di QUESTA fonte (da /api/budget?fonte=tipo): card con speso,
  // residuo, utilizzo e stato per il periodo scelto.
  // (budgetRighe è derivata dalla query TanStack, niente stato locale.)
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
        // Le scadenze dipendono dallo stato pagamento: invalidate (refetch
        // in background se l'overview è montata). La fonte si aggiorna in
        // cache (setQueryData, senza consumare la quota dei refresh manuali).
        void queryClient.invalidateQueries({ queryKey: ['scadenze'] })
        const oggi = new Date().toISOString().slice(0, 10)
        queryClient.setQueryData<ApiResponse>(['bollette', tipo], (d) =>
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
        void queryClient.invalidateQueries({ queryKey: ['scadenze'] })
      } else {
        setConfermaTuttiMsg(`⚠️ salvataggio non riuscito (HTTP ${r.status}${j?.detail ? `: ${j.detail}` : ''})`)
        return
      }
      const oggi = new Date().toISOString().slice(0, 10)
      queryClient.setQueryData<ApiResponse>(['bollette', tipo], (d) =>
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
        // La lista verificata torna dal server al prossimo refetch; lo
        // stato locale ottimistico copre nel frattempo.
        void queryClient.invalidateQueries({ queryKey: ['anomalie'] })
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

  // Anomalie verificate via TanStack Query: la risposta si applica SOLO se
  // non ci sono già verifiche locali (una verifica appena cliccata con query
  // lenta non deve essere sovrascritta). In caso di errore il Set resta
  // quello che c'è (o vuoto): nessuna esclusione, tutte le anomalie restano
  // visibili (fail-safe).
  const anomQ = useAnomalieVerificate()
  useEffect(() => {
    const j = anomQ.data
    if (j)
      setAnomVerificate((s) =>
        s
          ? s
          : new Set((j.righe ?? []).map((r) => `${r.fonte}|${r.bk ?? ''}|${r.tipo_anomalia}`)),
      )
  }, [anomQ.data])

  // Budget della fonte via TanStack Query (errore non bloccante: la card
  // mostra n.d., come il vecchio fallback a righe vuote).
  const budgetFonteQ = useBudgetFonte<BudgetRow>(tipo)
  // In un proprio useMemo: l'inizializzazione condizionale inline cambiava
  // l'identità di budgetRighe a ogni render, invalidando di continuo i memo
  // del budget (warning react-hooks/exhaustive-deps in CI) e ricalcolandoli.
  const budgetRighe = useMemo(
    () =>
      budgetFonteQ.data
        ? budgetFonteQ.data.righe ?? []
        : budgetFonteQ.isError
          ? []
          : null,
    [budgetFonteQ.data, budgetFonteQ.isError],
  )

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
    const last = perMese.get(lastKey)!
    // Chiave del mese (y, m) con gestione del cambio d'anno.
    const meseKey = (y: number, m: number): string => {
      const yy = y + Math.floor((m - 1) / 12)
      const mm = (((m - 1) % 12) + 12) % 12 + 1
      return `${yy}-${String(mm).padStart(2, '0')}`
    }
    // Fatturazione non mensile (es. bollette bimestrali): il mese precedente e
    // lo stesso mese dell'anno prima possono non avere bollette, e il confronto
    // risultava n.d. Senza inventare dati: il "prec." diventa l'ultimo mese
    // CON DATI entro 3 mesi, lo YoY il mese con dati più vicino dell'anno
    // prima (stesso mese, poi ±1 per i bimestri sfasati). L'intestazione della
    // tabella mostra sempre il mese effettivamente usato: nessun fallback
    // silenzioso; senza dati entro la finestra resta n.d.
    let prevKey: string | null = null
    let yoyKey: string | null = null
    if (annuale) {
      prevKey = String(annoUltimo - 1)
      yoyKey = prevKey
    } else {
      for (let k = 1; k <= 3 && !prevKey; k++) {
        const key = meseKey(annoUltimo, meseUltimo - k)
        if (perMese.has(key)) prevKey = key
      }
      for (const k of [0, -1, 1]) {
        const key = meseKey(annoUltimo - 1, meseUltimo + k)
        if (!yoyKey && perMese.has(key)) yoyKey = key
      }
    }
    const prev = prevKey ? (perMese.get(prevKey) ?? null) : null
    const yoy = yoyKey ? (perMese.get(yoyKey) ?? null) : null
    const prevAdiacente =
      annuale || prevKey === null || prevKey === meseKey(annoUltimo, meseUltimo - 1)
    const yoyEsatto =
      annuale || yoyKey === null || yoyKey === meseKey(annoUltimo - 1, meseUltimo)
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
      prevKey,
      yoyKey,
      prevAdiacente,
      yoyEsatto,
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

  // Budget della fonte per il periodo scelto (budgetAnno/budgetMese):
  // mese per le fonti mensili, ANNO per ACI/Acqua/Assicurazioni/
  // condominio/TARI. Il consuntivo (speso, residuo, utilizzo, stato e
  // proiezioni) è calcolato da lib/budget sul TOTALE della fonte — TUTTI i
  // documenti del payload (data.header), NON filtered — così i filtri
  // fornitore/fornitura/anno non lo alterano mai. Il periodo è esplicito e
  // selezionabile dall'utente, mai dedotto dai dati o dal confronto; il
  // budget complessivo mensile (fonte 'totale') resta in Overview.
  const budgetFonte = useMemo(
    () =>
      data
        ? consuntivoBudget({
            docs: data.header ?? [],
            righe: budgetRighe,
            tipo,
            anno: budgetAnno,
            mese: budgetMese,
          })
        : null,
    [data, budgetRighe, tipo, budgetAnno, budgetMese],
  )

  // Anni proposti dal selettore del periodo: anni con documenti o budget,
  // più quello corrente (dal più recente).
  const budgetAnni = useMemo(() => anniBudget(data?.header, budgetRighe), [data, budgetRighe])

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
      // Aggiornamento della cache TanStack (stessa chiave della query): la
      // card mostra subito il nuovo budget senza consumare refresh.
      queryClient.setQueryData<{ righe?: BudgetRow[] }>(['budget-fonte', tipo], (d) => ({
        righe: [
          ...(d?.righe ?? []).filter((x) => !(Number(x.anno) === anno && Number(x.mese) === mese)),
          ...(j.budget_eur != null
            ? [{ fonte: tipo, anno, mese, budget_eur: j.budget_eur!, modificato_da: null, modificato_at: null }]
            : []),
        ],
      }))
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
            {/* Conteggio documenti: nascosto per tutte le fonti tranne
                internet (richieste 14/12 e 22/12/2026: duplicava il conteggio
                del sottotitolo sotto il nome della dashboard) */}
            {tipo === 'internet' && (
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
                        ? `Budget annuale della fonte per il ${budgetFonte.anno}: speso, residuo e utilizzo calcolati sul totale della fonte nell'anno, indipendenti dai filtri attivi. Il budget complessivo del mese si imposta nella Overview.`
                        : `Budget della fonte per ${monthLabel(budgetFonte.chiave)}: speso, residuo e utilizzo calcolati sul totale della fonte nel mese, indipendenti dai filtri attivi. Il budget complessivo del mese si imposta nella Overview.`
                    }
                  >
                    Budget{' '}
                    {budgetFonte.annuale ? `${budgetFonte.anno} (annuale)` : monthLabel(budgetFonte.chiave)}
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
                            : budgetFonte.stato === 'vicino'
                              ? 'text-warn'
                              : 'text-good'
                        }`}
                      >
                        utilizzo {budgetFonte.utilizzo !== null ? `${budgetFonte.utilizzo.toFixed(1)}%` : 'n.d.'} —{' '}
                        {STATO_BUDGET_LABEL[budgetFonte.stato]}
                      </span>
                      <div
                        className={`barra-budget${
                          budgetFonte.stato === 'superato'
                            ? ' barra-budget-over'
                            : budgetFonte.stato === 'vicino'
                              ? ' barra-budget-warn'
                              : ''
                        }`}
                      >
                        <div style={{ width: `${Math.min(100, budgetFonte.utilizzo ?? 0)}%` }} />
                      </div>
                      {budgetFonte.proiezione && (
                        <span
                          className="kpi-sub kpi-proiezione"
                          title={`Proiezione del periodo in corso: stima lineare della spesa a fine periodo (già speso ${eur(budgetFonte.speso)} in ${budgetFonte.proiezione.giorniTrascorsi} giorni) e importo medio ancora spendibile al giorno. È una stima, non un dato consuntivo.`}
                        >
                          ≈ {eur(budgetFonte.proiezione.stimaFinePeriodo)} a fine periodo
                          {budgetFonte.proiezione.giornalieroResiduo !== null && (
                            <> · {eur(budgetFonte.proiezione.giornalieroResiduo)}/giorno</>
                          )}{' '}
                          <span className="hint">(proiezione)</span>
                        </span>
                      )}
                    </>
                  ) : (
                    <span className="kpi-value kpi-value-sm">Non impostato</span>
                  )}
                  <div className="budget-picker budget-picker-fonte">
                    <label className="month-picker">
                      <span>Anno</span>
                      <Select
                        value={String(budgetAnno)}
                        options={budgetAnni.map((a) => ({ value: String(a), label: String(a) }))}
                        onChange={(v) => setBudgetAnno(Number(v))}
                        ariaLabel="Anno del budget della fonte"
                      />
                    </label>
                    {!budgetFonte.annuale && (
                      <label className="month-picker">
                        <span>Mese</span>
                        <Select
                          value={String(budgetMese)}
                          options={MESI.map((m, i) => ({ value: String(i + 1), label: m }))}
                          onChange={(v) => setBudgetMese(Number(v))}
                          ariaLabel="Mese del budget della fonte"
                        />
                      </label>
                    )}
                  </div>
                  <div className="budget-edit">
                    <input
                      value={budgetInput}
                      onChange={(e) => setBudgetInput(e.target.value)}
                      placeholder={
                        budgetFonte.annuale
                          ? `budget € anno ${budgetFonte.anno}`
                          : `budget € ${monthLabel(budgetFonte.chiave)}`
                      }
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
                        : "Mese selezionato: spesa, consumo e prezzo medio rispetto al mese precedente e allo stesso mese dell'anno prima. Con fatturazione non mensile (bimestrale/trimestrale) il confronto usa l'ultimo mese con dati, indicato nell'intestazione. n.d. = periodo o consumo assente."}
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
                            <th
                              className="right"
                              title={
                                confronto.prevAdiacente || !confronto.prevKey
                                  ? 'Mese precedente'
                                  : "Fatturazione non mensile: il mese precedente non ha bollette, il confronto usa l'ultimo mese con dati"
                              }
                            >
                              {confronto.prevKey && !confronto.prevAdiacente
                                ? monthLabel(confronto.prevKey)
                                : 'Mese prec.'}
                            </th>
                            <th className="right">Δ MoM</th>
                          </>
                        )}
                        <th
                          className="right"
                          title={
                            confronto.annuale || confronto.yoyEsatto || !confronto.yoyKey
                              ? 'Anno precedente'
                              : "Fatturazione non mensile: lo stesso mese dell'anno prima non ha bollette, il confronto usa il mese con dati più vicino"
                          }
                        >
                          {confronto.yoyKey && !confronto.annuale && !confronto.yoyEsatto
                            ? monthLabel(confronto.yoyKey)
                            : 'Anno prec.'}
                        </th>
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
                              <td className="right"><Delta d={confronto.consumo.dPrev} fmt={(v) => `${cfg.fmt(v)} ${cfg.unita}`} /></td>
                            </>
                          )}
                          <td className="right">{confronto.yoy && confronto.yoy.consumo > 0 ? cfg.fmt(confronto.yoy.consumo) : 'n.d.'}</td>
                          <td className="right"><Delta d={confronto.consumo.dYoy} fmt={(v) => `${cfg.fmt(v)} ${cfg.unita}`} /></td>
                        </tr>
                      )}
                      {!cfg.senzaConsumo && (
                        <tr>
                          <td>Prezzo medio ({cfg.unitaPrezzo})</td>
                          <td className="right">{confronto.prezzo.last !== null ? decFmt(confronto.prezzo.last) : 'n.d.'}</td>
                          {!confronto.annuale && (
                            <>
                              <td className="right">{confronto.prev && confronto.prev.consumo > 0 ? decFmt(confronto.prev.eur / confronto.prev.consumo) : 'n.d.'}</td>
                              <td className="right"><Delta d={confronto.prezzo.dPrev} fmt={(v) => `${decFmt(v)} ${cfg.unitaPrezzo}`} /></td>
                            </>
                          )}
                          <td className="right">{confronto.yoy && confronto.yoy.consumo > 0 ? decFmt(confronto.yoy.eur / confronto.yoy.consumo) : 'n.d.'}</td>
                          <td className="right"><Delta d={confronto.prezzo.dYoy} fmt={(v) => `${decFmt(v)} ${cfg.unitaPrezzo}`} /></td>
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



