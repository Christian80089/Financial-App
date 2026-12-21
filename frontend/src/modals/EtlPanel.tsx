import { useEffect, useRef, useState } from 'react'
import { Chip } from '../components/Chip'
import { Select } from '../components/Select'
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

// Limite di dimensione per ogni PDF caricato, allineato a
// UPLOAD_MAX_FILE_MB del backend (routers/etl.py: un file oltre viene
// rifiutato con 400). In UI lo scartiamo subito alla selezione, con un
// messaggio esplicito invece dell'errore a caricamento avviato.
const MAX_PDF_MB = 20
const MAX_PDF_BYTES = MAX_PDF_MB * 1024 * 1024

export function EtlPanel({
  onClose,
  fontiDisponibili,
  tipo,
  onRefresh,
  driveAttivo,
}: {
  onClose: () => void
  fontiDisponibili: Tipo[]
  tipo: Tipo
  onRefresh: () => void
  // Connettore Google Drive del cliente (config.clienti.drive_connection,
  // esposto da /api/fonti): true = mostra anche la sezione «Elabora da
  // Google Drive»; false = resta solo il caricamento PDF per fonte,
  // elaborato direttamente al termine del caricamento.
  driveAttivo: boolean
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
  // Upload PDF da UI (metodo principale dal 21/12/2026): i file scelti finiscono
  // nel volume di staging Databricks (POST /api/etl/uploads) e il run li
  // elabora; alla revisione del documento il file è eliminato dal volume.
  const [files, setFiles] = useState<File[]>([])
  // Fonte assegnata a OGNI PDF (array parallelo a files): è questa — non le
  // chip — a decidere in quale cartella del volume va ciascun documento,
  // così anche PDF di fonti diverse si caricano insieme senza incroci.
  // Il backend verifica pure che il CONTENUTO sia compatibile con la fonte
  // assegnata (verifica fonte↔PDF) e rifiuta il caricamento altrimenti.
  const [fileFonti, setFileFonti] = useState<string[]>([])
  // Fonte unica scelta PRIMA del caricamento: TUTTI i PDF selezionati la
  // ricevono. Per un caricamento con fonti miste si fanno più upload, uno
  // per fonte — un solo selettore nel pannello, niente confusione.
  const [fonteCaricamento, setFonteCaricamento] = useState('')
  const [uploadMsg, setUploadMsg] = useState<string | null>(null)
  const [caricamento, setCaricamento] = useState(false)
  const inputFilesRef = useRef<HTMLInputElement | null>(null)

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

  // fontiRun: fonti da elaborare (default: le chip selezionate). Dopo un
  // upload riceve l'UNIONE delle fonti assegnate ai PDF caricati.
  const avvia = async (fontiRun?: string[]) => {
    const target = fontiRun ?? selezionate
    if (!target.length || avvioInVoloRef.current) return
    avvioInVoloRef.current = true
    setAvviando(true)
    setAvvio(null)
    setAutoMsg(null)
    let runId = 0
    try {
      const r = await fetch('/api/etl/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fonti: target }),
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

  const scegliFiles = (fl: FileList | null) => {
    const tutti = Array.from(fl ?? []).filter((f) => f.name.toLowerCase().endsWith('.pdf'))
    // Limite di size: i PDF oltre MAX_PDF_BYTES non entrano nella lista
    // (il backend li rifiuterebbe comunque con 400 — meglio a monte).
    const pdfs = tutti.filter((f) => f.size <= MAX_PDF_BYTES)
    const scartati = tutti.filter((f) => f.size > MAX_PDF_BYTES)
    setFiles(pdfs)
    // Fonte di OGNI PDF: quella scelta prima del caricamento (flusso
    // "prima la fonte, poi i PDF"); in mancanza, l'unica chip selezionata.
    const def = fonteCaricamento || (selezionate.length === 1 ? selezionate[0] : '')
    setFileFonti(pdfs.map(() => def))
    if (!pdfs.length && !scartati.length) {
      setUploadMsg('nessun PDF valido selezionato')
      return
    }
    const parti: string[] = []
    if (pdfs.length) {
      parti.push(
        def
          ? `${pdfs.length} PDF pronto/i per la fonte ${FONTE_LABELS[def] ?? def}`
          : `${pdfs.length} PDF pronto/i: scegli prima la fonte di destinazione`,
      )
    }
    if (scartati.length) {
      parti.push(`❌ ${scartati.length} PDF scartato/i: oltre ${MAX_PDF_MB} MB`)
    }
    setUploadMsg(parti.join(' — '))
  }

  // Upload dei PDF, UNA richiesta per fonte assegnata: ogni documento va
  // nella cartella della PROPRIA fonte (il backend ne verifica il contenuto
  // e rifiuta i PDF non compatibili, TUTTO-O-NIENTE), poi il run parte da
  // solo sull'unione delle fonti caricate. Così anche PDF di fonti diverse
  // nello stesso caricamento restano isolati per fonte: nessun incrocio
  // possibile, mai istruzioni di estrazione sbagliate.
  // Il gate anti-doppio-run è lo stesso avvioInVoloRef di avvia().
  const caricaEAvvia = async () => {
    if (!files.length || caricamento || avvioInVoloRef.current) return
    if (files.some((_, i) => !fileFonti[i])) {
      setUploadMsg('scegli prima la fonte di destinazione del caricamento')
      return
    }
    // Raggruppa i file per fonte: i gruppi sono atomici (backend
    // tutto-o-niente), quindi un gruppo fallito non lascia mezzi file
    const gruppi = new Map<string, File[]>()
    files.forEach((f, i) => {
      const fonte = fileFonti[i]
      gruppi.set(fonte, [...(gruppi.get(fonte) ?? []), f])
    })
    const fatte = new Set<string>() // fonti già scritte nel volume con successo
    const togliFatte = () => {
      // i gruppi già caricati restano validi nel volume: si tolgono dalla
      // lista locale per non ricaricarli al prossimo tentativo (doppioni)
      setFiles((fs) => fs.filter((_, i) => !fatte.has(fileFonti[i])))
      setFileFonti((ff) => ff.filter((x) => !fatte.has(x)))
    }
    setCaricamento(true)
    setUploadMsg(null)
    let caricatiTot = 0
    try {
      for (const [fonte, gruppo] of gruppi) {
        const fd = new FormData()
        fd.append('fonte', fonte)
        for (const f of gruppo) fd.append('files', f, f.name)
        const r = await fetch('/api/etl/uploads', { method: 'POST', body: fd })
        const j: { caricati?: number; detail?: string } = await r.json()
        if (!r.ok || !j.caricati) {
          setUploadMsg(j.detail ?? `errore ${r.status}`)
          togliFatte()
          return
        }
        fatte.add(fonte)
        caricatiTot += j.caricati
      }
      setFiles([])
      setFileFonti([])
      setUploadMsg(`✅ ${caricatiTot} PDF caricati: avvio dell'elaborazione…`)
    } catch {
      setUploadMsg('errore di rete durante il caricamento')
      togliFatte()
      return
    } finally {
      setCaricamento(false)
    }
    avvia([...gruppi.keys()])
  }

  return (
    <div className="etl-overlay" onClick={onClose}>
      <div className="etl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="etl-head">
          <h2>⚙️ Elaborazione dati</h2>
          <button className="etl-close" onClick={onClose}>✕</button>
        </div>

        {avvio && (
          <div className="etl-section">
            <p className="etl-msg etl-err">{avvio}</p>
          </div>
        )}

        <div className="etl-section">
          <h3>{driveAttivo ? '1 · Carica i PDF' : 'Carica i PDF'}</h3>
          <p className="etl-hint">
            Scegli la fonte di destinazione, poi i PDF: tutti i documenti
            vanno nella fonte scelta e al termine del caricamento
            l'elaborazione parte da sola. Ogni PDF deve essere compatibile
            con la fonte (il backend lo verifica) e stare entro {MAX_PDF_MB} MB;
            i documenti estratti arrivano in «Da revisionare».
          </p>
          <div className="etl-row">
            <input
              ref={inputFilesRef}
              type="file"
              accept=".pdf,application/pdf"
              multiple
              hidden
              onChange={(e) => {
                scegliFiles(e.target.files)
                e.target.value = '' // consente di riselezionare lo stesso file
              }}
            />
            <Select
              value={fonteCaricamento}
              options={[
                { value: '', label: '— scegli la fonte —' },
                ...fontiDisponibili.map((fo) => ({
                  value: fo,
                  label: FONTE_LABELS[fo] ?? fo,
                })),
              ]}
              onChange={(v) => {
                setFonteCaricamento(String(v))
                // vale per TUTTO il caricamento: anche i file già scelti
                // vengono riassegnati alla nuova fonte
                setFileFonti((ff) => ff.map(() => String(v)))
              }}
              ariaLabel="Fonte di destinazione dei PDF da caricare"
            />
            <button
              className="etl-btn"
              onClick={() => inputFilesRef.current?.click()}
              disabled={!!run || caricamento}
            >
              📎 Scegli PDF…
            </button>
          </div>
          {files.length > 0 && (
            <ul className="etl-file-list">
              {files.map((f, i) => (
                <li key={f.name} className="etl-file-row">
                  <span className="etl-file-name">
                    📄 {f.name}{' '}
                    <small>
                      ({Math.ceil(f.size / 1024)} KB ·{' '}
                      {fileFonti[i] ? FONTE_LABELS[fileFonti[i]] ?? fileFonti[i] : 'senza fonte'})
                    </small>
                  </span>
                </li>
              ))}
              <li className="etl-file-actions">
                <button
                  className="etl-btn etl-btn-ghost"
                  onClick={() => {
                    setFiles([])
                    setFileFonti([])
                    setUploadMsg(null)
                  }}
                >
                  ✕ Rimuovi selezione
                </button>
              </li>
            </ul>
          )}
          {uploadMsg && <p className="etl-msg">{uploadMsg}</p>}
          {!run && files.length > 0 && (
            <button
              className="etl-btn"
              onClick={caricaEAvvia}
              disabled={caricamento || avviando || files.some((_, i) => !fileFonti[i])}
            >
              {caricamento ? '⏳ Caricamento…' : '⬆️ Carica e elabora'}
            </button>
          )}
        </div>

        {driveAttivo && (
          <div className="etl-section">
            <h3>2 · Oppure elabora da Google Drive</h3>
            <p className="etl-hint">
              Cerca i nuovi documenti nelle cartelle Google Drive del cliente
              per le fonti scelte qui sotto (sorgente storica, senza
              caricamenti): al termine, se arrivano nuovi dati, la pagina si
              aggiorna da sola.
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
            {!run && files.length === 0 && (
              <button className="etl-btn" onClick={() => avvia()} disabled={!selezionate.length || avviando}>
                {avviando ? '⏳ Avvio…' : '▶ Elabora da Drive'}
              </button>
            )}
          </div>
        )}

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
