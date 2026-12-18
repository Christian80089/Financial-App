"""Profilo personale self-service dell'utente autenticato.

Estratto da main.py (split del monolite per dominio):

- GET /api/profilo — dati del proprio account: identità, cliente, abbonamento
  e stato dell'accesso esterno. Non richiede abbonamento attivo.
- POST /api/profilo/password — cambia la PROPRIA password di accesso esterno
  (rate limit 5/h; se una password esiste già quella attuale è obbligatoria;
  al cambio: cache identità forzata, sessioni/impersonazioni invalidate e la
  sessione corrente riemessa col nuovo fingerprint).
- POST /api/profilo/contatti — aggiorna i dati personali del PROPRIO cliente
  (nome, cognome, email, telefono, indirizzo; campo vuoto = NULL). Audit su
  ogni mutazione.

Le dipendenze condivise arrivano via bind() da main.py (pattern confronto).
"""
import logging
import time
from typing import Any, Callable

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

try:
    from ..datasource import run_query  # pacchetto backend.*
    from ..services.common import _internal_error
except ImportError:
    from datasource import run_query  # import come modulo top-level
    from services.common import _internal_error

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/profilo", tags=["profilo"])

# --- Dipendenze condivise, iniettate da main.py via bind() ---
_request_user: Callable | None = None        # (request) -> utente
_esc_sql: Callable | None = None             # (s) -> escape literal SQL
_audit: Callable | None = None               # (utente, azione, cliente, dettaglio, ip)
_client_ip: Callable | None = None           # (request) -> ip per l'audit
_rate_limit: Callable | None = None          # (chiave, n, finestra_sec) -> attesa_sec | 0
_verify_password: Callable | None = None     # (password, stored) -> bool (PBKDF2)
_hash_password: Callable | None = None       # (password) -> hash PBKDF2
_session_token: Callable | None = None       # (utente, fingerprint) -> token firmato
_hash_fingerprint: Callable | None = None    # (hash) -> fingerprint della sessione
_is_secure_request: Callable | None = None    # (request) -> cookie secure?
_user_cache: dict | None = None               # cache identità di main (ts forzato a 0)
_config_schema: str | None = None             # schema delle tabelle config (clienti...)
_app_user_auth: bool | None = None           # True se l'app ha auth propria attiva
_session_cookie: str | None = None            # nome del cookie di sessione
_session_ttl: int | None = None               # TTL del cookie di sessione (sec)


def bind(
    request_user: Callable,
    esc_sql: Callable,
    audit: Callable,
    client_ip: Callable,
    rate_limit: Callable,
    verify_password: Callable,
    hash_password: Callable,
    session_token: Callable,
    hash_fingerprint: Callable,
    is_secure_request: Callable,
    user_cache: dict,
    config_schema: str,
    app_user_auth: bool,
    session_cookie: str,
    session_ttl: int,
) -> None:
    """Inietta le dipendenze di main.py (pattern confronto/obiettivi)."""
    global _request_user, _esc_sql, _audit, _client_ip, _rate_limit
    global _verify_password, _hash_password, _session_token, _hash_fingerprint
    global _is_secure_request, _user_cache, _config_schema, _app_user_auth
    global _session_cookie, _session_ttl
    _request_user = request_user
    _esc_sql = esc_sql
    _audit = audit
    _client_ip = client_ip
    _rate_limit = rate_limit
    _verify_password = verify_password
    _hash_password = hash_password
    _session_token = session_token
    _hash_fingerprint = hash_fingerprint
    _is_secure_request = is_secure_request
    _user_cache = user_cache
    _config_schema = config_schema
    _app_user_auth = app_user_auth
    _session_cookie = session_cookie
    _session_ttl = session_ttl


@router.get("")
def profilo(request: Request):
    """Dati del proprio account: identità, cliente, abbonamento e stato
    dell'accesso esterno. Non richiede abbonamento attivo (visualizzazione)."""
    user = _request_user(request)
    if not user or user == "anonimo":
        raise HTTPException(status_code=403, detail="utenza non associata a un cliente")
    try:
        righe = run_query(
            f"SELECT cu.identita, cu.cliente_id, c.nome AS cliente_nome, "
            f"c.stato AS cliente_stato, "
            f"c.nome_persona, c.cognome, c.email_personale, "
            f"c.telefono, c.indirizzo, "
            f"(cu.password_hash IS NOT NULL) AS accesso_esterno, "
            f"a.piano_id, CAST(a.valido_dal AS STRING) AS valido_dal, "
            f"CAST(a.valido_al AS STRING) AS valido_al, a.stato AS stato_abb "
            f"FROM {_config_schema}.clienti_utenti cu "
            f"LEFT JOIN {_config_schema}.clienti c ON c.cliente_id = cu.cliente_id "
            f"LEFT JOIN {_config_schema}.abbonamenti a "
            f"  ON a.cliente_id = cu.cliente_id AND a.stato = 'attivo' "
            f"  AND current_date() BETWEEN a.valido_dal AND a.valido_al "
            f"WHERE LOWER(cu.identita) = '{_esc_sql(user)}'"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura profilo", exc)
    if not righe:
        raise HTTPException(status_code=404, detail="utenza non trovata")
    r = righe[0]
    return {
        "utente": user,
        "cliente_id": r.get("cliente_id"),
        "cliente_nome": r.get("cliente_nome"),
        "cliente_stato": r.get("cliente_stato"),
        "nome_persona": r.get("nome_persona"),
        "cognome": r.get("cognome"),
        "email_personale": r.get("email_personale"),
        "telefono": r.get("telefono"),
        "indirizzo": r.get("indirizzo"),
        "accesso_esterno": bool(r.get("accesso_esterno")),
        "piano_id": r.get("piano_id"),
        "valido_dal": r.get("valido_dal"),
        "valido_al": r.get("valido_al"),
        "stato_abb": r.get("stato_abb"),
        "user_auth": _app_user_auth,
    }


@router.post("/password")
def profilo_password(request: Request, payload: dict[str, Any]):
    """Cambia la PROPRIA password di accesso esterno. Se una password esiste
    già, quella attuale è obbligatoria (verifica PBKDF2); se non esiste è il
    primo imposito (es. da piattaforma, per abilitare l'accesso esterno).
    Al cambio: cache identità forzata, sessioni/impersonazioni dell'utente
    invalidate; la sessione corrente viene riemessa col nuovo fingerprint."""
    user = _request_user(request)
    if not user or user == "anonimo":
        raise HTTPException(status_code=403, detail="utenza non associata a un cliente")
    # Rate limit: 5 cambi password all'ora per utente (brute force della
    # password attuale tramite questo endpoint).
    attesa = _rate_limit(f"pwd:{user}", 5, 3600)
    if attesa:
        raise HTTPException(
            status_code=429,
            detail=f"troppi tentativi: riprovare tra {attesa} secondi",
        )
    attuale = str(payload.get("password_attuale") or "")
    nuova = str(payload.get("password_nuova") or "")
    if len(nuova) < 8:
        raise HTTPException(
            status_code=400, detail="nuova password troppo corta: minimo 8 caratteri"
        )
    if len(nuova) > 128:
        raise HTTPException(status_code=400, detail="nuova password troppo lunga")
    try:
        righe = run_query(
            f"SELECT identita, password_hash, bloccato_at "
            f"FROM {_config_schema}.clienti_utenti "
            f"WHERE LOWER(identita) = '{_esc_sql(user)}'"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura profilo", exc)
    if not righe:
        raise HTTPException(status_code=404, detail="utenza non trovata")
    if righe[0].get("bloccato_at"):
        raise HTTPException(
            status_code=403, detail="account sospeso dall'amministrazione"
        )
    stored = righe[0].get("password_hash")
    if stored and not _verify_password(attuale, stored):
        time.sleep(0.3)  # freno ai tentativi (oltre al costo PBKDF2)
        logger.warning("Cambio password profilo fallito (attuale errata): '%s'", user)
        raise HTTPException(status_code=401, detail="password attuale non corretta")
    h = _hash_password(nuova)
    try:
        run_query(
            f"UPDATE {_config_schema}.clienti_utenti "
            f"SET password_hash = '{_esc_sql(h)}' "
            f"WHERE LOWER(identita) = '{_esc_sql(user)}'"
        )
    except Exception as exc:
        raise _internal_error("Errore aggiornamento password", exc)
    # cache identità forzata al refill; le sessioni/impersonazioni legate al
    # vecchio hash muoiono da sole (fingerprint cambiato)
    _user_cache["ts"] = 0.0
    logger.info("Password profilo aggiornata: utente '%s'", user)
    _audit(user, "password_cambiata", ip=_client_ip(request))
    resp = JSONResponse({"ok": True, "utente": user})
    # in modalità login: riemette la sessione corrente col nuovo fingerprint,
    # così l'utente resta connesso (le ALTRRE sessioni cadono)
    if _app_user_auth:
        resp.set_cookie(
            _session_cookie,
            _session_token(user, _hash_fingerprint(h)),
            max_age=_session_ttl,
            httponly=True,
            samesite="lax",
            secure=_is_secure_request(request),
            path="/",
        )
    return resp


@router.post("/contatti")
def profilo_contatti(request: Request, payload: dict[str, Any]):
    """Aggiorna i dati personali del PROPRIO cliente: nome, cognome, email
    personale, telefono, indirizzo di residenza. Campo vuoto = cancella il
    valore (NULL). Ogni modifica è tracciata su clienti (aggiornato_at/da)."""
    user = _request_user(request)
    if not user or user == "anonimo":
        raise HTTPException(status_code=403, detail="utenza non associata a un cliente")
    campi = ("nome_persona", "cognome", "email_personale", "telefono", "indirizzo")
    valori: dict[str, str] = {}
    for campo in campi:
        v = str(payload.get(campo) or "").strip()
        if len(v) > 160:
            raise HTTPException(
                status_code=400, detail=f"{campo}: valore troppo lungo (max 160)"
            )
        valori[campo] = v
    try:
        righe = run_query(
            f"SELECT cliente_id, bloccato_at FROM {_config_schema}.clienti_utenti "
            f"WHERE LOWER(identita) = '{_esc_sql(user)}'"
        )
    except Exception as exc:
        raise _internal_error("Errore lettura profilo", exc)
    if not righe:
        raise HTTPException(status_code=404, detail="utenza non trovata")
    if righe[0].get("bloccato_at"):
        raise HTTPException(
            status_code=403, detail="account sospeso dall'amministrazione"
        )
    cliente_id = righe[0]["cliente_id"]
    sets = ", ".join(
        f"{c} = NULLIF('{_esc_sql(v)}', '')" for c, v in valori.items()
    )
    try:
        run_query(
            f"UPDATE {_config_schema}.clienti "
            f"SET {sets}, aggiornato_at = current_timestamp(), "
            f"aggiornato_da = '{_esc_sql(user)}' "
            f"WHERE cliente_id = '{_esc_sql(cliente_id)}'"
        )
    except Exception as exc:
        raise _internal_error("Errore aggiornamento contatti", exc)
    _audit(user, "contatti_aggiornati", cliente_id, ip=_client_ip(request))
    return {"ok": True, "cliente_id": cliente_id, **valori}
