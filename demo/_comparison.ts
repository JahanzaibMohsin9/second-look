import { explainShift } from 'second-look'
import type { ClockReading, ClockWindow } from '../src/index.ts'

const el = (id: string) => document.getElementById(id)!
const canvas = el('twins') as HTMLCanvasElement
const key = (n: number) => n > 0 ? 'up' : n < 0 ? 'down' : ''
const time = (t: number) => new Date(t).toISOString().slice(11, 16)
let current: ClockReading | null = null
let pair: ClockWindow[] = []

/** Freeze the scale across every possible alignment, even while scrubbing. */
export function drawPair(): void {
  if (!current || !canvas.clientWidth || !canvas.clientHeight) return
  const ratio = devicePixelRatio || 1
  const w = canvas.clientWidth, h = canvas.clientHeight
  canvas.width = Math.round(w * ratio)
  canvas.height = Math.round(h * ratio)
  const c = canvas.getContext('2d')!
  c.scale(ratio, ratio)
  const css = getComputedStyle(canvas)
  const ink = (name: string) => css.getPropertyValue('--' + name).trim()
  const valid = current.windows.filter(win => win.dir !== null)
  const hi = Math.max(...valid.map(win => win.h!))
  const lo = Math.min(...valid.map(win => win.l!))
  const y = (value: number) => hi === lo ? h / 2 : 6 + (h - 12) * (hi - value) / (hi - lo)
  c.fillStyle = ink('line')
  for (const a of [.2, .5, .8]) c.fillRect(0, Math.floor(a * h), w, 1)
  pair.forEach((win, i) => {
    const x = Math.round(w * (i ? .75 : .25))
    const thickness = Math.min(38, Math.floor(w / 7))
    if (win.dir === null) {
      c.font = 'bold 20px system-ui'
      c.textAlign = 'center'
      c.fillStyle = ink('amber')
      c.fillText('?', x, h / 2 + 7)
      return
    }
    c.fillStyle = ink(key(win.dir) || 'soft')
    c.fillRect(x - 1, y(win.h!), 2, Math.max(1, y(win.l!) - y(win.h!)))
    c.fillRect(x - thickness / 2, Math.min(y(win.o!), y(win.c!)), thickness, Math.max(2, Math.abs(y(win.c!) - y(win.o!))))
  })
}
new ResizeObserver(drawPair).observe(canvas)

export function compareWindows(reading: ClockReading, shifted: ClockWindow, precision: number): void {
  const standard = reading.windows[reading.n - 1 - reading.standard]
  current = reading
  pair = [standard, shifted]
  const amount = (v: number) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(precision)
  function value(id: string, n: number | null) {
    const node = el(id)
    node.textContent = n === null ? 'Unknown' : amount(n)
    node.className = n === null ? 'late' : key(n)
  }
  pair.forEach((win, i) => {
    const prefix = i ? 'shift' : 'normal'
    el(prefix + '-time').textContent = time(win.start) + '–' + time(win.end)
    value(prefix + '-move', win.dir === null ? null : win.c! - win.o!)
  })
  canvas.setAttribute('aria-label', pair.map((win, i) => (i ? 'Shifted' : 'Standard') +
    (win.dir === null ? ' unavailable' : ' open ' + win.o + ', high ' + win.h + ', low ' + win.l + ', close ' + win.c)).join('. '))
  drawPair()
  const effects = explainShift(standard, shifted, precision)
  const same = shifted.k === standard.k
  el('contributions').hidden = !effects || same
  const why = el('why'), cause = el('cause')
  if (!effects) {
    why.textContent = 'Comparison unavailable'
    cause.textContent = 'Both windows need a full set of elapsed minutes. Unknown starts stay hatched.'
    return
  }
  if (same) {
    why.textContent = 'Same start, same candle'
    cause.textContent = 'Choose another start on the strip to see which minutes enter and leave.'
    return
  }
  why.textContent = effects.reversed ? 'Why it flipped' : 'What changed'
  value('open-effect', effects.opening)
  value('close-effect', effects.closing)
  value('net-effect', effects.difference)
  const share = effects.openingShare
  cause.textContent = share === null
    ? effects.opening === 0 ? 'The open and close stayed the same.' : 'The open and close effects offset each other.'
    : Math.max(share, 100 - share) + '% of the difference came from the ' + (share >= 50 ? 'opening' : 'closing') + ' price.'
}

export function clearComparison(): void {
  current = null
  pair = []
}
