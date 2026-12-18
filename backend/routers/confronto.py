"""Router confronto multi-periodo: totali entrate/uscite/risparmio e breakdown per fonte (o categoria) su periodi custom, aggregati direttamente sul warehouse.

Estratto come primo router della feature "confronto multi-periodo": dove prima il frontend scaricava l'intera overview (~1.3 MB) e aggregava in memoria, qui l'aggregazione avviene in SQL (un solo statement per tutti i periodi richiesti) e la risposta è già ridotta ai totali.

Semantica allineata ai KPI del frontend (App.tsx): solo righe con livello = 'documento' (niente doppioni con i movimenti bancari), tipo 'entrata'/'uscita', importo_eur, finestra di data su data_movimento.

Le dipendenze condivise (ctx cliente, filtri revisioni/storico, cache 60s, quota refresh) vivono ancora in main.py: main.py le inietta via bind() prima di include_router — il router NON importa main (niente ciclo). Quando lo split le sposterà in services/, il bind sparirà.
"""
import logging
import re
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable

from fastapi import APIRouter, HTTPException, Request

try:
    from ..datasource import run_query  # pacchetto backend.* (uvicorn backend.main:app)
    from ..services.common import _internal_error
except ImportError:
    from datasource import run_query  # import come modulo top-level
    from services.common import _internal_error

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/confronto", tags=["confronto"])

# --- Dipendenze condivise, iniettate da main.py via bind() ---
_ctx_cliente: Callable | None = None          # (request[, refresh]) -> ctx (fail-closed)
_confermato_sql: Callable | None = None       # (ctx, condizione) -> gate revisioni
_storico_filtro: Callable | None = None        # (ctx, colonna) -> finestra storico del piano
_api_cache_get: Callable | None = None        # (chiave) -> payload | None (TTL 60s)
_api_cache_put: Callable | None = None        # (chiave, payload) -> None
_bollette_cache: dict | None = None           # dict condivisa con main (invalidazione)
_request_user: Callable | None = None         # (request) -> utente per la quota refresh
_refresh_retry_after: Callable | None = None   # (utente) -> secondi di attesa residui
_register_refresh: Callable | None = None     # (utente) -> quota aggiornata
_MANUAL_REFRESH_LIMIT: int | None = None      # limite refresh manuali (5 / 30 min)


def bind(
    ctx_cliente: Callable,
    confermato_sql: Callable,
    storico_filtro: Callable,
    api_cache_get: Callable,
    api_cache_put: Callable,
    bollette_cache: dict,
    request_user: Callable,
    refresh_retry_after: Callable,
    register_refresh: Callable,
    manual_refresh_limit: int,
) -> None:
    """Inietta le dipendenze condivise; chiamato da main.py PRIMA di
    app.include_router(router). Idempotente (ri-bind allowed)."""
    global _ctx_cliente, _confermato_sql, _storico_filtro, _api_cache_get, _api_cache_put
    global _bollette_cache, _request_user, _refresh_retry_after, _register_refresh, _MANUAL_REFRESH_LIMIT
    _ctx_cliente = ctx_cliente
    _confermato_sql = confermato_sql
    _storico_filtro = storico_filtro
    _api_cache_get = api_cache_get
    _api_cache_put = api_cache_put
    _bollette_cache = bollette_cache
    _request_user = request_user
    _refresh_retry_after = refresh_retry_after
    _register_refresh = register_refresh
    _MANUAL_REFRESH_LIMIT = manual_refresh_limit


def invalidate(cliente_id: str) -> None:
    """Invalida le cache confronto del cliente (tutti i periodi). Chiamato
    da main.py sulle mutazioni che toccano l'overview (revisioni confermate/
    rigettate, ETL con nuovi dati): le chiavi cache sono a prefisso
    '{cliente_id}:confronto:...', come i budget."""
    if _bollette_cache is None:
        return
    pref = f"{cliente_id}:confronto"
    for k in [k for k in _bollette_cache if k.startswith(pref)]:
        _bollette_cache.pop(k, None)


# --- Parsing dei periodi: "2025-09..2025-11,2026-09" (mesi interi) ---
_PERIODO_RE = re.compile(r"(\d{4})-(\d{2})(?:\.\.(\d{4})-(\d{2}))?$")
_MESI_BREVI = ("gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic")
_MAX_PERIODI = 4
_MAX_MESI_RANGE = 36


def _parse_periodi(raw: str) -> list[dict[str, Any]]:
    """'2025-09..2025-11,2026-09' -> [{da, a, a_esclusa, label}, ...].

    Ogni periodo è un mese singolo (YYYY-MM) o un range di mesi interi
    (YYYY-MM..YYYY-MM, in ordine crescente, max 36 mesi); da 1 a 4 periodi
    separati da virgola. `a_esclusa` è il primo giorno del mese SUCCESSIVO:
    il filtro SQL è half-open [da, a_esclusa) così il confine di mese è
    esatto anche con data_movimento a orario.
    """
    if not raw or not raw.strip():
        raise HTTPException(
            status_code=400,
            detail="parametro 'periodi' mancante: formato YYYY-MM o YYYY-MM..YYYY-MM, più periodi separati da virgola",
        )
    parti = [p.strip() for p in raw.split(",") if p.strip()]
    if not 1 <= len(parti) <= _MAX_PERIODI:
        raise HTTPException(status_code=400, detail=f"da 1 a {_MAX_PERIODI} periodi separati da virgola")
    out: list[dict[str, Any]] = []
    for parte in parti:
        m = _PERIODO_RE.fullmatch(parte)
        if not m:
            raise HTTPException(status_code=400, detail=f"periodo non valido: {parte!r} (formato YYYY-MM o YYYY-MM..YYYY-MM)")
        y1, mo1 = int(m.group(1)), int(m.group(2))
        y2, mo2 = (int(m.group(3)), int(m.group(4))) if m.group(3) else (y1, mo1)
        if not (2000 <= y1 <= 2100 and 2000 <= y2 <= 2100):
            raise HTTPException(status_code=400, detail=f"periodo non valido: {parte!r} (anni 2000-2100)")
        if not (1 <= mo1 <= 12 and 1 <= mo2 <= 12):
            raise HTTPException(status_code=400, detail=f"periodo non valido: {parte!r} (mesi 01-12)")
        if (y2, mo2) < (y1, mo1):
            raise HTTPException(status_code=400, detail=f"periodo non valido: {parte!r} (range decrescente)")
        if (y2 - y1) * 12 + (mo2 - mo1) >= _MAX_MESI_RANGE:
            raise HTTPException(status_code=400, detail=f"periodo non valido: {parte!r} (massimo {_MAX_MESI_RANGE} mesi per periodo)")
        ye, moe = (y2 + 1, 1) if mo2 == 12 else (y2, mo2 + 1)
        label = (
            f"{_MESI_BREVI[mo1 - 1]} {y1}" if (y1, mo1) == (y2, mo2)
            else f"{_MESI_BREVI[mo1 - 1]} {y1} – {_MESI_BREVI[mo2 - 1]} {y2}"
        )
        out.append({
            "da": f"{y1:04d}-{mo1:02d}-01",
            "a": str(date(ye, moe, 1) - timedelta(days=1)),
            "a_esclusa": f"{ye:04d}-{moe:02d}-01",
            "label": label,
        })
    return out


def _confronto_sql(ctx: dict[str, Any], periodi: list[dict[str, Any]], chiave: str) -> str:
    """Un solo statement per tutti i periodi: entrate/uscite/conteggi per
    periodo con aggregazione condizionale, raggruppati per `chiave` (fonte o
    categoria). Il filtro di periodo è half-open [da, a_esclusa) sul confine
    del mese; livello documento + gate revisioni + finestra storico, come
    l'endpoint /api/overview."""
    colonne: list[str] = []
    for i, p in enumerate(periodi):
        in_periodo = (
            f"d.data_movimento >= DATE '{p['da']}' AND d.data_movimento < DATE '{p['a_esclusa']}'"
        )
        colonne.append(
            f"SUM(CASE WHEN d.tipo = 'entrata' AND {in_periodo} THEN d.importo_eur ELSE 0 END) AS p{i}_entrate"
        )
        colonne.append(
            f"SUM(CASE WHEN d.tipo = 'uscita' AND {in_periodo} THEN d.importo_eur ELSE 0 END) AS p{i}_uscite"
        )
        colonne.append(f"COUNT(CASE WHEN {in_periodo} THEN 1 END) AS p{i}_n")
    interno = f"""
      SELECT v.{chiave} AS chiave, v.tipo, v.importo_eur, v.data_movimento
      FROM {ctx['catalog']}.cur.vw_overview_entrate_uscite v
      WHERE v.livello = 'documento'
        AND {_confermato_sql(ctx, 'rv.file_path = v.file_path')}
        {_storico_filtro(ctx, 'v.data_movimento')}
    """
    da_min = min(p["da"] for p in periodi)
    a_max = max(p["a_esclusa"] for p in periodi)
    return f"""
      SELECT d.chiave AS {chiave}, {', '.join(colonne)}
      FROM ({interno}) d
      WHERE d.data_movimento >= DATE '{da_min}' AND d.data_movimento < DATE '{a_max}'
      GROUP BY d.chiave
      ORDER BY d.chiave
    """


@router.get("")
def get_confronto(request: Request, periodi: str = "", raggruppa: str = "fonte", refresh: bool = False):
    """Confronta periodi custom: totali entrate/uscite/risparmio e breakdown per fonte (o categoria).

    `?periodi=2025-09..2025-11,2026-09`: mesi singoli o range di mesi interi,
    da 1 a 4 periodi separati da virgola (max 36 mesi per range). Un periodo
    senza dati risponde con n = 0 e totali 0: il rendering 'n.d.' è del frontend.
    `?raggruppa=categoria` al posto di fonte per il breakdown; `?refresh=true`
    bypassa la cache di 60 secondi con la stessa quota dei refresh manuali
    (5 ogni 30 minuti per utente, condivisa con gli altri endpoint).

    L'aggregazione avviene sul warehouse in un solo statement: la risposta
    contiene solo i totali, non le righe — dove il frontend oggi scarica
    l'intera overview (~1.3 MB) e filtra in memoria.
    """
    if _ctx_cliente is None:
        raise RuntimeError("router confronto non inizializzato: bind() non chiamato da main.py")
    if raggruppa not in ("fonte", "categoria"):
        raise HTTPException(status_code=400, detail="raggruppa deve essere 'fonte' o 'categoria'")
    per = _parse_periodi(periodi)
    user = _request_user(request)
    if refresh:
        attesa = _refresh_retry_after(user)
        if attesa > 0:
            raise HTTPException(
                status_code=429,
                detail={
                    "errore": "limite refresh manuali raggiunto",
                    "attesa_sec": attesa,
                    "limite": _MANUAL_REFRESH_LIMIT,
                    "finestra_min": 30,
                },
            )
    ctx = _ctx_cliente(request)
    cache_key = (
        f"{ctx['cliente_id']}:confronto:{raggruppa}:"
        + "|".join(f"{p['da']}..{p['a_esclusa']}" for p in per)
    )
    if not refresh:
        cached = _api_cache_get(cache_key)
        if cached is not None:
            return cached
    try:
        righe = run_query(_confronto_sql(ctx, per, raggruppa))
    except Exception as exc:
        raise _internal_error("Errore calcolo confronto multi-periodo", exc)
    periodi_payload = []
    for i, p in enumerate(per):
        voci = [
            {
                raggruppa: r.get(raggruppa) or r.get("chiave"),
                "entrate": round(float(r.get(f"p{i}_entrate") or 0), 2),
                "uscite": round(float(r.get(f"p{i}_uscite") or 0), 2),
                "n": int(r.get(f"p{i}_n") or 0),
            }
            for r in righe
            if int(r.get(f"p{i}_n") or 0) > 0
        ]
        entrate = round(sum(v["entrate"] for v in voci), 2)
        uscite = round(sum(v["uscite"] for v in voci), 2)
        periodi_payload.append({
            "id": i,
            "label": p["label"],
            "da": p["da"],
            "a": p["a"],
            "entrate": entrate,
            "uscite": uscite,
            "risparmio": round(entrate - uscite, 2),
            "n": sum(v["n"] for v in voci),
            "voci": voci,
        })
    payload = {
        "periodi": periodi_payload,
        "raggruppa": raggruppa,
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    _api_cache_put(cache_key, payload)
    if refresh:
        # Quota aggiornata solo nella risposta, non nella copia cachata.
        payload = dict(payload, refresh_quota=_register_refresh(user))
    return payload