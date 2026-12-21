// Tipi di frontend/src/lib/budget.mjs (modulo JS puro, senza dipendenze:
// usato dalle dashboard e da scripts/test_budget.mjs, che ne testa la
// logica reale con node).

export interface DocBudget {
  periodo_inizio?: string | null
  data_fattura?: string | null
  importo_totale_da_pagare_eur?: number | string | null
}

export interface RigaBudget {
  anno?: number | string | null
  mese?: number | string | null
  budget_eur?: number | string | null
}

export interface PeriodoBudget {
  annuale: boolean
  anno: number
  mese: number
}

export interface ProiezioneBudget {
  giorniTrascorsi: number
  giorniResidui: number
  stimaFinePeriodo: number
  giornalieroResiduo: number | null
}

export type StatoBudget = 'senza_budget' | 'sotto' | 'vicino' | 'superato'

export interface ConsuntivoBudget extends PeriodoBudget {
  chiave: string
  budgetEur: number | null
  speso: number
  residuo: number | null
  utilizzo: number | null
  stato: StatoBudget
  proiezione: ProiezioneBudget | null
}

export declare const FONTI_BUDGET_ANNUALE: string[]
export declare const STATO_BUDGET_LABEL: Record<StatoBudget, string>
export declare function isFonteAnnuale(tipo: string): boolean
export declare function chiavePeriodoDoc(b: DocBudget): string
export declare function spesoNelPeriodo(
  docs: DocBudget[] | null | undefined,
  periodo: PeriodoBudget,
): number
export declare function statoBudget(budgetEur: number | null | undefined, speso: number): StatoBudget
export declare function proiezioneBudget(args: {
  speso: number
  budget: number | null
  annuale: boolean
  anno: number
  mese: number
  oggi?: Date
}): ProiezioneBudget | null
export declare function consuntivoBudget(args: {
  docs: DocBudget[] | null | undefined
  righe: RigaBudget[] | null | undefined
  tipo: string
  anno: number
  mese: number
  oggi?: Date
}): ConsuntivoBudget
export declare function anniBudget(
  docs: DocBudget[] | null | undefined,
  righe: RigaBudget[] | null | undefined,
  oggi?: Date,
): number[]
