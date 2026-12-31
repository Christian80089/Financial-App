// Sezione admin (visibile solo se l'identità è in APP_ADMINS, lato backend):
// elenco degli account dei clienti con generazione (password casuale
// mostrata UNA volta) e modifica della password di accesso esterno.
// Estratto da App.tsx: caricato on demand (React.lazy), solo per gli admin.
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { PasswordToggleInput } from './ProfiloPanel'
import { FONTE_LABELS } from '../lib/fontiLabels'

interface UtenteAdmin {
  identita: string
  cliente_id: string
  cliente_nome?: string | null
  nome_persona?: string | null
  cognome?: string | null
  email_personale?: string | null
  telefono?: string | null
  indirizzo?: string | null
  accesso_esterno?: boolean | number | null
  piano_id?: string | null
  valido_dal?: string | null
  valido_al?: string | null
  stato_abb?: string | null
  abbonamento_attivo?: boolean | number | null
  bloccato?: boolean | number | null
  bloccato_il?: string | null
  bloccato_da?: string | null
}

interface ClienteAdmin {
  cliente_id: string
  nome?: string | null
  stato?: string | null
  uc_catalog?: string | null
  drive_connection?: string | null
  nome_persona?: string | null
  cognome?: string | null
  email_personale?: string | null
  telefono?: string | null
  indirizzo?: string | null
  piano_id?: string | null
  valido_dal?: string | null
  valido_al?: string | null
  stato_abb?: string | null
  abbonamento_attivo?: boolean | number | null
}

interface PianoAdmin {
  piano_id: string
  nome?: string | null
  attivo?: boolean | number | null
}

// Fonti del backend, nello stesso ordine usato dal form di provisioning.
const FONTI_TUTTE: string[] = [
  'luce',
  'gas',
  'acqua',
  'tari',
  'condominio',
  'aci',
  'internet',
  'assicurazioni',
  'stipendio',
  'estratti_conto',
]

// Fornitore configurato per una fonte (config del cliente, lato admin).
interface FornitoreFonte {
  nome?: string
  keywords?: string[]
  sources?: { type?: string; path?: string }[]
  instructions?: string
}

// Riga di GET /api/admin/fonti/config: stato e tabelle di una fonte.
interface FonteClienteConfig {
  fonte: string
  attivo: boolean
  raw_table?: string | null
  header_table?: string | null
  dettaglio_table?: string | null
  fornitori?: Record<string, FornitoreFonte> | null
}

// Cambio password isolato per utente: il valore digitato governa direttamente
// l'abilitazione del salvataggio manuale, indipendentemente dalla coda di caricamento.
function AdminPasswordRow({
  identita,
  busy,
  onGenera,
  onSalva,
}: {
  identita: string
  busy: boolean
  onGenera: () => void
  onSalva: (password: string) => void
}) {
  const [password, setPassword] = useState('')
  const [show, setShow] = useState(false)
  const validita = Math.max(0, 8 - password.trim().length)

  return (
    <div className="admin-password-row">
      <PasswordToggleInput
        value={password}
        onChange={setPassword}
        show={show}
        onToggle={() => setShow((v) => !v)}
        placeholder="Digita la nuova password (min 8)"
      />
      <button
        type="button"
        className="etl-btn"
        disabled={busy}
        onClick={onGenera}
        title="Crea una password casuale"
      >
        {busy ? '…' : 'Genera'}
      </button>
      <button
        type="button"
        className="etl-btn success"
        disabled={busy || password.trim().length < 8}
        title={password.trim().length < 8 ? `Servono almeno 8 caratteri (mancano ${validita})` : 'Salva la password digitata'}
        onClick={() => onSalva(password.trim())}
      >
        {busy ? '…' : 'Salva password'}
      </button>
      {password.length > 0 && password.trim().length < 8 && (
        <span className="admin-password-hint">Ancora {validita} caratteri per il salvataggio</span>
      )}
      <span className="admin-password-hint admin-password-id">{identita}</span>
    </div>
  )
}

export default function AdminUtentiPanel({ onExit }: { onExit: () => void }) {
  const [righe, setRighe] = useState<UtenteAdmin[] | null>(null)
  const [errore, setErrore] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  // Guardia sincrona per-key anti doppio click: le operazioni admin NON sono
  // tutte idempotenti — es. "Genera password" crea DUE password diverse e il
  // DB tiene l'ultima mentre la UI mostra la prima (password mostrata ≠
  // password salvata). Lo stato React arriva troppo tardi rispetto a click
  // velocissimi sulla stessa riga, quindi la guardia vive in un ref.
  const inVoloRef = useRef<Set<string>>(new Set())

  const prendi = (k: string): boolean => {
    if (inVoloRef.current.has(k)) return false
    inVoloRef.current.add(k)
    return true
  }

  const rilascia = (k: string): void => {
    inVoloRef.current.delete(k)
  }
  const [msg, setMsg] = useState<string | null>(null)
  const [generata, setGenerata] = useState<{ identita: string; password: string } | null>(null)
  const [clienti, setClienti] = useState<ClienteAdmin[]>([])
  const [me, setMe] = useState<string | null>(null)
  const [nuovoEmail, setNuovoEmail] = useState('')
  const [nuovoCliente, setNuovoCliente] = useState('')
  const [nuovaPwd, setNuovaPwd] = useState('')
  const [confermaElimina, setConfermaElimina] = useState<string | null>(null)
  const [showNuovaPwd, setShowNuovaPwd] = useState(false)
  const [piani, setPiani] = useState<PianoAdmin[]>([])
  const [rinnovoAperto, setRinnovoAperto] = useState<string | null>(null)
  // Modifica cliente: cliente_id del form aperto + campi anagrafici (prefill
  // dai dati del cliente quando si apre il form).
  const [modificaAperto, setModificaAperto] = useState<string | null>(null)
  const [editForm, setEditForm] = useState({
    nome: '',
    nome_persona: '',
    cognome: '',
    email_personale: '',
    telefono: '',
    indirizzo: '',
    drive_connection: '',
  })
  const [passwordAperto, setPasswordAperto] = useState<string | null>(null)
  const [rinnovoAl, setRinnovoAl] = useState<Record<string, string>>({})
  const [rinnovoPiano, setRinnovoPiano] = useState<Record<string, string>>({})
  const [tab, setTab] = useState<'clienti' | 'utenti' | 'fonti'>('clienti')
  const [clienteRicerca, setClienteRicerca] = useState('')
  const [clienteStatoFiltro, setClienteStatoFiltro] = useState<'tutti' | 'attivi' | 'sospesi'>('tutti')
  const [clientePagina, setClientePagina] = useState(1)
  const [utenteRicerca, setUtenteRicerca] = useState('')
  const [utenteStatoFiltro, setUtenteStatoFiltro] = useState<'tutti' | 'attivi' | 'sospesi'>('tutti')
  const [utentePagina, setUtentePagina] = useState(1)
  const [nuovoClienteNome, setNuovoClienteNome] = useState('')
  const [nuovoClienteCatalog, setNuovoClienteCatalog] = useState('')
  const [nuovoClienteDrive, setNuovoClienteDrive] = useState('')
  const [nuovoClienteEmail, setNuovoClienteEmail] = useState('')
  const [nuovoClientePwd, setNuovoClientePwd] = useState('')
  const [showNuovoClientePwd, setShowNuovoClientePwd] = useState(false)
  const [nuovoClienteAl, setNuovoClienteAl] = useState(
    () => new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10),
  )
  // Fonti spuntate nel form "Nuovo cliente" (provisioning immediato).
  const [nuovoClienteFonti, setNuovoClienteFonti] = useState<Set<string>>(new Set())
  // Tab "Fonti": cliente selezionato, config caricata e form di configurazione.
  const [fontiClienteId, setFontiClienteId] = useState('')
  const [fontiConfig, setFontiConfig] = useState<{
    supportate?: string[]
    fonti?: FonteClienteConfig[]
  } | null>(null)
  const [fontiCaricamento, setFontiCaricamento] = useState(false)
  // Sequenza dell'ultimo caricamento config: le risposte tardive di un cliente
  // precedente non devono sovrascrivere la config appena richiesta.
  const fontiReqSeqRef = useRef(0)
  const [fonteForm, setFonteForm] = useState('')
  const [fornitoreNome, setFornitoreNome] = useState('')
  const [fornitoreKeywords, setFornitoreKeywords] = useState('')
  const [fornitoreDrive, setFornitoreDrive] = useState('')
  const [fornitoreIstruzioni, setFornitoreIstruzioni] = useState('')
  const [fonteAttiva, setFonteAttiva] = useState(true)
  const pdfBozzaRef = useRef<HTMLInputElement | null>(null)

  const clientiFiltrati = useMemo(() => {
    const termine = clienteRicerca.trim().toLowerCase()
    return clienti
      .filter((c) => {
        if (clienteStatoFiltro === 'attivi' && c.stato !== 'attivo') return false
        if (clienteStatoFiltro === 'sospesi' && c.stato === 'attivo') return false
        if (!termine) return true
        return (c.nome || '').toLowerCase().includes(termine) || c.cliente_id.toLowerCase().includes(termine)
      })
      .sort((a, b) => {
        const attivoA = a.stato === 'attivo' ? 0 : 1
        const attivoB = b.stato === 'attivo' ? 0 : 1
        if (attivoA !== attivoB) return attivoA - attivoB
        return (a.nome || a.cliente_id).localeCompare(b.nome || b.cliente_id, 'it')
      })
  }, [clienti, clienteRicerca, clienteStatoFiltro])
  const clientiPerPagina = 10
  const pagineClienti = Math.max(1, Math.ceil(clientiFiltrati.length / clientiPerPagina))
  const paginaClientiAttuale = Math.min(clientePagina, pagineClienti)
  const clientiInPagina = clientiFiltrati.slice(
    (paginaClientiAttuale - 1) * clientiPerPagina,
    paginaClientiAttuale * clientiPerPagina,
  )

  const utentiFiltrati = useMemo(() => {
    const termine = utenteRicerca.trim().toLowerCase()
    return (righe ?? [])
      .filter((u) => {
        if (utenteStatoFiltro === 'attivi' && u.bloccato) return false
        if (utenteStatoFiltro === 'sospesi' && !u.bloccato) return false
        if (!termine) return true
        const valori = [
          u.identita,
          u.cliente_id,
          u.cliente_nome,
          u.nome_persona,
          u.cognome,
          u.email_personale,
        ]
        return valori.some((v) => (v || '').toLowerCase().includes(termine))
      })
      .sort((a, b) =>
        (a.cliente_id || '').localeCompare(b.cliente_id || '', 'it') ||
        a.identita.localeCompare(b.identita, 'it')
      )
  }, [righe, utenteRicerca, utenteStatoFiltro])
  const utentiPerPagina = 10
  const pagineUtenti = Math.max(1, Math.ceil(utentiFiltrati.length / utentiPerPagina))
  const paginaUtentiAttuale = Math.min(utentePagina, pagineUtenti)
  const utentiInPagina = utentiFiltrati.slice(
    (paginaUtentiAttuale - 1) * utentiPerPagina,
    paginaUtentiAttuale * utentiPerPagina,
  )

  const ricarica = () => {
    setErrore(null)
    fetch('/api/admin/utenti')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`API error ${r.status}`))))
      .then(
        (j: {
          righe?: UtenteAdmin[]
          clienti?: ClienteAdmin[]
          piani?: PianoAdmin[]
          me?: string | null
        }) => {
          setRighe(j.righe ?? [])
          setClienti(j.clienti ?? [])
          setPiani(j.piani ?? [])
          setMe(j.me ?? null)
        },
      )
      .catch(() => setErrore('elenco utenti non raggiungibile'))
  }

  useEffect(() => {
    ricarica()
  }, [])

  const salva = async (identita: string, password: string | null) => {
    if (!prendi(identita)) return
    setBusy(identita)
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const r = await fetch('/api/admin/utenti/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(password ? { identita, password } : { identita }),
      })
      const j: { ok?: boolean; generata?: boolean; password?: string | null; detail?: string } =
        await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      if (j.generata && j.password) setGenerata({ identita, password: j.password })
      else setMsg(`✅ Password impostata per ${identita}`)
      setRighe((rs) =>
        (rs ?? []).map((u) => (u.identita === identita ? { ...u, accesso_esterno: true } : u)),
      )
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia(identita)
      setBusy(null)
    }
  }

  const copia = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setMsg('📋 Password copiata negli appunti')
    } catch {
      setMsg(null)
    }
  }

  const impersona = async (identita: string) => {
    if (!prendi(identita)) return
    setBusy(identita)
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const r = await fetch('/api/admin/impersona', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identita }),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      // ricarica l'app: da qui si naviga come l'utente assistito
      window.location.assign('/')
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia(identita)
      setBusy(null)
    }
  }

  const creaUtente = async () => {
    if (!prendi('nuovo')) return
    setBusy('nuovo')
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const r = await fetch('/api/admin/utenti', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identita: nuovoEmail.trim(),
          cliente_id: nuovoCliente,
          password: nuovaPwd.trim() || null,
        }),
      })
      const j: { ok?: boolean; generata?: boolean; password?: string | null; detail?: string } =
        await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      if (j.generata && j.password) {
        setGenerata({ identita: nuovoEmail.trim(), password: j.password })
      } else {
        setMsg(`✅ Utente ${nuovoEmail.trim()} creato`)
      }
      setNuovoEmail('')
      setNuovaPwd('')
      ricarica()
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia('nuovo')
      setBusy(null)
    }
  }

  const creaCliente = async () => {
    if (!prendi('nuovo-cliente')) return
    setBusy('nuovo-cliente')
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const r = await fetch('/api/admin/clienti', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nome: nuovoClienteNome.trim(),
          uc_catalog: nuovoClienteCatalog.trim(),
          drive_connection: nuovoClienteDrive.trim() || null,
          identita: nuovoClienteEmail.trim() || null,
          password: nuovoClienteEmail.trim() ? nuovoClientePwd.trim() || null : null,
          valido_al: nuovoClienteAl,
          fonti: Array.from(nuovoClienteFonti),
        }),
      })
      const j: {
        ok?: boolean
        cliente_id?: string
        identita?: string | null
        generata?: boolean
        password?: string | null
        detail?: string
        provisioning?: {
          ok?: boolean
          grant_etl?: boolean
          fonti?: string[]
          tabelle?: string[]
        }
      } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      if (j.generata && j.password && j.identita) {
        setGenerata({ identita: j.identita, password: j.password })
      }
      let testo = `✅ Cliente ${j.cliente_id} creato${j.identita ? ` con account ${j.identita}` : ''}`
      if (j.provisioning) {
        const nTabelle = (j.provisioning.tabelle ?? []).length
        const fontiProv = j.provisioning.fonti ?? []
        testo += ` — infrastruttura creata: catalog, schemi${nTabelle > 0 ? `, ${nTabelle} tabelle` : ''}`
        if (fontiProv.length > 0) {
          testo += ` (fonti: ${fontiProv.map((f) => FONTE_LABELS[f] ?? f).join(', ')})`
        }
        if (j.provisioning.ok === false) testo += ' · ⚠️ provisioning incompleto'
        if (j.provisioning.grant_etl === false) {
          testo += ' · ⚠️ grant ETL non riuscito: verifica i permessi del catalogo'
        }
      }
      setMsg(testo)
      setNuovoClienteNome('')
      setNuovoClienteCatalog('')
      setNuovoClienteDrive('')
      setNuovoClienteEmail('')
      setNuovoClientePwd('')
      setNuovoClienteFonti(new Set())
      ricarica()
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia('nuovo-cliente')
      setBusy(null)
    }
  }

  const salvaModificaCliente = async (clienteId: string) => {
    const key = `${clienteId}:modifica`
    if (!prendi(key)) return
    setBusy(key)
    setErrore(null)
    setMsg(null)
    try {
      const r = await fetch('/api/admin/clienti/modifica', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cliente_id: clienteId,
          nome: editForm.nome.trim(),
          nome_persona: editForm.nome_persona.trim() || null,
          cognome: editForm.cognome.trim() || null,
          email_personale: editForm.email_personale.trim() || null,
          telefono: editForm.telefono.trim() || null,
          indirizzo: editForm.indirizzo.trim() || null,
          drive_connection: editForm.drive_connection.trim() || null,
        }),
      })
      const j: { ok?: boolean; campi?: string[]; detail?: string } =
        await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      const n = (j.campi ?? []).length
      setMsg(
        `✅ Cliente ${clienteId} aggiornato${n > 0 ? ` (${n} campi modificati)` : ' — nessuna modifica'}`,
      )
      setModificaAperto(null)
      ricarica()
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia(key)
      setBusy(null)
    }
  }

  const elimina = async (identita: string) => {
    if (!prendi(identita)) return
    setBusy(identita)
    setErrore(null)
    setMsg(null)
    setConfermaElimina(null)
    try {
      const r = await fetch('/api/admin/utenti/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identita }),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setMsg(`🗑️ Utente ${identita} eliminato`)
      ricarica()
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia(identita)
      setBusy(null)
    }
  }

  const bloccaUtente = async (identita: string, bloccato: boolean) => {
    setBusy(identita)
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const r = await fetch('/api/admin/utenti/blocca', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identita, bloccato }),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setMsg(
        bloccato
          ? `🟠 Account ${identita} sospeso`
          : `✅ Account ${identita} riattivato`,
      )
      ricarica()
    } catch {
      setErrore('errore di rete')
    } finally {
      setBusy(null)
    }
  }

  // Azioni per cliente: rinnovo piano, sospendi/riattiva abbonamento e
  // sospendi/riattiva l'intero cliente (gestione accesso all'app).
  const azioneCliente = async (
    cliente_id: string,
    azione: 'rinnova' | 'sospendi' | 'riattiva' | 'cliente_attiva' | 'cliente_sospende',
    valido_al?: string,
    piano_id?: string,
  ) => {
    const k = `${cliente_id}:${azione}`
    if (!prendi(k)) return
    setBusy(k)
    setErrore(null)
    setMsg(null)
    setGenerata(null)
    try {
      const url =
        azione === 'cliente_attiva' || azione === 'cliente_sospende'
          ? '/api/admin/clienti/stato'
          : '/api/admin/abbonamenti'
      const body: Record<string, string> =
        azione === 'cliente_attiva' || azione === 'cliente_sospende'
          ? {
              cliente_id,
              stato: azione === 'cliente_attiva' ? 'attivo' : 'sospeso',
            }
          : {
              cliente_id,
              azione,
              ...(azione === 'rinnova' ? { valido_al: valido_al ?? '' } : {}),
              ...(azione === 'rinnova' && piano_id ? { piano_id } : {}),
            }
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j: { ok?: boolean; detail?: string } = await r.json().catch(() => ({}))
      if (!r.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      setMsg(
        azione === 'rinnova'
          ? `📅 Piano del cliente ${cliente_id} rinnovato fino al ${valido_al}`
          : azione === 'sospendi'
            ? `⏸️ Abbonamento del cliente ${cliente_id} sospeso`
            : azione === 'riattiva'
              ? `▶️ Abbonamento del cliente ${cliente_id} riattivato`
              : azione === 'cliente_attiva'
                ? `✅ Cliente ${cliente_id} riattivato`
                : `🟠 Cliente ${cliente_id} sospeso`,
      )
      setRinnovoAperto(null)
      ricarica()
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia(k)
      setBusy(null)
    }
  }

  // ---- Tab "Fonti": caricamento config e configurazione di una fonte ----

  // Spunta/rimuove una fonte nel form "Nuovo cliente".
  const toggleNuovaFonte = (fonte: string) => {
    setNuovoClienteFonti((s) => {
      const n = new Set(s)
      if (n.has(fonte)) n.delete(fonte)
      else n.add(fonte)
      return n
    })
  }

  // GET /api/admin/fonti/config?cliente_id=…: fonti supportate e configurate.
  // GET idempotente, quindi niente guardia prendi/rilascia: bastano la seq
  // anti-stale e lo stato di caricamento.
  const caricaFontiConfig = (cliente_id: string) => {
    if (!cliente_id) {
      setFontiConfig(null)
      setFontiCaricamento(false)
      return
    }
    const seq = ++fontiReqSeqRef.current
    setFontiCaricamento(true)
    fetch(`/api/admin/fonti/config?cliente_id=${encodeURIComponent(cliente_id)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`API error ${r.status}`))))
      .then((j: { supportate?: string[]; fonti?: FonteClienteConfig[] }) => {
        if (seq === fontiReqSeqRef.current) setFontiConfig(j)
      })
      .catch(() => {
        if (seq === fontiReqSeqRef.current) setErrore('config fonti non raggiungibile')
      })
      .finally(() => {
        if (seq === fontiReqSeqRef.current) setFontiCaricamento(false)
      })
  }

  // POST /api/admin/fonti/bozza-da-pdf (multipart): DRAFT NON salvato, serve
  // solo a prefillare il form; le keyword scartate vengono segnalate.
  const bozzaDaPdf = async (file: File) => {
    if (!prendi('fonti-bozza')) return
    setBusy('fonti-bozza')
    setErrore(null)
    setMsg(null)
    try {
      const fd = new FormData()
      fd.append('file', file)
      if (fonteForm) fd.append('fonte', fonteForm)
      const r = await fetch('/api/admin/fonti/bozza-da-pdf', { method: 'POST', body: fd })
      const j: {
        ok?: boolean
        fonte?: string
        fornitore?: { nome?: string; keywords?: string[]; instructions?: string }
        keywords_scartate?: string[]
        detail?: string
      } = await r.json().catch(() => ({}))
      if (!r.ok || !j.ok || !j.fornitore) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      if (j.fonte) setFonteForm(j.fonte)
      setFornitoreNome(j.fornitore.nome ?? '')
      setFornitoreKeywords((j.fornitore.keywords ?? []).join(', '))
      setFornitoreIstruzioni(j.fornitore.instructions ?? '')
      const scartate = j.keywords_scartate ?? []
      setMsg(
        `📄 Bozza generata per ${FONTE_LABELS[j.fonte ?? ''] ?? j.fonte ?? 'la fonte'}: form precompilato, controlla e salva` +
          (scartate.length > 0
            ? ` — ⚠️ keyword scartate perché assenti nel testo: ${scartate.join(', ')}`
            : ''),
      )
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia('fonti-bozza')
      setBusy(null)
    }
  }

  // POST /api/admin/fonti: valida lato client, salva il fornitore e ricarica
  // la config del cliente. Chiave busy per cliente+fonte: configurazioni
  // concorrenti su fonti diverse non si bloccano a vicenda.
  const salvaFonte = async () => {
    const nome = fornitoreNome.trim()
    const keywords = fornitoreKeywords
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    const instructions = fornitoreIstruzioni.trim()
    if (!fontiClienteId || !fonteForm || !nome || keywords.length === 0 || !instructions) {
      setErrore(
        'cliente, fonte, nome fornitore, almeno una keyword e le istruzioni di estrazione sono obbligatori',
      )
      return
    }
    const k = `fonti-salva:${fontiClienteId}:${fonteForm}`
    if (!prendi(k)) return
    setBusy(k)
    setErrore(null)
    setMsg(null)
    try {
      const r = await fetch('/api/admin/fonti', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cliente_id: fontiClienteId,
          fonte: fonteForm,
          attivo: fonteAttiva,
          fornitore: {
            nome,
            keywords,
            drive_folder: fornitoreDrive.trim() || null,
            instructions,
          },
        }),
      })
      const j: {
        ok?: boolean
        fonte?: string
        fornitore_slug?: string
        tabelle?: string[]
        view_aggiornata?: boolean
        detail?: string
      } = await r.json().catch(() => ({}))
      if (!r.ok || !j.ok) {
        setErrore(j.detail ?? `errore ${r.status}`)
        return
      }
      const label = FONTE_LABELS[j.fonte ?? fonteForm] ?? (j.fonte ?? fonteForm)
      const tabelle = j.tabelle ?? []
      const parti = [
        `✅ Fonte ${label} configurata${j.fornitore_slug ? ` (fornitore ${j.fornitore_slug})` : ''}`,
        tabelle.length > 0 ? `tabelle create: ${tabelle.join(', ')}` : null,
        j.view_aggiornata ? 'view aggiornata' : null,
      ].filter((p): p is string => Boolean(p))
      setMsg(parti.join(' · '))
      caricaFontiConfig(fontiClienteId)
    } catch {
      setErrore('errore di rete')
    } finally {
      rilascia(k)
      setBusy(null)
    }
  }

  return (
    <div className="admin-workspace">
      <div className="admin-page">
        <div className="admin-header">
          <div>
            <h2>Gestione clienti e utenti</h2>
            <p>Onboarding, credenziali, abbonamenti e accesso</p>
          </div>
          <button className="admin-back" onClick={onExit}>
            ← Torna alle dashboard
          </button>
        </div>

        <div className="admin-tabs" role="tablist">
          <button
            role="tab"
            className={tab === 'clienti' ? 'admin-tab active' : 'admin-tab'}
            onClick={() => setTab('clienti')}
          >
            Clienti
          </button>
          <button
            role="tab"
            className={tab === 'utenti' ? 'admin-tab active' : 'admin-tab'}
            onClick={() => setTab('utenti')}
          >
            Utenti
          </button>
          <button
            role="tab"
            className={tab === 'fonti' ? 'admin-tab active' : 'admin-tab'}
            onClick={() => setTab('fonti')}
          >
            🔌 Fonti
          </button>
        </div>
        <div className="admin-guida" role="note">
          <b>Cliente</b> è l'organizzazione con il proprio catalogo e abbonamento;{' '}
          <b>utente</b> è la persona che accede con credenziali e vede i dati di un cliente.
          Usa <b>Clienti</b> per onboarding, piano e sospensione dell'organizzazione;
          usa <b>Utenti</b> per account, password, impersonazione e blocco dell'accesso; usa <b>Fonti</b> per
          configurare le fonti dati e i fornitori di ogni cliente.
        </div>

        {errore && <div className="admin-alert error">{errore}</div>}
        {generata && (
          <div className="admin-alert success">
            <div>
              <b>Password di {generata.identita}</b>
              <code>{generata.password}</code>
              <span>Copiala ora: non verrà mostrata di nuovo.</span>
            </div>
            <button className="etl-btn" onClick={() => void copia(generata.password)}>
              Copia
            </button>
          </div>
        )}
        {msg && <div className="admin-alert info">{msg}</div>}

        {tab === 'clienti' ? (
          <>
            <section className="admin-card create-card">
              <div className="admin-card-head">
                <h3>Nuovo cliente</h3>
                <span>Registra il cliente e, facoltativamente, il suo primo account</span>
              </div>
              <div className="admin-form-grid">
                <label className="profilo-field">
                  <span className="profilo-label">Nome visibile</span>
                  <input
                    className="profilo-input"
                    value={nuovoClienteNome}
                    onChange={(e) => setNuovoClienteNome(e.target.value)}
                    placeholder="Es. Rossi S.r.l."
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Catalogo Unity</span>
                  <input
                    className="profilo-input"
                    value={nuovoClienteCatalog}
                    onChange={(e) => setNuovoClienteCatalog(e.target.value)}
                    placeholder="workspace"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Connessione Google Drive</span>
                  <input
                    className="profilo-input"
                    value={nuovoClienteDrive}
                    onChange={(e) => setNuovoClienteDrive(e.target.value)}
                    placeholder="google_drive_connection_cliente"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Accesso fino al</span>
                  <input
                    className="profilo-input"
                    type="date"
                    value={nuovoClienteAl}
                    onChange={(e) => setNuovoClienteAl(e.target.value)}
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Email primo account (facoltativa)</span>
                  <input
                    className="profilo-input"
                    type="email"
                    value={nuovoClienteEmail}
                    onChange={(e) => setNuovoClienteEmail(e.target.value)}
                    placeholder="admin@client.it"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Password (facoltativa)</span>
                  <PasswordToggleInput
                    value={nuovoClientePwd}
                    onChange={setNuovoClientePwd}
                    show={showNuovoClientePwd}
                    onToggle={() => setShowNuovoClientePwd((v) => !v)}
                    placeholder="vuota = generata"
                  />
                </label>
              </div>
              <div className="profilo-field">
                <span className="profilo-label">Fonti da attivare subito (facoltative)</span>
                <div className="etl-row etl-chips">
                  {FONTI_TUTTE.map((f) => (
                    <label
                      key={f}
                      className={`chip${nuovoClienteFonti.has(f) ? ' chip-active' : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={nuovoClienteFonti.has(f)}
                        onChange={() => toggleNuovaFonte(f)}
                      />{' '}
                      {FONTE_LABELS[f] ?? f}
                    </label>
                  ))}
                </div>
              </div>
              <div className="admin-action-row">
                <p>
                  ID assegnato automaticamente dal nome visibile. Catalogo e fonti dati devono essere già predisposti; il cliente nasce attivo con abbonamento Base. Le fonti spuntate vengono provisionate subito (schemi e tabelle dedicate).
                </p>
                <button
                  className="profilo-save"
                  disabled={
                    busy === 'nuovo-cliente' ||
                    !nuovoClienteNome.trim() ||
                    !nuovoClienteCatalog.trim() ||
                    !nuovoClienteAl
                  }
                  onClick={() => void creaCliente()}
                >
                  {busy === 'nuovo-cliente' ? 'Creazione…' : 'Crea cliente'}
                </button>
              </div>
            </section>

            <section className="admin-card admin-clienti">
              <div className="admin-clienti-toolbar">
                <div className="admin-clienti-search">
                  <input
                    className="profilo-input"
                    value={clienteRicerca}
                    onChange={(e) => {
                      setClienteRicerca(e.target.value)
                      setClientePagina(1)
                    }}
                    placeholder="Cerca cliente per nome o ID…"
                    type="search"
                    autoComplete="off"
                  />
                  <select
                    className="profilo-input"
                    value={clienteStatoFiltro}
                    onChange={(e) => {
                      setClienteStatoFiltro(e.target.value as 'tutti' | 'attivi' | 'sospesi')
                      setClientePagina(1)
                    }}
                  >
                    <option value="tutti">Tutti i clienti</option>
                    <option value="attivi">Solo attivi</option>
                    <option value="sospesi">Solo sospesi</option>
                  </select>
                </div>
                <span className="admin-clienti-count">
                  {clientiFiltrati.length} di {clienti.length} clienti
                </span>
              </div>
              {clientiFiltrati.length === 0 ? (
                <div className="admin-empty">Nessun cliente corrisponde ai filtri.</div>
              ) : (
                <div className="admin-clienti-scroll">
                  <table className="admin-clienti-table">
                    <thead>
                      <tr>
                        <th scope="col">Cliente</th>
                        <th scope="col">Stato</th>
                        <th scope="col">Abbonamento</th>
                        <th scope="col">Stato Abbonamento</th>
                        <th scope="col">Validità</th>
                        <th scope="col">Azioni</th>
                      </tr>
                    </thead>
                    <tbody>
                      {clientiInPagina.map((c) => {
                        const kSosp = `${c.cliente_id}:sospendi`
                        const kRiatt = `${c.cliente_id}:riattiva`
                        const kRinn = `${c.cliente_id}:rinnova`
                        const kMod = `${c.cliente_id}:modifica`
                        const kCliS = `${c.cliente_id}:cliente_sospende`
                        const kCliA = `${c.cliente_id}:cliente_attiva`
                        return (
                          <Fragment key={c.cliente_id}>
                            <tr>
                              <td>
                                <b>{c.nome || c.cliente_id}</b>
                                <span className="entity-sub">{c.cliente_id}</span>
                              </td>
                              <td>
                                <span className={`admin-pill ${c.stato === 'attivo' ? 'ok' : 'bad'}`}>
                                  {c.stato === 'attivo' ? 'Attivo' : 'Sospeso'}
                                </span>
                              </td>
                              <td>{piani.find((p) => p.piano_id === c.piano_id)?.nome || c.piano_id || '—'}</td>
                              <td>
                                <span className={`admin-pill ${c.abbonamento_attivo ? 'ok' : 'warn'}`}>
                                  {c.abbonamento_attivo ? 'Attivo' : 'Non attivo'}
                                </span>
                              </td>
                              <td className="admin-clienti-date">
                                {c.valido_dal && c.valido_al ? `${c.valido_dal} → ${c.valido_al}` : '—'}
                              </td>
                              <td>
                                <div className="admin-clienti-actions">
                                  <button
                                    className="etl-btn"
                                    disabled={busy === kMod}
                                    title="Modifica nome, anagrafica di contatto e connessione Drive del cliente"
                                    onClick={() => {
                                      setRinnovoAperto(null)
                                      setModificaAperto(
                                        modificaAperto === c.cliente_id ? null : c.cliente_id,
                                      )
                                      setEditForm({
                                        nome: c.nome ?? '',
                                        nome_persona: c.nome_persona ?? '',
                                        cognome: c.cognome ?? '',
                                        email_personale: c.email_personale ?? '',
                                        telefono: c.telefono ?? '',
                                        indirizzo: c.indirizzo ?? '',
                                        drive_connection: c.drive_connection ?? '',
                                      })
                                    }}
                                  >
                                    {busy === kMod ? '…' : '✏️ Modifica'}
                                  </button>
                                  {rinnovoAperto === c.cliente_id ? (
                                    <button className="etl-btn" onClick={() => setRinnovoAperto(null)}>
                                      Annulla
                                    </button>
                                  ) : (
                                    <button
                                      className="etl-btn success"
                                      disabled={busy === kRinn}
                                      title="Rinnova l'abbonamento"
                                      onClick={() => {
                                        setModificaAperto(null)
                                        setRinnovoAperto(c.cliente_id)
                                        setRinnovoAl((m) => ({
                                          ...m,
                                          [c.cliente_id]: c.valido_al ?? new Date().toISOString().slice(0, 10),
                                        }))
                                        setRinnovoPiano((m) => ({ ...m, [c.cliente_id]: c.piano_id ?? '' }))
                                      }}
                                    >
                                      Rinnova/Estendi Abbonamento
                                    </button>
                                  )}
                                  {c.stato_abb === 'attivo' || c.abbonamento_attivo ? (
                                    <button
                                      className="etl-btn warn"
                                      disabled={busy === kSosp}
                                      title="Sospendi l'abbonamento"
                                      onClick={() => void azioneCliente(c.cliente_id, 'sospendi')}
                                    >
                                      {busy === kSosp ? '…' : 'Sospendi Abbonamento'}
                                    </button>
                                  ) : (
                                    <button
                                      className="etl-btn success"
                                      disabled={busy === kRiatt}
                                      title="Riattiva l'abbonamento"
                                      onClick={() => void azioneCliente(c.cliente_id, 'riattiva')}
                                    >
                                      {busy === kRiatt ? '…' : 'Riattiva Abbonamento'}
                                    </button>
                                  )}
                                  {c.stato === 'attivo' ? (
                                    <button
                                      className="etl-btn warn"
                                      disabled={busy === kCliS}
                                      title="Sospendi il cliente"
                                      onClick={() => void azioneCliente(c.cliente_id, 'cliente_sospende')}
                                    >
                                      {busy === kCliS ? '…' : 'Sospendi Cliente'}
                                    </button>
                                  ) : (
                                    <button
                                      className="etl-btn success"
                                      disabled={busy === kCliA}
                                      title="Riattiva il cliente"
                                      onClick={() => void azioneCliente(c.cliente_id, 'cliente_attiva')}
                                    >
                                      {busy === kCliA ? '…' : 'Riattiva Cliente'}
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                            {rinnovoAperto === c.cliente_id && (
                              <tr className="admin-clienti-rinnovo">
                                <td colSpan={6}>
                                  <div className="admin-form-inline">
                                    <label className="profilo-field">
                                      <span className="profilo-label">Valido fino al</span>
                                      <input
                                        className="profilo-input"
                                        type="date"
                                        value={rinnovoAl[c.cliente_id] ?? ''}
                                        onChange={(e) =>
                                          setRinnovoAl((m) => ({ ...m, [c.cliente_id]: e.target.value }))
                                        }
                                      />
                                    </label>
                                    <label className="profilo-field">
                                      <span className="profilo-label">Piano</span>
                                      <select
                                        className="profilo-input"
                                        value={rinnovoPiano[c.cliente_id] ?? ''}
                                        onChange={(e) =>
                                          setRinnovoPiano((m) => ({ ...m, [c.cliente_id]: e.target.value }))
                                        }
                                      >
                                        <option value="">— invariato —</option>
                                        {piani
                                          .filter((p) => p.attivo === true || p.attivo === 1)
                                          .map((p) => (
                                            <option key={p.piano_id} value={p.piano_id}>
                                              {p.nome || p.piano_id}
                                            </option>
                                          ))}
                                      </select>
                                    </label>
                                    <button
                                      className="profilo-save"
                                      disabled={busy === kRinn || !(rinnovoAl[c.cliente_id] ?? '').trim()}
                                      onClick={() =>
                                        void azioneCliente(
                                          c.cliente_id,
                                          'rinnova',
                                          (rinnovoAl[c.cliente_id] ?? '').trim(),
                                          (rinnovoPiano[c.cliente_id] ?? '').trim() || undefined,
                                        )
                                      }
                                    >
                                      {busy === kRinn ? '…' : 'Applica'}
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            )}
                            {modificaAperto === c.cliente_id && (
                              <tr className="admin-clienti-rinnovo">
                                <td colSpan={6}>
                                  <div className="admin-form-inline">
                                    <label className="profilo-field">
                                      <span className="profilo-label">Nome cliente</span>
                                      <input
                                        className="profilo-input"
                                        value={editForm.nome}
                                        onChange={(e) =>
                                          setEditForm((f) => ({ ...f, nome: e.target.value }))
                                        }
                                      />
                                    </label>
                                    <label className="profilo-field">
                                      <span className="profilo-label">Catalogo UC</span>
                                      <input
                                        className="profilo-input"
                                        value={c.uc_catalog ?? ''}
                                        disabled
                                        title="Il catalogo contiene i dati del cliente e non è modificabile"
                                      />
                                    </label>
                                    <label className="profilo-field">
                                      <span className="profilo-label">Nome persona</span>
                                      <input
                                        className="profilo-input"
                                        value={editForm.nome_persona}
                                        onChange={(e) =>
                                          setEditForm((f) => ({ ...f, nome_persona: e.target.value }))
                                        }
                                      />
                                    </label>
                                    <label className="profilo-field">
                                      <span className="profilo-label">Cognome</span>
                                      <input
                                        className="profilo-input"
                                        value={editForm.cognome}
                                        onChange={(e) =>
                                          setEditForm((f) => ({ ...f, cognome: e.target.value }))
                                        }
                                      />
                                    </label>
                                    <label className="profilo-field">
                                      <span className="profilo-label">Email personale</span>
                                      <input
                                        className="profilo-input"
                                        type="email"
                                        value={editForm.email_personale}
                                        onChange={(e) =>
                                          setEditForm((f) => ({ ...f, email_personale: e.target.value }))
                                        }
                                      />
                                    </label>
                                    <label className="profilo-field">
                                      <span className="profilo-label">Telefono</span>
                                      <input
                                        className="profilo-input"
                                        value={editForm.telefono}
                                        onChange={(e) =>
                                          setEditForm((f) => ({ ...f, telefono: e.target.value }))
                                        }
                                      />
                                    </label>
                                    <label className="profilo-field">
                                      <span className="profilo-label">Indirizzo</span>
                                      <input
                                        className="profilo-input"
                                        value={editForm.indirizzo}
                                        onChange={(e) =>
                                          setEditForm((f) => ({ ...f, indirizzo: e.target.value }))
                                        }
                                      />
                                    </label>
                                    <label className="profilo-field">
                                      <span className="profilo-label">Connessione Drive</span>
                                      <input
                                        className="profilo-input"
                                        value={editForm.drive_connection}
                                        onChange={(e) =>
                                          setEditForm((f) => ({ ...f, drive_connection: e.target.value }))
                                        }
                                      />
                                    </label>
                                    <button
                                      className="profilo-save"
                                      disabled={busy === kMod || !editForm.nome.trim()}
                                      onClick={() => void salvaModificaCliente(c.cliente_id)}
                                    >
                                      {busy === kMod ? '…' : 'Salva modifiche'}
                                    </button>
                                    <button
                                      className="etl-btn"
                                      onClick={() => setModificaAperto(null)}
                                    >
                                      Annulla
                                    </button>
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
              )}
              {pagineClienti > 1 && (
                <div className="admin-clienti-pager">
                  <button
                    className="etl-btn"
                    disabled={paginaClientiAttuale === 1}
                    onClick={() => setClientePagina(paginaClientiAttuale - 1)}
                  >
                    ← Precedente
                  </button>
                  <span>Pagina {paginaClientiAttuale} di {pagineClienti}</span>
                  <button
                    className="etl-btn"
                    disabled={paginaClientiAttuale === pagineClienti}
                    onClick={() => setClientePagina(paginaClientiAttuale + 1)}
                  >
                    Successiva →
                  </button>
                </div>
              )}
            </section>
          </>
        ) : tab === 'utenti' ? (
          <>
            <section className="admin-card create-card">
              <div className="admin-card-head">
                <h3>Nuovo utente</h3>
                <span>Aggiungi un account a un cliente già registrato</span>
              </div>
              <div className="admin-form-grid">
                <label className="profilo-field">
                  <span className="profilo-label">Email / utenza</span>
                  <input
                    className="profilo-input"
                    type="email"
                    value={nuovoEmail}
                    onChange={(e) => setNuovoEmail(e.target.value)}
                    placeholder="nuovo.utente@email.it"
                    autoComplete="off"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Cliente</span>
                  <select
                    className="profilo-input"
                    value={nuovoCliente}
                    onChange={(e) => setNuovoCliente(e.target.value)}
                  >
                    <option value="">— scegli —</option>
                    {clienti
                      .filter((c) => c.stato === 'attivo')
                      .map((c) => (
                        <option key={c.cliente_id} value={c.cliente_id}>
                          {c.nome || c.cliente_id}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Password (facoltativa)</span>
                  <PasswordToggleInput
                    value={nuovaPwd}
                    onChange={setNuovaPwd}
                    show={showNuovaPwd}
                    onToggle={() => setShowNuovaPwd((v) => !v)}
                    placeholder="vuota = generata"
                  />
                </label>
              </div>
              <div className="admin-action-row">
                <p>Minimo 8 caratteri; lasciando vuoto il campo viene generata una password temporanea.</p>
                <button
                  className="profilo-save"
                  disabled={busy === 'nuovo' || !nuovoEmail.trim() || !nuovoCliente}
                  onClick={() => void creaUtente()}
                >
                  {busy === 'nuovo' ? 'Creazione…' : 'Crea utente'}
                </button>
              </div>
            </section>

            <section className="admin-card admin-clienti">
              <div className="admin-clienti-toolbar">
                <div className="admin-clienti-search">
                  <input
                    className="profilo-input"
                    value={utenteRicerca}
                    onChange={(e) => {
                      setUtenteRicerca(e.target.value)
                      setUtentePagina(1)
                    }}
                    placeholder="Cerca per email, cliente, nome o cognome…"
                    type="search"
                    autoComplete="off"
                  />
                  <select
                    className="profilo-input"
                    value={utenteStatoFiltro}
                    onChange={(e) => {
                      setUtenteStatoFiltro(e.target.value as 'tutti' | 'attivi' | 'sospesi')
                      setUtentePagina(1)
                    }}
                  >
                    <option value="tutti">Tutti gli utenti</option>
                    <option value="attivi">Solo attivi</option>
                    <option value="sospesi">Solo sospesi</option>
                  </select>
                </div>
                <span className="admin-clienti-count">
                  {utentiFiltrati.length} di {(righe ?? []).length} utenti
                </span>
              </div>

              {righe === null ? (
              <p className="etl-msg">Caricamento utenti…</p>
            ) : utentiFiltrati.length === 0 ? (
              <div className="admin-empty">Nessun utente corrisponde ai filtri.</div>
            ) : (
              <div className="admin-clienti-scroll">
                <table className="admin-clienti-table">
                  <thead>
                    <tr>
                      <th scope="col">Utente</th>
                      <th scope="col">Cliente</th>
                      <th scope="col">Stato</th>
                      <th scope="col">Accesso</th>
                      <th scope="col">Scadenza</th>
                      <th scope="col">Azioni</th>
                    </tr>
                  </thead>
                  <tbody>
                    {utentiInPagina.map((u) => {
                      return (
                        <Fragment key={u.identita}>
                          <tr>
                            <td>
                              <b>{u.identita}</b>
                              {(u.nome_persona || u.cognome) && (
                                <span className="entity-sub">
                                  {[u.nome_persona, u.cognome].filter(Boolean).join(' ')}
                                </span>
                              )}
                            </td>
                            <td>
                              <b>{u.cliente_nome || u.cliente_id}</b>
                              <span className="entity-sub">{u.cliente_id}</span>
                            </td>
                            <td>
                              <span className={`admin-pill ${u.bloccato ? 'bad' : 'ok'}`}>
                                {u.bloccato ? 'Sospeso' : 'Attivo'}
                              </span>
                            </td>
                            <td>{u.accesso_esterno ? 'Password configurata' : 'Nessuna password'}</td>
                            <td className="admin-clienti-date">{u.valido_al || '—'}</td>
                            <td>
                              <div className="admin-clienti-actions">
                                {passwordAperto === u.identita ? (
                                  <button
                                    className="etl-btn"
                                    disabled={busy === u.identita}
                                    onClick={() => setPasswordAperto(null)}
                                  >
                                    Annulla
                                  </button>
                                ) : (
                                  <button
                                    className="etl-btn"
                                    disabled={busy === u.identita}
                                    title="Cambia o genera la password"
                                    onClick={() => setPasswordAperto(u.identita)}
                                  >
                                    Cambia/Genera password
                                  </button>
                                )}
                                <button
                                  className="etl-btn"
                                  disabled={busy === u.identita || !u.accesso_esterno}
                                  onClick={() => void impersona(u.identita)}
                                  title="Sessione di supporto con i dati di questo cliente"
                                >
                                  Accedi come
                                </button>
                                {me === u.identita ? (
                                  <button className="etl-btn" disabled title="Non puoi bloccare il tuo account">
                                    Blocco non disponibile
                                  </button>
                                ) : u.bloccato ? (
                                  <button
                                    className="etl-btn"
                                    disabled={busy === u.identita}
                                    onClick={() => void bloccaUtente(u.identita, false)}
                                  >
                                    {busy === u.identita ? '…' : 'Sblocca utente'}
                                  </button>
                                ) : (
                                  <button
                                    className="etl-btn warn"
                                    disabled={busy === u.identita}
                                    onClick={() => void bloccaUtente(u.identita, true)}
                                  >
                                    {busy === u.identita ? '…' : 'Blocca utente'}
                                  </button>
                                )}
                                {me === u.identita ? (
                                  <button className="etl-btn" disabled title="Non puoi eliminare il tuo account">
                                    Eliminazione non disponibile
                                  </button>
                                ) : confermaElimina === u.identita ? (
                                  <>
                                    <button
                                      className="etl-btn danger"
                                      disabled={busy === u.identita}
                                      onClick={() => void elimina(u.identita)}
                                    >
                                      {busy === u.identita ? '…' : 'Conferma eliminazione'}
                                    </button>
                                    <button className="etl-btn" onClick={() => setConfermaElimina(null)}>
                                      Annulla
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    className="etl-btn danger"
                                    disabled={busy === u.identita}
                                    onClick={() => setConfermaElimina(u.identita)}
                                  >
                                    Elimina utente
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                          {passwordAperto === u.identita && (
                            <tr className="admin-clienti-rinnovo">
                              <td colSpan={6}>
                                <AdminPasswordRow
                                  identita={u.identita}
                                  busy={busy === u.identita}
                                  onGenera={() => void salva(u.identita, null)}
                                  onSalva={(pwd) => void salva(u.identita, pwd)}
                                />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {pagineUtenti > 1 && (
              <div className="admin-clienti-pager">
                <button
                  className="etl-btn"
                  disabled={paginaUtentiAttuale === 1}
                  onClick={() => setUtentePagina(paginaUtentiAttuale - 1)}
                >
                  ← Precedente
                </button>
                <span>Pagina {paginaUtentiAttuale} di {pagineUtenti}</span>
                <button
                  className="etl-btn"
                  disabled={paginaUtentiAttuale === pagineUtenti}
                  onClick={() => setUtentePagina(paginaUtentiAttuale + 1)}
                >
                  Successiva →
                </button>
              </div>
            )}
            </section>
          </>
        ) : (
          <>
            <section className="admin-card">
              <div className="admin-card-head">
                <h3>Fonti configurate</h3>
                <span>Stato delle fonti dati e dei fornitori del cliente</span>
              </div>
              <div className="admin-form-grid">
                <label className="profilo-field">
                  <span className="profilo-label">Cliente</span>
                  <select
                    className="profilo-input"
                    value={fontiClienteId}
                    onChange={(e) => {
                      setFontiClienteId(e.target.value)
                      setFontiConfig(null)
                      setErrore(null)
                      setMsg(null)
                      caricaFontiConfig(e.target.value)
                    }}
                  >
                    <option value="">— scegli cliente —</option>
                    {clienti.map((c) => (
                      <option key={c.cliente_id} value={c.cliente_id}>
                        {c.nome || c.cliente_id}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {fontiCaricamento ? (
                <p className="etl-msg">Caricamento configurazione…</p>
              ) : fontiConfig === null ? (
                <p className="etl-hint">
                  Scegli un cliente per vedere le fonti configurate e i loro fornitori.
                </p>
              ) : (fontiConfig.fonti ?? []).length === 0 ? (
                <div className="admin-empty">Nessuna fonte configurata per questo cliente.</div>
              ) : (
                <div className="table-wrapper">
                  <table className="rev-table">
                    <thead>
                      <tr>
                        <th>Fonte</th>
                        <th>Stato</th>
                        <th>Fornitore</th>
                        <th>Keywords</th>
                        <th>Cartella Drive</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(fontiConfig.fonti ?? []).map((f) => {
                        const fornitori = Object.entries(f.fornitori ?? {})
                        return (
                          <tr key={f.fonte}>
                            <td>{FONTE_LABELS[f.fonte] ?? f.fonte}</td>
                            <td>
                              <span className={`admin-pill ${f.attivo ? 'ok' : 'bad'}`}>
                                {f.attivo ? 'Attiva' : 'Disattivata'}
                              </span>
                            </td>
                            <td>
                              {fornitori.length === 0
                                ? '—'
                                : fornitori.map(([slug, v]) => v.nome ?? slug).join('; ')}
                            </td>
                            <td>
                              {fornitori.flatMap(([, v]) => v.keywords ?? []).join(', ') || '—'}
                            </td>
                            <td>
                              {fornitori
                                .flatMap(([, v]) => (v.sources ?? []).map((s) => s.path ?? ''))
                                .filter(Boolean)
                                .join(', ') || '—'}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="admin-card create-card">
              <div className="admin-card-head">
                <h3>Configura fonte</h3>
                <span>Descrivi il fornitore a mano, o genera una bozza da un PDF di esempio</span>
              </div>
              <div className="admin-form-grid">
                <label className="profilo-field">
                  <span className="profilo-label">Fonte</span>
                  <select
                    className="profilo-input"
                    value={fonteForm}
                    onChange={(e) => setFonteForm(e.target.value)}
                  >
                    <option value="">— scegli fonte —</option>
                    {(fontiConfig?.supportate ?? [...FONTI_TUTTE]).map((f) => (
                      <option key={f} value={f}>
                        {FONTE_LABELS[f] ?? f}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Nome fornitore</span>
                  <input
                    className="profilo-input"
                    value={fornitoreNome}
                    onChange={(e) => setFornitoreNome(e.target.value)}
                    placeholder="Es. Enel Energia S.p.A"
                  />
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Keywords</span>
                  <input
                    className="profilo-input"
                    value={fornitoreKeywords}
                    onChange={(e) => setFornitoreKeywords(e.target.value)}
                    placeholder="enel, fornitura luce"
                  />
                  <span className="etl-hint">
                    stringhe distintive presenti nel testo della bolletta, minuscole, separate da virgola
                  </span>
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Cartella Google Drive</span>
                  <input
                    className="profilo-input"
                    value={fornitoreDrive}
                    onChange={(e) => setFornitoreDrive(e.target.value)}
                    placeholder="id o URL della cartella"
                  />
                  <span className="etl-hint">id o URL della cartella, opzionale</span>
                </label>
                <label className="profilo-field">
                  <span className="profilo-label">Istruzioni di estrazione</span>
                  <textarea
                    className="profilo-input"
                    rows={6}
                    value={fornitoreIstruzioni}
                    onChange={(e) => setFornitoreIstruzioni(e.target.value)}
                    placeholder="come estrarre i dati: punto decimale, date GG/MM/AAAA, no dati personali"
                  />
                </label>
                <div className="profilo-field">
                  <span className="profilo-label">Stato</span>
                  <label className={`chip${fonteAttiva ? ' chip-active' : ''}`}>
                    <input
                      type="checkbox"
                      checked={fonteAttiva}
                      onChange={(e) => setFonteAttiva(e.target.checked)}
                    />{' '}
                    Fonte attiva
                  </label>
                </div>
              </div>
              <input
                ref={pdfBozzaRef}
                type="file"
                accept="application/pdf"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (file) void bozzaDaPdf(file)
                }}
              />
              <div className="admin-action-row">
                <p>
                  La bozza da PDF non salva nulla: precompila il form perché tu la controlli e la salvi.
                  Keywords e istruzioni guidano il riconoscimento del fornitore e l'estrazione dei dati.
                </p>
                <div className="admin-clienti-actions">
                  <button
                    className="etl-btn"
                    disabled={busy === 'fonti-bozza'}
                    onClick={() => pdfBozzaRef.current?.click()}
                  >
                    {busy === 'fonti-bozza' ? '⏳ Analisi PDF…' : '📄 Bozza da PDF di esempio'}
                  </button>
                  <button
                    className="profilo-save"
                    disabled={
                      !fontiClienteId ||
                      !fonteForm ||
                      busy === `fonti-salva:${fontiClienteId}:${fonteForm}`
                    }
                    onClick={() => void salvaFonte()}
                  >
                    {busy === `fonti-salva:${fontiClienteId}:${fonteForm}`
                      ? 'Salvataggio…'
                      : 'Salva configurazione fonte'}
                  </button>
                </div>
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  )
}
