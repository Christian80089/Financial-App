// Hook TanStack Query per le risorse caricate a mount dell'app (fonti,
// badge revisione, probe admin/sessione/profilo, gate abbonamento).
// Rimpiazzano i useEffect con fetch raw: cache con stale-while-revalidate,
// retry automatico (429 con attesa del backend, 5xx), abort automatico via
// signal del queryFn e niente richeste offline.
//
// Le dashboard dei dati (bollette, overview, ...) usano ancora
// lib/clientCache + loadCachedJson: la migrazione a useQuery è il passo
// successivo della roadmap (vedi memoria progetto).
import { useQuery } from '@tanstack/react-query'
import { ApiError, OfflineError, apiFetch, isOnline } from '../lib/api'

export interface FontiResponse {
  cliente: string
  descrizione?: string | null
  fonti: { fonte: string; attiva: boolean; dashboard: boolean }[]
  piano?: {
    piano_id?: string | null
    nome?: string | null
    max_fonti?: number | string | null
    max_storico_mesi?: number | string | null
  } | null
  fonti_attive?: number
  fonti_eccessive?: number
}

export interface SessioneResponse {
  impersonato?: { utente?: string | null; admin?: string | null } | null
}

export interface AbbonamentoResponse {
  attivo?: boolean | number | null
  scaduto?: boolean | number | null
  motivo?: string | null
  piano_id?: string | null
  valido_dal?: string | null
  valido_al?: string | null
  stato?: string | null
  user_auth?: boolean
}

// Retry SOLO su errori transitori: 429 (rate limit, con l'attesa dichiarata
// dal backend) e 5xx. 401/403/404 e offline non si ritentano.
export const retryTransitorio = (n: number, e: unknown): boolean => {
  if (e instanceof ApiError && (e.status === 429 || e.status >= 500)) return n < 2
  return false
}

export const delayRetry = (n: number, e: unknown): number => {
  if (e instanceof ApiError && e.attesaSec && e.attesaSec > 0) return e.attesaSec * 1000
  return 1000 * 2 ** n
}

export const isErroreTransitorio = (e: unknown): boolean =>
  !(e instanceof OfflineError) && !(e instanceof ApiError && [401, 403, 404].includes(e.status))

// Elenco fonti attive del cliente + stato piano (sidebar e pannello Fonti).
export const useFonti = () =>
  useQuery({
    queryKey: ['fonti'],
    queryFn: ({ signal }) => apiFetch<FontiResponse>('/api/fonti', { signal }),
    staleTime: 5 * 60 * 1000,
    retry: retryTransitorio,
    retryDelay: delayRetry,
    enabled: isOnline(),
  })

// Badge "Da revisionare" (n. documenti in attesa): queryKey con refreshTick
// per ricalcolare subito dopo un run ETL con nuovi dati.
export const useRevisioneCount = (refreshTick: number) =>
  useQuery({
    queryKey: ['revisione', 'count', refreshTick],
    queryFn: ({ signal }) => apiFetch<{ n?: number }>('/api/revisione', { signal }),
    staleTime: 60 * 1000,
    retry: retryTransitorio,
    retryDelay: delayRetry,
    enabled: isOnline(),
  })

// Probe admin: 403 = utente normale (valore false), 200 = true.
export const useAdminCheck = () =>
  useQuery({
    queryKey: ['admin', 'check'],
    queryFn: async ({ signal }) => {
      try {
        await apiFetch('/api/admin/check', { signal })
        return true
      } catch (e) {
        if (e instanceof ApiError && e.status === 403) return false
        throw e
      }
    },
    staleTime: 10 * 60 * 1000,
    retry: false,
  })

// Banner impersonazione: 401 qui NON slogga (la sessione dell'utente può
// essere valida anche se la probe fallisce).
export const useSessione = () =>
  useQuery({
    queryKey: ['sessione'],
    queryFn: ({ signal }) =>
      apiFetch<SessioneResponse>('/api/session', { signal, logoutOn401: false }),
    staleTime: 5 * 60 * 1000,
    retry: false,
  })

// Profilo personale disponibile (utenza mappata su un cliente).
export const useProfiloCheck = () =>
  useQuery({
    queryKey: ['profilo', 'check'],
    queryFn: async ({ signal }) => {
      try {
        await apiFetch('/api/profilo', { signal, logoutOn401: false })
        return true
      } catch (e) {
        if (e instanceof ApiError && (e.status === 403 || e.status === 404)) return false
        throw e
      }
    },
    staleTime: 10 * 60 * 1000,
    retry: false,
  })

// Gate abbonamento (fail-open: errore = null = non blocca).
export const useAbbonamento = () =>
  useQuery({
    queryKey: ['abbonamento'],
    queryFn: ({ signal }) =>
      apiFetch<AbbonamentoResponse>('/api/abbonamento', { signal, logoutOn401: false }),
    staleTime: 60 * 1000,
    retry: retryTransitorio,
    retryDelay: delayRetry,
  })
