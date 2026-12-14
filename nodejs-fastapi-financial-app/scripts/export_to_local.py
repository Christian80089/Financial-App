"""Esporta le tabelle Unity Catalog usate dall'app in parquet locali (backend `local`).

Per ogni tabella produce in DATA_DIR (default ./data, overridabile con
--data-dir) un file parquet chiamato esattamente come la tabella
fully-qualified (es. workspace.cur.bollette_luce_header.parquet). Il backend
locale (DATA_BACKEND=local, vedi backend/datasource.py) registra una vista
DuckDB per ogni file, così le stesse query SQL dell'app girano identiche
senza Databricks.

Credenziali: dentro Databricks (notebook) usa l'autenticazione di sessione;
 da macchina esterna imposta DATABRICKS_HOST e DATABRICKS_TOKEN (PAT con
 accesso alle tabelle) o un altro meccanismo supportato dal databricks-sdk.

Uso:
    pip install -r requirements-local.txt
    python scripts/export_to_local.py [--data-dir ./data] [--warehouse-id ID]
"""
from __future__ import annotations

import argparse
import os
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, REPO_ROOT)

import pandas as pd  # noqa: E402

from backend.datasource import DATA_DIR as DEFAULT_DATA_DIR  # noqa: E402
from backend.datasource import _run_databricks  # noqa: E402
from backend.main import CATALOG, _TIPI  # noqa: E402


def _tables() -> list[str]:
    """Tutte le tabelle (header + dettaglio) e la view overview dell'app."""
    fqns: list[str] = []
    for cfg in _TIPI.values():
        for key in ("header_table", "detail_table"):
            fqn = cfg[key]
            if fqn not in fqns:
                fqns.append(fqn)
    overview = f"{CATALOG}.cur.vw_overview_entrate_uscite"
    if overview not in fqns:
        fqns.append(overview)
    return fqns


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Esporta le tabelle Unity Catalog dell'app in parquet locali"
    )
    parser.add_argument(
        "--data-dir",
        default=DEFAULT_DATA_DIR,
        help="Cartella di destinazione (default: %(default)s)",
    )
    parser.add_argument(
        "--warehouse-id",
        default=os.environ.get("BOLLETTE_WAREHOUSE_ID"),
        help="ID SQL warehouse (default: BOLLETTE_WAREHOUSE_ID o il primo disponibile)",
    )
    args = parser.parse_args()

    if args.warehouse_id:
        os.environ["BOLLETTE_WAREHOUSE_ID"] = args.warehouse_id

    os.makedirs(args.data_dir, exist_ok=True)
    for fqn in _tables():
        rows = _run_databricks(f"SELECT * FROM {fqn}")
        out = os.path.join(args.data_dir, f"{fqn}.parquet")
        pd.DataFrame(rows).to_parquet(out, index=False)
        print(f"{fqn}: {len(rows)} righe -> {out}")

    print(
        f"\nFatto: {len(_tables())} file parquet in {args.data_dir}. "
        f"Avvia l'app con DATA_BACKEND=local (e DATA_DIR={args.data_dir})."
    )


if __name__ == "__main__":
    main()
