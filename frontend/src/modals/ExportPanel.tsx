import { useState } from 'react'
import { Select } from '../components/Select'
import { FocusTrap } from '../components/FocusTrap'
import { Chip } from '../components/Chip'
import { apiFetch } from '../lib/api'
import { esportaExcel, esportaPdfUi } from '../lib/export'
import { FONTE_LABELS } from '../lib/fontiLabels'
import type { Tipo } from '../types'

// Pannello Esporta (modale, estratto da App.tsx): PDF cattura la dashboard
// corrente, Excel esporta i dati delle fonti selezionate e "entrambi" scarica
// i due file. La selezione fonti riguarda solo Excel; il PDF è fedele alla
// pagina aperta in quel momento.
export function ExportPanel({
  onClose,
  fontiDisponibili,
}: {
  onClose: () => void
  fontiDisponibili: Tipo[]
}) {
  const [selezionate, setSelezionate] = useState<string[]>(fontiDisponibili.slice())
  const [formato, setFormato] = useState<'pdf' | 'xlsx' | 'entrambi'>('pdf')
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const esporta = async () => {
    setBusy(true)
    setMsg(null)
    try {
      if (formato === 'pdf' || formato === 'entrambi') await esportaPdfUi()
      if (formato === 'xlsx' || formato === 'entrambi') {
        if (!selezionate.length) throw new Error('seleziona almeno una fonte per Excel')
        const fogli: { nome: string; righe: Record<string, unknown>[] }[] = []
        for (const f of selezionate) {
          const j = await apiFetch<{ header?: Record<string, unknown>[] }>(
            `/api/bollette?tipo=${encodeURIComponent(f)}`,
          )
          if (j.header?.length) {
            fogli.push({ nome: FONTE_LABELS[f] ?? f, righe: j.header })
          }
        }
        if (!fogli.length) {
          setMsg('ℹ️ Nessun documento confermato nelle fonti selezionate: niente da esportare in Excel')
          if (formato === 'entrambi') return
        } else {
          await esportaExcel(fogli, 'fonti')
        }
      }
      setMsg('✅ Esportazione completata')
    } catch (e) {
      setMsg(`❌ ${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="etl-overlay" onClick={onClose}>
      <FocusTrap
        className="etl-modal"
        onEsc={onClose}
        labelledBy="export-titolo"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="etl-head">
          <h2 id="export-titolo">📤 Esporta</h2>
          <button className="etl-close" onClick={onClose}>✕</button>
        </div>

        <div className="etl-section">
          <h3>Formato</h3>
          <Select
            value={formato}
            ariaLabel="Formato di esportazione"
            options={[
              { value: 'pdf', label: 'PDF (screenshot UI)' },
              { value: 'xlsx', label: 'Excel' },
              { value: 'entrambi', label: 'PDF e Excel' },
            ]}
            onChange={(v) => setFormato(v as 'pdf' | 'xlsx' | 'entrambi')}
          />
          <h3>Fonti Excel</h3>
          <p className="etl-hint">
            PDF: screenshot della dashboard aperta, impaginato su A4.
            Excel: un foglio per fonte selezionata (solo documenti confermati).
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
          {msg && <p className="etl-msg">{msg}</p>}
          <button
            className="etl-btn"
            onClick={esporta}
            disabled={busy || ((formato === 'xlsx' || formato === 'entrambi') && !selezionate.length)}
          >
            {busy ? '⏳ Esportazione…' : '📥 Esporta'}
          </button>
        </div>
      </FocusTrap>
    </div>
  )
}
