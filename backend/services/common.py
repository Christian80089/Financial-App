"""Helper condivisi tra main.py e i routers/ (nessuna dipendenza circolare)."""
import logging
import uuid

from fastapi import HTTPException

logger = logging.getLogger(__name__)


def _internal_error(context: str, exc: Exception) -> HTTPException:
    """500 generico con error id correlabile ai log (no dettagli SQL/interni al client)."""
    err_id = uuid.uuid4().hex[:12]
    logger.exception("%s (error_id=%s)", context, err_id)
    return HTTPException(status_code=500, detail=f"errore interno (id {err_id})")
