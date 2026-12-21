// Logica pura del budget per fonte (JS senza dipendenze, non TypeScript):
// importata dalle dashboard (i tipi sono in budget.d.ts) e da
// scripts/test_budget.mjs, che testa la VERA logica di produzione con node.
//
// Contratto centrale: il consuntivo (speso, residuo, utilizzo, stato) è
// calcolato sul TOTALE della fonte nel periodo scelto — TUTTI i documenti
// della fonte, indipendente dai filtri fornitore/fornitura/anno della
// dashboard. I filtri NON compaiono tra i parametri: le funzioni ricevono
// l'elenco completo dei documenti, per costruzione.

// Fonti con budget ANNUALE (bollette a rate o una volta all'anno): in
// budget_mensile il budget annuale è salvato con mese = 0.
export const FONTI_BUDGET_ANNUALE = ['tari', 'condominio', 'aci', 'acqua', 'assicurazioni']

export const isFonteAnnuale = (tipo) => FONTI_BUDGET_ANNUALE.includes(tipo)

// Etichette degli stati (allineate a routers/budget.py e all'Overview).
export const STATO_BUDGET_LABEL = {
  senza_budget: 'senza budget',
  sotto: 'sotto budget',
  vicino: 'vicino al limite',
  superato: 'superato',
}

// Coercizione numerica tollerante (dal backend gli importi arrivano anche
// come stringa).
const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

// Periodo di appartenenza di un documento: il mese di inizio periodo o, in
// sua assenza, quello della data fattura (stessa chiave del confronto
// della dashboard).
export const chiavePeriodoDoc = (b) => (b.periodo_inizio || b.data_fattura || '').slice(0, 7)

// Somma gli importi dei documenti della fonte nel periodo: conta SOLO il
// periodo, nessun filtro di fornitore/fornitura/anno. La chiamante deve
// passare l'elenco COMPLETO dei documenti (payload.header).
export const spesoNelPeriodo = (docs, { annuale, anno, mese }) =>
  (docs ?? []).reduce((somma, b) => {
    const chiave = chiavePeriodoDoc(b)
    if (!chiave || Number(chiave.slice(0, 4)) !== anno) return somma
    if (!annuale && Number(chiave.slice(5, 7)) !== mese) return somma
    return somma + num(b.importo_totale_da_pagare_eur)
  }, 0)

// Classificazione allineata al backend (routers/budget.py, _stato):
// senza budget → 'senza_budget'; oltre il 100% 'superato'; 80-100% 'vicino';
// fino all'80% 'sotto'.
export const statoBudget = (budgetEur, speso) => {
  if (budgetEur === null || budgetEur === undefined || !(budgetEur > 0)) return 'senza_budget'
  if (speso > budgetEur) return 'superato'
  if (speso >= 0.8 * budgetEur) return 'vicino'
  return 'sotto'
}

// Proiezioni, SOLO per il periodo corrente e solo se restano giorni:
// stima della spesa a fine periodo (proiezione lineare della spesa media
// registrata fin qui) e importo medio ancora spendibile al giorno. Sono
// PROIEZIONI: chi le mostra deve dichiararle come stime, non dati.
export const proiezioneBudget = ({ speso, budget, annuale, anno, mese, oggi }) => {
  const d = oggi instanceof Date ? oggi : new Date()
  let giorniTotali
  let giorniTrascorsi
  if (annuale) {
    if (anno !== d.getFullYear()) return null
    const inizio = new Date(anno, 0, 1)
    giorniTotali = Math.round((new Date(anno + 1, 0, 1) - inizio) / 86400000)
    giorniTrascorsi = Math.floor((d - inizio) / 86400000) + 1
  } else {
    if (anno !== d.getFullYear() || mese !== d.getMonth() + 1) return null
    giorniTotali = new Date(anno, mese, 0).getDate()
    giorniTrascorsi = d.getDate()
  }
  const giorniResidui = giorniTotali - giorniTrascorsi
  if (giorniResidui <= 0) return null
  const stimaFinePeriodo = giorniTrascorsi > 0 ? (speso / giorniTrascorsi) * giorniTotali : speso
  const residuo = budget != null && budget > 0 ? Math.max(0, budget - speso) : null
  return {
    giorniTrascorsi,
    giorniResidui,
    stimaFinePeriodo: Math.round(stimaFinePeriodo * 100) / 100,
    giornalieroResiduo: residuo !== null ? Math.round((residuo / giorniResidui) * 100) / 100 : null,
  }
}

// Consuntivo del budget della fonte per il periodo scelto (annuale per le
// fonti annuali, mensile per le altre — mai dedotto dai dati): budget,
// speso sul TOTALE della fonte, residuo, utilizzo, stato e proiezioni.
export const consuntivoBudget = ({ docs, righe, tipo, anno, mese, oggi }) => {
  const annuale = isFonteAnnuale(tipo)
  const riga = (righe ?? []).find(
    (r) => Number(r.anno) === anno && Number(r.mese) === (annuale ? 0 : mese),
  )
  const budgetEur =
    riga != null && riga.budget_eur != null && riga.budget_eur !== '' ? num(riga.budget_eur) : null
  const speso = spesoNelPeriodo(docs, { annuale, anno, mese })
  return {
    annuale,
    anno,
    mese: annuale ? 0 : mese,
    chiave: annuale ? String(anno) : `${anno}-${String(mese).padStart(2, '0')}`,
    budgetEur,
    speso,
    residuo: budgetEur !== null ? Math.round((budgetEur - speso) * 100) / 100 : null,
    utilizzo: budgetEur !== null && budgetEur > 0 ? (100 * speso) / budgetEur : null,
    stato: statoBudget(budgetEur, speso),
    proiezione: proiezioneBudget({ speso, budget: budgetEur, annuale, anno, mese, oggi }),
  }
}

// Anni proposti dal selettore del periodo del budget: anni con documenti o
// con budget impostato, più quello corrente (dal più recente).
export const anniBudget = (docs, righe, oggi) => {
  const anni = new Set()
  for (const b of docs ?? []) {
    const a = Number(chiavePeriodoDoc(b).slice(0, 4))
    if (a) anni.add(a)
  }
  for (const r of righe ?? []) {
    const a = Number(r.anno)
    if (a) anni.add(a)
  }
  anni.add((oggi instanceof Date ? oggi : new Date()).getFullYear())
  return [...anni].filter((a) => a > 1990).sort((a, b) => b - a)
}
