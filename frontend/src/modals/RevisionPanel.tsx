import { useEffect, useRef, useState } from 'react'
import { FONTE_LABELS } from '../lib/fontiLabels'
import { eur, num } from '../lib/format'

interface RevisioneDoc {
  // bk = business key del documento (identità di business, non il path):
  // la conferma viaggia su di essa — un doc ricaricato da un path diverso
  // resta confermato.
  bk: string | null
  file_path: string
  fonte: string
  fornitore: string | null
  numero: string | null
  data_documento: string | null
  importo_eur: number | string | null
}

// Coda "Da revisionare" (modale, estratta da App.tsx): documenti estratti
// dall'ETL in attesa di decisione; finché non sono confermati NON compaiono
// nelle dashboard.
export function RevisionPanel({
  onClose,
  onChanged,
}: {
  onClose: () => void
  onChanged: (n: number) => void
}) {
  const [righe, setRighe] = useState<RevisioneDoc[] | null>(null)
  const [errore, setErrore] = useState<string | null>(null)
  // Busy per SINGOLO documento (Set): prima un solo booleano disabilitava TUTTI
  // i bottoni per l'intero round trip, e i click rapidi sulle altre righe
  // venivano ingoiati. Ora ogni riga aspetta solo se stessa.
  const [busy, setBusy] = useState<Set<string>>(new Set())
  // "Conferma tutti": operazione di massa, blocca la tabella mentre vola.
  const [busyTutti, setBusyTutti] = useState(false)
  // Guardia sincrona anti doppio click (lo stato React arriva troppo tardi
  // rispetto a click velocissimi sulla stessa riga).
  const inVoloRef = useRef<Set<string>>(new Set())
  // Specchio sempre aggiornato delle righe: i conteggi del badge non passano
  // più per closures stalle di conferme ravvicinate.
  const righeRef = useRef<RevisioneDoc[] | null>(null)

  useEffect(() => {
    setErrore(null)
    fetch('/api/revisione')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`API error ${r.status}`))))
      .then((j: { righe?: RevisioneDoc[]; n?: number }) => {
        setRighe(j.righe ?? [])
        onChanged(j.n ?? 0)
      })
      .catch(() => setErrore('coda di revisione non raggiungibile'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    righeRef.current = righe
  }, [righe])

  // Conferma/rigetta con RIMOZIONE OTTIMISTICA immediata: la riga sparisce al
  // click, il POST viaggia in parallelo e il badge è ricalcolato dallo
  // specchio ref — più decisioni rapide non si aspettano tra loro e il
  // conteggio resta corretto. Se il POST fallisce la riga torna in lista
  // con il motivo in chiaro (niente righe perse in silenzio).
  const decidi = async (doc: RevisioneDoc, url: string) => {
    const key = doc.file_path
    if (inVoloRef.current.has(key)) return
    inVoloRef.current.add(key)
    setBusy((s) => new Set(s).add(key))
    setErrore(null)
    const applica = (lista: RevisioneDoc[]) => {
      righeRef.current = lista
      setRighe(lista)
      onChanged(lista.length)
    }
    applica((righeRef.current ?? []).filter((d) => d.file_path !== doc.file_path))
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conferme: [{ bk: doc.bk, fonte: doc.fonte, file_path: doc.file_path }] }),
      })
      if (!r.ok) {
        const j: { detail?: string } = await r.json().catch(() => ({}))
        setErrore(j.detail ?? `errore ${r.status}`)
        // decisione NON salvata: rimetti la riga in coda
        if (!(righeRef.current ?? []).some((d) => d.file_path === doc.file_path))
          applica([doc, ...(righeRef.current ?? [])])
        return
      }
    } catch {
      setErrore('errore di rete')
      if (!(righeRef.current ?? []).some((d) => d.file_path === doc.file_path))
        applica([doc, ...(righeRef.current ?? [])])
    } finally {
      inVoloRef.current.delete(key)
      setBusy((s) => {
        const n = new Set(s)
        n.delete(key)
        return n
      })
    }
  }

  const conferma = (doc: RevisioneDoc) => decidi(doc, '/api/revisione/conferma')
  const rigetta = (doc: RevisioneDoc) => decidi(doc, '/api/revisione/rigetta')

  const confermaTutti = async () => {
    setBusyTutti(true)
    try {
      const r = await fetch('/api/revisione/conferma', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tutti: true }),
      })
      if (!r.ok) {
        const j: { detail?: string } = await r.json().catch(() => ({}))
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setRighe([])
      righeRef.current = []
      onChanged(0)
    } catch {
      setErrore('errore di rete')
    } finally {
      setBusyTutti(false)
    }
  }

  return (
    <div className="etl-overlay" onClick={onClose}>
      <div className="etl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="etl-head">
          <h2>🧾 Da revisionare</h2>
          <button className="etl-close" onClick={onClose}>✕</button>
        </div>

        <div className="etl-section">
          <p className="etl-hint">
            Documenti estratti dall'ETL in attesa di decisione: finché non
            sono confermati NON compaiono nelle dashboard. Conferma → compare;
            Rigetta → escluso dalle dashboard (i dati restano nel database).
          </p>
          {errore && <p className="etl-msg etl-err">{errore}</p>}
          {righe === null ? (
            <p className="etl-msg">Caricamento…</p>
          ) : righe.length === 0 ? (
            <div className="etl-done">✅ Nessun documento da revisionare.</div>
          ) : (
            <>
              <div className="table-wrapper">
              <table className="rev-table">
                <thead>
                  <tr>
                    <th>Fonte</th>
                    <th>Fornitore</th>
                    <th>Numero</th>
                    <th>Data</th>
                    <th>Importo</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {righe.map((d) => (
                    <tr key={d.file_path}>
                      <td>{FONTE_LABELS[d.fonte] ?? d.fonte}</td>
                      <td>{d.fornitore ?? '—'}</td>
                      <td>{d.numero ?? '—'}</td>
                      <td>{d.data_documento ? d.data_documento.slice(0, 10) : '—'}</td>
                      <td>{d.importo_eur != null ? eur(num(d.importo_eur)) : '—'}</td>
                      <td>
                        <button
                          className="etl-btn rev-btn"
                          disabled={busyTutti || busy.has(d.file_path)}
                          onClick={() => conferma(d)}
                        >
                          {busy.has(d.file_path) ? '⏳' : '✓ Conferma'}
                        </button>{' '}
                        <button
                          className="etl-btn rev-btn rev-btn-reject"
                          disabled={busyTutti || busy.has(d.file_path)}
                          onClick={() => rigetta(d)}
                        >
                          {busy.has(d.file_path) ? '⏳' : '✕ Rigetta'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
              <button className="etl-btn" disabled={busyTutti} onClick={confermaTutti}>
                {busyTutti ? '⏳ Confermo…' : `✓ Conferma tutti (${righe.length})`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
