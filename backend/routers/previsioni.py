"""Previsioni di liquidità: proiezione a 30/60/90/180 giorni.

Due famiglie di voci:
- 'nota': scadenze FUTURE dei documenti confermati ancora da pagare —
  importo e data certi, stessa sorgente di /api/scadenze (le scadute restano
  fuori: qui si proietta la liquidità a venire);
- 'stimata': ricorrenze per fonte inferite dallo storico confermato della
  view overview (livello 'documento', stessa semantica dei KPI): cadenza =
  mesi coperti / mesi attivi (1..12), importo = mediana per documento; ogni
  occorrenza attesa nell'orizzonte diventa una voce con data stimata. Una
  ricorrenza in ritardo di al più 45 giorni si attende subito, oltre si
  salta al ciclo successivo.

Due statement aggregati lato warehouse (scadenze + ricorrenze), nessun
  cambio schema. Le dipendenze condivise arrivano via bind() da main.py
  (pattern confronto): il router non importa main, niente ciclo.
"""
import logging
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable

from fastapi import APIRouter, HTTPException, Request

try:
    from ..datasource import run_query  # pacchetto backend.*
    from ..services.common import _internal_error
except ImportError:
    from datasource import run_query  # import come modulo top-level
    from services.common import _internal_error

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/previsioni", tags=["previsioni"])

# --- Dipendenze condivise, iniettate da main.py via bind() ---
_ctx_cliente: Callable | None = None          # (request) -> ctx (fail-closed)
_confermato_sql: Callable | None = None       # (ctx, condizione) -> gate revisioni
_storico_filtro: Callable | None = None       # (ctx, colonna) -> finestra storico
_documenti_sql: Callable | None = None       # (ctx) -> UNION documenti cur
_pagamenti_table: str | None = None          # staging.pagamenti_documenti
_esc_sql: Callable | None = None              # (s) -> escape literal SQL
_api_cache_get: Callable | None = None        # (chiave) -> payload | None (TTL 60s)
_api_cache_put: Callable | None = None        # (chiave, payload) -> None
_bollette_cache: dict | None = None           # dict condivisa con main
_request_user: Callable | None = None         # (request) -> utente per la quota refresh
_refresh_retry_after: Callable | None = None   # (utente) -> secondi di attesa residui
_register_refresh: Callable | None = None     # (utente) -> quota aggiornata
_MANUAL_REFRESH_LIMIT: int | None = None      # limite refresh manuali (5 / 30 min)


def bind(
    ctx_cliente: Callable,
    confermato_sql: Callable,
    storico_filtro: Callable,
    documenti_sql: Callable,
    pagamenti_table: str,
    esc_sql: Callable,
    api_cache_get: Callable,
    api_cache_put: Callable,
    bollette_cache: dict,
    request_user: Callable,
    refresh_retry_after: Callable,
    register_refresh: Callable,
    manual_refresh_limit: int,
) -> None:
    """Inietta le dipendenze di main.py. Idempotente: le rotte restituiscono
    RuntimeError finché main.py non ha chiamato bind()."""
    global _ctx_cliente, _confermato_sql, _storico_filtro, _documenti_sql
    global _pagamenti_table, _esc_sql, _api_cache_get, _api_cache_put
    global _bollette_cache, _request_user, _refresh_retry_after
    global _register_refresh, _MANUAL_REFRESH_LIMIT
    _ctx_cliente = ctx_cliente
    _confermato_sql = confermato_sql
    _storico_filtro = storico_filtro
    _documenti_sql = documenti_sql
    _pagamenti_table = pagamenti_table
    _esc_sql = esc_sql
    _api_cache_get = api_cache_get
    _api_cache_put = api_cache_put
    _bollette_cache = bollette_cache
    _request_user = request_user
    _refresh_retry_after = refresh_retry_after
    _register_refresh = register_refresh
    _MANUAL_REFRESH_LIMIT = manual_refresh_limit


def invalidate(cliente_id: str) -> None:
    """Rimuove le cache previsioni del cliente (chiavi a prefisso)."""
    if _bollette_cache is None:
        return
    prefisso = f"{cliente_id}:previsioni"
    for k in [k for k in _bollette_cache if k.startswith(prefisso)]:
        _bollette_cache.pop(k, None)


# --- Orizzonti ammessi e helpers di data (mesi calendariali) ---
_ORIZZONTI = (30, 60, 90, 180)


def _to_date(v: Any) -> date:
    """Valore SQL (date, datetime o stringa ISO) -> date."""
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, date):
        return v
    return date.fromisoformat(str(v)[:10])


def _fine_mese(y: int, m: int) -> date:
    ny, nm = (y + 1, 1) if m == 12 else (y, m + 1)
    return date(ny, nm, 1) - timedelta(days=1)


def _add_mesi(d: date, n: int) -> date:
    """d + n mesi calendariali (giorno clampato a fine mese)."""
    tot = d.month - 1 + n
    y, m = d.year + tot // 12, tot % 12 + 1
    return date(y, m, min(d.day, _fine_mese(y, m).day))


def _mesi_tra(a: date, b: date) -> int:
    """Distanza in mesi tra due date (b - a; 0 se lo stesso mese)."""
    return (b.year - a.year) * 12 + (b.month - a.month)


# --- SQL builders ---

def _scadenze_future_sql(ctx: dict[str, Any], oggi: date, fine: date) -> str:
    """Scadenze future dei documenti confermati da pagare (pattern /api/scadenze)."""
    inner = _documenti_sql(ctx)
    if not inner:
        return ""
    return (
        "SELECT d.fonte, d.fornitore, CAST(d.scadenza AS STRING) AS scadenza, d.importo_eur\n"
        "FROM (\n  " + inner + "\n) d\n"
        f"LEFT JOIN {_pagamenti_table} pag ON pag.cliente_id = '{_esc_sql(ctx['cliente_id'])}' "
        "AND pag.bk = d.bk AND pag.fonte = d.fonte\n"
        f"WHERE {_confermato_sql(ctx, 'coalesce(rv.bk, rv.file_path) = coalesce(d.bk, d.file_path)')} "
        f"{_storico_filtro(ctx, 'd.data_documento')} "
        "AND d.scadenza IS NOT NULL "
        "AND coalesce(pag.stato, 'da_pagare') = 'da_pagare' "
        f"AND d.scadenza >= DATE '{oggi.isoformat()}' "
        f"AND d.scadenza < DATE '{fine.isoformat()}'\n"
        "ORDER BY d.scadenza"
    )


def _ricorrenze_sql(ctx: dict[str, Any], con_mediana: bool = True) -> str:
    """Storico confermato per fonte+tipo: mesi attivi, finestra coperta e
    importo per documento (mediana, con fallback AVG)."""
    stat = "percentile(d.importo_eur, 0.5)" if con_mediana else "AVG(d.importo_eur)"
    interno = (
        "SELECT v.fonte, v.tipo, v.data_movimento, v.importo_eur\n"
        f"FROM {ctx['catalog']}.cur.vw_overview_entrate_uscite v\n"
        "WHERE v.livello = 'documento'\n"
        f"  AND {_confermato_sql(ctx, 'rv.file_path = v.file_path')}\n"
        f"  {_storico_filtro(ctx, 'v.data_movimento')}"
    )
    return (
        "SELECT d.fonte, d.tipo,\n"
        "       COUNT(DISTINCT date_format(d.data_movimento, 'yyyy-MM')) AS mesi_attivi,\n"
        "       COUNT(*) AS n_documenti,\n"
        "       CAST(MIN(d.data_movimento) AS STRING) AS prima,\n"
        "       CAST(MAX(d.data_movimento) AS STRING) AS ultima,\n"
        f"       {stat} AS importo_per_doc\n"
        "FROM (\n  " + interno + "\n) d\n"
        "GROUP BY d.fonte, d.tipo\n"
        "ORDER BY d.fonte, d.tipo"
    )


def _voci_ricorrenza(r: dict[str, Any], oggi: date, fine: date) -> list[dict[str, Any]]:
    """Occorrenze stimate di una ricorrenza (fonte+tipo) nell'orizzonte."""
    mesi_attivi = int(r.get("mesi_attivi") or 0)
    if mesi_attivi < 2:
        return []  # troppo poco storico per inferire una cadenza
    try:
        prima = _to_date(r.get("prima"))
        ultima = _to_date(r.get("ultima"))
    except (TypeError, ValueError):
        return []
    coperti = _mesi_tra(prima, ultima) + 1
    if coperti < 1:
        return []
    # round half-up (round() di Python è banker's: 6.5 -> 6, sottostima
    # le cadenze annuali come 13 mesi / 2 occorrenze)
    cadenza = max(1, min(12, int(coperti / mesi_attivi + 0.5)))
    try:
        importo = round(float(r.get("importo_per_doc") or 0), 2)
    except (TypeError, ValueError):
        return []
    if importo <= 0:
        return []
    # Prossima occorrenza attesa: ultima + cadenza. In ritardo di al più 45
    # giorni la si attende subito; oltre, si salta al ciclo futuro.
    attesa = _add_mesi(ultima, cadenza)
    if attesa < oggi:
        while attesa < oggi and (oggi - attesa).days > 45:
            attesa = _add_mesi(attesa, cadenza)
        if attesa < oggi:
            attesa = oggi
    tipo = "entrata" if str(r.get("tipo") or "") == "entrata" else "uscita"
    out: list[dict[str, Any]] = []
    while attesa <= fine and len(out) < 12:
        out.append({
            "tipo": tipo,
            "come": "stimata",
            "fonte": r.get("fonte"),
            "fornitore": None,
            "importo": importo,
            "data": attesa.isoformat(),
        })
        attesa = _add_mesi(attesa, cadenza)
    return out


@router.get("")
def get_previsioni(request: Request, giorni: int = 90, refresh: bool = False):
    """Proiezione di liquidità a 30/60/90/180 giorni.

    `?giorni=90` (default): orizzonte della proiezione; `?refresh=true`
    bypassa la cache di 60 secondi con la quota dei refresh manuali
    (5 ogni 30 minuti per utente, condivisa con gli altri endpoint).

    Voci 'nota' (scadenze future certe, da pagare) + voci 'stimata'
    (ricorrenze inferite dallo storico: cadenza per fonte e importo mediano
    per documento). `proiezione` totalizza entrate/uscite/netto attesi;
    `per_fonte` aggrega i flussi per fonte. Le stime si basano solo sui
    documenti confermati dentro la finestra storica del piano.
    """
    if _ctx_cliente is None:
        raise RuntimeError("router previsioni non inizializzato: bind() non chiamato da main.py")
    if giorni not in _ORIZZONTI:
        raise HTTPException(
            status_code=400,
            detail="giorni deve essere uno tra: " + ", ".join(map(str, _ORIZZONTI)),
        )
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
    chiave = f"{ctx['cliente_id']}:previsioni:{giorni}"
    if not refresh:
        cached = _api_cache_get(chiave)
        if cached is not None:
            return cached
    oggi = date.today()
    fine = oggi + timedelta(days=giorni)
    voci: list[dict[str, Any]] = []
    try:
        sql_scad = _scadenze_future_sql(ctx, oggi, fine)
        if sql_scad:
            for r in run_query(sql_scad):
                voci.append({
                    "tipo": "uscita",
                    "come": "nota",
                    "fonte": r.get("fonte"),
                    "fornitore": r.get("fornitore"),
                    "importo": round(float(r.get("importo_eur") or 0), 2),
                    "data": str(r.get("scadenza") or "")[:10],
                })
        try:
            ricorrenze = run_query(_ricorrenze_sql(ctx))
        except Exception:
            # percentile non disponibile su questo warehouse: media aritmetica
            logger.warning("percentile non supportato: ricorrenze con AVG", exc_info=True)
            ricorrenze = run_query(_ricorrenze_sql(ctx, con_mediana=False))
        for r in ricorrenze:
            voci.extend(_voci_ricorrenza(r, oggi, fine))
    except Exception as exc:
        raise _internal_error("Errore calcolo previsioni di liquidità", exc)
    voci.sort(key=lambda v: (v["data"], v.get("fonte") or ""))
    entrate = round(sum(v["importo"] for v in voci if v["tipo"] == "entrata"), 2)
    uscite = round(sum(v["importo"] for v in voci if v["tipo"] == "uscita"), 2)
    per_fonte: dict[str, dict[str, Any]] = {}
    for v in voci:
        f = str(v.get("fonte") or "sconosciuta")
        d = per_fonte.setdefault(f, {"fonte": f, "entrate": 0.0, "uscite": 0.0, "n": 0})
        if v["tipo"] == "entrata":
            d["entrate"] += v["importo"]
        else:
            d["uscite"] += v["importo"]
        d["n"] += 1
    for d in per_fonte.values():
        d["entrate"] = round(d["entrate"], 2)
        d["uscite"] = round(d["uscite"], 2)
    payload = {
        "oggi": oggi.isoformat(),
        "fine": fine.isoformat(),
        "orizzonte_giorni": giorni,
        "voci": voci,
        "proiezione": {
            "entrate": entrate,
            "uscite": uscite,
            "netto": round(entrate - uscite, 2),
        },
        "per_fonte": sorted(per_fonte.values(), key=lambda d: -d["uscite"]),
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    _api_cache_put(chiave, payload)
    if refresh:
        # Quota aggiornata solo nella risposta, non nella copia cachata.
        payload = dict(payload, refresh_quota=_register_refresh(user))
    return payload