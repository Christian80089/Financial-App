#!/usr/bin/env python3
"""Imposta o aggiorna la password di un utente dell'app (login per-utente).

Con APP_USER_AUTH=table l'app su hosting esterno autentica ogni utente con le
credenziali in {CONFIG_SCHEMA}.clienti_utenti.password_hash (hash PBKDF2,
nessuna password in chiaro): l'identità del login decide il cliente e quindi
i dati visibili (vedi _ctx_cliente in backend/main.py).

Questo script:
  1. genera l'hash in locale (la password in chiaro non lascia la macchina);
  2. lo scrive in clienti_utenti con un UPDATE via statement execution API.

La password NON si passa da riga di comando (resterebbe nella history della
shell): viene letta da UTENTE_PASSWORD o chiesta due volte in modo interattivo.

Uso (dalla root del repo, con l'auth dell'utente Databricks oppure, da host
esterno, DATABRICKS_HOST + DATABRICKS_CLIENT_ID/CLIENT_SECRET come per l'app):
  python scripts/set_utente_password.py <identita>              # prompt
  UTENTE_PASSWORD='...' python scripts/set_utente_password.py <identita>

Variabili: BOLLETTE_CONFIG_SCHEMA (default workspace.config) e
BOLLETTE_WAREHOUSE_ID (o il primo warehouse visibile).

Rotazione: rieseguire con la nuova password. Revoca dell'accesso esterno:
  UPDATE workspace.config.clienti_utenti SET password_hash = NULL
  WHERE LOWER(identita) = '<identita>'
Nota: l'app cache-ata identità/hash e login per 5 minuti: una modifica vale
al più 5 minuti dopo l'esecuzione.
"""
from __future__ import annotations

import getpass
import hashlib
import os
import sys
import time

# Stesso formato/parametri di _hash_password in backend/main.py:
# pbkdf2_sha256$<iterazioni>$<salt hex>$<digest hex>
ITERATIONS = 390_000
CONFIG_SCHEMA = os.environ.get("BOLLETTE_CONFIG_SCHEMA", "workspace.config")


def _esc(value: str) -> str:
    """Apici raddoppiati per l'interpolazione sicura nei literal SQL."""
    return value.replace("'", "''")


def make_hash(password: str) -> str:
    """Genera l'hash PBKDF2 da salvare in clienti_utenti.password_hash."""
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt, ITERATIONS
    ).hex()
    return f"pbkdf2_sha256${ITERATIONS}${salt.hex()}${digest}"


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    identita = sys.argv[1].strip()
    if not identita:
        print("Identità vuota.")
        return 2

    password = os.environ.get("UTENTE_PASSWORD", "")
    if not password:
        password = getpass.getpass(f"Password per {identita}: ")
        if password != getpass.getpass("Ripeti la password: "):
            print("Le password non coincidono.")
            return 2
    if len(password) < 8:
        print("Password troppo corta: minimo 8 caratteri.")
        return 2

    phash = make_hash(password)

    from databricks.sdk import WorkspaceClient
    from databricks.sdk.service.sql import Disposition, Format, StatementState

    client = WorkspaceClient()
    warehouse_id = os.environ.get("BOLLETTE_WAREHOUSE_ID")
    if not warehouse_id:
        for wh in client.warehouses.list():
            warehouse_id = wh.id
            break
    if not warehouse_id:
        print("Nessun SQL warehouse disponibile: imposta BOLLETTE_WAREHOUSE_ID.")
        return 1

    def run(sql: str):
        stmt = client.statement_execution.execute_statement(
            statement=sql,
            warehouse_id=warehouse_id,
            disposition=Disposition.INLINE,
            format=Format.JSON_ARRAY,
        )
        while stmt.status.state in (StatementState.PENDING, StatementState.RUNNING):
            time.sleep(0.5)
            stmt = client.statement_execution.get_statement(stmt.statement_id)
        if stmt.status.state != StatementState.SUCCEEDED:
            message = getattr(stmt.status.error, "message", "unknown error")
            raise RuntimeError(f"Statement fallito: {message}")
        rows = []
        if stmt.result and getattr(stmt.result, "data_array", None):
            import json

            rows = [json.loads(d) for d in stmt.result.data_array]
        return rows

    key = f"LOWER(identita) = '{_esc(identita.lower())}'"
    run(
        f"UPDATE {CONFIG_SCHEMA}.clienti_utenti "
        f"SET password_hash = '{_esc(phash)}' WHERE {key}"
    )
    rows = run(
        f"SELECT cliente_id, identita, password_hash IS NOT NULL AS attivo "
        f"FROM {CONFIG_SCHEMA}.clienti_utenti WHERE {key}"
    )
    if not rows:
        print(
            f"ATTENZIONE: identità '{identita}' non presente in {CONFIG_SCHEMA}"
            ".clienti_utenti: nessuna riga aggiornata (creare prima l'utente)."
        )
        return 1
    for r in rows:
        stato = "attiva" if r[2] else "NULL"
        print(f"OK: cliente={r[0]} identita={r[1]} password={stato}")
    print("La modifica vale nell'app entro 5 minuti (cache identità/login).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
