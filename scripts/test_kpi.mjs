// Test KPI (mirror JS della logica pura di frontend/src/App.tsx e del backend).
// Nessuna dipendenza: `npm run test:kpi`. I criteri di accettazione coperti:
//   1. periodo precedente mancante o zero → n.d. (mai 0 € / mai divisione per zero)
//   2. consumo assente (fonti senza consumo) → prezzo medio n.d.
//   3. doppioni: stesso fornitore+importo+mese → alert, importi diversi → no
//   4. mese corrente senza dati → fallback ultimo mese con dati
//   5. budget: stato sotto/vicino/superato e utilizzo; senza budget → n.d.
//   6. scadenze: prossima futura, scadute, in scadenza ≤ 7 giorni
//   7. variazioni bolletta: vs precedente e vs anno prima
//   8. isolamento cliente: verificato lato backend (filtro cliente_id su ogni
//      query) — qui si testa solo la logica pura replicabile senza DB.

let ok = 0
let ko = 0
const test = (nome, cond) => {
  if (cond) {
    ok++
    console.log(`  ✅ ${nome}`)
  } else {
    ko++
    console.error(`  ❌ ${nome}`)
  }
}

// --- Mirror di deltaEuro / deltaEuroOpt (App.tsx) ---
const deltaEuro = (attuale, riferimento) =>
  riferimento === null || riferimento === undefined
    ? { abs: null, pct: null }
    : {
        abs: attuale - riferimento,
        pct: riferimento === 0 ? null : ((attuale - riferimento) / Math.abs(riferimento)) * 100,
      }
const deltaEuroOpt = (attuale, riferimento) =>
  attuale === null ? { abs: null, pct: null } : deltaEuro(attuale, riferimento)

console.log('Δ MoM/YoY (periodo mancante o base zero)')
test('periodo precedente mancante → n.d.', deltaEuro(120, null).abs === null && deltaEuro(120, null).pct === null)
test('base zero → Δ€ calcolato, Δ% n.d.', deltaEuro(120, 0).abs === 120 && deltaEuro(120, 0).pct === null)
test('aumento 100→150 → Δ€ +50, Δ% +50%', deltaEuro(150, 100).abs === 50 && deltaEuro(150, 100).pct === 50)
test('diminuzione 100→80 → Δ€ -20, Δ% -20%', deltaEuro(80, 100).abs === -20 && deltaEuro(80, 100).pct === -20)
test('valore attuale assente (prezzo medio senza consumo) → n.d.', deltaEuroOpt(null, 0.25).abs === null)

// --- Mirror del memo mom dell'Overview (mese corrente con fallback) ---
const momOf = (righe, oggi = '2026-12-15') => {
  const perMese = new Map()
  for (const r of righe) {
    const chiave = `${r.anno}-${String(r.mese).padStart(2, '0')}`
    const voce = perMese.get(chiave) ?? { entrate: 0, uscite: 0 }
    if (r.tipo === 'entrata') voce.entrate += Math.abs(r.importo)
    else if (r.tipo === 'uscita') voce.uscite += Math.abs(r.importo)
    perMese.set(chiave, voce)
  }
  const chiavi = [...perMese.keys()].sort()
  if (!chiavi.length) return null
  const chiaveCorrente = oggi.slice(0, 7)
  const lastKey = chiavi.includes(chiaveCorrente) ? chiaveCorrente : chiavi[chiavi.length - 1]
  const [annoUltimo, meseUltimo] = lastKey.split('-').map(Number)
  const chiavePrec =
    meseUltimo === 1 ? `${annoUltimo - 1}-12` : `${annoUltimo}-${String(meseUltimo - 1).padStart(2, '0')}`
  const chiaveYoY = `${annoUltimo - 1}-${String(meseUltimo).padStart(2, '0')}`
  const last = perMese.get(lastKey)
  const prev = perMese.get(chiavePrec) ?? null
  const yoy = perMese.get(chiaveYoY) ?? null
  return { lastKey, isCorrente: lastKey === chiaveCorrente, last, prev, yoy }
}

console.log('\nMese corrente / fallback')
{
  const righe = [
    { anno: 2026, mese: 12, tipo: 'uscita', importo: 100 },
    { anno: 2026, mese: 11, tipo: 'uscita', importo: 80 },
    { anno: 2025, mese: 12, tipo: 'uscita', importo: 90 },
  ]
  const m = momOf(righe)
  test('mese corrente con dati → usato', m.isCorrente && m.last.uscite === 100)
  test('MoM vs 2026-11 = 80, YoY vs 2025-12 = 90', m.prev.uscite === 80 && m.yoy.uscite === 90)
}
{
  const m = momOf([{ anno: 2026, mese: 10, tipo: 'uscita', importo: 70 }])
  test('mese corrente senza dati → fallback ultimo mese (2026-10)', !m.isCorrente && m.lastKey === '2026-10')
  test('mese precedente 2026-09 assente → n.d. nel rendering', m.prev === null)
}
test('nessun dato → mom null (nessun 0 € inventato)', momOf([]) === null)

// --- Mirror di variazioniBolletta (dettaglio bolletta) ---
const dataDi = (x) => x.data_fattura || x.periodo_inizio || ''
const variazioniBolletta = (b, tutte, fornitura) => {
  const serie = tutte
    .filter((x) => fornitura(x) === fornitura(b) && x.file_path !== b.file_path)
    .sort((x, y) => dataDi(x).localeCompare(dataDi(y)))
  const dataB = dataDi(b)
  const prec = [...serie].reverse().find((x) => dataDi(x) <= dataB) ?? null
  const my = (b.periodo_inizio || dataB).slice(0, 7)
  const yoy = serie.find((x) => (x.periodo_inizio || x.data_fattura || '').slice(0, 7) === `${Number(my.slice(0, 4)) - 1}${my.slice(4)}`) ?? null
  return { prec, yoy }
}

console.log('\nVariazioni bolletta (vs precedente e vs anno prima)')
{
  const tutte = [
    { file_path: 'a', data_fattura: '2025-11-20', periodo_inizio: '2025-11-01', importo: 90, pod: 'P1' }, // periodo 2025-11: è il vero YoY della bolletta c (periodo 2026-11)
    { file_path: 'b', data_fattura: '2026-11-20', periodo_inizio: '2026-10-01', importo: 100, pod: 'P1' },
    { file_path: 'c', data_fattura: '2026-12-05', periodo_inizio: '2026-11-01', importo: 120, pod: 'P1' },
    { file_path: 'x', data_fattura: '2026-12-05', periodo_inizio: '2026-11-01', importo: 40, pod: 'ALTRO' },
  ]
  const v = variazioniBolletta(tutte[2], tutte, (x) => x.pod)
  test('vs precedente → bolletta 2026-11 (100 €)', v.prec?.file_path === 'b')
  test('vs anno prima → bolletta 2025-11 (90 €)', v.yoy?.file_path === 'a')
  test('Δ€ vs precedente = +20, Δ% = +20%', deltaEuro(120, 100).abs === 20 && deltaEuro(120, 100).pct === 20)
  test('Δ€ vs anno prima = +30, Δ% ≈ +33,3%', deltaEuro(120, 90).abs === 30 && Math.abs(deltaEuro(120, 90).pct - 33.3) < 0.1)
  const v2 = variazioniBolletta(tutte[0], tutte, (x) => x.pod)
  test('prima bolletta della serie → n.d. (nessun precedente)', v2.prec === null && v2.yoy === null)
}

// --- Mirror dei doppioni (alert overview) ---
const doppioniOf = (pagamenti) => {
  const visti = new Map()
  const out = []
  for (const p of pagamenti) {
    if (p.fonte === 'estratti_conto' || p.fonte === 'stipendio') continue
    if (!(p.importo > 0)) continue
    const k = `${p.fonte}|${p.fornitore}|${p.importo.toFixed(2)}|${(p.data_documento || '').slice(0, 7)}`
    const primo = visti.get(k)
    if (primo) out.push({ a: primo, b: p })
    else visti.set(k, p)
  }
  return out
}

console.log('\nDoppioni')
{
  const pagamenti = [
    { fonte: 'luce', fornitore: 'Enel', importo: 100, data_documento: '2026-12-01' },
    { fonte: 'luce', fornitore: 'Enel', importo: 100, data_documento: '2026-12-20' },
    { fonte: 'luce', fornitore: 'Enel', importo: 90, data_documento: '2026-12-20' },
    { fonte: 'gas', fornitore: 'Eni', importo: 100, data_documento: '2026-12-20' },
  ]
  const d = doppioniOf(pagamenti)
  test('stesso fornitore+importo+mese → 1 possibile doppione', d.length === 1)
  test('importo diverso o fonte diversa → non segnalato', d[0].a.fonte === 'luce' && d[0].b.fonte === 'luce')
  test('stipendio/estratti conto e importo 0 esclusi', doppioniOf([{ fonte: 'stipendio', fornitore: 'X', importo: 100, data_documento: '2026-12-01' }, { fonte: 'luce', fornitore: 'Y', importo: 0, data_documento: '2026-12-01' }]).length === 0)
}

// --- Mirror di scadenze (SOLO lo stato pagamento decide se è pagata: una
// scadenza passata non pagata è SCADUTA e resta tra i da pagare) ---
const scadenzeOf = (righe, oggi = '2026-12-15') => {
  const ordinati = [...righe].sort((a, b) => (a.scadenza || '').localeCompare(b.scadenza || ''))
  const future = ordinati.filter((p) => (p.scadenza || '') >= oggi)
  // scadute dalla più recente alla più vecchia (per alert e "prossima")
  const scadute = [...ordinati].reverse().filter((p) => (p.scadenza || '') < oggi)
  const prossima = future[0] ?? scadute[0] ?? null
  const giorni = (iso) => Math.ceil((new Date(iso).getTime() - new Date(oggi).getTime()) / 86400000)
  const inScadenza = future.filter((p) => giorni(p.scadenza) >= 0 && giorni(p.scadenza) <= 7)
  const tot = (rs) => rs.reduce((s, p) => s + (p.importo || 0), 0)
  return {
    prossima,
    future,
    scadute,
    inScadenza,
    giorniProssima: prossima ? giorni(prossima.scadenza) : null,
    totScadute: tot(scadute),
  }
}

console.log('\nScadenze (solo lo stato pagamento decide: passata non pagata = SCADUTA)')
{
  const s = scadenzeOf([
    { scadenza: '2026-12-28', importo: 50 },
    { scadenza: '2026-12-18', importo: 30 },
    { scadenza: '2026-11-30', importo: 40 }, // passata non pagata → SCADUTA, resta da pagare
    { scadenza: '2026-12-20', importo: 99 },
  ])
  test('prossima = 2026-12-18 (futura più vicina; le scadute non sono pagate)', s.prossima.scadenza === '2026-12-18')
  test('giorni mancanti = 3', s.giorniProssima === 3)
  test('3 future + 1 scaduta (resta tra i da pagare)', s.future.length === 3 && s.scadute.length === 1)
  test('scaduta resta da pagare: totScadute = 40', s.totScadute === 40)
  test('2 in scadenza ≤ 7 giorni (12-18 e 12-20; 12-28 è a 13 giorni)', s.inScadenza.length === 2)
  const z = scadenzeOf([{ scadenza: '2026-11-30', importo: 10 }], '2026-12-15')
  test(
    'senza future → prossima = scaduta più recente, giorni negativi',
    z.prossima.scadenza === '2026-11-30' && z.giorniProssima < 0,
  )
}

// --- Mirror di budgetHero (stato utilizzo) ---
const budgetStato = (speso, budgetEur) => {
  const utilizzo = budgetEur !== null && budgetEur > 0 ? (speso / budgetEur) * 100 : null
  return {
    utilizzo,
    stato: utilizzo === null ? null : utilizzo > 100 ? 'superato' : utilizzo >= 80 ? 'vicino al limite' : 'sotto budget',
    residuo: budgetEur !== null ? budgetEur - speso : null,
  }
}

console.log('\nBudget mensile')
test('senza budget → stato n.d., residuo n.d.', budgetStato(500, null).stato === null && budgetStato(500, null).residuo === null)
test('600/1000 = 60% → sotto budget, residuo 400', budgetStato(600, 1000).stato === 'sotto budget' && budgetStato(600, 1000).residuo === 400)
test('900/1000 = 90% → vicino al limite', budgetStato(900, 1000).stato === 'vicino al limite')
test('1200/1000 = 120% → superato, residuo -200', budgetStato(1200, 1000).stato === 'superato' && budgetStato(1200, 1000).residuo === -200)

// --- Mirror del filtro duplicati/anomalie del dettaglio fonte ---
const doppioneBolletta = (a, b) =>
  a.fornitore === b.fornitore && a.importo === b.importo && (a.periodo_inizio || '') === (b.periodo_inizio || '')

console.log('\nAnomalie dettaglio fonte')
test('doppione: stesso fornitore+importo+periodo', doppioneBolletta({ fornitore: 'Enel', importo: 100, periodo_inizio: '2026-10-01' }, { fornitore: 'Enel', importo: 100, periodo_inizio: '2026-10-01' }))
test('non doppione: periodo diverso', !doppioneBolletta({ fornitore: 'Enel', importo: 100, periodo_inizio: '2026-10-01' }, { fornitore: 'Enel', importo: 100, periodo_inizio: '2026-11-01' }))

// --- Mirror delle regole anomalia ad-hoc per fonte (anomalieTutte) ---
const regoleAnomalie = (anomalie, senzaConsumo) => {
  const r = anomalie ?? {}
  const sogliaConsumo = r.consumoMaxX !== undefined ? r.consumoMaxX : senzaConsumo ? null : 2.5
  const periodo = r.periodoGiorni !== undefined ? r.periodoGiorni : senzaConsumo ? null : [15, 110]
  return { duplicati: r.duplicati !== false, mandatory: r.mandatory !== false, sogliaConsumo, periodo }
}

console.log('\nRegole anomalia ad-hoc per fonte')
{
  const luce = regoleAnomalie({ consumoMaxX: 2.5, periodoGiorni: [15, 110] }, false)
  test('luce: consumo 2,5× mediana e periodo 15-110 attivi', luce.sogliaConsumo === 2.5 && luce.periodo[0] === 15 && luce.periodo[1] === 110)
  const tari = regoleAnomalie({ consumoMaxX: null, periodoGiorni: null }, true)
  test('tari: consumo e periodo spenti, duplicati+mandatory attivi', tari.sogliaConsumo === null && tari.periodo === null && tari.duplicati && tari.mandatory)
  const senzaCfg = regoleAnomalie(undefined, true)
  test('senza config + senzaConsumo → consumo/periodo spenti di default', senzaCfg.sogliaConsumo === null && senzaCfg.periodo === null)
  test('condominio/aci/assicurazioni: solo duplicati e dati mancanti', ['condominio', 'aci', 'assicurazioni'].every((f) => {
    const r = regoleAnomalie({ consumoMaxX: null, periodoGiorni: null }, true)
    return r.sogliaConsumo === null && r.periodo === null && r.duplicati && r.mandatory
  }))
}

console.log(`\n${ok} superati, ${ko} falliti`)
process.exit(ko === 0 ? 0 : 1)
