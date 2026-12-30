"""Budget consuntivo per fonte: budget impostato vs speso reale.

GET /api/budget/consumo?anno=YYYY&mese=M completa il budget per fonte già
supportato da main.py (righe budget_mensile per fonte, 'totale' = complessivo
mensile, fonti annuali con mese = 0) con il consuntivo: quanto è stato
SPESO davvero per fonte, dallo storico confermato della view overview
(livello 'documento', SOLO uscite — v.tipo = 'uscita', stessa semantica
dei KPI: stipendio e le altre entrate non sono "speso").

Fonti mensili: speso del mese. Fonti annuali (tari, condominio, aci, acqua,
assicurazioni): speso dell'intero anno.

La view nomina le fonti come le tabelle ('bollette_luce', 'costi_aci',
'polizze_assicurazioni', 'spese_condominio'), budget_mensile come la UI
('luce', 'aci', 'assicurazioni', 'condominio'): lo speso normalizza qui
la fonte allo stile della tabella budget, così il merge per fonte funziona.

Stato per riga: 'senza_budget',
'sotto' (≤ 80% del budget), 'vicino' (80-100%), 'superato' (> 100%).

Nessun cambio schema: due letture (budget + speso) e il merge in Python.
Le dipendenze condivise arrivano via bind() da main.py (pattern confronto).
"""
import logging
from datetime import datetime, timezone
from typing import Any, Callable

from fastapi import APIRouter, HTTPException, Request

try:
    from ..datasource import run_query  # pacchetto backend.*
    from ..services.common import _internal_error
except ImportError:
    from datasource import run_query  # import come modulo top-level
    from services.common import _internal_error

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/budget/consumo", tags=["budget"])

# --- Dipendenze condivise, iniettate da main.py via bind() ---
_ctx_cliente: Callable | None = None          # (request) -> ctx (fail-closed)
_confermato_sql: Callable | None = None       # (ctx, condizione) -> gate revisioni
_storico_filtro: Callable | None = None       # (ctx, colonna) -> finestra storico
_budget_annuali: set[str] | None = None        # fonti a budget annuale (mese = 0)
_esc_sql: Callable | None = None              # (s) -> escape literal SQL
_api_cache_get: Callable | None = None        # (chiave) -> payload | None (TTL 60s)
_api_cache_put: Callable | None = None        # (chiave, payload) -> None
_bollette_cache: dict | None = None           # dict condivisa con main


def bind(
    ctx_cliente: Callable,
    confermato_sql: Callable,
    storico_filtro: Callable,
    budget_annuali: set[str],
    esc_sql: Callable,
    api_cache_get: Callable,
    api_cache_put: Callable,
    bollette_cache: dict,
) -> None:
    """Inietta le dipendenze di main.py. Idempotente: le rotte restituiscono
    RuntimeError finché main.py non ha chiamato bind()."""
    global _ctx_cliente, _confermato_sql, _storico_filtro
    global _budget_annuali, _esc_sql, _api_cache_get, _api_cache_put, _bollette_cache
    _ctx_cliente = ctx_cliente
    _confermato_sql = confermato_sql
    _storico_filtro = storico_filtro
    _budget_annuali = budget_annuali
    _esc_sql = esc_sql
    _api_cache_get = api_cache_get
    _api_cache_put = api_cache_put
    _bollette_cache = bollette_cache


def invalidate(cliente_id: str) -> None:
    """Rimuove le cache del consuntivo (chiavi a prefisso).

    NOTA: le mutazioni del budget passano da _invalidate_budget di main.py,
    che già rimuove TUTTE le chiavi con prefisso '{cliente}:budget' — e le
    chiavi qui sono '{cliente}:budget-consumo:...', che inizia con lo stesso
    prefisso, quindi sono coperte. Questo invalidate() serve per i siti che
    cambiano lo SPESO (ETL con nuovi dati, revisioni confermate/rigettate).
    """
    if _bollette_cache is None:
        return
    prefisso = f"{cliente_id}:budget-consumo"
    for k in [k for k in _bollette_cache if k.startswith(prefisso)]:
        _bollette_cache.pop(k, None)


def _speso_sql(ctx: dict[str, Any], anno: int, mese: int) -> str:
    """Uscite confermate per fonte (solo v.tipo = 'uscita': le entrate non
    sono "speso"), finestra del mese e finestra dell'anno (per le fonti a
    budget annuale) in un solo statement (UNION ALL).

    La fonte della view viene normalizzata allo stile della tabella budget
    (Tipo della UI: 'bollette_luce' → 'luce', 'spese_condominio' →
    'condominio', ...) così il merge budget ↔ speso per fonte combacia.
    """
    fonte_tipo = (
        "CASE WHEN v.fonte = 'spese_condominio' THEN 'condominio' "
        "ELSE regexp_replace(v.fonte, '^(bollette_|costi_|polizze_)', '') END"
    )
    gates = (
        "WHERE v.livello = 'documento'\n"
        "  AND v.tipo = 'uscita'\n"
        f"  AND {_confermato_sql(ctx, 'rv.file_path = v.file_path')}\n"
        f"  {_storico_filtro(ctx, 'v.data_movimento')}"
    )
    return (
        "SELECT fonte, finestra, SUM(importo_eur) AS speso\nFROM (\n"
        f"  SELECT {fonte_tipo} AS fonte, 'mese' AS finestra, v.importo_eur AS importo_eur\n"
        f"  FROM {ctx['catalog']}.cur.vw_overview_entrate_uscite v\n"
        f"  {gates}\n"
        f"    AND v.anno = {anno} AND v.mese = {mese}\n"
        "  UNION ALL\n"
        f"  SELECT {fonte_tipo} AS fonte, 'anno' AS finestra, v.importo_eur AS importo_eur\n"
        f"  FROM {ctx['catalog']}.cur.vw_overview_entrate_uscite v\n"
        f"  {gates}\n"
        f"    AND v.anno = {anno}\n"
        ")\n"
        "WHERE fonte IS NOT NULL\n"
        "GROUP BY fonte, finestra"
    )


def _stato(budget: float | None, speso: float | None) -> str:
    """Classificazione del consumo: senza budget, sotto (≤80%),
    vicino (80-100%), superato (>100%)."""
    if budget is None or budget <= 0:
        return "senza_budget"
    if speso is None or speso <= 0:
        return "sotto"
    if speso > budget:
        return "superato"
    if speso >= 0.8 * budget:
        return "vicino"
    return "sotto"


@router.get("")
def get_consumo(request: Request, anno: int, mese: int):
    """Consuntivo budget vs speso per fonte (e complessivo 'totale').

    `?anno=2026&mese=12`: budget del mese per le fonti mensili, budget annuale
    (mese = 0) per tari/condominio/aci/acqua/assicurazioni con lo speso
    dell'intero anno. Include anche le fonti attive SENZA budget, con lo
    speso, così si vede dove manca un tetto di spesa. `senza_budget` non è
    un errore: segnala l'assenza del tetto da impostare.

    Il totale complessivo usa il tetto esplicito ('totale'); se mai impostato,
    è una STIMA dai budget delle fonti (mensili interi + 1/12 degli annuali),
    marcata `derivato: true` per distinguerla in UI.
    """
    if _ctx_cliente is None:
        raise RuntimeError("router budget non inizializzato: bind() non chiamato da main.py")
    if not 2000 <= anno <= 2100:
        raise HTTPException(status_code=400, detail="anno (2000-2100) non valido")
    if not 1 <= mese <= 12:
        raise HTTPException(status_code=400, detail="mese (1-12) non valido")
    ctx = _ctx_cliente(request)
    chiave = f"{ctx['cliente_id']}:budget-consumo:{anno}:{mese}"
    cached = _api_cache_get(chiave)
    if cached is not None:
        return cached
    cliente = _esc_sql(ctx["cliente_id"])
    # Tabella budget del cliente: schema staging del SUO catalog
    # ({uc_catalog}.staging, separazione fisica per cliente).
    b_tbl = f"{ctx['catalog']}.staging.budget_mensile"
    try:
        budget_righe = run_query(
            f"SELECT coalesce(fonte, 'totale') AS fonte, mese, budget_eur\n"
            f"FROM {b_tbl}\n"
            f"WHERE cliente_id = '{cliente}' AND anno = {anno} "
            f"AND (mese = {mese} OR mese = 0)"
        )
        speso_righe = run_query(_speso_sql(ctx, anno, mese))
    except Exception as exc:
        raise _internal_error("Errore calcolo consuntivo budget", exc)
    speso: dict[str, float] = {"mese": 0.0, "anno": 0.0}
    speso_fonte: dict[tuple[str, str], float] = {}
    fonti_spesa: set[str] = set()
    for r in speso_righe:
        fonte = str(r.get("fonte") or "").strip()
        finestra = str(r.get("finestra") or "")
        valore = float(r.get("speso") or 0)
        if finestra in speso:
            speso[finestra] += valore
        if fonte:
            speso_fonte[(fonte, finestra)] = speso_fonte.get((fonte, finestra), 0.0) + valore
            fonti_spesa.add(fonte)
    # budget per fonte (mensile: mese=M; annuale: mese=0)
    budget_map: dict[str, float] = {}
    budget_totale: float | None = None
    for r in budget_righe:
        fonte = str(r.get("fonte") or "totale").strip() or "totale"
        valore = r.get("budget_eur")
        try:
            valore_f = round(float(valore), 2) if valore is not None else None
        except (TypeError, ValueError):
            valore_f = None
        if fonte == "totale":
            if int(r.get("mese") or 0) == mese:
                budget_totale = valore_f
            continue
        if valore_f is not None:
            budget_map[fonte] = valore_f
    righe: list[dict[str, Any]] = []
    fonti_viste: set[str] = set()
    # 1. fonti con budget impostato
    for fonte in sorted(budget_map):
        fonti_viste.add(fonte)
        annuale = fonte in (_budget_annuali or set())
        speso_f = speso_fonte.get((fonte, "anno" if annuale else "mese"))
        speso_val = round(speso_f, 2) if speso_f is not None else None
        b = budget_map[fonte]
        righe.append({
            "fonte": fonte,
            "tipo": "annuale" if annuale else "mensile",
            "budget_eur": b,
            "speso_eur": speso_val,
            "residuo_eur": round(b - speso_val, 2) if speso_val is not None else b,
            "utilizzo_pct": round(100 * speso_val / b, 1) if (speso_val is not None and b > 0) else None,
            "stato": _stato(b, speso_val),
        })
    # 2. fonti attive senza budget (solo speso, per capire dove manca il tetto)
    for fonte in sorted(fonti_spesa):
        if fonte in fonti_viste:
            continue
        annuale = fonte in (_budget_annuali or set())
        speso_f = speso_fonte.get((fonte, "anno" if annuale else "mese"))
        speso_val = round(speso_f, 2) if speso_f is not None else None
        if not speso_val:
            continue  # nessuna spesa e nessun budget: riga non informativa
        fonti_viste.add(fonte)
        righe.append({
            "fonte": fonte,
            "tipo": "annuale" if annuale else "mensile",
            "budget_eur": None,
            "speso_eur": speso_val,
            "residuo_eur": None,
            "utilizzo_pct": None,
            "stato": "senza_budget",
        })
    totale_speso = round(speso.get("mese", 0.0), 2)
    # Budget complessivo: tetto esplicito (riga 'totale' di budget_mensile)
    # oppure, se mai impostato, stima dai budget delle fonti (mensili interi
    # + 1/12 delle fonti annuali) così le card sono sempre leggibili.
    # 'derivato' segnala alla UI quale dei due è mostrato.
    budget_derivato: float | None = None
    if budget_totale is None:
        mensili = sum(b for f, b in budget_map.items() if f not in (_budget_annuali or set()))
        annuali = sum(b / 12 for f, b in budget_map.items() if f in (_budget_annuali or set()))
        budget_derivato = round(mensili + annuali, 2) or None
    budget_effettivo = budget_totale if budget_totale is not None else budget_derivato
    payload = {
        "anno": anno,
        "mese": mese,
        "totale": {
            "budget_eur": budget_effettivo,
            "derivato": budget_totale is None and budget_derivato is not None,
            "speso_eur": totale_speso,
            "residuo_eur": round(budget_effettivo - totale_speso, 2) if budget_effettivo is not None else None,
            "utilizzo_pct": round(100 * totale_speso / budget_effettivo, 1)
            if (budget_effettivo is not None and budget_effettivo > 0) else None,
            "stato": _stato(budget_effettivo, totale_speso),
        },
        "righe": righe,
        "n": len(righe),
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    _api_cache_put(chiave, payload)
    return payload