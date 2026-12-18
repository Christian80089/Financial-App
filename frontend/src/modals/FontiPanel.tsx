import { useEffect, useRef, useState } from 'react'
import { FONTE_LABELS } from '../lib/fontiLabels'

// Fonti attive del cliente: risposta di /api/fonti (backend). Le chiavi di
// "fonti" nel config JSON del cliente definiscono le fonti attive, con
// dashboard=true se l'app ha una pagina dedicata. (Estratta da App.tsx.)
interface FontiResponse {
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

export function FontiPanel({
  initialStato,
  onClose,
  onFontiChanged,
}: {
  initialStato?: FontiResponse | null
  onClose: () => void
  onFontiChanged: () => void
}) {
  const [stato, setStato] = useState<FontiResponse | null>(initialStato ?? null)
  const [errore, setErrore] = useState<string | null>(null)
  // Busy per SINGOLA fonte (Set): click ravvicinati su più fonti procedono in
  // parallelo e ogni riga mostra solo il proprio stato di attesa (prima un
  // solo booleano per tutta la tabella con ricarica completa a ogni click).
  const [busy, setBusy] = useState<Set<string>>(new Set())
  // Guardia sincrona anti doppio click: lo stato React arriva troppo tardi
  // rispetto a click velocissimi sulla stessa riga.
  const inVoloRef = useRef<Set<string>>(new Set())
  // Notifica al padre (sidebar + refresh dashboard) RAGGRUPPATA: più click
  // ravvicinati = UN solo refresh pesante invece di uno per click.
  const notificaTimer = useRef<number | null>(null)

  const carica = () =>
    fetch('/api/fonti')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`API error ${r.status}`))))
      .then((f: FontiResponse) => setStato(f))
      .catch(() => setErrore('config fonti non raggiungibile'))

  useEffect(() => {
    if (stato === null) carica()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const notificaCambiata = () => {
    if (notificaTimer.current !== null) window.clearTimeout(notificaTimer.current)
    notificaTimer.current = window.setTimeout(() => {
      notificaTimer.current = null
      onFontiChanged()
    }, 600)
  }

  // Toggle OTTIMISTICO: la riga cambia stato SUBITO al click, senza attendere
  // il round trip POST + GET /api/fonti di prima (fonti_attive/eccessive
  // ricalcolati in locale). Il POST viaggia in parallelo; solo un suo
  // fallimento risincronizza dal backend (carica) e mostra il motivo.
  const toggle = async (fonte: string, attiva: boolean) => {
    if (inVoloRef.current.has(fonte)) return
    inVoloRef.current.add(fonte)
    setBusy((s) => new Set(s).add(fonte))
    setErrore(null)
    setStato((s) => {
      if (!s) return s
      const fonti = s.fonti.map((f) =>
        f.fonte === fonte ? { ...f, attiva, dashboard: attiva } : f,
      )
      const attive = Math.max(0, (s.fonti_attive ?? 0) + (attiva ? 1 : -1))
      const max = s.piano?.max_fonti
      return {
        ...s,
        fonti,
        fonti_attive: attive,
        fonti_eccessive: max != null ? Math.max(0, attive - Number(max)) : 0,
      }
    })
    try {
      const r = await fetch('/api/fonti/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fonte, attiva }),
      })
      if (!r.ok) {
        const j: { detail?: string } = await r.json().catch(() => ({}))
        setErrore(j.detail ?? `errore ${r.status}`)
        await carica()
        return
      }
      notificaCambiata()
    } catch {
      setErrore('errore di rete')
      await carica()
    } finally {
      inVoloRef.current.delete(fonte)
      setBusy((s) => {
        const n = new Set(s)
        n.delete(fonte)
        return n
      })
    }
  }

  const attive = stato?.fonti_attive ?? 0
  const eccessive = stato?.fonti_eccessive ?? 0
  return (
    <div className="etl-overlay" onClick={onClose}>
      <div className="etl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="etl-head">
          <h2>🔌 Gestione fonti</h2>
          <button className="etl-close" onClick={onClose}>✕</button>
        </div>
        <div className="etl-section">
          <p className="etl-hint">
            Attiva o disattiva le fonti del tuo cliente. La disattivazione non
            cancella i dati; le fonti disattivate possono essere riattivate entro
            il limite del piano.
          </p>
          {stato?.piano && (
            <div className="fonti-piano">
              <b>Piano {stato.piano.nome ?? stato.piano.piano_id}</b>
              <span>{attive} / {stato.piano.max_fonti ?? '—'} fonti attive</span>
              <span>Storico visibile: {stato.piano.max_storico_mesi ?? '—'} mesi</span>
            </div>
          )}
          {eccessive > 0 && (
            <div className="fonti-downgrade">
              ⚠️ Hai {eccessive} fonti in eccesso rispetto al piano: disattivale per
              continuare a usare l'app senza limitazioni di navigazione.
            </div>
          )}
          {errore && <p className="etl-msg etl-err">{errore}</p>}
          {stato === null ? (
            <p className="etl-msg">Caricamento…</p>
          ) : (
            <div className="table-wrapper">
              <table className="rev-table">
                <thead>
                  <tr>
                    <th>Fonte</th>
                    <th>Stato</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {stato.fonti.map((f) => (
                    <tr key={f.fonte}>
                      <td>{FONTE_LABELS[f.fonte] ?? f.fonte}</td>
                      <td>
                        <span className={`admin-pill ${f.attiva ? 'ok' : 'bad'}`}>
                          {f.attiva ? 'Attiva' : 'Disattivata'}
                        </span>
                      </td>
                      <td>
                        <button
                          className="etl-btn"
                          disabled={busy.has(f.fonte)}
                          onClick={() => void toggle(f.fonte, !f.attiva)}
                        >
                          {busy.has(f.fonte) ? '…' : f.attiva ? 'Disattiva' : 'Attiva'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
