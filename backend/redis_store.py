"""Store distribuito opzionale (Redis) per financial-app.
#
# Attivato dalla variabile d'ambiente REDIS_URL (es. il Key Value interno di
# Render). Senza REDIS_URL — o con Redis irraggiungibile — ogni funzione è un
# no-op/None e main.py prosegue con le strutture in memoria della singola
# istanza: l'app funziona identica su Databricks Apps, in locale e nei
# container senza Redis (deploy pre-Redis).
#
# Con Redis attivo si ottiene:
#   - rate limiting distribuito e persistente (login, password, ETL):
#     il limite vale su TUTTE le repliche e sopravvive ai riavvii;
#   - sessioni registrate server-side (chiave con TTL): il logout revoca
#     davvero la sessione, non solo il cookie nel browser;
#   - stato dei run ETL (ownership ctx, snapshot raw, new_data) condiviso
#     tra repliche e sopravvissuto ai riavvii del processo.
#
# La connessione è lazy con backoff: un Redis down NON rallenta le richieste
# (timeout 1s, un solo tentativo ogni 60s) e degrada silenziosamente.
# La libreria `redis` (requirements.txt) è importata qui dentro: senza di
# essa il modulo resta utilizzabile in fallback.
"""
import json
import logging
import os
import time

logger = logging.getLogger(__name__)

# Stato del client: singleton per processo + timestamp dell'ultimo fallito
# (nessun retry per 60s: un Redis down non deve sommare timeout a ogni
# richiesta).
_STATE: dict[str, object] = {"client": None, "failed_at": 0.0}
_RETRY_BACKOFF = 60.0
# I run ETL durano minuti e lo stato serve solo a polling/ownership: 24h
# di TTL sono più che sufficienti (scadono da soli, niente pulizia manuale).
_TTL_ETL = 24 * 3600


def get_client():
    """Client Redis attivo o None (REDIS_URL assente / non raggiungibile)."""
    if _STATE["client"] is not None:
        return _STATE["client"]
    if time.time() - float(_STATE["failed_at"]) < _RETRY_BACKOFF:
        return None
    url = os.environ.get("REDIS_URL", "").strip()
    if not url:
        _STATE["failed_at"] = time.time()  # no-op fino al prossimo giro
        return None
    try:
        import redis  # lazy: senza la libreria si resta in fallback

        client = redis.Redis.from_url(
            url, socket_timeout=1.0, socket_connect_timeout=1.0
        )
        client.ping()
        _STATE["client"] = client
        logger.info("Redis connesso: rate limit, sessioni e run ETL distribuiti")
        return client
    except Exception:
        _STATE["failed_at"] = time.time()
        logger.warning(
            "Redis non raggiungibile da REDIS_URL: fallback in-memory", exc_info=True
        )
        return None


def enabled() -> bool:
    """True se Redis è attivo (per abilitare funzionalità solo-da-Redis)."""
    return get_client() is not None


# --- Rate limiting (finestra mobile, come la versione in memoria) ---
def rate_limit(key: str, limit: int, window: float) -> int | None:
    """Registra un tentativo e restituisce l'attesa in secondi (0 = ammesso).

    None = Redis non attivo: il chiamante usa il limiter in memoria.
    """
    r = get_client()
    if r is None:
        return None
    try:
        now = time.time()
        k = f"rl:{key}"
        pipe = r.pipeline()
        pipe.zremrangebyscore(k, 0, now - window)
        pipe.zadd(k, {str(now): now})
        pipe.expire(k, int(window) + 1)
        pipe.zcard(k)
        count = int(pipe.execute()[-1])
        if count <= limit:
            return 0
        oldest = r.zrange(k, 0, 0, withscores=True)
        if oldest:
            return max(1, int(window - (now - oldest[0][1])))
        return max(1, int(window))
    except Exception:
        logger.warning("rate_limit su Redis fallito: fallback in-memory", exc_info=True)
        return None


# --- Sessioni server-side (revocabili al logout) ---
def _sess_key(user: str, jti: str) -> str:
    return f"sess:{user}:{jti}"


def session_register(user: str, jti: str, ttl: float) -> None:
    """Registra una sessione appena emessa (chiave con TTL = vita sessione)."""
    r = get_client()
    if r is None or not jti:
        return
    try:
        r.setex(_sess_key(user, jti), max(1, int(ttl)), "1")
    except Exception:
        logger.warning("session_register su Redis fallito", exc_info=True)


def session_active(user: str, jti: str) -> bool:
    """True se la sessione è registrata e viva. Senza Redis True (la firma
    HMAC basta: comportamento pre-Redis). Fail-open anche su errore Redis:
    un down momentaneo non deve sloggare gli utenti."""
    r = get_client()
    if r is None:
        return True
    try:
        return bool(r.exists(_sess_key(user, jti)))
    except Exception:
        logger.warning("session_active su Redis fallito (fail-open)", exc_info=True)
        return True


def session_revoke(user: str, jti: str) -> None:
    """Revoca una sessione (logout)."""
    r = get_client()
    if r is None or not jti:
        return
    try:
        r.delete(_sess_key(user, jti))
    except Exception:
        logger.warning("session_revoke su Redis fallito", exc_info=True)


# --- Stato dei run ETL (ownership ctx, snapshot raw, new_data) ---
def etl_save(run_id: int, ctx: dict, snap: dict) -> None:
    """Salva ctx del cliente e snapshot pre-run (TTL 24h)."""
    r = get_client()
    if r is None:
        return
    try:
        r.setex(f"etl:ctx:{run_id}", _TTL_ETL, json.dumps(ctx))
        r.setex(f"etl:snap:{run_id}", _TTL_ETL, json.dumps(snap))
        r.delete(f"etl:new:{run_id}")
    except Exception:
        logger.warning("etl_save su Redis fallito", exc_info=True)


def etl_ctx(run_id: int) -> dict | None:
    """Ctx del run (None: Redis assente o run sconosciuto)."""
    r = get_client()
    if r is None:
        return None
    try:
        raw = r.get(f"etl:ctx:{run_id}")
        return json.loads(raw) if raw else None
    except Exception:
        logger.warning("etl_ctx su Redis fallito", exc_info=True)
        return None


def etl_snap(run_id: int) -> dict | None:
    """Snapshot pre-run delle raw (None: Redis assente o run sconosciuto)."""
    r = get_client()
    if r is None:
        return None
    try:
        raw = r.get(f"etl:snap:{run_id}")
        return json.loads(raw) if raw else None
    except Exception:
        logger.warning("etl_snap su Redis fallito", exc_info=True)
        return None


def etl_newdata_get(run_id: int) -> list | None:
    """Fonti con nuovi dati del run (None: Redis assente o non ancora calcolato)."""
    r = get_client()
    if r is None:
        return None
    try:
        raw = r.get(f"etl:new:{run_id}")
        return json.loads(raw) if raw is not None else None
    except Exception:
        logger.warning("etl_newdata_get su Redis fallito", exc_info=True)
        return None


def etl_newdata_set(run_id: int, new_data: list) -> None:
    """Memoizza le fonti con nuovi dati del run (TTL 24h)."""
    r = get_client()
    if r is None:
        return
    try:
        r.setex(f"etl:new:{run_id}", _TTL_ETL, json.dumps(new_data))
    except Exception:
        logger.warning("etl_newdata_set su Redis fallito", exc_info=True)
