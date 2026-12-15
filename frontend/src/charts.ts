import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  ArcElement,
  BarController,
  LineController,
  DoughnutController,
  Title,
  Tooltip,
  Legend,
} from 'chart.js'
import { Bar, Doughnut, Line } from 'react-chartjs-2'
import { eur } from './lib/format'

export type { ChartData, ChartOptions } from 'chart.js'
export { Bar, Doughnut, Line }

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  ArcElement,
  BarController,
  LineController,
  DoughnutController,
  Title,
  Tooltip,
  Legend,
)

// Valori dentro le fette della ciambella SOLO se lo spazio radiale e angolare
// è sufficiente (attivato per dataset con sliceValues=true).
const sliceValueLabels = {
  id: 'sliceValueLabels',
  afterDatasetsDraw(chart: any) {
    if (chart?.data?.datasets?.[0]?.sliceValues !== true) return
    const ctx = chart.ctx
    const meta = chart.getDatasetMeta(0)
    if (!ctx || !meta?.data?.length) return
    const values = chart.data.datasets[0].data as number[]
    meta.data.forEach((element: any, i: number) => {
      const value = values?.[i]
      if (!Number.isFinite(value) || value <= 0) return
      const { startAngle, endAngle, innerR, outerR, x, y } = element ?? {}
      if (![startAngle, endAngle, innerR, outerR, x, y].every(Number.isFinite)) return
      const start = startAngle
      const end = endAngle
      const midR = (innerR + outerR) / 2
      const span = Math.abs(end - start)
      const label = eur(value)
      ctx.font = '600 11px Segoe UI, system-ui, sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      const width = ctx.measureText(label).width
      // L'etichetta deve stare sia lungo il raggio sia lungo l'arco centrale.
      if (outerR - innerR < width + 12 || span * midR < width + 10) return
      const midAngle = (start + end) / 2
      const px = x + Math.cos(midAngle) * midR
      const py = y + Math.sin(midAngle) * midR
      ctx.fillStyle = 'rgba(17,24,39,0.85)'
      ctx.fillText(label, px, py)
    })
  },
}
ChartJS.register(sliceValueLabels)
