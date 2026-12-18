// Dashboard dedicata agli estratti conto bancari (ING Conto Corrente Arancio):
// KPI di saldo/entrate/uscite, trend con granularità giorno/mese/trimestre/anno
// e saldo finale, categorie
// di movimento (ciambella) e lista completa dei movimenti filtrabili per anno.
// Estratta da App.tsx: caricata on demand (React.lazy).
import { useEffect, useMemo, useRef, useState } from 'react'
import { Bar, Doughnut } from '../charts'
import type { ChartData, ChartOptions } from '../charts'
import { Chip } from '../components/Chip'
import { Select } from '../components/Select'
import { msgErroreQuery, useBollette } from '../hooks/queries'
import type { EstrattiContoResponse, Movimento } from '../types'
import { catColorOf, dateFmt, eur, granKey, granLabel, num } from '../lib/format'
import type { Gran } from '../lib/format'

export default function EstrattiContoDashboard() {
  // Movimenti via TanStack Query (unica cache client dell'app).
  const estrattiQ = useBollette<EstrattiContoResponse>('estratti_conto')
  const data = estrattiQ.data ?? null
  const loading = estrattiQ.isPending && !data
  const error = data ? null : msgErroreQuery(estrattiQ.error)
  const [selAnni, setSelAnni] = useState<string[]>([])
  const [catMode, setCatMode] = useState<'uscite' | 'entrate'>('uscite')
  const [gran, setGran] = useState<Gran>('trimestre')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const [selCat, setSelCat] = useState<string[]>([])
  const [colDal, setColDal] = useState('')
  const [colAl, setColAl] = useState('')
  const [colDesc, setColDesc] = useState('')
  const [colMin, setColMin] = useState('')
  const [colMax, setColMax] = useState('')

  const annoDi = (iso: string | null): string =>
    iso ? String(new Date(iso).getFullYear()) : ''

  const anni = useMemo(
    () =>
      [...new Set((data?.dettaglio ?? []).map((mv) => annoDi(mv.data_operazione)).filter(Boolean))].sort(),
    [data],
  )

  // Default: al primo caricamento dei dati sono selezionati gli ULTIMI 2
  // anni disponibili; gli anni più vecchi restano raggiungibili dai chip
  // (desselezionare tutti i chip = nessun filtro, tutti gli anni).
  const anniDefaultRef = useRef(false)
  useEffect(() => {
    if (!anniDefaultRef.current && anni.length) {
      anniDefaultRef.current = true
      setSelAnni(anni.slice(-2))
    }
  }, [anni])

  const toggleAnno = (a: string) => {
    setSelAnni(selAnni.includes(a) ? selAnni.filter((v) => v !== a) : [...selAnni, a])
    setPage(1)
  }

  const filteredHeader = useMemo(
    () =>
      (data?.header ?? []).filter(
        (h) => selAnni.length === 0 || selAnni.includes(annoDi(h.data_riferimento)),
      ),
    [data, selAnni],
  )

  // Categoria del movimento. ING: parte della descrizione prima del separatore
  // ' - '. Deutsche Bank: le descrizioni non usano il separatore (ogni movimento
  // avrebbe una categoria diversa con NOP, negozi e date), quindi vengono
  // normalizzate con regole su parole chiave in macro-categorie condivise con
  // ING (PAGAMENTO CARTA, GIROCONTO, ...) più alcune specifiche DB.
  const catDi = (mv: Movimento): string => {
    const d = (mv.descrizione || '—').trim()
    if (d === '—') return '—'
    if (mv.fornitore === 'Deutsche Bank S.p.A.') {
      const u = d.toUpperCase()
      if (u.includes('GIROCONTO')) return 'GIROCONTO'
      if (u.includes('STORNO') && u.includes('VISA/MAESTRO')) return 'STORNO CARTA'
      if (u.includes('VISA/MAESTRO')) return 'PAGAMENTO CARTA'
      if (u.includes('ADDEBITO BONIFICO')) return 'BONIFICO IN USCITA'
      if (u.startsWith('BONIFICO')) return 'ACCREDITO BONIFICO'
      if (u.includes('EMOLUMENTI') || u.includes('EMOLMENTI')) return 'ACCREDITO STIPENDIO/PENSIONE'
      if (u.includes('ADDEBITO DIRETTO')) return 'ADDEBITO DIRETTO'
      if (u.includes('COMMISSIONI')) return 'COMMISSIONI'
      if (u.includes('COMPETENZE') || u.includes('RECUPERO SPESE') || u.includes('INTERESSI DEBITORI'))
        return 'SPESE E INTERESSI'
      if (u.includes('IMPOSTA DI BOLLO')) return 'IMPOSTA DI BOLLO'
      if (u.includes('ASSEGNI')) return 'ASSEGNI CIRCULARI'
    }
    return d.split(' - ')[0].trim() || '—'
  }

  const categorieTutte = useMemo(
    () => [...new Set((data?.dettaglio ?? []).map((mv) => catDi(mv)))].sort((a, b) => a.localeCompare(b)),
    [data],
  )

  const toggleCat = (c: string) => {
    setSelCat(selCat.includes(c) ? selCat.filter((v) => v !== c) : [...selCat, c])
    setPage(1)
  }

  const filteredMov = useMemo(
    () =>
      (data?.dettaglio ?? []).filter(
        (mv) =>
          (selAnni.length === 0 || selAnni.includes(annoDi(mv.data_operazione))) &&
          (selCat.length === 0 || selCat.includes(catDi(mv))),
      ),
    [data, selAnni, selCat],
  )
  // I filtri colonna agiscono solo sulla tabella, come in Overview.
  const impMovimento = (mv: Movimento): number =>
    Math.max(Math.abs(num(mv.uscita_eur)), Math.abs(num(mv.entrata_eur)))
  const movFiltrate = useMemo(
    () =>
      filteredMov.filter(
        (mv) =>
          (colDal === '' || (mv.data_operazione || '').slice(0, 10) >= colDal) &&
          (colAl === '' || (mv.data_operazione || '').slice(0, 10) <= colAl) &&
          (colDesc.trim() === '' || (mv.descrizione || '').toLowerCase().includes(colDesc.trim().toLowerCase())) &&
          (colMin === '' || impMovimento(mv) >= Number(colMin)) &&
          (colMax === '' || impMovimento(mv) <= Number(colMax)),
      ),
    [filteredMov, colDal, colAl, colDesc, colMin, colMax],
  )
  const sortedMov = useMemo(
    () =>
      [...movFiltrate].sort(
        (a, b) =>
          (b.data_operazione || '').localeCompare(a.data_operazione || '') ||
          (a.movimento_ordine ?? 0) - (b.movimento_ordine ?? 0),
      ),
    [movFiltrate],
  )

  // Paginazione della tabella movimenti: 10 per pagina di default, selettore
  // con 10/25/50/100/250/Tutti; la pagina è riportata al primo quando cambiano
  // filtro anno/categoria o dimensione pagina, e limitata al totale se cambiano i dati.
  const totPagine = Math.max(1, Math.ceil(sortedMov.length / pageSize))
  const pagina = Math.min(page, totPagine)
  const movPagina = sortedMov.slice((pagina - 1) * pageSize, pagina * pageSize)

  const kpis = useMemo(() => {
    const entrate = filteredMov.reduce((s, mv) => s + num(mv.entrata_eur), 0)
    const uscite = filteredMov.reduce((s, mv) => s + num(mv.uscita_eur), 0)
    const ultimo = [...filteredHeader]
      .sort((a, b) => (b.data_riferimento || '').localeCompare(a.data_riferimento || ''))[0]
    return {
      entrate,
      uscite,
      netto: entrate - uscite,
      n: filteredMov.length,
      saldoFinale: ultimo ? num(ultimo.saldo_finale_eur) : null,
    }
  }, [filteredMov, filteredHeader])

  // Un punto per periodo alla granularità scelta (giorno/mese/trimestre/anno):
  // entrate/uscite dei movimenti + saldo finale dell'estratto del periodo
  // (dalla data di riferimento dell'header).
  const periodi = useMemo(() => {
    const per = new Map<string, { label: string; entrate: number; uscite: number; saldo: number | null }>()
    for (const mv of filteredMov) {
      if (!mv.data_operazione) continue
      const key = granKey(mv.data_operazione, gran)
      const cur =
        per.get(key) || { label: granLabel(key, gran), entrate: 0, uscite: 0, saldo: null }
      cur.entrate += num(mv.entrata_eur)
      cur.uscite += num(mv.uscita_eur)
      per.set(key, cur)
    }
    for (const h of filteredHeader) {
      if (!h.data_riferimento) continue
      const cur = per.get(granKey(h.data_riferimento, gran))
      if (cur) cur.saldo = num(h.saldo_finale_eur)
    }
    return [...per.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v)
  }, [filteredMov, filteredHeader, gran])

  const trendData = {
    labels: periodi.map((t) => t.label),
    datasets: [
      {
        type: 'bar' as const,
        label: 'Entrate (€)',
        data: periodi.map((t) => t.entrate),
        backgroundColor: 'rgba(75, 192, 112, 0.7)',
        yAxisID: 'y',
      },
      {
        type: 'bar' as const,
        label: 'Uscite (€)',
        data: periodi.map((t) => t.uscite),
        backgroundColor: 'rgba(255, 99, 132, 0.7)',
        yAxisID: 'y',
      },
      {
        type: 'line' as const,
        label: 'Saldo finale (€)',
        data: periodi.map((t) => t.saldo),
        borderColor: '#36a2eb',
        backgroundColor: '#36a2eb',
        yAxisID: 'y1',
        tension: 0.3,
        pointRadius: 3,
      },
    ],
  }

  const trendOptions = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index' as const, intersect: false },
    plugins: {
      legend: { position: 'top' as const },
      tooltip: {
        callbacks: {
          label: (ctx: { dataset: { label?: string }; parsed: { y: number } }) =>
            ` ${ctx.dataset.label ?? ''}: ${eur(ctx.parsed.y)}`,
        },
      },
    },
    scales: {
      y: {
        position: 'left' as const,
        title: { display: true, text: 'Entrate / Uscite (€)' },
        beginAtZero: true,
      },
      y1: {
        position: 'right' as const,
        title: { display: true, text: 'Saldo (€)' },
        grid: { drawOnChartArea: false },
      },
    },
  }

  const categorie = useMemo(() => {
    const per = new Map<string, number>()
    for (const mv of filteredMov) {
      const imp = catMode === 'uscite' ? num(mv.uscita_eur) : num(mv.entrata_eur)
      if (imp > 0) per.set(catDi(mv), (per.get(catDi(mv)) || 0) + imp)
    }
    const arr = [...per.entries()]
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value)
    const top = arr.slice(0, 8)
    const resto = arr.slice(8).reduce((s, d) => s + d.value, 0)
    if (resto > 0) top.push({ name: 'Altro', value: resto })
    return top
  }, [filteredMov, catMode])

  const categorieData = {
    labels: categorie.map((c) => c.name),
    datasets: [
      {
        data: categorie.map((c) => c.value),
        backgroundColor: categorie.map((c) => catColorOf(c.name)),
        sliceValues: true,
      },
    ],
  }

  const categorieOptions = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { position: 'right' as const },
      tooltip: {
        callbacks: {
          label: (ctx: { label?: string; parsed: number }) => ` ${ctx.label}: ${eur(ctx.parsed)}`,
        },
      },
    },
  }

  const tipoConto = data?.header?.[0]?.tipo_conto || null

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>🏦 Dashboard Estratti Conto</h1>
          <p className="subtitle">
            {loading
              ? 'Caricamento...'
              : `${tipoConto || 'Estratti conto'} · ${filteredHeader.length} estratti · ${filteredMov.length} movimenti`}
          </p>
        </div>
      </header>

      {error && <div className="error">Errore nel caricamento dati: {error}</div>}

      {loading && !data ? (
        <div className="loading">Caricamento estratti conto da Unity Catalog…</div>
      ) : (
        <>
          <section className="filters">
            <div className="filter-group">
              <span className="filter-label">Anno</span>
              {anni.map((a) => (
                <Chip key={a} active={selAnni.includes(a)} onClick={() => toggleAnno(a)}>
                  {a}
                </Chip>
              ))}
              {selAnni.length > 0 && (
                <button
                  className="clear"
                  onClick={() => {
                    setSelAnni([])
                    setPage(1)
                  }}
                >
                  ✕
                </button>
              )}
            </div>
            <div className="filter-group">
              <span className="filter-label">Categoria</span>
              {categorieTutte.map((c) => (
                <Chip
                  key={c}
                  active={selCat.includes(c)}
                  color={catColorOf(c)}
                  onClick={() => toggleCat(c)}
                >
                  {c}
                </Chip>
              ))}
              {selCat.length > 0 && (
                <button
                  className="clear"
                  onClick={() => {
                    setSelCat([])
                    setPage(1)
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          </section>

          <section className="kpis">
            <div className="kpi">
              <span className="kpi-label">Saldo finale</span>
              <span className="kpi-value">
                {kpis.saldoFinale !== null ? eur(kpis.saldoFinale) : '—'}
              </span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Entrate totali</span>
              <span className="kpi-value">{eur(kpis.entrate)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Uscite totali</span>
              <span className="kpi-value">{eur(kpis.uscite)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Netto</span>
              <span className="kpi-value">{eur(kpis.netto)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Movimenti</span>
              <span className="kpi-value">{kpis.n}</span>
            </div>
          </section>

          <section className="grid">
            <div className="card card-wide">
              <h3>
                Trend per {gran} — entrate, uscite e saldo{' '}
                <span className="hint">
                  <Chip active={gran === 'giorno'} onClick={() => setGran('giorno')}>
                    Giorno
                  </Chip>{' '}
                  <Chip active={gran === 'mese'} onClick={() => setGran('mese')}>
                    Mese
                  </Chip>{' '}
                  <Chip active={gran === 'trimestre'} onClick={() => setGran('trimestre')}>
                    Trimestre
                  </Chip>{' '}
                  <Chip active={gran === 'anno'} onClick={() => setGran('anno')}>
                    Anno
                  </Chip>
                </span>
              </h3>
              <div className="chart-container">
                <Bar data={trendData as unknown as ChartData<'bar'>} options={trendOptions as unknown as ChartOptions<'bar'>} />
              </div>
            </div>
            <div className="card">
              <h3>
                Per categoria{' '}
                <span className="hint">
                  <Chip active={catMode === 'uscite'} onClick={() => setCatMode('uscite')}>
                    Uscite
                  </Chip>{' '}
                  <Chip active={catMode === 'entrate'} onClick={() => setCatMode('entrate')}>
                    Entrate
                  </Chip>
                </span>
              </h3>
              <div className="chart-container">
                {categorie.length > 0 ? (
                  <Doughnut data={categorieData} options={categorieOptions} />
                ) : (
                  <p className="empty">Nessun dato</p>
                )}
              </div>
            </div>
          </section>

          <section className="card">
            <h3>
              Movimenti{' '}
              <span className="hint">({sortedMov.length} totali, i più recenti prima)</span>
            </h3>
            <div className="table-filters">
              <label className="table-filter">
                <span>Dal</span>
                <input type="date" value={colDal} onChange={(e) => { setColDal(e.target.value); setPage(1) }} />
              </label>
              <label className="table-filter">
                <span>Al</span>
                <input type="date" value={colAl} onChange={(e) => { setColAl(e.target.value); setPage(1) }} />
              </label>
              <label className="table-filter table-filter-wide">
                <span>Descrizione</span>
                <input
                  type="search"
                  value={colDesc}
                  onChange={(e) => { setColDesc(e.target.value); setPage(1) }}
                  placeholder="Cerca nel movimento"
                />
              </label>
              <label className="table-filter">
                <span>Importo min (€)</span>
                <input type="number" step="0.01" value={colMin} onChange={(e) => { setColMin(e.target.value); setPage(1) }} placeholder="0" />
              </label>
              <label className="table-filter">
                <span>Importo max (€)</span>
                <input type="number" step="0.01" value={colMax} onChange={(e) => { setColMax(e.target.value); setPage(1) }} placeholder="0" />
              </label>
              <button
                className="filter-reset"
                onClick={() => {
                  setColDal('')
                  setColAl('')
                  setColDesc('')
                  setColMin('')
                  setColMax('')
                  setPage(1)
                }}
                disabled={colDal === '' && colAl === '' && colDesc.trim() === '' && colMin.trim() === '' && colMax.trim() === ''}
              >
                ✕ Azzera filtri
              </button>
            </div>
            <div className="table-wrapper">
              <table className="bollette-table">
                <thead>
                  <tr>
                    <th>Data</th>
                    <th>Descrizione</th>
                    <th className="right">Uscita</th>
                    <th className="right">Entrata</th>
                    <th>Doc</th>
                  </tr>
                </thead>
                <tbody>
                  {movPagina.map((mv) => {
                    const cat = catDi(mv)
                    const desc = mv.descrizione || '—'
                    return (
                      <tr key={`${mv.file_path}-${mv.movimento_ordine}`}>
                        <td>{dateFmt(mv.data_operazione)}</td>
                        <td className="wrap" title={desc}>
                          <span className="badge" style={{ background: catColorOf(cat) }}>
                            {cat}
                          </span>{' '}
                          {desc.length > 90 ? desc.slice(0, 90) + '…' : desc}
                        </td>
                        <td className="right">{num(mv.uscita_eur) > 0 ? eur(num(mv.uscita_eur)) : '—'}</td>
                        <td className="right strong">{num(mv.entrata_eur) > 0 ? eur(num(mv.entrata_eur)) : '—'}</td>
                        <td>
                          <a
                            className="doc-link"
                            href={mv.file_path}
                            target="_blank"
                            rel="noopener noreferrer"
                            title="Estratto conto PDF"
                            onClick={(e) => e.stopPropagation()}
                          >
                            📄
                          </a>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="pagination">
              <button
                className="page-btn"
                onClick={() => setPage(Math.max(1, pagina - 1))}
                disabled={pagina <= 1}
              >
                ← Precedente
              </button>
              <span className="page-info">
                Pagina {pagina} di {totPagine}
              </span>
              <button
                className="page-btn"
                onClick={() => setPage(Math.min(totPagine, pagina + 1))}
                disabled={pagina >= totPagine}
              >
                Successiva →
              </button>
              <label className="page-size">
                Per pagina:{' '}
                <Select
                  value={pageSize}
                  options={[
                    ...[10, 25, 50, 100, 250].map((n) => ({ value: n, label: String(n) })),
                    { value: 999999, label: 'Tutti' },
                  ]}
                  onChange={(v) => {
                    setPageSize(Number(v))
                    setPage(1)
                  }}
                  ariaLabel="Numero di righe per pagina"
                />
              </label>
            </div>
          </section>

          <footer className="footer">
            Fonte: Unity Catalog — workspace.cur.estratti_conto_header / _movimenti
            {data?.generated_at ? ` · aggiornato ${new Date(data.generated_at).toLocaleString('it-IT')}` : ''}
          </footer>
        </>
      )}
    </div>
  )
}
