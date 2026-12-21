// Test della logica budget del frontend: importa il VERO modulo di
// produzione frontend/src/lib/budget.mjs (nessuna copia), pattern di
// scripts/test_kpi.mjs. Esecuzione: npm run test:budget.
//
// Requisiti coperti:
// - il consuntivo (speso) è sul TOTALE della fonte nel periodo: i filtri
//   fornitore/fornitura della dashboard NON compaiono tra i parametri;
// - il periodo è ESPLICITO (mensile/annuale), mai dedotto dai dati;
// - soglie di stato allineate al backend (≤80 sotto, 80-100 vicino, >100
//   superato, nessun budget → senza_budget);
// - proiezioni solo per il periodo in corso, con giorni residui > 0.
import {
  FONTI_BUDGET_ANNUALE,
  STATO_BUDGET_LABEL,
  anniBudget,
  chiavePeriodoDoc,
  consuntivoBudget,
  isFonteAnnuale,
  proiezioneBudget,
  spesoNelPeriodo,
  statoBudget,
} from '../frontend/src/lib/budget.mjs'

let ok = 0
let ko = 0
const test = (nome, cond) => {
  if (cond) {
    ok += 1
    console.log(`✅ ${nome}`)
  } else {
    ko += 1
    console.log(`❌ ${nome}`)
  }
}

const approx = (a, b, eps = 0.01) => Math.abs(a - b) < eps

// --- Documenti della fonte NOV 2026 (due fornitori e due forniture diverse:
// i filtri dashboard NON devono alterare il consuntivo) ---
const docsNov = [
  { periodo_inizio: '2026-11-01', fornitore: 'Enel', importo_totale_da_pagare_eur: 43.78 },
  { periodo_inizio: '2026-11-05', fornitore: 'Iren', importo_totale_da_pagare_eur: 20 },
  { periodo_inizio: '2026-10-01', fornitore: 'Enel', importo_totale_da_pagare_eur: 15 }, // altro mese
  { data_fattura: '2026-11-20', fornitore: 'A2A', importo_totale_da_pagare_eur: '6.22' }, // senza periodo → data fattura, stringa
  { periodo_inizio: '2025-11-01', fornitore: 'Enel', importo_totale_da_pagare_eur: 90 }, // altro anno
]

// 1) Speso mensile = TOTALE della fonte nel mese (tutti i fornitori).
test(
  'speso mensile: somma tutti i documenti del mese, di qualunque fornitore',
  approx(spesoNelPeriodo(docsNov, { annuale: false, anno: 2026, mese: 11 }), 70),
)

// 2) Il consuntivo non varia simulando i filtri fornitore/fornitura: le
// funzioni non li ricevono — verificato passando l'elenco COMPLETO dei
// documenti della fonte (payload.header) e confrontando con quanto
// darebbe un sottoinsieme filtrato (che DEVE differire).
const soloEnel = docsNov.filter((d) => d.fornitore === 'Enel')
test(
  'filtri dashboard: il sottoinsieme filtrato darebbe 148,78, il consuntivo resta 70',
  approx(
    soloEnel.reduce((s, d) => s + Number(d.importo_totale_da_pagare_eur), 0),
    148.78,
  ) &&
    approx(spesoNelPeriodo(docsNov, { annuale: false, anno: 2026, mese: 11 }), 70),
)

// 3) Fonte annuale (es. acqua): speso su TUTTO l'anno.
test(
  'speso annuale: somma i dodici mesi dell\u2019anno',
  approx(spesoNelPeriodo(docsNov, { annuale: true, anno: 2026, mese: 11 }), 85),
)

// 4) chiavePeriodoDoc: periodo_inizio, con fallback su data_fattura.
test('chiavePeriodoDoc: periodo_inizio', chiavePeriodoDoc(docsNov[0]) === '2026-11')
test('chiavePeriodoDoc: fallback data_fattura', chiavePeriodoDoc(docsNov[3]) === '2026-11')
test('chiavePeriodoDoc: nessuna data → stringa vuota', chiavePeriodoDoc({}) === '')

// 5) Periodo esplicito: fonti annuali e mensili.
test('fonti annuali', FONTI_BUDGET_ANNUALE.includes('acqua') && isFonteAnnuale('aci'))
test('luce e gas non annuali', !isFonteAnnuale('luce') && !isFonteAnnuale('gas'))

// 6) Soglie di stato (allineate al backend budget.py _stato).
test('stato: senza budget', statoBudget(null, 10) === 'senza_budget')
test('stato: budget 0 o negativo → senza_budget', statoBudget(0, 10) === 'senza_budget')
test('stato: fino all\u201980% → sotto', statoBudget(100, 79.99) === 'sotto')
test('stato: 80% esatto → vicino', statoBudget(100, 80) === 'vicino')
test('stato: 100% esatto → vicino (non superato)', statoBudget(100, 100) === 'superato' ? false : statoBudget(100, 100) === 'vicino')
test('stato: oltre 100% → superato', statoBudget(100, 100.01) === 'superato')
test('etichette STATO_BUDGET_LABEL', STATO_BUDGET_LABEL.vicino === 'vicino al limite')

// 7) Consuntivo mensile (luce): riga budget anno+mese, budget null assente.
const righeLuce = [
  { fonte: 'luce', anno: 2026, mese: 11, budget_eur: 100 },
  { fonte: 'luce', anno: 2026, mese: 12, budget_eur: null },
]
const cNov = consuntivoBudget({ docs: docsNov, righe: righeLuce, tipo: 'luce', anno: 2026, mese: 11 })
test('consuntivo mensile: budget 100', approx(cNov.budgetEur, 100))
test('consuntivo mensile: speso 70', approx(cNov.speso, 70))
test('consuntivo mensile: residuo 30', approx(cNov.residuo, 30))
test('consuntivo mensile: utilizzo 70%', approx(cNov.utilizzo, 70))
test('consuntivo mensile: stato sotto', cNov.stato === 'sotto')
test('consuntivo mensile: chiave 2026-11', cNov.chiave === '2026-11')
test('consuntivo mensile: non annuale', cNov.annuale === false)

const cDic = consuntivoBudget({ docs: [], righe: righeLuce, tipo: 'luce', anno: 2026, mese: 12 })
test('riga budget null → budgetEur null e senza_budget', cDic.budgetEur === null && cDic.stato === 'senza_budget')

test(
  'consuntivo senza riga budget → senza_budget con speso e residuo nulli',
  (() => {
    const c = consuntivoBudget({ docs: docsNov, righe: [], tipo: 'luce', anno: 2026, mese: 11 })
    return c.budgetEur === null && c.residuo === null && c.utilizzo === null && c.stato === 'senza_budget' && approx(c.speso, 70)
  })(),
)

// 8) Consuntivo annuale (acqua): riga budget con mese 0, indipendente dal
// mese selezionato (il periodo è esplicito, non dedotto dai dati).
const righeAcqua = [{ fonte: 'acqua', anno: 2026, mese: 0, budget_eur: 400 }]
const cAcqua = consuntivoBudget({ docs: docsNov, righe: righeAcqua, tipo: 'acqua', anno: 2026, mese: 11 })
test('consuntivo annuale: budget 400 con mese 0', approx(cAcqua.budgetEur, 400) && cAcqua.mese === 0)
test('consuntivo annuale: speso sull\u2019intero anno 85', approx(cAcqua.speso, 85))
test('consuntivo annuale: chiave anno', cAcqua.chiave === '2026')

// 9) Coercizione numerica: budget e importi come stringhe dal backend.
const cStr = consuntivoBudget({
  docs: [{ periodo_inizio: '2026-11-01', importo_totale_da_pagare_eur: '43.78' }],
  righe: [{ anno: '2026', mese: '11', budget_eur: '100' }],
  tipo: 'luce',
  anno: 2026,
  mese: 11,
})
test('coercizione stringhe: budget 100, speso 43.78, utilizzo 43.78%', approx(cStr.budgetEur, 100) && approx(cStr.speso, 43.78) && approx(cStr.utilizzo, 43.78))

// 10) Proiezioni: SOLO periodo in corso e solo con giorni residui.
// Novembre 2026, giorno 21: 70€ in 21 giorni su 30 → ≈100 a fine mese;
// residuo 30 / 9 giorni = 3.33 €/giorno.
const oggiNov = new Date(2026, 10, 21)
const pNov = proiezioneBudget({ speso: 70, budget: 100, annuale: false, anno: 2026, mese: 11, oggi: oggiNov })
test('proiezione mensile: giorni trascorsi/residui', pNov.giorniTrascorsi === 21 && pNov.giorniResidui === 9)
test('proiezione mensile: stima fine periodo ≈100', approx(pNov.stimaFinePeriodo, 100))
test('proiezione mensile: giornaliero residuo ≈3.33', approx(pNov.giornalieroResiduo, 3.33))

test(
  'proiezione: mese NON in corso → null',
  proiezioneBudget({ speso: 70, budget: 100, annuale: false, anno: 2026, mese: 10, oggi: oggiNov }) === null,
)
test(
  'proiezione: anno NON in corso → null',
  proiezioneBudget({ speso: 70, budget: 100, annuale: false, anno: 2025, mese: 11, oggi: oggiNov }) === null,
)
test(
  'proiezione: ultimo giorno del mese (0 residui) → null',
  proiezioneBudget({ speso: 70, budget: 100, annuale: false, anno: 2026, mese: 11, oggi: new Date(2026, 10, 30) }) === null,
)
test(
  'proiezione: senza budget stima comunque calcolata, giornaliero null',
  (() => {
    const p = proiezioneBudget({ speso: 70, budget: null, annuale: false, anno: 2026, mese: 11, oggi: oggiNov })
    return p !== null && p.giornalieroResiduo === null && approx(p.stimaFinePeriodo, 100)
  })(),
)
test(
  'proiezione: budget superato → giornaliero 0 (residuo clampato)',
  (() => {
    const p = proiezioneBudget({ speso: 150, budget: 100, annuale: false, anno: 2026, mese: 11, oggi: oggiNov })
    return p !== null && approx(p.giornalieroResiduo, 0)
  })(),
)

// Annuale in corso: 21 novembre = giorno 325 di 365, 70€ → 70/325×365 ≈ 78,62;
// residuo 30 / 40 giorni = 0.75 €/giorno.
const pAnno = proiezioneBudget({ speso: 70, budget: 100, annuale: true, anno: 2026, mese: 11, oggi: oggiNov })
test('proiezione annuale: giorni 325/40', pAnno.giorniTrascorsi === 325 && pAnno.giorniResidui === 40)
test('proiezione annuale: stima ≈78.62', approx(pAnno.stimaFinePeriodo, 78.62))
test('proiezione annuale: giornaliero 0.75', approx(pAnno.giornalieroResiduo, 0.75))

// 11) Anni proposti: documenti, righe budget e anno corrente, dal più
// recente; il selettore non dipende dai filtri perché conta TUTTI i docs.
test(
  'anniBudget: unione ordinata desc con anno corrente',
  (() => {
    const a = anniBudget(
      [{ periodo_inizio: '2024-05-01' }, { periodo_inizio: '2026-11-01' }],
      [{ anno: 2025, mese: 0, budget_eur: 400 }],
      new Date(2026, 10, 21),
    )
    return JSON.stringify(a) === JSON.stringify([2026, 2025, 2024])
  })(),
)

console.log(`\n${ok} ok, ${ko} ko`)
if (ko > 0) process.exitCode = 1
