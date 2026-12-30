#!/usr/bin/env node
// Genera le icone PNG della PWA (financial-app) in frontend/public/icons/.
// Nessuna dipendenza: usa solo moduli nativi di Node (zlib, fs).
// Eseguito automaticamente da `npm run build:frontend` (vedi package.json).
//
// Design coerente con l'app: gradiente indaco (brand --brand #6366f1 verso
// #4f46e5) con barre bianche stile grafico entrate/uscite. Antialiasing via
// signed distance field (SDF) con copertura sub-pixel.

import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = resolve(__dirname, '../frontend/public/icons')

// ---------------------------------------------------------------- PNG encoder

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])))
  return Buffer.concat([len, typeBuf, data, crc])
}

function encodePNG(width, height, rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0 // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// --------------------------------------------------------------------- disegno

const clamp = (v, a, b) => Math.min(b, Math.max(a, v))

// SDF di un rettangolo arrotondato (p relativo al centro, b semi-assenze, r raggio).
function sdRoundRect(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r
  const qy = Math.abs(py) - by + r
  const ox = Math.max(qx, 0)
  const oy = Math.max(qy, 0)
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r
}

// Copertura [0..1] di un SDF: bordo morbido su ~1px.
const cover = (d) => clamp(0.5 - d, 0, 1)

const rgb = (hex) => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
]

const BG_TOP = rgb('#6366f1')
const BG_BOTTOM = rgb('#4f46e5')
const BAR = [255, 255, 255]

// Geometria delle barre in frazioni di lato (prima di contentScale):
// baseline al 70%, alte crescenti. Barre leggermente arrotondate.
const BARS = [
  { cx: 0.3125, h: 0.17 },
  { cx: 0.4375, h: 0.27 },
  { cx: 0.5625, h: 0.38 },
  { cx: 0.6875, h: 0.5 },
]
const BAR_W = 0.078
const BAR_R = 0.032
const BASELINE = 0.71

function drawIcon({ size, bgRadiusFrac, contentScale, file }) {
  const buf = Buffer.alloc(size * size * 4)
  const half = size / 2
  const outerR = bgRadiusFrac * size
  const s = contentScale

  for (let y = 0; y < size; y++) {
    // Gradiente verticale del fondo.
    const t = y / (size - 1)
    const bg = [
      Math.round(BG_TOP[0] + (BG_BOTTOM[0] - BG_TOP[0]) * t),
      Math.round(BG_TOP[1] + (BG_BOTTOM[1] - BG_TOP[1]) * t),
      Math.round(BG_TOP[2] + (BG_BOTTOM[2] - BG_TOP[2]) * t),
    ]

    for (let x = 0; x < size; x++) {
      const px = x - half + 0.5
      const py = y - half + 0.5

      // Fondo: rettangolo (arrotondato o full-bleed) con alpha ai bordi.
      // Full-bleed (raggio 0): il box copre mezzo pixel in più per evitare un
      // bordo semitrasparente sul pixel d'angolo (pixel center sul confine).
      const inset = bgRadiusFrac === 0 ? 0 : 0.5
      const alpha = cover(sdRoundRect(px, py, half - inset, half - inset, outerR))

      let r = bg[0]
      let g = bg[1]
      let b = bg[2]

      // Barre bianche (compositing sopra il gradiente).
      for (const bar of BARS) {
        const bx = (bar.cx - 0.5) * size
        const top = (BASELINE - bar.h * s) * size
        // Coordinate relative al centro (stesso spazio di px/py): la baseline
        // assoluta BASELINE*size va traslata di -half.
        const centerY = (BASELINE * size + top) / 2 - half
        const halfH = (BASELINE * size - top) / 2
        const d = sdRoundRect(px - bx, py - centerY, (BAR_W * s * size) / 2, halfH, BAR_R * s * size)
        const c = cover(d)
        if (c > 0) {
          r = Math.round(r + (BAR[0] - r) * c)
          g = Math.round(g + (BAR[1] - g) * c)
          b = Math.round(b + (BAR[2] - b) * c)
        }
      }

      const i = (y * size + x) * 4
      buf[i] = r
      buf[i + 1] = g
      buf[i + 2] = b
      buf[i + 3] = Math.round(alpha * 255)
    }
  }

  const png = encodePNG(size, size, buf)
  writeFileSync(resolve(OUT_DIR, file), png)
  console.log(`generata icons/${file} (${size}x${size}, ${png.length} byte)`)
}

mkdirSync(OUT_DIR, { recursive: true })

// Icone standard (angoli arrotondati, trasparenza esterna).
drawIcon({ size: 192, bgRadiusFrac: 0.225, contentScale: 1, file: 'icon-192.png' })
drawIcon({ size: 512, bgRadiusFrac: 0.225, contentScale: 1, file: 'icon-512.png' })
// Icona maskable: full-bleed, contenuto nel safe zone centrale (~80%).
drawIcon({ size: 512, bgRadiusFrac: 0, contentScale: 0.72, file: 'icon-maskable-512.png' })
// Apple touch icon: quadrato opaco pieno, contenuto leggermente ridotto.
drawIcon({ size: 180, bgRadiusFrac: 0, contentScale: 0.9, file: 'apple-touch-icon.png' })

console.log('Icone PWA generate in frontend/public/icons/')
