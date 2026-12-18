// Esportazioni: download blob, Excel multi-foglio via backend e PDF come
// screenshot della UI. html2canvas/jspdf restano import DINAMICI: entrano nel
// bundle solo al primo uso (Vite li code-splitte in chunk separati) e non
// appesantiscono il caricamento dell'app.
import { apiFetchBlob } from './api'

export function scaricaBlob(blob: Blob, nomeFile: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = nomeFile
  link.click()
  URL.revokeObjectURL(url)
}

// Export Excel multi-foglio: un foglio per fonte con i documenti confermati
// selezionati nel pannello.
export async function esportaExcel(
  fogli: { nome: string; righe: Record<string, unknown>[] }[],
  nome: string,
): Promise<void> {
  const blob = await apiFetchBlob('/api/export/xlsx', { fogli, nome })
  scaricaBlob(blob, `${nome}-${new Date().toISOString().slice(0, 10)}.xlsx`)
}

// PDF = screenshot reale dell'area content della UI, ridimensionato per A4 e
// diviso in pagine verticali quando la dashboard è più alta di una pagina.
export async function esportaPdfUi(): Promise<void> {
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([
    import('html2canvas'),
    import('jspdf'),
  ])
  const target = document.querySelector('main.content') as HTMLElement | null
  if (!target) throw new Error('area della UI non trovata')

  const canvas = await html2canvas(target, {
    scale: 2,
    useCORS: true,
    backgroundColor: '#F6F7FB',
    logging: false,
  })
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })
  const margine = 8
  const larghezza = 210 - margine * 2
  const altezzaPagina = 297 - margine * 2
  const scale = larghezza / canvas.width
  const altezzaTotale = canvas.height * scale
  const nPagine = Math.ceil(altezzaTotale / altezzaPagina)

  for (let pagina = 0; pagina < nPagine; pagina++) {
    if (pagina) pdf.addPage('a4', 'p')
    const yIniziale = (altezzaPagina / scale) * pagina
    const yFinale = Math.min((altezzaPagina / scale) * (pagina + 1), canvas.height)
    const ritaglio = document.createElement('canvas')
    ritaglio.width = canvas.width
    ritaglio.height = yFinale - yIniziale
    const ctx = ritaglio.getContext('2d')
    if (!ctx) throw new Error('canvas PDF non disponibile')
    ctx.fillStyle = '#F6F7FB'
    ctx.fillRect(0, 0, ritaglio.width, ritaglio.height)
    ctx.drawImage(
      canvas, 0, yIniziale, canvas.width, ritaglio.height,
      0, 0, canvas.width, ritaglio.height,
    )
    pdf.addImage(
      ritaglio.toDataURL('image/jpeg', 0.92), 'JPEG', margine, margine,
      larghezza, ritaglio.height * scale,
    )
  }
  scaricaBlob(
    pdf.output('blob'),
    `finanze-ui-${new Date().toISOString().slice(0, 10)}.pdf`,
  )
}
