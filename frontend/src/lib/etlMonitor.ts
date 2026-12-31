// Monitor GLOBALE dei run ETL: l'utente può chiudere la modale Elaborazione
// (o cambiare pagina, o ricaricare l'app) mentre il job Databricks gira — il
// polling vive qui, fuori dal ciclo di vita dei componenti React, e chi
// si iscrive (modale aperta, badge di App) riceve gli aggiornamenti.
//
// Il run attivo è registrato anche in localStorage: se la pagina viene
// ricaricata il monitor lo riprende (resume). GET /api/etl/runs/{id}
// verifica l'ownership lato backend e risponde 404 per i run di altri
// clienti o non più riconosciuti (restart senza Redis): in quel caso il
// monitor si ferma e si pulisce da solo.

export interface EtlRunState {
  run_id: number
  state: string
  running: boolean
  progress: number
  tasks: { task_key: string; label: string; state: string }[]
  new_data?: string[] | null
}

type Listener = (run: EtlRunState | null) => void

const LS_KEY = 'etl_active_run'
const POLL_MS = 4000

let active: EtlRunState | null = null
let timer: number | null = null
const listeners = new Set<Listener>()

function notify(): void {
  listeners.forEach((l) => l(active))
}

function stopTimer(): void {
  if (timer !== null) {
    window.clearInterval(timer)
    timer = null
  }
}

async function poll(): Promise<void> {
  if (!active) return
  const runId = active.run_id
  try {
    const r = await fetch(`/api/etl/runs/${runId}`)
    if (r.status === 404) {
      // run non più riconosciuto (restart senza Redis, cambio cliente):
      // si ferma e si pulisce, senza tenere un badge fantasma.
      active = null
      window.localStorage.removeItem(LS_KEY)
      stopTimer()
      notify()
      return
    }
    const j: EtlRunState = await r.json()
    if (!r.ok || !active || active.run_id !== runId) return
    active = j
    if (!j.running) {
      // concluso: si smette di pollare e non lo si riprende al prossimo
      // reload (l'esito resta visibile finché clearRun non lo pulisce).
      stopTimer()
      window.localStorage.removeItem(LS_KEY)
    }
    notify()
  } catch {
    // errore di rete: nuovo tentativo al prossimo tick
  }
}

function ensureTimer(): void {
  if (timer === null) {
    timer = window.setInterval(() => void poll(), POLL_MS)
  }
}

/** Registra un run appena lanciato e avvia il polling in background. */
export function startRun(runId: number): void {
  active = {
    run_id: runId,
    state: 'PENDING',
    running: true,
    progress: 0,
    tasks: [],
  }
  window.localStorage.setItem(LS_KEY, String(runId))
  ensureTimer()
  notify()
}

/** Riprende il monitoraggio dopo un reload, se c'era un run ancora attivo. */
export function resume(): void {
  if (active) return
  const v = window.localStorage.getItem(LS_KEY)
  const runId = v ? Number(v) : 0
  if (!Number.isFinite(runId) || runId <= 0) return
  active = {
    run_id: runId,
    state: 'PENDING',
    running: true,
    progress: 0,
    tasks: [],
  }
  ensureTimer()
  notify()
}

/** Pulisce lo stato (chiude il badge / azzera il monitor). */
export function clearRun(): void {
  stopTimer()
  window.localStorage.removeItem(LS_KEY)
  active = null
  notify()
}

/** Run attivo, o appena concluso finché clearRun non lo pulisce. */
export function getRun(): EtlRunState | null {
  return active
}

/** Iscrizione agli aggiornamenti; restituisce la funzione di offerta. */
export function subscribe(l: Listener): () => void {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}
