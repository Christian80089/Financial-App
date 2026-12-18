// Profilo personale (self-service), estratto da App.tsx: caricato on demand
// (React.lazy) — non fa parte del bundle iniziale.
import { useEffect, useRef, useState } from 'react'

// Campo password moderno con toggle occhio: mostra/nasconde il valore in
// chiaro temporaneamente (stessa UX della pagina di login). Esportato qui
// perché lo usa anche AdminPasswordRow (panels/AdminUtentiPanel.tsx).
export function PasswordToggleInput(props: {
  value: string
  onChange: (v: string) => void
  show: boolean
  onToggle: () => void
  placeholder?: string
  autoComplete?: string
}) {
  return (
    <div className="pwd-field">
      <input
        className="profilo-input"
        type={props.show ? 'text' : 'password'}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder}
        autoComplete={props.autoComplete ?? 'off'}
      />
      <button
        type="button"
        className={`pwd-toggle${props.show ? ' on' : ''}`}
        onClick={props.onToggle}
        title={props.show ? 'Nascondi password' : 'Mostra password in chiaro'}
        aria-label={props.show ? 'Nascondi password' : 'Mostra password in chiaro'}
      >
        {props.show ? '🙈' : '👁'}
      </button>
    </div>
  )
}

interface ProfiloInfo {
  utente: string
  cliente_id?: string | null
  cliente_nome?: string | null
  cliente_stato?: string | null
  accesso_esterno?: boolean | number | null
  piano_id?: string | null
  valido_dal?: string | null
  valido_al?: string | null
  stato_abb?: string | null
  user_auth?: boolean
  nome_persona?: string | null
  cognome?: string | null
  email_personale?: string | null
  telefono?: string | null
  indirizzo?: string | null
}

// Profilo personale (self-service): dati del proprio account e cambio
// della propria password di accesso esterno (con verifica dell'attuale).
export default function ProfiloPanel({ onClose }: { onClose: () => void }) {
  const [info, setInfo] = useState<ProfiloInfo | null>(null)
  const [errore, setErrore] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [attuale, setAttuale] = useState('')
  const [nuova, setNuova] = useState('')
  const [conferma, setConferma] = useState('')
  const [busy, setBusy] = useState(false)
  // Guardia sincrona: un doppio click su "Salva password" partiva DUE POST;
  // il secondo falliva la verifica (la password era già cambiata) e copriva
  // il messaggio di successo con un errore fuorviante.
  const inVoloRef = useRef(false)
  const [contatti, setContatti] = useState<Record<string, string>>({})
  const [pwdShow, setPwdShow] = useState<Record<string, boolean>>({})

  useEffect(() => {
    setErrore(null)
    fetch('/api/profilo')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`API error ${r.status}`))))
      .then((j: ProfiloInfo) => setInfo(j))
      .catch(() => setErrore('profilo non raggiungibile'))
  }, [])

  // precompila il form dei dati personali quando arriva il profilo
  useEffect(() => {
    if (info)
      setContatti({
        nome_persona: info.nome_persona ?? '',
        cognome: info.cognome ?? '',
        email_personale: info.email_personale ?? '',
        telefono: info.telefono ?? '',
        indirizzo: info.indirizzo ?? '',
      })
  }, [info])

  const cambiaPassword = async () => {
    if (inVoloRef.current) return
    inVoloRef.current = true
    setBusy(true)
    setErrore(null)
    setMsg(null)
    try {
      const r = await fetch('/api/profilo/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password_attuale: attuale, password_nuova: nuova }),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setMsg('✅ Password aggiornata: le altre sessioni sono state disconnesse')
      setAttuale('')
      setNuova('')
      setConferma('')
      setInfo((i) => (i ? { ...i, accesso_esterno: true } : i))
    } catch {
      setErrore('errore di rete')
    } finally {
      inVoloRef.current = false
      setBusy(false)
    }
  }

  const salvaContatti = async () => {
    if (inVoloRef.current) return
    inVoloRef.current = true
    setBusy(true)
    setErrore(null)
    setMsg(null)
    try {
      const r = await fetch('/api/profilo/contatti', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(contatti),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setInfo((i) => (i ? { ...i, ...contatti } : i))
      setMsg('✅ Dati personali aggiornati')
    } catch {
      setErrore('errore di rete')
    } finally {
      inVoloRef.current = false
      setBusy(false)
    }
  }

  const esci = async () => {
    try {
      await fetch('/api/logout', { method: 'POST' })
    } catch {
      /* il redirect gestisce tutto */
    }
    window.location.assign('/login?esci=1')
  }

  const nuovaOk = nuova.length >= 8 && nuova === conferma
  const primaPassword = !info?.accesso_esterno
  const nomeMostrato =
    info?.nome_persona || info?.cognome
      ? `${info?.nome_persona ?? ''} ${info?.cognome ?? ''}`.trim()
      : info?.utente ?? ''
  const iniziali = (nomeMostrato || '?')
    .split(/\s+/)
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase()

  return (
    <div className="etl-overlay" onClick={onClose}>
      <div className="etl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="etl-head">
          <h2>👤 Profilo</h2>
          <button className="etl-close" onClick={onClose}>✕</button>
        </div>

        {errore && !info && (
          <div className="etl-section">
            <p className="etl-msg etl-err">{errore}</p>
          </div>
        )}

        {!info ? (
          <div className="etl-section">
            <p className="etl-msg">Caricamento…</p>
          </div>
        ) : (
          <>
            <div className="profilo-hero">
              <div className="profilo-avatar">{iniziali || '👤'}</div>
              <div>
                <div className="profilo-hero-name">{nomeMostrato}</div>
                <div className="profilo-hero-sub">
                  {info.cliente_nome || info.cliente_id}
                  {info.piano_id ? ` · piano ${info.piano_id}` : ''}
                </div>
              </div>
            </div>

            {errore && info && <p className="etl-msg etl-err">{errore}</p>}
            {msg && <p className="etl-msg">{msg}</p>}

            <div className="etl-section">
              <h3>Account</h3>
              <div className="profilo-info">
                <div className="profilo-info-row">
                  <span className="k">Email / utenza</span>
                  <span className="v wrap">{info.utente}</span>
                </div>
                <div className="profilo-info-row">
                  <span className="k">Cliente</span>
                  <span className="v">
                    {info.cliente_nome || info.cliente_id}
                    {info.cliente_stato && info.cliente_stato !== 'attivo'
                      ? ` (${info.cliente_stato})`
                      : ''}
                  </span>
                </div>
                <div className="profilo-info-row">
                  <span className="k">Piano</span>
                  <span className="v">
                    {info.piano_id
                      ? `${info.piano_id}${
                          info.valido_dal && info.valido_al
                            ? ` · valido ${info.valido_dal} → ${info.valido_al}`
                            : ''
                        }`
                      : 'nessun abbonamento attivo'}
                  </span>
                </div>
                <div className="profilo-info-row">
                  <span className="k">Accesso esterno</span>
                  <span className="v">
                    <span className={`profilo-chip${info.accesso_esterno ? ' on' : ''}`}>
                      {info.accesso_esterno ? '✅ password impostata' : '— nessuna password'}
                    </span>
                  </span>
                </div>
              </div>
            </div>

            <div className="etl-section">
              <h3>Dati personali</h3>
              <p className="etl-hint">
                Nome, cognome e recapiti del cliente (usati per la gestione
                dell'account e per il supporto). Campo vuoto = cancella il valore.
              </p>
              <div className="profilo-grid">
                <label className="profilo-field">
                  <span className="profilo-label">Nome</span>
                  <input
                    className="profilo-input"
                    type="text"
                    value={contatti.nome_persona ?? ''}
                    onChange={(e) => setContatti((c) => ({ ...c, nome_persona: e.target.value }))}
                    autoComplete="given-name"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Cognome</span>
                  <input
                    className="profilo-input"
                    type="text"
                    value={contatti.cognome ?? ''}
                    onChange={(e) => setContatti((c) => ({ ...c, cognome: e.target.value }))}
                    autoComplete="family-name"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Email personale</span>
                  <input
                    className="profilo-input"
                    type="email"
                    value={contatti.email_personale ?? ''}
                    onChange={(e) => setContatti((c) => ({ ...c, email_personale: e.target.value }))}
                    autoComplete="email"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Telefono</span>
                  <input
                    className="profilo-input"
                    type="tel"
                    value={contatti.telefono ?? ''}
                    onChange={(e) => setContatti((c) => ({ ...c, telefono: e.target.value }))}
                    autoComplete="tel"
                  />
                </label>
                <label className="profilo-field full">
                  <span className="profilo-label">Indirizzo di residenza</span>
                  <input
                    className="profilo-input"
                    type="text"
                    value={contatti.indirizzo ?? ''}
                    onChange={(e) => setContatti((c) => ({ ...c, indirizzo: e.target.value }))}
                    autoComplete="street-address"
                  />
                </label>
                <button
                  className="profilo-save full"
                  disabled={busy}
                  onClick={() => void salvaContatti()}
                >
                  {busy ? '⏳ Salvataggio…' : '💾 Salva dati personali'}
                </button>
              </div>
            </div>

            <div className="etl-section">
              <h3>{primaPassword ? 'Imposta password di accesso esterno' : 'Cambia password'}</h3>
              <p className="etl-hint">
                {primaPassword
                  ? 'Non hai ancora una password per il login esterno: impostala qui per accedere anche dall’hosting esterno.'
                  : 'La nuova password sostituisce l’attuale e disconnette le altre sessioni; questa resta attiva.'}
              </p>
              <div className="profilo-grid">
                {!primaPassword && (
                  <label className="profilo-field full">
                    <span className="profilo-label">Password attuale</span>
                    <PasswordToggleInput
                      value={attuale}
                      onChange={setAttuale}
                      show={pwdShow.attuale ?? false}
                      onToggle={() =>
                        setPwdShow((s) => ({ ...s, attuale: !(s.attuale ?? false) }))
                      }
                      autoComplete="current-password"
                    />
                  </label>
                )}
                <label className="profilo-field">
                  <span className="profilo-label">Nuova password</span>
                  <PasswordToggleInput
                    value={nuova}
                    onChange={setNuova}
                    show={pwdShow.nuova ?? false}
                    onToggle={() => setPwdShow((s) => ({ ...s, nuova: !(s.nuova ?? false) }))}
                    autoComplete="new-password"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Ripeti la nuova password</span>
                  <PasswordToggleInput
                    value={conferma}
                    onChange={setConferma}
                    show={pwdShow.conferma ?? false}
                    onToggle={() =>
                      setPwdShow((s) => ({ ...s, conferma: !(s.conferma ?? false) }))
                    }
                    autoComplete="new-password"
                  />
                </label>
                {nuova.length > 0 && (
                  <div className="profilo-checks full">
                    <span className={nuova.length >= 8 ? 'ok' : ''}>
                      {nuova.length >= 8 ? '✅' : '⬜'} almeno 8 caratteri
                    </span>
                    <span className={conferma.length > 0 && nuova === conferma ? 'ok' : ''}>
                      {conferma.length > 0 && nuova === conferma ? '✅' : '⬜'} le password coincidono
                    </span>
                  </div>
                )}
                <button
                  className="profilo-save full"
                  disabled={busy || !nuovaOk}
                  onClick={() => void cambiaPassword()}
                >
                  {busy ? '⏳ Salvataggio…' : '🔑 Salva password'}
                </button>
              </div>
            </div>

            {info.user_auth && (
              <div className="etl-section">
                <h3>Sessione</h3>
                <p className="etl-hint">
                  Disconnette l’utente su questo browser (login esterno).
                </p>
                <button className="profilo-logout" onClick={() => void esci()}>
                  Esci (logout)
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
