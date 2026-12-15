export const PALETTE = ['#ff6384', '#36a2eb', '#ffce56', '#4bc0c0', '#9966ff']

export const num = (v: number | string | null | undefined): number =>
  v === null || v === undefined ? 0 : typeof v === 'number' ? v : parseFloat(v) || 0

export const eur = (v: number): string =>
  new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' }).format(v)

// Numeri decimali con separatore italiano (virgola), es. 10,87 — per i KPI di
// prezzo medio e le colonne prezzo in tabella: MASSIMO 2 cifre decimali dopo
// la virgola (10,868 → 10,87)
export const decFmt = (v: number, decimals = 2): string =>
  new Intl.NumberFormat('it-IT', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(v)

export const kwhFmt = (v: number): string => new Intl.NumberFormat('it-IT').format(Math.round(v))

export const smcFmt = (v: number): string =>
  new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 }).format(v)

export const dateFmt = (s: string | null): string =>
  s
    ? new Date(s).toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: 'numeric' })
    : '—'

export const monthLabel = (key: string): string => {
  const [y, m] = key.split('-')
  return `${m}/${y.slice(2)}`
}

export const MESI = [
  'Gennaio', 'Febbraio', 'Marzo', 'Aprile', 'Maggio', 'Giugno',
  'Luglio', 'Agosto', 'Settembre', 'Ottobre', 'Novembre', 'Dicembre',
]

// Etichetta compatta per il trend stipendio: '11/26'. Tredicesima e
// quattordicesima rientrano nei mesi di dicembre e giugno (vedi meseDi).
export const stipendioPeriodoLabel = (key: string): string => {
  const [y, m] = key.split('-')
  return `${m}/${y.slice(2)}`
}

// Tredicesima (mese 13) e quattordicesima (mese 14) rientrano rispettivamente
// nei mesi di dicembre (12) e giugno (6): nel trend si sommano a quei mesi e
// nella tabella le buste sono ordinate accanto ad essi. NB: i valori numerici
// dall'API arrivano come stringhe JSON, quindi il confronto passa per Number().
export const meseDi = (m: number | string): number => {
  const n = Number(m)
  return n === 13 ? 12 : n === 14 ? 6 : n
}

export const oreFmt = (v: number): string =>
  new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 }).format(v)

// Chiave del trimestre per gli estratti conto (es. 2025-3), usata dalla
// granularità 'trimestre' di granKey qui sotto.
export const trimestreKey = (iso: string): string => {
  const d = new Date(iso)
  return `${d.getFullYear()}-${Math.floor(d.getMonth() / 3)}`
}

// Granularità del trend degli estratti conto: da giorno fino ad anno.
export type Gran = 'giorno' | 'mese' | 'trimestre' | 'anno'

// Chiave del bucket del trend alla granularità scelta; l'ordinamento
// lessicografico della chiave coincide con quello cronologico.
export const granKey = (iso: string, gran: Gran): string => {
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
export const granLabel = (key: string, gran: Gran): string => {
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
export const EC_PALETTE = [
  '#ff6384', '#36a2eb', '#ffce56', '#4bc0c0', '#9966ff',
  '#ff9f40', '#4dc3a7', '#a78bfa', '#f7786b',
]

export const catColorOf = (cat: string): string => {
  let h = 0
  for (let i = 0; i < cat.length; i++) h = (h * 31 + cat.charCodeAt(i)) >>> 0
  return EC_PALETTE[h % EC_PALETTE.length]
}
