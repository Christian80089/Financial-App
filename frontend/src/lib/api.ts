// Wrapper centralizzato delle chiamate API dell'app.
//
// Gestisce in un unico punto quello che prima era disperso nei singoli
// useEffect: 401 (sessione scaduta → pagina di login, una sola volta),
// 403 (permessi: errore tipizzato, NESSUN redirect — /api/admin/check e
// /api/profilo usano proprio il 403 per segnalare "non admin" / "senza
// profilo"), 429 (rate limit con attesa_sec dal backend), stato offline,
// abort (AbortSignal dai componenti / TanStack Query) e messaggi di errore
// leggibili dal body {detail} di FastAPI.
export class ApiError extends Error {
  status: number
  attesaSec?: number

  constructor(status: number, message: string, attesaSec?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.attesaSec = attesaSec
  }
}

export class OfflineError extends Error {
  constructor() {
    super('connessione non disponibile')
    this.name = 'OfflineError'
  }
}

export const isOnline = (): boolean =>
  typeof navigator === 'undefined' || navigator.onLine

// Redirect 401 → login una sola volta: a mount partono più query in
// parallelo e tutte riceverebbero 401 insieme.
let redirect401InCorso = false
const redirectToLogin = (): void => {
  if (redirect401InCorso) return
  redirect401InCorso = true
  window.location.assign('/login?esci=1')
}

interface ApiFetchOptions {
  method?: string
  body?: unknown
  signal?: AbortSignal
  // false per le probe che usano 401/403 per segnalare uno stato, non per
  // sloggare (default: true)
  logoutOn401?: boolean
}

const leggiDetail = async (r: Response): Promise<string> => {
  try {
    const j = (await r.json()) as { detail?: string | { attesa_sec?: number; msg?: string } }
    if (typeof j?.detail === 'string') return j.detail
    if (j?.detail && typeof j.detail === 'object') return j.detail.msg ?? `errore ${r.status}`
  } catch {
    /* body non JSON: messaggio generico */
  }
  return `errore ${r.status}`
}

export async function apiFetch<T = unknown>(
  path: string,
  opts: ApiFetchOptions = {},
): Promise<T> {
  if (!isOnline()) throw new OfflineError()
  const r = await fetch(path, {
    method: opts.method ?? 'GET',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  })
  if (r.status === 401 && (opts.logoutOn401 ?? true)) {
    redirectToLogin()
    throw new ApiError(401, 'sessione scaduta')
  }
  if (r.status === 429) {
    let attesaSec: number | undefined
    try {
      const j = (await r.clone().json()) as { detail?: { attesa_sec?: number } }
      attesaSec = j?.detail?.attesa_sec
    } catch {
      /* attesa ignota: il retry usa il backoff di default */
    }
    throw new ApiError(429, attesaSec ? `troppo presto: riprova tra ${attesaSec}s` : 'troppo presto: riprova più tardi', attesaSec)
  }
  if (!r.ok) throw new ApiError(r.status, await leggiDetail(r))
  return (await r.json()) as T
}

// Fetch di un blob (esportazioni file: Excel/PDF). Errori con lo stesso
// formato messaggi di apiFetch.
export async function apiFetchBlob(path: string, body: unknown, signal?: AbortSignal): Promise<Blob> {
  if (!isOnline()) throw new OfflineError()
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (r.status === 401) {
    redirectToLogin()
    throw new ApiError(401, 'sessione scaduta')
  }
  if (!r.ok) throw new ApiError(r.status, await leggiDetail(r))
  return r.blob()
}
