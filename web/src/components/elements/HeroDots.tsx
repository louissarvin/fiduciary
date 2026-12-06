import { useEffect, useRef } from 'react'
import { whenIntroDone } from '@/lib/intro'
import { prefersReducedMotion } from '@/utils/motion'

const GAP = 12
const REACH = 150
const LOGO = '/assets/logo-256.png'
const LOGO_RATIO = 1062 / 1354
const PAPER = '243,238,227'
const STAMP = '227,82,54'
const WAVE = 1
const POP = 0.7
const DISSOLVE = 0.7
/** Seconds the mark holds before dissolving; the headline starts rising at this point. */
export const HERO_HOLD = 2.3

interface Dot {
  x: number
  y: number
  wave: number
  pop: number
  gone: number
  cov: number
  stamp: boolean
}

const clamp = (v: number) => Math.min(1, Math.max(0, v))
const outCubic = (v: number) => 1 - (1 - v) ** 3
const outBack = (v: number) => 1 + 2.2 * (v - 1) ** 3 + 1.2 * (v - 1) ** 2

/**
 * Dot-matrix field that resolves into the logo mark: a wave of paper dots sweeps in, the dots
 * under the mark swell like a halftone, hold, then dissolve as the headline rises. Dots near the pointer swell too. One rAF loop, idle once
 * settled or offscreen; reduced motion draws the final state once.
 */
export default function HeroDots() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const still = prefersReducedMotion()
    let w = 0
    let h = 0
    let raf = 0
    let visible = true
    let cancelled = false
    let start = still ? -Infinity : Infinity
    let dots: Array<Dot> = []
    let loaded = false
    const pointer = { x: -9999, y: -9999, tx: -9999, ty: -9999, live: false }
    const logo = new Image()

    const layout = () => {
      const wide = w >= 1024
      const size = wide ? Math.min(w * 0.46, 560) : Math.min(w * 0.9, 380)
      const cx = wide ? w * 0.3 : w / 2
      const cy = wide ? h * 0.46 : h * 0.3
      const cols = Math.round(size / GAP)
      const rows = Math.round((size * LOGO_RATIO) / GAP)
      const gx0 = Math.round((cx - size / 2) / GAP)
      const gy0 = Math.round((cy - (size * LOGO_RATIO) / 2) / GAP)
      let cells: ImageData | null = null
      if (loaded) {
        const off = document.createElement('canvas')
        off.width = cols
        off.height = rows
        const o = off.getContext('2d', { willReadFrequently: true })
        o?.drawImage(logo, 0, 0, cols, rows)
        cells = o?.getImageData(0, 0, cols, rows) ?? null
      }
      dots = []
      for (let gy = 0; gy * GAP < h; gy++) {
        for (let gx = 0; gx * GAP < w; gx++) {
          const x = gx * GAP + GAP / 2
          const y = gy * GAP + GAP / 2
          const i = gx - gx0
          const j = gy - gy0
          let cov = 0
          let stamp = false
          if (cells && i >= 0 && j >= 0 && i < cols && j < rows) {
            const p = (j * cols + i) * 4
            cov = Math.min(1, (cells.data[p + 3] / 255) * 2.2)
            stamp = cells.data[p] > 180 && cells.data[p + 2] < 150
          }
          dots.push({
            x,
            y,
            wave: (x / w) * WAVE + Math.random() * 0.2,
            pop: 0.4 + (Math.hypot(x - cx, y - cy) / size) * 1.1,
            gone: HERO_HOLD + (x / w) * 0.5,
            cov: cov > 0.08 ? cov : 0,
            stamp,
          })
        }
      }
    }

    const draw = () => {
      const t = (performance.now() - start) / 1000
      ctx.clearRect(0, 0, w, h)
      for (const d of dots) {
        const seen = outCubic(clamp((t - d.wave) / 0.5))
        if (seen === 0) continue
        const dist = Math.hypot(d.x - pointer.x, d.y - pointer.y)
        const k = dist < REACH ? (1 - dist / REACH) ** 2 : 0
        let r = 0.9 + k * 2.4
        let alpha = (0.09 + k * 0.8) * seen
        let rgb = PAPER
        if (d.cov) {
          const hold = 1 - outCubic(clamp((t - d.gone) / DISSOLVE))
          const p = (t >= d.pop ? outBack(clamp((t - d.pop) / POP)) : 0) * hold
          const sq = Math.sqrt(d.cov)
          r += p * (0.4 + 2.6 * sq)
          alpha = Math.min(0.95, alpha + p * (0.2 + 0.7 * sq))
          if (d.stamp && p > 0.01) rgb = STAMP
        }
        ctx.fillStyle = `rgba(${rgb},${alpha})`
        ctx.beginPath()
        ctx.arc(d.x, d.y, Math.min(r, GAP * 0.45) * seen, 0, Math.PI * 2)
        ctx.fill()
      }
    }

    const busy = () =>
      performance.now() - start < (HERO_HOLD + 0.5 + DISSOLVE) * 1000 + 100
    const loop = () => {
      pointer.x += (pointer.tx - pointer.x) * 0.2
      pointer.y += (pointer.ty - pointer.y) * 0.2
      draw()
      const settled =
        Math.abs(pointer.tx - pointer.x) + Math.abs(pointer.ty - pointer.y) <
        0.5
      raf =
        visible &&
        !document.hidden &&
        start !== Infinity &&
        (busy() || pointer.live || !settled)
          ? requestAnimationFrame(loop)
          : 0
    }
    const wake = () => {
      if (!raf && visible) raf = requestAnimationFrame(loop)
    }

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      w = canvas.clientWidth
      h = canvas.clientHeight
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      layout()
      draw()
      wake()
    }

    const onMove = (e: PointerEvent) => {
      if (still || e.pointerType === 'touch') return
      const r = canvas.getBoundingClientRect()
      const inside =
        e.clientY >= r.top &&
        e.clientY <= r.bottom &&
        e.clientX >= r.left &&
        e.clientX <= r.right
      pointer.live = inside
      if (!inside) {
        pointer.x = pointer.tx = -9999
        pointer.y = pointer.ty = -9999
        draw()
        return
      }
      pointer.tx = e.clientX - r.left
      pointer.ty = e.clientY - r.top
      if (pointer.x < -1000) {
        pointer.x = pointer.tx
        pointer.y = pointer.ty
      }
      wake()
    }

    logo.onload = () => {
      if (cancelled) return
      loaded = true
      resize()
    }
    logo.src = LOGO
    resize()
    if (!still) {
      void whenIntroDone().then(() => {
        if (cancelled) return
        start = performance.now()
        wake()
      })
    }
    const ro = new ResizeObserver(resize)
    ro.observe(canvas)
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting
      if (visible) wake()
    })
    io.observe(canvas)
    window.addEventListener('pointermove', onMove, { passive: true })
    return () => {
      cancelled = true
      logo.onload = null
      cancelAnimationFrame(raf)
      ro.disconnect()
      io.disconnect()
      window.removeEventListener('pointermove', onMove)
    }
  }, [])

  return (
    <canvas
      ref={ref}
      aria-hidden
      className="pointer-events-none absolute inset-0 size-full"
    />
  )
}
