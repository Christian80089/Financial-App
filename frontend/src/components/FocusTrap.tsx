// Focus trap per i modali: il focus resta dentro il pannello (Tab/Shift+Tab
// ciclici), all'apertura parte dal primo elemento focusabile o dal dato
// focusFirst, Escape chiama onEsc e alla chiusura il focus torna all'elemento
// che aveva prima dell'apertura. Pattern WAI-ARIA "Dialog".
import React, { useEffect, useRef } from 'react'

const SELETTORE_FOCUSABILE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function FocusTrap({
  children,
  onEsc,
  focusFirst,
  labelledBy,
  className,
  onClick,
}: {
  children: React.ReactNode
  // Chiudi il modale con Escape (opzionale: passare undefined per non chiudere)
  onEsc?: () => void
  // Selettore/elemento che riceve il focus iniziale (default: primo focusabile)
  focusFirst?: string | HTMLElement
  labelledBy?: string
  className?: string
  // stopPropagation dei click interni: l'overlay sottostante chiude il modale
  onClick?: React.MouseEventHandler<HTMLDivElement>
}) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const node = ref.current
    if (!node) return
    const elementoPrecedente = document.activeElement as HTMLElement | null

    const primo =
      typeof focusFirst === 'string'
        ? (node.querySelector(focusFirst) as HTMLElement | null)
        : focusFirst ??
          (node.querySelector(SELETTORE_FOCUSABILE) as HTMLElement | null)
    primo?.focus()

    const keydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onEsc?.()
        return
      }
      if (e.key !== 'Tab') return
      const focusabili = Array.from(
        node.querySelectorAll<HTMLElement>(SELETTORE_FOCUSABILE),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement)
      if (focusabili.length === 0) return
      const primoEl = focusabili[0]
      const ultimoEl = focusabili[focusabili.length - 1]
      if (e.shiftKey && document.activeElement === primoEl) {
        e.preventDefault()
        ultimoEl.focus()
      } else if (!e.shiftKey && document.activeElement === ultimoEl) {
        e.preventDefault()
        primoEl.focus()
      } else if (!node.contains(document.activeElement)) {
        e.preventDefault()
        primoEl.focus()
      }
    }
    document.addEventListener('keydown', keydown, true)
    return () => {
      document.removeEventListener('keydown', keydown, true)
      elementoPrecedente?.focus?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div
      ref={ref}
      className={className}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      onClick={onClick}
    >
      {children}
    </div>
  )
}
