// Dashboard stipendio: buste paga con KPI, trend netto/ore, composizione
// della busta e voci. Estratta da App.tsx: caricata on demand (React.lazy)
// solo quando si naviga sulla voce Stipendio.
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { Bar, Doughnut } from '../charts'
import type { ChartData, ChartOptions } from '../charts'
import { Chip } from '../components/Chip'
import { msgErroreQuery, useBollette } from '../hooks/queries'
import type { StipendioResponse, VocePaga } from '../types'
import { eur, meseDi, MESI, num, oreFmt, stipendioPeriodoLabel } from '../lib/format'

export default function StipendioDashboard() {
  // Buste paga via TanStack Query (unica cache client dell'app).
  const stipQ = useBollette<StipendioResponse>('stipendio')
  const data = stipQ.data ?? null
  const loading = stipQ.isPending && !data
  const error = data ? null : msgErroreQuery(stipQ.error)
  const [selAnni, setSelAnni] = useState<string[]>([])
  const [vociMode, setVociMode] = useState<'competenze' | 'ritenute'>('competenze')
  const [expanded, setExpanded] = useState<string | null>(null)
  const [colDal, setColDal] = useState('')
  const [colAl, setColAl] = useState('')
  const [colCerca, setColCerca] = useState('')
  const [colMin, setColMin] = useState('')
  const [colMax, setColMax] = useState('')

  const anni = useMemo(
    () => [...new Set((data?.header ?? []).map((b) => String(b.anno)))].sort(),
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

  const toggleAnno = (a: string) =>
    setSelAnni(selAnni.includes(a) ? selAnni.filter((v) => v !== a) : [...selAnni, a])

  const filtered = useMemo(
    () =>
      (data?.header ?? []).filter(
        (b) => selAnni.length === 0 || selAnni.includes(String(b.anno)),
      ),
    [data, selAnni],
  )

  const filteredPaths = useMemo(() => new Set(filtered.map((b) => b.file_path)), [filtered])

  const filteredDetail = useMemo(
    () => (data?.dettaglio ?? []).filter((v) => filteredPaths.has(v.file_path)),
    [data, filteredPaths],
  )

  const kpis = useMemo(() => {
    const netto = filtered.reduce((s, b) => s + num(b.netto_in_busta_eur), 0)
    const ritenute = filtered.reduce((s, b) => s + num(b.totale_ritenute_eur), 0)
    const competenze = filtered.reduce((s, b) => s + num(b.totale_competenze_eur), 0)
    return {
      netto,
      ritenute,
      competenze,
      n: filtered.length,
      nettoMedio: filtered.length > 0 ? netto / filtered.length : null,
    }
  }, [filtered])

  // Un punto per periodo (anno-mese); tredicesima e quattordicesima (mese 13/14)
  // confluiscono in dicembre e giugno tramite meseDi.
  const mesi = useMemo(() => {
    const m = new Map<string, { netto: number; ore: number }>()
    filtered.forEach((b) => {
      if (b.anno === null || b.mese_numero === null) return
      const key = `${b.anno}-${String(meseDi(b.mese_numero)).padStart(2, '0')}`
      const cur = m.get(key) || { netto: 0, ore: 0 }
      cur.netto += num(b.netto_in_busta_eur)
      cur.ore += num(b.ore_lavorate)
      m.set(key, cur)
    })
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [filtered])

  // Composizione della busta: netto e dettaglio ritenute dall'header.
  const composizione = useMemo(() => {
    const irpef = filtered.reduce((s, b) => s + num(b.irpef_netta_mensile_eur), 0)
    const reg = filtered.reduce((s, b) => s + num(b.addizionale_regionale_eur), 0)
    const com = filtered.reduce((s, b) => s + num(b.addizionale_comunale_eur), 0)
    const altre = Math.max(0, kpis.ritenute - irpef - reg - com)
    return [
      { name: 'Netto in busta', value: kpis.netto },
      { name: 'IRPEF', value: irpef },
      { name: 'Addiz. regionale', value: reg },
      { name: 'Addiz. comunale', value: com },
      { name: 'Altre ritenute', value: altre },
    ].filter((d) => d.value > 0)
  }, [filtered, kpis])

  const topVoci = useMemo(() => {
    const m = new Map<string, number>()
    filteredDetail.forEach((v) => {
      const key = v.descrizione || '(senza descrizione)'
      const valore = num(vociMode === 'competenze' ? v.competenza_eur : v.ritenuta_eur)
      m.set(key, (m.get(key) || 0) + valore)
    })
    return [...m.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([label, value]) => ({ label, value }))
  }, [filteredDetail, vociMode])

  const vociPerBusta = (filePath: string): VocePaga[] =>
    (data?.dettaglio ?? [])
      .filter((v) => v.file_path === filePath)
      .sort((a, b) => (a.voce_ordine ?? 0) - (b.voce_ordine ?? 0))

  const trendData = {
    labels: mesi.map(([k]) => stipendioPeriodoLabel(k)),
    datasets: [
      {
        type: 'bar' as const,
        label: 'Netto in busta (€)',
        data: mesi.map(([, v]) => v.netto),
        backgroundColor: 'rgba(54, 162, 235, 0.7)',
        yAxisID: 'y',
      },
      {
        type: 'line' as const,
        label: 'Ore lavorate (h)',
        data: mesi.map(([, v]) => v.ore),
        borderColor: '#4bc0c0',
        backgroundColor: '#4bc0c0',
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
          label: (
            ctx: { dataset: { label?: string }; datasetIndex: number; parsed: { y: number } },
          ) =>
            ` ${ctx.dataset.label ?? ''}: ${
              ctx.datasetIndex === 0 ? eur(ctx.parsed.y) : `${oreFmt(ctx.parsed.y)} h`
            }`,
        },
      },
    },
    scales: {
      y: {
        type: 'linear' as const,
        position: 'left' as const,
        title: { display: true, text: 'Netto (€)' },
        beginAtZero: true,
      },
      y1: {
        type: 'linear' as const,
        position: 'right' as const,
        title: { display: true, text: 'Ore lavorate (h)' },
        beginAtZero: true,
        grid: { drawOnChartArea: false },
      },
    },
  }

  const composizioneData = {
    labels: composizione.map((d) => d.name),
    datasets: [
      {
        data: composizione.map((d) => d.value),
        backgroundColor: ['#36a2eb', '#ff6384', '#ffce56', '#9966ff', '#4bc0c0'],
        borderWidth: 1,
        sliceValues: true,
      },
    ],
  }

  const composizioneOptions = {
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

  const vociData = {
    labels: topVoci.map((v) => v.label),
    datasets: [
      {
        label: vociMode === 'competenze' ? 'Competenze (€)' : 'Ritenute (€)',
        data: topVoci.map((v) => v.value),
        backgroundColor: 'rgba(153, 102, 255, 0.7)',
      },
    ],
  }

  const vociOptions = {
    indexAxis: 'y' as const,
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          label: (ctx: { parsed: { x: number } }) => ` ${eur(ctx.parsed.x)}`,
        },
      },
    },
    scales: {
      x: {
        beginAtZero: true,
        title: { display: true, text: vociMode === 'competenze' ? 'Competenze (€)' : 'Ritenute (€)' },
      },
    },
  }

  const iso = (d: Date) => d.toISOString().slice(0, 10)
  const setPeriodoColonna = (da: Date, al: Date) => {
    setColDal(iso(da))
    setColAl(iso(al))
  }
  const colFiltriAttivi =
    colDal !== '' || colAl !== '' || colCerca.trim() !== '' || colMin.trim() !== '' || colMax.trim() !== ''
  const azzeraFiltriColonna = () => {
    setColDal('')
    setColAl('')
    setColCerca('')
    setColMin('')
    setColMax('')
  }
  const busteFiltrate = useMemo(
    () =>
      filtered.filter((b) => {
        const data = (b.periodo_data || '').slice(0, 10)
        if ((colDal && data < colDal) || (colAl && data > colAl)) return false
        const cerca = colCerca.trim().toLowerCase()
        if (
          cerca &&
          ![b.datore_lavoro, b.azienda, b.periodo_paga]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
            .includes(cerca)
        )
          return false
        const netto = num(b.netto_in_busta_eur)
        if ((colMin && netto < Number(colMin)) || (colMax && netto > Number(colMax))) return false
        return true
      }),
    [filtered, colDal, colAl, colCerca, colMin, colMax],
  )
  const sortedBuste = useMemo(
    () =>
      [...busteFiltrate].sort(
        (a, b) =>
          (b.anno ?? 0) - (a.anno ?? 0) ||
          meseDi(b.mese_numero ?? 0) - meseDi(a.mese_numero ?? 0),
      ),
    [busteFiltrate],
  )

  const meseLabel = (m: number | null): string => {
    const n = Number(m)
    if (n === 13) return 'Tredicesima'
    if (n === 14) return 'Quattordicesima'
    if (m === null || n < 1 || n > 12) return '—'
    return MESI[n - 1]
  }

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>🧑‍💼 Dashboard Stipendio</h1>
          <p className="subtitle">
            {loading
              ? 'Caricamento...'
              : `${filtered.length} buste paga · ${filteredDetail.length} voci`}
          </p>
        </div>
      </header>

      {error && <div className="error">Errore nel caricamento dati: {error}</div>}

      {loading && !data ? (
        <div className="loading">Caricamento buste paga da Unity Catalog…</div>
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
                <button className="clear" onClick={() => setSelAnni([])}>
                  ✕
                </button>
              )}
            </div>
          </section>

          <section className="kpis">
            <div className="kpi">
              <span className="kpi-label">Netto totale</span>
              <span className="kpi-value">{eur(kpis.netto)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Competenze totali</span>
              <span className="kpi-value">{eur(kpis.competenze)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Ritenute totali</span>
              <span className="kpi-value">{eur(kpis.ritenute)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Netto medio</span>
              <span className="kpi-value">
                {kpis.nettoMedio !== null ? eur(kpis.nettoMedio) : '—'}
              </span>
            </div>
          </section>

          <section className="grid">
            <div className="card card-wide">
              <h3>Trend per periodo — netto e ore lavorate</h3>
              <div className="chart-container">
                <Bar data={trendData as unknown as ChartData<'bar'>} options={trendOptions as unknown as ChartOptions<'bar'>} />
              </div>
            </div>
            <div className="card">
              <h3>Composizione della busta</h3>
              <div className="chart-container">
                {composizione.length > 0 ? (
                  <Doughnut data={composizioneData} options={composizioneOptions} />
                ) : (
                  <p className="empty">Nessun dato</p>
                )}
              </div>
            </div>
            <div className="card">
              <h3>
                Top voci{' '}
                <span className="hint">
                  <Chip
                    active={vociMode === 'competenze'}
                    onClick={() => setVociMode('competenze')}
                  >
                    Competenze
                  </Chip>{' '}
                  <Chip
                    active={vociMode === 'ritenute'}
                    onClick={() => setVociMode('ritenute')}
                  >
                    Ritenute
                  </Chip>
                </span>
              </h3>
              <div className="chart-container">
                {topVoci.length > 0 ? <Bar data={vociData as unknown as ChartData<'bar'>} options={vociOptions as unknown as ChartOptions<'bar'>} /> : <p className="empty">Nessun dato</p>}
              </div>
            </div>
          </section>

          <section className="card">
            <h3>Buste paga <span className="hint">(clicca una riga per le voci e i dettagli)</span></h3>
            <div className="table-filters">
              <label className="table-filter">
                <span>Dal</span>
                <input type="date" value={colDal} onChange={(e) => setColDal(e.target.value)} />
              </label>
              <label className="table-filter">
                <span>Al</span>
                <input type="date" value={colAl} onChange={(e) => setColAl(e.target.value)} />
              </label>
              <label className="table-filter table-filter-wide">
                <span>Ricerca</span>
                <input
                  type="search"
                  value={colCerca}
                  onChange={(e) => setColCerca(e.target.value)}
                  placeholder="Datore, azienda o periodo"
                />
              </label>
              <label className="table-filter">
                <span>Netto min (€)</span>
                <input type="number" step="0.01" value={colMin} onChange={(e) => setColMin(e.target.value)} placeholder="0" />
              </label>
              <label className="table-filter">
                <span>Netto max (€)</span>
                <input type="number" step="0.01" value={colMax} onChange={(e) => setColMax(e.target.value)} placeholder="0" />
              </label>
              <div className="quick-filters">
                <span className="quick-label">Rapidi</span>
                <button onClick={() => setPeriodoColonna(new Date(new Date().getFullYear(), new Date().getMonth(), 1), new Date())}>Mese corrente</button>
                <button onClick={() => setPeriodoColonna(new Date(Date.now() - 29 * 86400000), new Date())}>Ultimi 30 giorni</button>
                <button onClick={() => setPeriodoColonna(new Date(new Date().getFullYear() - 1, 0, 1), new Date())}>Ultimi 12 mesi</button>
              </div>
              <button className="filter-reset" onClick={azzeraFiltriColonna} disabled={!colFiltriAttivi}>
                ✕ Azzera filtri
              </button>
            </div>
            <div className="table-wrapper">
              <table className="bollette-table">
                <thead>
                  <tr>
                    <th>Periodo</th>
                    <th className="right">Ore</th>
                    <th className="right">Competenze</th>
                    <th className="right">Ritenute</th>
                    <th className="right">Netto</th>
                    <th>Doc</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedBuste.map((b) => {
                    const isOpen = expanded === b.file_path
                    return (
                      <Fragment key={b.file_path}>
                        <tr
                          className={`row${isOpen ? ' row-open' : ''}`}
                          onClick={() => setExpanded(isOpen ? null : b.file_path)}
                        >
                          <td className="wrap">
                            <span className="badge" style={{ background: '#36a2eb' }}>
                              {b.periodo_paga || '—'}
                            </span>
                          </td>
                          <td className="right">
                            {b.ore_lavorate !== null && num(b.ore_lavorate) > 0
                              ? oreFmt(num(b.ore_lavorate))
                              : '—'}
                          </td>
                          <td className="right">{eur(num(b.totale_competenze_eur))}</td>
                          <td className="right">{eur(num(b.totale_ritenute_eur))}</td>
                          <td className="right strong">{eur(num(b.netto_in_busta_eur))}{' '}
                            {b.mandatory_ok === false && (
                              <span className="qa-badge" title={`Campi obbligatori mancanti: ${b.mandatory_missing || '—'}`}>⚠️</span>
                            )}</td>
                          <td>
                            <a
                              className="doc-link"
                              href={b.file_path}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={
                                b.mandatory_ok === false
                                  ? `⚠️ Campi obbligatori mancanti: ${b.mandatory_missing || '—'} · ${b.file_name || 'Documento'}`
                                  : b.file_name || 'Documento'
                              }
                              onClick={(e) => e.stopPropagation()}
                            >
                              📄
                            </a>
                          </td>
                        </tr>
                        {isOpen && (
                          <tr className="detail-row">
                            <td colSpan={6}>
                              <div className="detail">
                                <div className="meta-grid">
                                  <div><b>Datore di lavoro:</b> {b.datore_lavoro || '—'}</div>
                                  <div><b>Azienda:</b> {b.azienda || '—'}</div>
                                  <div><b>Mese:</b> {b.anno} · {meseLabel(b.mese_numero)}</div>
                                  <div><b>Giorni lavorati:</b> {b.giorni_lavorati ?? '—'}</div>
                                  <div><b>Giorni retribuiti:</b> {b.giorni_retribuiti ?? '—'}</div>
                                  <div><b>Smart working:</b> {oreFmt(num(b.ore_smart_working))} h</div>
                                  <div><b>Straordinari:</b> {oreFmt(num(b.ore_straordinarie))} h</div>
                                  <div><b>Ferie residue:</b> {oreFmt(num(b.ore_ferie_residue))} h</div>
                                  <div><b>Permessi residui:</b> {oreFmt(num(b.ore_permessi_residui))} h</div>
                                  <div><b>Retribuzione mensile:</b> {eur(num(b.retribuzione_mensile_eur))}</div>
                                  <div><b>TFR mese:</b> {eur(num(b.tfr_mese_eur))}</div>
                                  <div><b>IRPEF netta:</b> {eur(num(b.irpef_netta_mensile_eur))}</div>
                                  <div><b>Addiz. regionale:</b> {eur(num(b.addizionale_regionale_eur))}</div>
                                  <div><b>Addiz. comunale:</b> {eur(num(b.addizionale_comunale_eur))}</div>
                                  <div>
                                    <b>File:</b>{' '}
                                    <a className="doc-link" href={b.file_path} target="_blank" rel="noopener noreferrer">
                                      {b.file_name || '—'}
                                    </a>
                                  </div>
                                  <div>
                                    <b>Revisione:</b>{' '}
                                    {b.stato_revisione === 'confermato'
                                      ? '✅ Confermato'
                                      : b.stato_revisione === 'rigettato'
                                        ? '❌ Rigettato'
                                        : '⏳ Da revisionare'}
                                    {b.confermato_da ? ` · da ${b.confermato_da}` : ''}
                                    {b.confermato_at ? ` · il ${String(b.confermato_at).slice(0, 10)}` : ''}
                                  </div>
                                </div>
                                <table className="voci-table">
                                  <thead>
                                    <tr>
                                      <th>#</th>
                                      <th>Cod.</th>
                                      <th>Voce</th>
                                      <th className="right">Ore/gg</th>
                                      <th className="right">Dato base</th>
                                      <th className="right">Figurativo</th>
                                      <th className="right">Ritenuta</th>
                                      <th className="right">Competenza</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {vociPerBusta(b.file_path).map((v) => (
                                      <tr key={`${b.file_path}-${v.voce_ordine}`}>
                                        <td>{v.voce_ordine}</td>
                                        <td>{v.codice || '—'}</td>
                                        <td>{v.descrizione || '—'}</td>
                                        <td className="right">
                                          {v.ore_o_giorni !== null ? oreFmt(num(v.ore_o_giorni)) : '—'}
                                        </td>
                                        <td className="right">
                                          {v.dato_base !== null ? oreFmt(num(v.dato_base)) : '—'}
                                        </td>
                                        <td className="right">{eur(num(v.importo_figurativo_eur))}</td>
                                        <td className="right">{eur(num(v.ritenuta_eur))}</td>
                                        <td className="right strong">{eur(num(v.competenza_eur))}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <footer className="footer">
            Fonte: Unity Catalog — workspace.cur.entrate_stipendio_header / _dettaglio
            {data?.generated_at ? ` · aggiornato ${new Date(data.generated_at).toLocaleString('it-IT')}` : ''}
          </footer>
        </>
      )}
    </div>
  )
}
