import { useEffect, useRef, useState } from 'react'
import { Chip } from '../components/Chip'
import { FONTE_LABELS } from '../lib/fontiLabels'
import type { Tipo } from '../types'

// --- Elaborazione ETL (modale, estratta da App.tsx): run job con barra di
// avanzamento + refresh forzato ---
interface EtlTask {
  task_key: string
  label: string
  state: string
}

interface EtlRun {
  run_id: number
  state: string
  running: boolean
  progress: number
  tasks: EtlTask[]
  new_data?: string[] | null
}

export function EtlPanel({
  onClose,
  fontiDisponibili,
  tipo,
  onRefresh,
}: {
  onClose: () => void
  fontiDisponibili: Tipo[]
  tipo: Tipo
  onRefresh: () => void
}) {
  const [selezionate, setSelezionate] = useState<string[]>([])
  const [avvio, setAvvio] = useState<string | null>(null)
  const [run, setRun] = useState<EtlRun | null>(null)
  const [autoMsg, setAutoMsg] = useState<string | null>(null)
  // Guardia sincrona anti doppio click: "Avvia elaborazione" lancia un job
  // Databricks (NON idempotente) e lo stato React arriva troppo tardi rispetto
  // a click velocissimi — senza guardia partivano DUE run in parallelo.
  const avvioInVoloRef = useRef(false)
  const [avviando, setAvviando] = useState(false)
  // Polling di avanzamento: tenuto in ref per fermarlo se il pannello viene
  // chiuso mentre il run è ancora in corso (niente timer orfani in background).
  const pollTimerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (pollTimerRef.current !== null) window.clearInterval(pollTimerRef.current)
    },
    [],
  )

  const faseLabel = (st: string): string => {
    if (st === 'PENDING' || st === 'BLOCKED' || st === 'QUEUED') return '⏳ in attesa'
    if (st === 'RUNNING') return '⏱️ in corso'
    if (st === 'SUCCESS') return '✅ completata'
    if (st === 'FAILED' || st === 'TIMEDOUT' || st === 'INTERNAL_ERROR') return '❌ fallita'
    if (st === 'SKIPPED') return '➖ saltata'
    return st
  }

  const avvia = async () => {
    if (!selezionate.length || avvioInVoloRef.current) return
    avvioInVoloRef.current = true
    setAvviando(true)
    setAvvio(null)
    setAutoMsg(null)
    let runId = 0
    try {
      const r = await fetch('/api/etl/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fonti: selezionate }),
      })
      const j: { run_id?: number; detail?: string } = await r.json()
      if (!r.ok || !j.run_id) {
        setAvvio(j.detail ?? `errore ${r.status}`)
        return
      }
      runId = j.run_id
      setRun({ run_id: runId, state: 'PENDING', running: true, progress: 0, tasks: [] })
    } catch {
      setAvvio('errore di rete')
      return
    } finally {
      avvioInVoloRef.current = false
      setAvviando(false)
    }
    const timer = window.setInterval(async () => {
      try {
        const sr = await fetch(`/api/etl/runs/${runId}`)
        const sj: EtlRun = await sr.json()
        if (sr.ok) setRun(sj)
        if (!sj.running) {
          window.clearInterval(timer)
          pollTimerRef.current = null
          // Refresh automatico SOLO se il run ha caricato nuovi dati (new_data =
          // confronto pre/post-run sulle raw, backend). La cache backend è già
          // invalidata per le fonti toccate: remontare la pagina basta, senza
          // consumare la quota dei refresh manuali.
          const nuove = sj.new_data ?? []
          if (sj.state === 'SUCCESS' && nuove.length > 0) {
            const labels = nuove.map((f) => FONTE_LABELS[f] ?? f).join(', ')
            if (tipo === 'overview' || nuove.includes(tipo)) {
              onRefresh()
              setAutoMsg(`🔄 Nuovi dati (${labels}): pagina aggiornata automaticamente`)
            } else {
              setAutoMsg(`ℹ️ Nuovi dati in ${labels}: pagina corrente non interessata`)
            }
          } else if (sj.state === 'SUCCESS') {
            setAutoMsg('ℹ️ Nessun nuovo dato caricato: nessun aggiornamento necessario')
          }
        }
      } catch {
        /* nuovo tentativo al prossimo tick */
      }
    }, 4000)
    pollTimerRef.current = timer
  }

  const completato = run && !run.running

  return (
    <div className="etl-overlay" onClick={onClose}>
      <div className="etl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="etl-head">
          <h2>⚙️ Elaborazione dati</h2>
          <button className="etl-close" onClick={onClose}>✕</button>
        </div>

        <div className="etl-section">
          <h3>Elabora</h3>
          <p className="etl-hint">
            Elabora i nuovi documenti delle fonti selezionate. Al termine, se
            arrivano nuovi dati, la pagina si aggiorna da sola.
          </p>
          <div className="etl-row etl-chips">
            {fontiDisponibili.map((f) => (
              <Chip
                key={f}
                active={selezionate.includes(f)}
                onClick={() =>
                  setSelezionate((s) => (s.includes(f) ? s.filter((x) => x !== f) : [...s, f]))
                }
              >
                {FONTE_LABELS[f] ?? f}
              </Chip>
            ))}
          </div>
          {avvio && <p className="etl-msg etl-err">{avvio}</p>}
          {!run && (
            <button className="etl-btn" onClick={avvia} disabled={!selezionate.length || avviando}>
              {avviando ? '⏳ Avvio…' : '▶ Avvia elaborazione'}
            </button>
          )}
        </div>

        {run && (
          <div className="etl-section">
            <h3>Avanzamento (run {run.run_id})</h3>
            <div className="etl-progress">
              <div className="etl-progress-bar" style={{ width: `${run.progress}%` }} />
            </div>
            <ul className="etl-tasks">
              {run.tasks.map((t) => (
                <li key={t.task_key}>
                  {t.label} — {faseLabel(t.state)}
                </li>
              ))}
            </ul>
            {autoMsg && <p className="etl-msg">{autoMsg}</p>}
            {completato && run.state === 'SUCCESS' && (
              <div className="etl-done">✅ Elaborazione completata.</div>
            )}
            {completato && run.state !== 'SUCCESS' && (
              <div className="etl-done etl-err">❌ Run terminato ({run.state}) — controllare i run del job.</div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
