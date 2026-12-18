"""Router export: Excel/PDF/ZIP delle righe filtrate fornite dal frontend.

Estratto da main.py (split routers/, un dominio per volta): rotte
/api/export/{xlsx,pdf,bundle} con gli helper _fogli_da_payload e _bytes_pdf.
L'endpoint non interroga il warehouse: serializza il payload del frontend e
risponde con il file generato (openpyxl / reportlab). Path, payload e
risposte restano identici alla versione monolitica.
"""
import logging
from datetime import datetime
from typing import Any

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response

# Helper condivisi in services/ (dual-mode: pacchetto backend.* o top-level).
try:
    from ..services.common import _internal_error  # pacchetto backend.* (uvicorn backend.main:app)
except ImportError:
    from services.common import _internal_error  # import come modulo top-level

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/export", tags=["export"])


def _fogli_da_payload(payload: dict[str, Any]) -> tuple[str, list[tuple[str, list[dict[str, Any]]]]]:
    """Normalizza il payload retrocompatibile {righe,nome} o {fogli,nome}."""
    def _foglio_valido(f: Any) -> bool:
        rg = f.get("righe") if isinstance(f, dict) else None
        return (
            isinstance(rg, list)
            and bool(rg)
            and isinstance(rg[0], dict)
            and all(isinstance(r, dict) for r in rg[:10])
        )

    nome_raw = str(payload.get("nome") or "export")
    nome = "".join(c if (c.isalnum() or c in "-_") else "_" for c in nome_raw)[:40] or "export"
    fogli_raw = payload.get("fogli")
    if isinstance(fogli_raw, list) and fogli_raw:
        if not all(_foglio_valido(f) for f in fogli_raw):
            raise HTTPException(
                status_code=400,
                detail="payload non valido: ogni foglio richiede 'nome' e 'righe' non vuote di oggetti",
            )
        fogli: list[tuple[str, list[dict[str, Any]]]] = [
            (str(f.get("nome") or "foglio"), f["righe"]) for f in fogli_raw
        ]
    else:
        righe = payload.get("righe")
        if (
            not isinstance(righe, list)
            or not righe
            or not isinstance(righe[0], dict)
            or not all(isinstance(r, dict) for r in righe[:10])
        ):
            raise HTTPException(status_code=400, detail="payload non valido: serve 'righe' non vuoto di oggetti")
        fogli = [(nome, righe)]
    if sum(len(rg) for _, rg in fogli) > 5000:
        raise HTTPException(status_code=400, detail="troppo grande: massimo 5000 righe per esportazione")
    return nome, fogli


@router.post("/xlsx")
def export_xlsx(payload: dict[str, Any]):
    """Esporta in .xlsx le righe fornite dal frontend (foglio singolo o multi).

    Due forme retrocompatibili:
    - {righe, nome}: un foglio singolo (export dalla tabella overview).
    - {fogli: [{nome, righe}, ...], nome}: un foglio per voce — usato dal
      pannello di export (un foglio per fonte selezionata).
    L'endpoint non interroga il warehouse: serializza e risponde con il file.
    Le celle testuali che iniziano con = + - @ sono forzate a testo (data_type
    's') per evitare che Excel le esegua come formule all'apertura del file.
    """
    nome, fogli = _fogli_da_payload(payload)
    try:
        import io

        from openpyxl import Workbook
        from openpyxl.styles import Font
        from openpyxl.utils import get_column_letter
    except Exception as exc:
        raise _internal_error("Libreria openpyxl non disponibile", exc)

    wb = Workbook()
    wb.remove(wb.active)

    def _scrivi_foglio(ws: Any, righe: list[dict[str, Any]]) -> None:
        colonne = list(righe[0].keys())
        ws.append(colonne)
        for idx in range(1, len(colonne) + 1):
            ws.cell(row=1, column=idx).font = Font(bold=True)
        for r in righe:
            ws.append([r.get(c) for c in colonne])
        # Guardia formula-injection: i valori testuali che iniziano con = + - @
        # restano testo, non formule eseguibili all'apertura del file.
        pericolosi = ("=", "+", "-", "@")
        for r_idx, r in enumerate(righe, start=2):
            for c_idx, col in enumerate(colonne, start=1):
                v = r.get(col)
                if isinstance(v, str) and v[:1] in pericolosi:
                    ws.cell(row=r_idx, column=c_idx).data_type = "s"
        # Larghezza colonne: tra 10 e 40, stimata sulle prime 200 righe
        for c_idx, col in enumerate(colonne, start=1):
            campione = [len(str(r.get(col) or "")) for r in righe[:200]]
            larghezza = max([len(str(col))] + campione) + 2
            ws.column_dimensions[get_column_letter(c_idx)].width = min(40, max(10, larghezza))

    # Titoli foglio: i caratteri vietati da Excel ([]:*?\\/) diventano _, il
    # titolo è troncato a 31 caratteri e reso univo se più fonti collidono.
    usati: set[str] = set()
    for titolo, righe in fogli:
        base = "".join(c if c not in "[]:*?\\/" else "_" for c in str(titolo))[:31] or "foglio"
        titolo_ok = base
        n = 1
        while titolo_ok in usati:
            suffix = f"_{n}"
            titolo_ok = base[: 31 - len(suffix)] + suffix
            n += 1
        usati.add(titolo_ok)
        _scrivi_foglio(wb.create_sheet(title=titolo_ok), righe)

    out = io.BytesIO()
    wb.save(out)
    filename = f"{nome}-{datetime.now().strftime('%Y%m%d-%H%M')}.xlsx"
    logger.info(
        "Export xlsx %s: %d fogli, %d righe totali",
        filename, len(fogli), sum(len(rg) for _, rg in fogli),
    )
    return Response(
        content=out.getvalue(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _bytes_pdf(nome: str, fogli: list[tuple[str, list[dict[str, Any]]]]) -> bytes:
    """Un PDF landscape, con una sezione impaginata per fonte."""
    import io
    from xml.sax.saxutils import escape

    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate, Table, TableStyle

    out = io.BytesIO()
    doc = SimpleDocTemplate(
        out, pagesize=landscape(A4), leftMargin=20, rightMargin=20,
        topMargin=30, bottomMargin=20,
    )
    styles = getSampleStyleSheet()
    titolo = styles["Title"]
    cella = styles["BodyText"]
    cella.fontSize = 7
    cella.leading = 9
    flow = []
    for idx, (fonte, righe) in enumerate(fogli):
        if idx:
            flow.append(PageBreak())
        flow.append(Paragraph(f"Esportazione {escape(nome)} · {escape(fonte)}", titolo))
        colonne = list(righe[0].keys())
        corpo = [[Paragraph(escape(str(c)), cella) for c in colonne]]
        for r in righe:
            corpo.append([
                Paragraph(escape(str(r.get(c) if r.get(c) is not None else "")), cella)
                for c in colonne
            ])
        larghezza = (landscape(A4)[0] - 40) / max(len(colonne), 1)
        tabella = Table(corpo, repeatRows=1, colWidths=[larghezza] * len(colonne))
        tabella.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), "#E8EEF7"),
            ("GRID", (0, 0), (-1, -1), 0.25, "#BBBBBB"),
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ("TOPPADDING", (0, 0), (-1, -1), 2),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
        ]))
        flow.append(tabella)
    doc.build(flow)
    return out.getvalue()


@router.post("/pdf")
def export_pdf(payload: dict[str, Any]):
    """Esporta le stesse righe del pannello in un PDF impaginato."""
    nome, fogli = _fogli_da_payload(payload)
    try:
        pdf = _bytes_pdf(nome, fogli)
    except Exception as exc:
        raise _internal_error("Generazione PDF non riuscita", exc)
    filename = f"{nome}-{datetime.now().strftime('%Y%m%d-%H%M')}.pdf"
    logger.info("Export pdf %s: %d sezioni, %d righe", filename, len(fogli), sum(len(r) for _, r in fogli))
    return Response(content=pdf, media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@router.post("/bundle")
def export_bundle(payload: dict[str, Any]):
    """Un clic, un ZIP: Excel (un foglio per fonte) + PDF (una sezione per fonte)."""
    import io
    import zipfile

    nome, fogli = _fogli_da_payload(payload)
    try:
        xlsx = export_xlsx(dict(payload, nome=nome))
        pdf = _bytes_pdf(nome, fogli)
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            timestamp = datetime.now().strftime("%Y%m%d-%H%M")
            z.writestr(f"{nome}-{timestamp}.xlsx", xlsx.body)
            z.writestr(f"{nome}-{timestamp}.pdf", pdf)
        filename = f"{nome}-{timestamp}.zip"
        logger.info("Export bundle %s: %d fonti, %d righe", filename, len(fogli), sum(len(r) for _, r in fogli))
        return Response(content=out.getvalue(), media_type="application/zip",
                        headers={"Content-Disposition": f'attachment; filename="{filename}"'})
    except HTTPException:
        raise
    except Exception as exc:
        raise _internal_error("Generazione bundle non riuscita", exc)
