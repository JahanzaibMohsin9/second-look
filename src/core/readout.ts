import { missingIn } from './candles.ts'
import type { Candles } from './candles.ts'
import { formatPrice, formatSigned } from './price.ts'
import type { Face, Measure, Scene, Tone } from './scene.ts'
import type { TradingClock } from './time.ts'
import { indexOfSlot } from './types.ts'

interface Part {
  s: string
  tone: Tone
  face: Face
  w: number
}

export interface ReadoutInput {
  candles: Candles
  /** Candle under the pointer, or null for the newest one. */
  bucket: number | null
  stepMs: number
  clock: TradingClock
  now: number
  precision: number
  /** Largest price on the axis. Reserves the column width. */
  widest: number
  width: number
  measure: Measure
  offline: boolean
}

/**
 * Open, high, low, close and what is known about them, in the top left corner.
 * Columns have a fixed width, so changing digits never push their neighbours around.
 */
export function buildReadout(r: ReadoutInput): Scene {
  const { candles, bucket, measure } = r
  const i = bucket === null ? candles.t.length - 1 : indexOfSlot(candles.t, bucket)
  const rows: Part[][] = []

  if (i < 0) {
    if (bucket === null || bucket < candles.t[0] || bucket > candles.t[candles.t.length - 1]) return []
    const s = r.clock.isClosed(bucket) ? 'Market closed' : r.offline ? 'No data. The feed was disconnected.' : 'No data received for this time'
    rows.push([{ s, tone: 'text', face: 'body', w: 0 }])
  } else {
    const o = candles.o[i]
    const c = candles.c[i]
    const tone: Tone = c > o ? 'up' : c < o ? 'down' : 'flat'
    const price = (n: number): string => formatPrice(n, r.precision)
    const column = measure(price(Math.round(r.widest)).replace(/\d/g, '0'), 'body') + 12
    const cell = (name: string, n: number): Part[] => [
      { s: name, tone: 'muted', face: 'body', w: measure(name, 'body') + 5 },
      { s: price(n), tone, face: 'body', w: column },
    ]
    const cells = [cell('O', o), cell('H', candles.h[i]), cell('L', candles.l[i]), cell('C', c)]
    const full = cells.flat().reduce((sum, part) => sum + part.w, 0)
    if (full <= r.width - 24) rows.push(cells.flat())
    else rows.push(cells.slice(0, 2).flat(), cells.slice(2).flat())

    const percent = o ? Math.round(((c - o) / Math.abs(o)) * 10000) : 0
    const change = `${formatSigned(c - o, r.precision)} (${formatSigned(percent, 2)}%)`
    const notes: Part[] = [{ s: change, tone, face: 'body', w: measure(change, 'body') + 12 }]
    const note = (s: string): void => {
      notes.push({ s, tone: 'muted', face: 'body', w: measure(s, 'body') + 12 })
    }
    if (candles.intervalMs > r.stepMs) {
      const missing = missingIn(candles, i, r.stepMs, r.clock, r.now)
      if (missing) note(`${candles.have[i]} of ${candles.have[i] + missing} bars`)
      else if (r.clock.end(candles.t[i], candles.intervalMs) > r.now) note('forming')
    }
    if (candles.v[i] !== null) note(`Vol ${formatPrice(candles.v[i]!, 0)}`)
    rows.push(notes)
  }

  const scene: Scene = []
  rows.forEach((row, line) => {
    let x = 12
    for (const part of row) {
      scene.push({ op: 'text', tone: part.tone, face: part.face, align: 'left', items: [{ x, y: 18 + line * 18, s: part.s }] })
      x += part.w
    }
  })
  return scene
}
