import { Suspense, lazy, useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import { OfflineBanner } from './components/QueryState'
import { ExportPanel } from './modals/ExportPanel'
import { EtlPanel } from './modals/EtlPanel'
import { FontiPanel } from './modals/FontiPanel'
import * as etlMonitor from './lib/etlMonitor'
import type { EtlRunState } from './lib/etlMonitor'
import { RevisionPanel } from './modals/RevisionPanel'
import {
  prefetchDati,
  useAbbonamento,
  useAdminCheck,
  useFonti,
  useProfiloCheck,
  useRevisioneCount,
  useSessione,
} from './hooks/queries'
import type { Tipo } from './types'
import { CONFIG } from './dashboards/shared'
import './App.css'

// Pannelli e dashboard non critiche caricati on demand (React.lazy +
// Suspense): chunk separati nel bundle, scaricati solo quando servono — il
// pannello admin (~1000 righe), le otto dashboard per fonte e le dashboard
// Stipendio/Estratti Conto non pesano sul primo caricamento; anche l'Overview
// (pagina iniziale) è un chunk dedicato con fallback di caricamento.
const ProfiloPanel = lazy(() => import('./panels/ProfiloPanel'))
const AdminUtentiPanel = lazy(() => import('./panels/AdminUtentiPanel'))
const StipendioDashboard = lazy(() => import('./dashboards/StipendioDashboard'))
const EstrattiContoDashboard = lazy(() => import('./dashboards/EstrattiContoDashboard'))
const Dashboard = lazy(() => import('./dashboards/Dashboard'))
const OverviewDashboard = lazy(() => import('./dashboards/OverviewDashboard'))

// Il tipo condiviso Tipo (overview + fonti con pagina dedicata) è in
// ./types.ts; l'etichetta con icona di ogni fonte (FONTE_LABELS) è in
// ./lib/fontiLabels.ts; i pannelli modali Esporta/Elaborazione/Fonti/
// Revisione sono in ./modals/ (split del monolite).

// TipoConfig e CONFIG (la parametrizzazione delle otto dashboard per fonte,
// qui usata dalla sidebar) sono in ./dashboards/shared.tsx, insieme ai
// delta di confronto (Delta/deltaEuro/deltaEuroOpt), variazioniBolletta e
// giorniFatturati, condivisi con le dashboard estratte.

// Dashboard (le otto dashboard per fonte, parametrizzata da CONFIG) è in
// ./dashboards/Dashboard.tsx, caricata on demand (React.lazy) con Suspense.

// OverviewDashboard (pagina iniziale: entrate e uscite da tutte le fonti,
// scadenze, confronto periodi, budget consuntivo e obiettivi, con i suoi
// tipi e helper e il popup scadenze) è in ./dashboards/OverviewDashboard.tsx,
// caricata on demand (React.lazy) con Suspense.

// Voci di sidebar fuori da CONFIG (componenti dedicati, non TipoConfig):
// metadati comuni per renderizzare Stipendio ed Estratti Conto nella stessa
// map della sidebar, nell'ordine del config cliente.
const NAV_EXTRA: Record<'stipendio' | 'estratti_conto', { icona: string; navLabel: string; titolo: string }> = {
  stipendio: { icona: '🧑‍💼', navLabel: 'Stipendio', titolo: 'Dashboard Stipendio' },
  estratti_conto: { icona: '🏦', navLabel: 'Estratti Conto', titolo: 'Dashboard Estratti Conto' },
}

// Metadati di sidebar per un Tipo: il TipoConfig per i tipi in CONFIG, i
// metadati NAV_EXTRA per Stipendio/Estratti Conto, null se non è una voce di
// sidebar (il && nel render fa scomparire la voce dalla barra).
const navMetaOf = (t: Tipo): { icona: string; navLabel: string; titolo: string } | null =>
  t in CONFIG
    ? CONFIG[t as keyof typeof CONFIG]
    : NAV_EXTRA[t as 'stipendio' | 'estratti_conto'] ?? null

// Fallback se /api/fonti NON risponde (errore) e non c'è una lista nota in
// localStorage: tutte le fonti con dashboard dedicata, con banner di avviso.
// NON è lo stato iniziale: durante il primo caricamento la sidebar mostra un
// segnaposto finché la lista reale non arriva — niente lampo di tutte le
// fonti, visto che get_fonti filtra anche le fonti senza dati.
const DEFAULT_NAV: Tipo[] = [
  'luce', 'gas', 'acqua', 'tari', 'condominio', 'aci',
  'internet', 'assicurazioni',
  'stipendio', 'estratti_conto',
]

// Fonti della sidebar persistenti tra i reload (localStorage, anche tra tab
// e sessioni del browser): il primo render ha già la navigazione corretta del
// cliente e /api/fonti la riconferma/aggiorna in background — niente lampo del
// fallback DEFAULT_NAV nemmeno al primo tab nuovo. Alla PRIMA visita (nessuna
// cache) la sidebar resta vuota con un segnaposto finché /api/fonti risponde:
// la lista reale esclude le fonti disattivate e quelle senza dati, e mostrarle
// tutte in attesa sarebbe esattamente il lampo da evitare.
const NAV_FONTI_KEY = 'nav_fonti'

function readNavFontiCache(): Tipo[] | null {
  try {
    const raw = localStorage.getItem(NAV_FONTI_KEY)
    if (!raw) return null
    const v: unknown = JSON.parse(raw)
    return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')
      ? (v as Tipo[])
      : null
  } catch {
    return null
  }
}

function writeNavFontiCache(fonti: Tipo[]): void {
  try {
    localStorage.setItem(NAV_FONTI_KEY, JSON.stringify(fonti))
  } catch {
    /* localStorage non disponibile: si ricade sul fallback */
  }
}

// Le etichette con icona delle fonti (FONTE_LABELS) sono in ./lib/fontiLabels.

// ProfiloPanel (con PasswordToggleInput — esportata, la usa anche l'admin —
// e ProfiloInfo) è in ./panels/ProfiloPanel.tsx, caricato on demand.

// AdminUtentiPanel (con UtenteAdmin/ClienteAdmin/PianoAdmin e
// AdminPasswordRow) è in ./panels/AdminUtentiPanel.tsx, caricato on demand.

// Precarica i dati in background quando l'utente si prepara a navigare:
// hover/focus, senza attendere il click e senza bloccare l'interfaccia.
// Stessa queryKey/staleTime delle query montate: il click successivo serve
// il dato già in cache TanStack (deduplicato, niente doppie richieste).
function prewarmPage(qc: QueryClient, t: Tipo) {
  if (t === 'overview') {
    void prefetchDati(qc, ['overview'], '/api/overview')
    void prefetchDati(qc, ['scadenze'], '/api/scadenze')
    return
  }
  if (t === 'stipendio' || t === 'estratti_conto') {
    void prefetchDati(qc, ['bollette', t], `/api/bollette?tipo=${t}`)
    return
  }
  void prefetchDati(qc, ['bollette', t], `/api/bollette?tipo=${t}`)
  void prefetchDati(qc, ['anomalie'], '/api/anomalie')
  void prefetchDati(qc, ['budget-fonte', t], `/api/budget?fonte=${t}`)
}

function App() {
  const queryClient = useQueryClient()
  // Voci della sidebar: solo le fonti attive CON DATI del cliente (get_fonti
  // nasconde anche le tabelle vuote; config nel volume config/clienti, lo
  // stesso JSON dei notebook del framework ETL). Alla prima visita, prima
  // della risposta di /api/fonti, la lista è VUOTA con un segnaposto in nav:
  // mostrare tutte le fonti in attesa è il lampo segnalato dall'utente. Con
  // una cache nota (localStorage) la navigazione parte subito corretta.
  const [navFonti, setNavFonti] = useState<Tipo[]>(() => readNavFontiCache() ?? [])
  // True se /api/fonti non risponde E non c'è una lista nota in localStorage:
  // la navigazione passa al fallback predefinito (tutte le fonti con dashboard)
  // e va segnalato all'utente.
  const [fontiFallback, setFontiFallback] = useState(false)
  const [fontiOpen, setFontiOpen] = useState(false)

  // Fonti attive + stato piano via TanStack Query (cache con
  // stale-while-revalidate e retry al posto dell'effetto con fetch raw).
  const fontiQ = useFonti()
  const fontiStato = fontiQ.data ?? null

  // Derivazione della sidebar dal payload: salvata anche in localStorage così
  // la navigazione è subito corretta al caricamento successivo.
  useEffect(() => {
    const f = fontiQ.data
    if (!f) return
    const attive = (f.fonti ?? [])
      .filter((x) => x.dashboard)
      .map((x) => x.fonte as Tipo)
    setNavFonti(attive)
    writeNavFontiCache(attive)
  }, [fontiQ.data])
  useEffect(() => {
    // Con una lista già nota (localStorage) la navigazione resta valida:
    // banner e fallback nav riguardano solo chi non ha mai ricevuto il config
    // del cliente. DEFAULT_NAV entra in gioco SOLO qui (errore senza cache),
    // mai come stato iniziale del caricamento.
    if (fontiQ.isError && !readNavFontiCache()) {
      setFontiFallback(true)
      setNavFonti(DEFAULT_NAV)
    }
  }, [fontiQ.isError])
  const [tipo, setTipo] = useState<Tipo>('overview')
  // Remonta la dashboard attiva dopo un run ETL con nuovi dati (refresh
  // automatico: la cache backend è già invalidata per le fonti toccate)
  const [refreshTick, setRefreshTick] = useState(0)
  // Run ETL seguito in BACKGROUND dal monitor globale (lib/etlMonitor): resta
  // attivo anche con la modale Elaborazione chiusa — l'utente continua a usare
  // l'app mentre il job gira e il badge in basso a destra avvisa dell'esito.
  const [bgRun, setBgRun] = useState<EtlRunState | null>(() => etlMonitor.getRun())
  useEffect(() => etlMonitor.subscribe(setBgRun), [])
  // Dopo un reload della pagina riprende il monitoraggio se un run era attivo.
  useEffect(() => {
    etlMonitor.resume()
  }, [])
  // Run CONCLUSO: aggiorna la pagina corrente SOLO se il run ha caricato nuovi
  // dati per essa (new_data = confronto pre/post-run sulle raw, calcolato dal
  // backend; la sua cache è già invalidata per le fonti toccate, quindi
  // rimontare basta, senza consumare la quota dei refresh manuali). Il badge
  // dell'esito resta 25 secondi e poi si pulisce.
  useEffect(() => {
    if (!bgRun || bgRun.running) return
    const nuove = bgRun.new_data ?? []
    if (
      bgRun.state === 'SUCCESS' &&
      nuove.length > 0 &&
      (tipo === 'overview' || nuove.includes(tipo))
    ) {
      setRefreshTick((t) => t + 1)
    }
    const t = window.setTimeout(() => etlMonitor.clearRun(), 25000)
    return () => window.clearTimeout(t)
  }, [bgRun, tipo])
  const [etlOpen, setEtlOpen] = useState(false)
  const [revOpen, setRevOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [adminOpen, setAdminOpen] = useState(false)
  const [profiloOpen, setProfiloOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)

  // Query di stato dell'app (TanStack Query): badge revisione (queryKey sul
  // refreshTick così si ricalcola dopo un run ETL), probe admin/profilo,
  // banner impersonazione e gate abbonamento (fail-open: errore = null).
  // Rimpiazzano i cinque useEffect con fetch raw: cache, retry e abort
  // automatici, nessuno stato intermedio a mano.
  const revCount = useRevisioneCount(refreshTick).data?.n ?? null
  const isAdmin = useAdminCheck().data ?? false
  const impersonato = useSessione().data?.impersonato ?? null
  const hasProfilo = useProfiloCheck().data ?? false
  const abbonamento = useAbbonamento().data ?? null

  // Navigazione mobile: il menu resta un pannello a scomparsa e non scorre
  // il contenuto sotto il vetro. Escape e overlay hanno lo stesso effetto.
  useEffect(() => {
    if (!mobileMenuOpen) return
    document.body.style.overflow = 'hidden'
    const chiudi = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false)
    }
    window.addEventListener('keydown', chiudi)
    return () => {
      document.body.style.overflow = ''
      window.removeEventListener('keydown', chiudi)
    }
  }, [mobileMenuOpen])

  // Un run ETL con nuovi dati invalida TUTTE le query TanStack (dashboard,
  // badge revisione, fonti, abbonamento...): la dashboard rimontata non
  // mostra il payload precedente e quella attiva si aggiorna in background.
  // Unica strategia di cache, invalidazioni coerenti.
  useEffect(() => {
    if (refreshTick) {
      void queryClient.invalidateQueries()
    }
  }, [refreshTick])

  // (Badge revisione, probe admin, sessione, profilo e gate abbonamento sono
  // ora query TanStack — vedi useRevisioneCount/useAdminCheck/useSessione/
  // useProfiloCheck/useAbbonamento in hooks/queries.ts.)

  const ricontrollaAbbonamento = () => {
    void queryClient.invalidateQueries({ queryKey: ['abbonamento'] })
  }

  // Logout attendibile: la POST deve completare PRIMA del redirect, altrimenti
  // la navigazione abortisce la richiesta e la sessione (o l'impersonazione)
  // resta valida e /login rimanda indietro all'app. ?esci=1 forza /login a
  // mostrarsi SEMPRE, anche se residuasse una sessione.
  const esciApp = async () => {
    try {
      await fetch('/api/logout', { method: 'POST' })
    } catch {
      /* il redirect a /login gestisce comunque l'uscita */
    }
    window.location.assign('/login?esci=1')
  }

  // Popup di blocco: abbonamento scaduto/non attivo → l'app non è utilizzabile.
  if (abbonamento && !abbonamento.attivo) {
    const dettaglio =
      abbonamento.motivo === 'scaduto'
        ? `Il piano «${abbonamento.piano_id ?? '—'}» è scaduto il ${abbonamento.valido_al ?? '—'}.`
        : abbonamento.motivo === 'non_iniziato'
          ? `Il piano «${abbonamento.piano_id ?? '—'}» non è ancora attivo: inizia il ${abbonamento.valido_dal ?? '—'}.`
          : abbonamento.motivo === 'nessun_abbonamento'
            ? 'Nessun abbonamento configurato per questo cliente.'
            : abbonamento.motivo === 'account_bloccato'
              ? 'Il tuo account è stato sospeso dall’amministrazione: contatta l’assistenza per riattivare l’accesso.'
              : `Il piano «${abbonamento.piano_id ?? '—'}» non è attivo (stato: ${abbonamento.stato ?? '—'}).`
    return (
      <div className="abbonamento-block">
        <div className="abbonamento-card">
          <div className="abbonamento-icon">🔒</div>
          <h1>Abbonamento non attivo</h1>
          <p>
            {dettaglio}
            <br />
            Rinnova l'abbonamento per riattivare le dashboard. I tuoi dati
            restano al sicuro.
          </p>
          <div className="abbonamento-actions">
            <button className="profilo-save" onClick={ricontrollaAbbonamento}>
              🔄 Ricontrolla
            </button>
            {abbonamento.user_auth && (
              <button className="profilo-logout" onClick={esciApp}>
                Esci
              </button>
            )}
          </div>
        </div>
      </div>
    )
  }

  const terminaImpersonazione = async () => {
    try {
      await fetch('/api/admin/impersona/stop', { method: 'POST' })
    } catch {
      /* il reload rimuove comunque il banner */
    }
    window.location.assign('/')
  }

  return (
    <div className="shell">
      <header className="mobile-shell-bar">
        <span className="mobile-brand">🪙 Finanze</span>
        <button
          type="button"
          className="mobile-menu-btn"
          aria-label="Apri menu di navigazione"
          aria-expanded={mobileMenuOpen}
          onClick={() => setMobileMenuOpen((v) => !v)}
        >
          ☰
        </button>
      </header>
      {mobileMenuOpen && (
        <div className="mobile-menu-overlay" onClick={() => setMobileMenuOpen(false)} aria-hidden="true" />
      )}
      <aside
        className={`sidebar${collapsed ? ' sidebar-collapsed' : ''}${mobileMenuOpen ? ' mobile-open' : ''}`}
      >
        <div className="sidebar-header">
          <span className="sidebar-logo">🪙</span>
          <span className="sidebar-title">Finanze</span>
          <button
            className="sidebar-toggle"
            onClick={() => setCollapsed(!collapsed)}
            title={collapsed ? 'Espandi pannello' : 'Comprimi pannello'}
          >
            {collapsed ? '»' : '«'}
          </button>
        </div>
        <nav className="sidebar-nav">
          <button
            className={`nav-item${!adminOpen && tipo === 'overview' ? ' nav-item-active' : ''}`}
            onClick={() => {
              setAdminOpen(false)
              setTipo('overview')
              setMobileMenuOpen(false)
            }}
            onPointerEnter={() => prewarmPage(queryClient, 'overview')}
            onFocus={() => prewarmPage(queryClient, 'overview')}
            title="Overview Entrate e Uscite"
          >
            <span className="nav-icon">📈</span>
            <span className="nav-label">Overview</span>
          </button>
          {navFonti.length === 0 && fontiQ.isPending && (
            <div className="nav-item nav-loading" title="Caricamento delle fonti del cliente…">
              <span className="nav-icon">⏳</span>
              <span className="nav-label">Caricamento…</span>
            </div>
          )}
          {navFonti.map((t) => navMetaOf(t) && (
            <button
              key={t}
              className={`nav-item${!adminOpen && tipo === t ? ' nav-item-active' : ''}`}
              onClick={() => {
                setAdminOpen(false)
                setTipo(t)
                setMobileMenuOpen(false)
              }}
              onPointerEnter={() => prewarmPage(queryClient, t)}
              onFocus={() => prewarmPage(queryClient, t)}
              title={navMetaOf(t)!.titolo}
            >
              <span className="nav-icon">{navMetaOf(t)!.icona}</span>
              <span className="nav-label">{navMetaOf(t)!.navLabel}</span>
            </button>
          ))}
        </nav>
        <div className={`nav-group${menuOpen ? ' nav-group-open' : ''}`}>
          <button
            className={`nav-item nav-etl nav-group-toggle${menuOpen ? ' nav-item-active' : ''}`}
            onClick={() => setMenuOpen(!menuOpen)}
            title="Azioni: revisione documenti, esportazione, elaborazione ETL, profilo, gestione utenti e uscita"
            aria-expanded={menuOpen}
          >
            <span className="nav-icon">☰</span>
            <span className="nav-label">
              Azioni
              {revCount != null && revCount > 0 && !menuOpen && (
                <span className="rev-badge">{revCount}</span>
              )}
            </span>
            <span className="nav-caret">{menuOpen ? '▾' : '▸'}</span>
          </button>
          {menuOpen && (
            <div className="nav-group-items">
              <button
                className="nav-item nav-etl"
                onClick={() => {
                  setMobileMenuOpen(false)
                  setRevOpen(true)
                }}
                title="Documenti estratti in attesa di conferma: finché non sono confermati non compaiono nelle dashboard (i rigettati restano esclusi)"
              >
                <span className="nav-icon">🧾</span>
                <span className="nav-label">
                  Da revisionare
                  {revCount != null && revCount > 0 && <span className="rev-badge">{revCount}</span>}
                </span>
              </button>
              <button
                className={`nav-item nav-etl${exportOpen ? ' nav-item-active' : ''}`}
                onClick={() => {
                  setMobileMenuOpen(false)
                  setExportOpen(true)
                }}
                title="Esporta la dashboard corrente in PDF, i dati in Excel o entrambi"
              >
                <span className="nav-icon">📤</span>
                <span className="nav-label">Esporta</span>
              </button>
              <button
                className={`nav-item nav-etl${etlOpen ? ' nav-item-active' : ''}`}
                onClick={() => {
                  setMobileMenuOpen(false)
                  setEtlOpen(true)
                }}
                title="Lancia l'elaborazione ETL (01 Estrazione → 02 Trasformazione; la view è allineata in coda al 02)"
              >
                <span className="nav-icon">⚙️</span>
                <span className="nav-label">Elaborazione</span>
              </button>
              <button
                className={`nav-item nav-etl${fontiOpen ? ' nav-item-active' : ''}`}
                onClick={() => {
                  setMobileMenuOpen(false)
                  setFontiOpen(true)
                }}
                title="Attiva e disattiva le fonti del tuo cliente; il limite attivazioni dipende dal piano"
              >
                <span className="nav-icon">🔌</span>
                <span className="nav-label">Fonti</span>
              </button>
              {isAdmin && (
                <button
                  className={`nav-item nav-etl${adminOpen ? ' nav-item-active' : ''}`}
                  onClick={() => {
                    setMobileMenuOpen(false)
                    setAdminOpen(true)
                  }}
                  title="Pagina dedicata alla gestione di clienti, utenti, abbonamenti e credenziali (solo admin)"
                >
                  <span className="nav-icon">🛠️</span>
                  <span className="nav-label">Gestione</span>
                </button>
              )}
              {hasProfilo && (
                <button
                  className={`nav-item nav-etl${profiloOpen ? ' nav-item-active' : ''}`}
                  onClick={() => {
                    setMobileMenuOpen(false)
                    setProfiloOpen(true)
                  }}
                  title="I dati del tuo account: cliente, piano e gestione della tua password"
                >
                  <span className="nav-icon">👤</span>
                  <span className="nav-label">Profilo</span>
                </button>
              )}
              <button
                className="nav-item nav-etl"
                onClick={esciApp}
                title="Esci dall'app: chiude la sessione e torna alla pagina di accesso"
              >
                <span className="nav-icon">🚪</span>
                <span className="nav-label">Esci</span>
              </button>
            </div>
          )}
        </div>
      </aside>
      <main className="content">
        <OfflineBanner />
        {impersonato && (
          <div
            style={{
              margin: '0 0 8px 0',
              padding: '6px 10px',
              background: '#e2f0ff',
              borderRadius: 6,
              fontSize: 13,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            🎭 <span>Accesso assistito: stai vedendo i dati di <b>{impersonato.utente}</b>
            {impersonato.admin ? ` (attivato dall'admin ${impersonato.admin})` : ''}.</span>
            <button className="etl-btn" onClick={() => void terminaImpersonazione()}>
              Termina
            </button>
          </div>
        )}
        {fontiFallback && (
          <div
            style={{
              margin: '0 0 8px 0',
              padding: '6px 10px',
              background: '#fff3cd',
              borderRadius: 6,
              fontSize: 13,
            }}
          >
            ⚠️ Config fonti non raggiungibile: navigazione predefinita (le fonti attive del cliente non sono state caricate).
          </div>
        )}
        {(fontiStato?.fonti_eccessive ?? 0) > 0 && (
          <div className="fonti-downgrade-banner">
            <span>
              ⚠️ Il tuo piano {fontiStato?.piano?.nome ?? fontiStato?.piano?.piano_id} consente {fontiStato?.piano?.max_fonti} fonti attive, ma ne hai {fontiStato?.fonti_attive}. Disattiva {fontiStato?.fonti_eccessive} fonti in eccesso per continuare a usare l'app.
            </span>
            <button className="etl-btn" onClick={() => setFontiOpen(true)}>
              Gestisci fonti
            </button>
          </div>
        )}
        {adminOpen ? (
          <Suspense
            fallback={
              <div className="admin-workspace">
                <div className="admin-page">
                  <p className="etl-msg">Caricamento…</p>
                </div>
              </div>
            }
          >
            <AdminUtentiPanel onExit={() => setAdminOpen(false)} />
          </Suspense>
        ) : tipo === 'overview' ? (
          <Suspense fallback={<div className="loading">Caricamento dashboard…</div>}>
            <OverviewDashboard
              key={`overview-${refreshTick}`}
              onNavigate={setTipo}
              daRevisionare={revCount}
              onOpenRevisione={() => setRevOpen(true)}
            />
          </Suspense>
        ) : tipo === 'stipendio' ? (
          <Suspense fallback={<div className="loading">Caricamento dashboard…</div>}>
            <StipendioDashboard key={`stipendio-${refreshTick}`} />
          </Suspense>
        ) : tipo === 'estratti_conto' ? (
          <Suspense fallback={<div className="loading">Caricamento dashboard…</div>}>
            <EstrattiContoDashboard key={`estratti_conto-${refreshTick}`} />
          </Suspense>
        ) : (
          <Suspense fallback={<div className="loading">Caricamento dashboard…</div>}>
            <Dashboard key={`${tipo}-${refreshTick}`} tipo={tipo} />
          </Suspense>
        )}
      </main>
      {bgRun && (
        <button
          type="button"
          className={`etl-bg-toast${bgRun.running ? '' : ' etl-bg-toast-done'}`}
          onClick={() => {
            if (bgRun.running) setEtlOpen(true)
          }}
          title={
            bgRun.running
              ? 'Elaborazione in corso in background: clicca per i dettagli'
              : 'Elaborazione conclusa'
          }
        >
          {bgRun.running
            ? `⚙️ Elaborazione in corso… ${bgRun.progress}%`
            : bgRun.state === 'SUCCESS'
              ? `✅ Elaborazione completata${(bgRun.new_data ?? []).length ? '' : ' — nessun nuovo dato'}`
              : `❌ Elaborazione terminata (${bgRun.state})`}
        </button>
      )}
      {exportOpen && (
        <ExportPanel onClose={() => setExportOpen(false)} fontiDisponibili={navFonti} />
      )}
      {etlOpen && (
        <EtlPanel
          onClose={() => setEtlOpen(false)}
          fontiDisponibili={navFonti}
          driveAttivo={!!fontiStato?.drive_connection}
        />
      )}
      {revOpen && (
        <RevisionPanel
          onClose={() => setRevOpen(false)}
          onChanged={() => void queryClient.invalidateQueries({ queryKey: ['revisione'] })}
        />
      )}
      {fontiOpen && (
        <FontiPanel
          initialStato={fontiStato}
          onClose={() => setFontiOpen(false)}
          onFontiChanged={() => {
            void queryClient.invalidateQueries({ queryKey: ['fonti'] })
            setRefreshTick((t) => t + 1)
          }}
        />
      )}
      {profiloOpen && (
        <Suspense fallback={null}>
          <ProfiloPanel onClose={() => setProfiloOpen(false)} />
        </Suspense>
      )}
    </div>
  )
}

export default App
