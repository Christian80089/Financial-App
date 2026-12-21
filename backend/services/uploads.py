"""Volume di staging degli upload dell'app (PDF caricati dalla UI).

I PDF caricati dal cliente via UI (POST /api/etl/uploads) finiscono nel
volume UC `<catalog>.staging.uploads` (un cliente = un catalog), nella
cartella della fonte: /Volumes/<catalog>/staging/uploads/<fonte>/.

Ciclo di vita del file:
- UPLOAD: scritto qui dall'app (Files API del SDK Databricks);
- ELABORAZIONE: il notebook Framework 01_Estrazione_Raw legge la cartella
  di ogni fonte insieme alle cartelle Google Drive (opzione storica) e
  carica il documento in raw/cur; la chiave del MERGE è il file_path;
- REVISIONE: alla decisione (conferma/rigetto in /api/revisione/*) il
  file viene eliminato dal volume — i dati estratti restano in raw/cur e
  il PDF non occupa più spazio su Databricks;
- SAFETY NET: i file mai revisionati (duplicati, estrazioni fallite)
  sono eliminati da purge_old_uploads dopo APP_UPLOAD_TTL_DAYS giorni
  (default 7), richiamata a ogni upload.

Tutte le funzioni sono best-effort verso il volume: un errore della Files
API non deve mai rompere il flusso principale (caricamento/revisione).
"""
from __future__ import annotations

import io
import logging
import os
import re
import time
from datetime import datetime, timezone
from typing import Any, Iterable

try:
    from ..datasource import get_client  # pacchetto backend.*
except ImportError:
    from datasource import get_client  # import come modulo top-level

logger = logging.getLogger(__name__)

# Volume di staging degli upload: schema fisso «staging», volume «uploads»,
# dentro il catalog del cliente (un cliente = un catalog).
UPLOADS_SCHEMA = "staging"
UPLOADS_VOLUME = "uploads"
UPLOADS_SUBPATH = f"/{UPLOADS_SCHEMA}/{UPLOADS_VOLUME}/"

# Retention dei file caricati mai revisionati (safety net, giorni).
UPLOAD_TTL_DAYS = max(1, int(os.environ.get("APP_UPLOAD_TTL_DAYS", "7")))

# Caratteri ammessi nel nome file conservato nel volume (il resto → '_').
_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._\- ]+")


def uploads_dir(catalog: str, fonte: str) -> str:
    """Cartella dei PDF caricati dall'app per una fonte del cliente."""
    return f"/Volumes/{catalog}/{UPLOADS_SCHEMA}/{UPLOADS_VOLUME}/{fonte}"


def is_upload_path(file_path: object) -> str | None:
    """Percorso volume dell'upload (normalizzato) se file_path è un PDF
    caricato dall'app, None altrimenti. Accetta anche la forma file://...
    restituita da Spark (binaryFile) nelle tabelle raw/cur."""
    p = str(file_path or "")
    if p.startswith("file://"):
        p = p[len("file://"):]
    if p.startswith("/Volumes/") and UPLOADS_SUBPATH in p:
        return p
    return None


def sanitize_file_name(name: object) -> str:
    """Nome file sicuro per il volume: basename, caratteri ostili → '_',
    lunghezza tetto. Nessun path traversal (i separatori sono rimossi)."""
    base = os.path.basename(str(name or "")).strip()
    base = _SAFE_NAME_RE.sub("_", base).strip("._ ") or "documento.pdf"
    return base[:180]


def _files():
    """Servizio Files API del WorkspaceClient (solo backend Databricks)."""
    return get_client().files


def _entry_field(e: Any, nome: str, default: Any = None) -> Any:
    """Campo di una voce di directory: l'SDK restituisce oggetti, il
    fallback REST dizionari — entrambi hanno gli stessi campi."""
    if isinstance(e, dict):
        return e.get(nome, default)
    return getattr(e, nome, default)


def _epoch_sec(lm: Any) -> float | None:
    """last_modified della Files API in secondi epoch, o None.

    Le versioni dell'SDK restituiscono datetime, epoch in MILLISECONDI
    (vedi 0.122) o stringa ISO: tutte le forme diventano secondi."""
    if lm is None:
        return None
    if isinstance(lm, datetime):
        return (lm.replace(tzinfo=timezone.utc) if lm.tzinfo is None else lm).timestamp()
    if isinstance(lm, (int, float)) and not isinstance(lm, bool):
        v = float(lm)
        return v / 1000.0 if v > 1e11 else v  # epoch ms → s
    if isinstance(lm, str):
        try:
            return datetime.fromisoformat(lm.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def _list_entries(dir_path: str) -> list[Any]:
    """Voci di una directory del volume; [] se assente o non leggibile.

    Tollerante alle versioni dell'SDK: il kwarg di list_directory_contents
    è directory_path (recenti) o path (storiche); se il metodo manca si
    usa il REST /api/2.0/fs/directories (stessa risposta, dizionari)."""
    client = get_client()
    ldc = getattr(client.files, "list_directory_contents", None)
    if callable(ldc):
        for kwargs in ({"directory_path": dir_path}, {"path": dir_path}):
            try:
                return list(ldc(**kwargs))
            except TypeError:
                continue  # firma di un'altra versione dell'SDK
            except Exception:
                return []  # cartella assente o non leggibile
    try:
        d = client.api_client.do("GET", f"/api/2.0/fs/directories{dir_path}")
        return (d or {}).get("contents") or []
    except Exception:
        return []


def put_upload(catalog: str, fonte: str, file_name: object, data: bytes) -> str:
    """Scrive un PDF nella cartella upload della fonte.

    Se esiste già un file con lo stesso nome (caricamento ripetuto), il
    nuovo file è distinto con suffisso _1, _2, …: la sovrascrittura
    silenziosa mescolerebbe documenti diversi sotto lo stesso file_path.
    contents DEVE essere un binary file-like (io.BytesIO): le versioni
    recenti dell'SDK non accettano bytes. Ritorna il percorso completo.
    """
    base_dir = uploads_dir(catalog, fonte)
    safe = sanitize_file_name(file_name)
    stem, dot, ext = safe.rpartition(".")
    if not dot:
        stem, ext = safe, ""
    # Nomi già presenti in cartella: la stessa identità NON si sovrascrive.
    presenti = {os.path.basename(str(_entry_field(e, "path", ""))) for e in _list_entries(base_dir)}
    nome, i = safe, 0
    while nome in presenti:
        i += 1
        nome = f"{stem}_{i}.{ext}" if ext else f"{stem}_{i}"
    dest = f"{base_dir}/{nome}"
    _files().upload(file_path=dest, contents=io.BytesIO(data))
    return dest


def delete_upload(file_path: object) -> bool:
    """Elimina dal volume un file upload (se il percorso è un upload).
    Best-effort: ritorna True se eliminato, False altrimenti (mai raise)."""
    p = is_upload_path(file_path)
    if not p:
        return False
    try:
        _files().delete(file_path=p)
        return True
    except Exception:
        logger.warning("Eliminazione upload '%s' fallita", p, exc_info=True)
        return False


def delete_uploads(file_paths: Iterable[object]) -> int:
    """Elimina dal volume i file upload tra i percorsi dati (es. i
    file_path decisi in revisione). Ritorna il numero eliminato."""
    n = 0
    for fp in file_paths or ():
        if delete_upload(fp):
            n += 1
    return n


def purge_old_uploads(catalog: str, fonte: str, ttl_days: int | None = None) -> int:
    """Elimina i PDF caricati più vecchi di ttl_days (default UPLOAD_TTL_DAYS).

    Safety net per i file che non arrivano mai a una decisione: duplicati
    già in tabella (il MERGE li salta), estrazioni fallite, caricamenti
    ripensati. Best-effort: cartella assente o non leggibile → 0."""
    giorni = UPLOAD_TTL_DAYS if ttl_days is None else ttl_days
    cutoff = time.time() - giorni * 86400
    n = 0
    for e in _list_entries(uploads_dir(catalog, fonte)):
        if _entry_field(e, "is_directory", False):
            continue
        ts = _epoch_sec(_entry_field(e, "last_modified"))
        if ts is None or ts >= cutoff:
            continue
        if delete_upload(_entry_field(e, "path")):
            n += 1
    return n
