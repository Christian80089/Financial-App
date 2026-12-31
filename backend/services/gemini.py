"""Client Gemini minimale (Google AI Studio) per generare BOZZE di config.

Usato dall'admin UI per proporre la configurazione di una fonte a partire
dal testo di un PDF (fonte, fornitore, keywords, istruzioni): NON estrae i
dati dei documenti — l'estrazione ETL resta nei notebook con il loro
contratto (contratto ai_extract v2.1).

La chiave API NON sta nel codice: secret scope Databricks 'financial_app',
key 'gemini_api_key' (valore base64, come restituito dall'SDK), letta a ogni
chiamata tramite get_client() (service principal dell'app, ACL READ sul
secret). Pattern API del notebook 01_Estrazione_Raw: POST
https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
con header "x-goog-api-key" e body JSON {contents, generationConfig}
(temperature 0, responseMimeType application/json). requests è disponibile
come dipendenza dell'SDK Databricks.
"""
import base64
import json
import logging
import time

import requests

# backend come pacchetto (uvicorn backend.main:app) o modulo top-level:
# stesso try/except degli altri services.
try:
    from ..datasource import get_client  # pacchetto backend.*
except ImportError:
    from datasource import get_client  # import come modulo top-level

logger = logging.getLogger(__name__)

# Primario + cascata di fallback (404/503 per questa chiave → successivo).
# Stessa scelta del notebook 01 (benchmark 20/12/2026): 3.5-flash il più
# affidabile, 3.6-flash fallback, flash-lite-latest ultima riserva.
_GEMINI_MODELS = ["gemini-3.5-flash", "gemini-3.6-flash", "gemini-flash-lite-latest"]
_GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
_TIMEOUT = 90  # secondi per singola richiesta HTTP


def _api_key() -> str:
    """Chiave Gemini dal secret scope 'financial_app' (mai stampata/loggata)."""
    try:
        secret = get_client().secrets.get_secret(scope="financial_app", key="gemini_api_key")
        # il valore del secret è base64: si decodifica qui
        return base64.b64decode(secret.value).decode("utf-8")
    except Exception as exc:
        raise RuntimeError(
            "chiave API Gemini non leggibile dal secret scope 'financial_app' "
            f"(key 'gemini_api_key'): {exc}"
        ) from exc


def gemini_json(prompt: str, testo: str) -> dict:
    """Manda prompt+testo a Gemini e ritorna il dict JSON della risposta.

    Cascata modelli: 404/503 → modello successivo; 429/5xx o errore di rete
    → 1 retry con attesa 5s, poi modello successivo. Qualsiasi altro errore
    solleva RuntimeError con motivo leggibile (nessun segreto nei messaggi:
    la chiave viaggia solo nell'header, mai nel body o nei log).
    """
    key = _api_key()
    body = {
        "contents": [{"parts": [{"text": f"{prompt}\n\n{testo}"}]}],
        "generationConfig": {
            "temperature": 0,
            "response_mime_type": "application/json",
        },
    }
    modelli = list(_GEMINI_MODELS)
    ultimo_err = "nessun modello disponibile"
    while modelli:
        modello = modelli[0]
        for _tentativo in range(2):  # 429/5xx/rete → 1 retry con attesa 5s
            try:
                r = requests.post(
                    _GEMINI_URL.format(model=modello),
                    headers={"x-goog-api-key": key},
                    json=body,
                    timeout=_TIMEOUT,
                )
            except requests.RequestException as exc:
                ultimo_err = f"{modello}: errore di rete ({exc})"
                time.sleep(5)
                continue
            if r.status_code == 200:
                try:
                    data = r.json()
                    testo_risposta = data["candidates"][0]["content"]["parts"][0]["text"]
                    risposta = json.loads(testo_risposta)
                except (KeyError, IndexError, TypeError, ValueError) as exc:
                    raise RuntimeError(
                        f"Gemini ({modello}): risposta non interpretabile come JSON: {exc}"
                    ) from exc
                if not isinstance(risposta, dict):
                    raise RuntimeError(
                        f"Gemini ({modello}): la risposta non è un oggetto JSON"
                    )
                return risposta
            if r.status_code in (404, 503):
                # modello non disponibile per questa chiave: passa al successivo
                ultimo_err = f"{modello}: HTTP {r.status_code}"
                break
            if r.status_code == 429 or 500 <= r.status_code < 600:
                ultimo_err = f"{modello}: HTTP {r.status_code}"
                time.sleep(5)
                continue
            raise RuntimeError(
                f"Gemini ({modello}): HTTP {r.status_code}: {r.text[:200]}"
            )
        modelli.pop(0)
    raise RuntimeError(
        f"Gemini non disponibile dopo la cascata dei modelli: {ultimo_err}"
    )
