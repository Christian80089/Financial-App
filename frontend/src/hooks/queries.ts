// Hook TanStack Query per le risorse caricate a mount dell'app (fonti,
// badge revisione, probe admin/sessione/profilo, gate abbonamento).
// Rimpiazzano i useEffect con fetch raw: cache con stale-while-revalidate,
// retry automatico (429 con attesa del backend, 5xx), abort automatico via
// signal del queryFn e niente richeste offline.
//
// Le dashboard dei dati (bollette, overview, scadenze, anomalie, budget,
// confronto, obiettivi) sono migrate qui sotto: TanStack Query è l'UNICA
// cache client dei payload (lib/clientCache non è più usato dall'app).
import { useQuery } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import { ApiError, OfflineError, apiFetch, isOnline } from '../lib/api'
import type { Tipo } from '../types'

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
  // Connettore Google Drive del cliente (config.clienti.drive_connection):
  // presente = pannello Elaborazione completo (avvio anche per le cartelle
  // Drive); assente = solo caricamento PDF per fonte.
  drive_connection?: string | null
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

// ---------------------------------------------------------------------------
// Dashboard dei dati (ex lib/clientCache): TanStack Query è l'unica cache
// client dei payload. TTL 5 minuti allineato alla cache backend; un remount
// (switch fonte, refresh post-ETL) serve il payload in cache e riscarica in
// background. Le mutazioni (pagamenti, budget, obiettivi, ETL) invalidano
// le chiavi qui dichiarate — niente più doppie strategie di cache.
// 429 (quota refresh manuali) NON si ritenta: l'attesa dichiarata dal backend
// può essere di decine di minuti — l'UI mostra i dati già in cache.
// ---------------------------------------------------------------------------
const DASH_STALE_MS = 5 * 60 * 1000

export const retryDati = (n: number, e: unknown): boolean =>
  e instanceof ApiError && e.status >= 500 && n < 2

// Messaggio leggibile di un errore query (null se nessun errore): le
// dashboard lo mostrano SOLO senza dati in cache (come loadCachedJson,
// che con dati già mostrati teneva il payload precedente in silenzio).
export const msgErroreQuery = (e: unknown): string | null =>
  e ? (e instanceof Error ? e.message : String(e)) : null

// Bollette di una fonte (luce, gas, ... stipendio, estratti_conto): il
// payload è tipizzato dal chiamante (ApiResponse/StipendioResponse/...).
export const useBollette = <T,>(tipo: Tipo) =>
  useQuery({
    queryKey: ['bollette', tipo],
    queryFn: ({ signal }) => apiFetch<T>(`/api/bollette?tipo=${tipo}`, { signal }),
    staleTime: DASH_STALE_MS,
    retry: retryDati,
    retryDelay: delayRetry,
  })

export const useOverview = <T,>() =>
  useQuery({
    queryKey: ['overview'],
    queryFn: ({ signal }) => apiFetch<T>('/api/overview', { signal }),
    staleTime: DASH_STALE_MS,
    retry: retryDati,
    retryDelay: delayRetry,
  })

export const useScadenze = <T,>() =>
  useQuery({
    queryKey: ['scadenze'],
    queryFn: ({ signal }) => apiFetch<{ righe?: T[] }>('/api/scadenze', { signal }),
    staleTime: DASH_STALE_MS,
    retry: retryDati,
    retryDelay: delayRetry,
  })

export interface AnomalieVerificateResponse {
  righe?: { bk: string | null; fonte: string; tipo_anomalia: string }[]
}

export const useAnomalieVerificate = () =>
  useQuery({
    queryKey: ['anomalie'],
    queryFn: ({ signal }) => apiFetch<AnomalieVerificateResponse>('/api/anomalie', { signal }),
    staleTime: DASH_STALE_MS,
    retry: retryDati,
    retryDelay: delayRetry,
  })

// Budget della singola fonte (card nella dashboard della fonte).
export const useBudgetFonte = <T,>(tipo: Tipo) =>
  useQuery({
    queryKey: ['budget-fonte', tipo],
    queryFn: ({ signal }) => apiFetch<{ righe?: T[] }>(`/api/budget?fonte=${tipo}`, { signal }),
    staleTime: DASH_STALE_MS,
    retry: retryDati,
    retryDelay: delayRetry,
  })

// Confronto multi-periodo (aggregazione lato server): chiave = periodi
// serializzati + raggruppamento, stessa granularità della vecchia
// cache-per-URL (5 minuti).
export const useConfronto = <T,>(periodi: string, raggruppa: 'fonte' | 'categoria') =>
  useQuery({
    queryKey: ['confronto', periodi, raggruppa],
    queryFn: ({ signal }) =>
      apiFetch<T>(`/api/confronto?periodi=${encodeURIComponent(periodi)}&raggruppa=${raggruppa}`, {
        signal,
      }),
    staleTime: DASH_STALE_MS,
    retry: retryDati,
    retryDelay: delayRetry,
    enabled: !!periodi,
  })

// Budget consuntivo del mese (overview): chiave anno+mese, il cambio dei
// Select riscarica da solo.
export const useBudgetConsumo = <T,>(anno: number, mese: number) =>
  useQuery({
    queryKey: ['budget-consumo', anno, mese],
    queryFn: ({ signal }) =>
      apiFetch<T>(`/api/budget/consumo?anno=${anno}&mese=${mese}`, { signal }),
    staleTime: DASH_STALE_MS,
    retry: retryDati,
    retryDelay: delayRetry,
  })

// Obiettivi di risparmio (elenco con progresso aggiornato a oggi): le
// mutazioni di creazione/modifica/eliminazione invalidano la chiave.
export const useObiettivi = <T,>() =>
  useQuery({
    queryKey: ['obiettivi'],
    queryFn: ({ signal }) => apiFetch<T>('/api/obiettivi', { signal }),
    staleTime: DASH_STALE_MS,
    retry: retryDati,
    retryDelay: delayRetry,
  })

// Precaricamento per hover/focus sulla sidebar: stessa queryKey e staleTime
// delle query montate — il click successivo serve il dato già in cache,
// senza richieste duplicate.
export const prefetchDati = (qc: QueryClient, queryKey: unknown[], path: string): Promise<void> =>
  qc.prefetchQuery({
    queryKey,
    queryFn: ({ signal }) => apiFetch(path, { signal }),
    staleTime: DASH_STALE_MS,
  })
