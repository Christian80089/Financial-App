// Stati condivisi per le query: skeleton di caricamento, errore con retry
// (403/429/5xx/network con messaggi dedicati) e banner offline.
// Da usare al posto dei testi "caricamento..."/errori grezzi durante la
// migrazione delle dashboard a TanStack Query (vedi roadmap in memoria).
import React, { useEffect, useState } from 'react'
import { ApiError, OfflineError } from '../lib/api'
import { isErroreTransitorio as transitorio } from '../hooks/queries'

// Skeleton pulsante riutilizzabile (KPI, righe tabella, grafici).
export function Skeleton({ width = '100%', height = 16, radius = 8, style }: {
  width?: number | string
  height?: number | string
  radius?: number
  style?: React.CSSProperties
}) {
  return (
    <span
      className="skeleton-box"
      style={{ width, height, borderRadius: radius, ...style }}
      aria-hidden="true"
    />
  )
}

const messaggioErrore = (e: unknown): string => {
  if (e instanceof OfflineError) return 'Sei offline: la connessione è assente.'
  if (e instanceof ApiError && e.status === 403)
    return 'Non hai i permessi per questo contenuto.'
  if (e instanceof ApiError && e.status === 429)
    return e.attesaSec
      ? `Troppe richieste: riprova tra ${e.attesaSec}s.`
      : 'Troppe richieste: riprova tra poco.'
  if (e instanceof ApiError && e.status >= 500)
    return 'Errore del server: riprova più tardi.'
  return e instanceof Error ? e.message : 'Errore imprevisto.'
}

// Errore con pulsante Riprova (invalidate/refetch gestito dal chiamante con
// la callback onRetry). role=alert: annuncio immediato agli screen reader.
export function ErrorState({ error, onRetry }: {
  error: unknown
  onRetry: () => void
}) {
  return (
    <div className="query-error" role="alert">
      <span>⚠️ {messaggioErrore(error)}</span>
      {transitorio(error) && (
        <button className="etl-btn" onClick={onRetry}>
          Riprova
        </button>
      )}
    </div>
  )
}

// Banner offline globale: si mostra quando il browser perde la rete e
// scompare al rientro (eventi online/offline del navigator).
export function useOnline(): boolean {
  const [online, setOnline] = useState(
    typeof navigator === 'undefined' ? true : navigator.onLine,
  )
  useEffect(() => {
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])
  return online
}

export function OfflineBanner() {
  const online = useOnline()
  if (online) return null
  return (
    <div className="offline-banner" role="status" aria-live="polite">
      📡 Sei offline: le modifiche e gli aggiornamenti riprenderanno al rientro della connessione.
    </div>
  )
}
