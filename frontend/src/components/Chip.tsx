import type { ReactNode } from 'react'

// Chip di filtro riutilizzabile (fornitori/forniture nelle dashboard, fonti
// nei pannelli modali): pill attivabile con bordo e colore accesi quando attiva.
// Estratta da App.tsx (split del monolite).
export function Chip({
  active,
  color,
  onClick,
  children,
}: {
  active: boolean
  color?: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      className={`chip${active ? ' chip-active' : ''}`}
      style={active && color ? { borderColor: color, color: color } : undefined}
      onClick={onClick}
    >
      {children}
    </button>
  )
}
