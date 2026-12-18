import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'url'
import path from 'path'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: path.resolve(__dirname, '../backend/static'),
    emptyOutDir: true,
    assetsDir: 'assets',
    // Suddivisione del bundle (chunk principale era ~539 KB minificati):
    // vendor pesanti in chunk propri (charts, react, vendor) per download
    // parallelo e cache di lunga durata; il chunk principale resta solo
    // codice app. jspdf/html2canvas sono import dinamici in lib/export.ts
    // e NON vanno assegnati a un chunk statico.
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined
          if (id.includes('jspdf') || id.includes('html2canvas')) return undefined
          if (
            id.includes('chart.js') ||
            id.includes('react-chartjs-2') ||
            id.includes('@kurzweg') ||
            id.includes('@nodelab')
          )
            return 'charts'
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react'
          return 'vendor'
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:8000',
        changeOrigin: true
      }
    }
  }
})