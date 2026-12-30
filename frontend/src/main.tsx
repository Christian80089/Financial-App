import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App'
import './index.css'

// Cache lato client (TanStack Query): stale-while-revalidate per le query di
// mount (fonti, badge revisione, abbonamento, probe admin/sessione/profilo),
// retry solo su errori transitori e refresh al rientro nella scheda.
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60 * 1000,
      refetchOnWindowFocus: true,
      retry: 1,
    },
  },
})

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>
)

// Service worker (PWA): registra /sw.js solo nella build di produzione,
// mai con il dev server di Vite (dove il file non esiste). Il worker non
// intercetta le chiamate /api/* (vedi frontend/public/sw.js).
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // registrazione fallita: l'app continua a funzionare normalmente
    })
  })
}