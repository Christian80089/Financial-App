// Cache client dei payload di sola lettura (TTL allineato ai 5 minuti della
// cache backend): un switch mostra subito il valore precedente e
// l'aggiornamento prosegue in background. Le mutazioni e
// i run ETL invalidano le chiavi interessate, evitando dati obsoleti critici.
const CLIENT_CACHE_TTL_MS = 5 * 60 * 1000
const clientCache = new Map<string, { value: unknown; expiresAt: number }>()
const clientInflight = new Map<string, Promise<unknown>>()

export interface RefreshLimitBody {
  detail?: { attesa_sec?: number }
}

export class RefreshLimitReached extends Error {
  attesaSec: number
  constructor(attesaSec: number) {
    super('limite refresh manuali raggiunto')
    this.attesaSec = attesaSec
  }
}

export const readClientCache = <T,>(url: string): T | undefined =>
  clientCache.get(url)?.value as T | undefined

const putClientCache = (url: string, value: unknown): void => {
  clientCache.set(url, { value, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS })
}

export const deleteClientCache = (url: string): void => {
  clientCache.delete(url)
  clientInflight.delete(url)
}

export const clearClientCache = (): void => {
  clientCache.clear()
  clientInflight.clear()
}

export async function responseJson<T>(url: string): Promise<T> {
  const r = await fetch(url)
  if (r.status === 429) {
    const j: RefreshLimitBody = await r.json().catch(() => ({}))
    throw new RefreshLimitReached(j?.detail?.attesa_sec ?? 30 * 60)
  }
  if (!r.ok) throw new Error(`API error ${r.status}`)
  return r.json() as Promise<T>
}

// Fresh hit = nessuna rete; stale hit = una sola richiesta di aggiornamento.
export async function ensureClientCache<T>(url: string): Promise<T> {
  const cached = clientCache.get(url)
  if (cached && cached.expiresAt > Date.now()) return cached.value as T
  const inflight = clientInflight.get(url)
  if (inflight) return inflight as Promise<T>
  const request = responseJson<T>(url)
    .then((json) => {
      putClientCache(url, json)
      return json
    })
    .finally(() => clientInflight.delete(url))
  clientInflight.set(url, request)
  return request
}

export async function loadCachedJson<T>(
  url: string,
  cachedUrl: string,
  setData: (value: T) => void,
  setLoading: (value: boolean) => void,
  setError: (value: string | null) => void,
  refresh = false,
): Promise<void> {
  if (!refresh) {
    const cached = readClientCache<T>(cachedUrl)
    if (cached) {
      setData(cached)
      setLoading(false)
      setError(null)
      void ensureClientCache<T>(cachedUrl).then(setData).catch(() => {})
      return
    }
  }
  setLoading(true)
  setError(null)
  try {
    const json = refresh ? await responseJson<T>(url) : await ensureClientCache<T>(cachedUrl)
    if (refresh) putClientCache(cachedUrl, json)
    setData(json)
    setLoading(false)
  } catch (e) {
    if (e instanceof RefreshLimitReached) {
      const json = await ensureClientCache<T>(cachedUrl)
      setData(json)
      setLoading(false)
      setError(null)
      return
    }
    console.error('Error:', e)
    setError(String(e))
    setLoading(false)
  }
}
