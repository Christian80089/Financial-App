"""Ambiente deterministico per i test backend di financial-app.

Nessun test tocca Databricks o Redis: il datasource è mockato dove serve
(monkeypatch su backend.main.run_query) e redis_store resta nel fallback
in-memory (nessuna REDIS_URL). Le variabili d'ambiente vanno fissate PRIMA
 dell'import di backend.main perché main.py e datasource.py le leggono a
livello di modulo.
"""
import os
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

# Backend locale (nessuna chiamata a Databricks: i client sono lazy), nessuna
# credenziale ops (il middleware auth non interferisce), nessun Redis.
os.environ["DATA_BACKEND"] = "local"
os.environ["DATA_DIR"] = tempfile.mkdtemp(prefix="financial-app-test-")
for _var in ("APP_USERNAME", "APP_PASSWORD", "APP_USER_AUTH", "REDIS_URL"):
    os.environ.pop(_var, None)

import pytest


@pytest.fixture()
def main():
    """Modulo backend.main con la cache di readiness azzerata tra i test."""
    import backend.main as m

    m._readiness.update(ts=0.0, ok=False, detail="non ancora verificato")
    yield m
    m._readiness.update(ts=0.0, ok=False, detail="non ancora verificato")


@pytest.fixture()
def client(main):
    from fastapi.testclient import TestClient

    with TestClient(main.app) as c:
        yield c
