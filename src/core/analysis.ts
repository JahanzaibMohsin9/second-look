import { floorTo, indexOfSlot } from './types.ts'
import type { Columns, Direction } from './types.ts'
import type { TradingClock } from './time.ts'

/**
 * Shift the Clock: the same minutes, grouped from a different starting point.
 *
 * For a pinned minute p and a candle of N base bars there are exactly N windows that
 * contain p: [p - k, p - k + N) for k = 0 … N-1. The exchange's candle is one of them.
 * These functions describe how much a candle depends on where the clock was started.
 * They say nothing about where the price goes next.
 */

export type WindowStatus = 'ok' | 'missing' | 'future' | 'session'

export interface ClockWindow {
  /** Base bars the window starts before the pin. */
  k: number
  start: number
  end: number
  status: WindowStatus
  /** Present only when status is 'ok'. */
  o: number | null
  h: number | null
  l: number | null
  c: number | null
  dir: Direction | null
  /** Built at least partly from live quotes the provider has not yet published as bars. */
  provisional: boolean
  /** Slots that would have to arrive before this window can be read. */
  missing: number[]
}

export interface ClockReading {
  pin: number
  n: number
  /** k of the window that matches the interval the exchange uses. */
  standard: number
  /** Ordered from the earliest window to the latest. */
  windows: ClockWindow[]
  up: number
  down: number
  flat: number
  unknown: number
}

const sign = (n: number): Direction => (n > 0 ? 1 : n < 0 ? -1 : 0)

export function readClock(bars: Columns, stepMs: number, intervalMs: number, clock: TradingClock, pin: number, now: number): ClockReading {
  const n = Math.round(intervalMs / stepMs)
  const slot = floorTo(pin, stepMs)
  const windows: ClockWindow[] = []
  let up = 0
  let down = 0
  let flat = 0
  for (let k = n - 1; k >= 0; k--) {
    const start = slot - k * stepMs
    const end = start + intervalMs
    const w: ClockWindow = { k, start, end, status: 'ok', o: null, h: null, l: null, c: null, dir: null, provisional: false, missing: [] }
    windows.push(w)
    if (clock.openTime(start, end) < intervalMs) {
      w.status = 'session'
      continue
    }
    if (end > now) {
      w.status = 'future'
      continue
    }
    let high = -Infinity
    let low = Infinity
    let first = -1
    let last = -1
    for (let s = start; s < end; s += stepMs) {
      const i = indexOfSlot(bars.t, s)
      if (i < 0) {
        w.missing.push(s)
        continue
      }
      if (first < 0) first = i
      last = i
      if (bars.h[i] > high) high = bars.h[i]
      if (bars.l[i] < low) low = bars.l[i]
      if (!bars.final[i]) w.provisional = true
    }
    if (w.missing.length) {
      w.status = 'missing'
      continue
    }
    w.o = bars.o[first]
    w.c = bars.c[last]
    w.h = high
    w.l = low
    w.dir = sign(w.c - w.o)
    if (w.dir > 0) up++
    else if (w.dir < 0) down++
    else flat++
  }
  return { pin: slot, n, standard: Math.round((slot - clock.bucket(slot, intervalMs)) / stepMs), windows, up, down, flat, unknown: n - up - down - flat }
}

export interface Steadiness {
  /** Windows that could be read, the standard one included. */
  read: number
  /** Of those, how many share the standard candle's direction. */
  agree: number
}

/**
 * For the candle starting at `bucket`, how many of the N windows that contain its opening
 * bar point the same way. All of them end no later than the candle itself, so this never
 * uses a price the reader could not have had at the close.
 *
 * Constant work per window: the data is sorted and unique, so a window is complete
 * exactly when its last slot sits N-1 places after its first.
 */
export function steadiness(bars: Columns, stepMs: number, intervalMs: number, bucket: number, clock?: TradingClock): Steadiness | null {
  const n = Math.round(intervalMs / stepMs)
  if (n < 2) return null
  const base = indexOfSlot(bars.t, bucket)
  if (base < 0) return null
  const complete = (first: number): boolean => first >= 0 && first + n - 1 < bars.t.length && bars.t[first + n - 1] === bars.t[first] + (n - 1) * stepMs
  if (!complete(base) || clock && clock.openTime(bucket, bucket + intervalMs) !== intervalMs) return null
  const own = sign(bars.c[base + n - 1] - bars.o[base])
  let read = 1
  let agree = 1
  for (let k = 1; k < n; k++) {
    if (clock?.isClosed(bucket - k * stepMs)) break
    const first = base - k
    if (first < 0 || bars.t[first] !== bucket - k * stepMs || !complete(first)) continue
    read++
    if (sign(bars.c[first + n - 1] - bars.o[first]) === own) agree++
  }
  return { read, agree }
}

/** Decompose the change in close minus open. Work in whole price units before subtracting. */
export function explainShift(standard: ClockWindow, shifted: ClockWindow, precision = 0) {
  if (standard.dir === null || shifted.dir === null) return null
  const scale = 10 ** precision
  const opening = Math.round(standard.o! * scale) - Math.round(shifted.o! * scale)
  const closing = Math.round(shifted.c! * scale) - Math.round(standard.c! * scale)
  return {
    opening: opening / scale, closing: closing / scale, difference: (opening + closing) / scale,
    reversed: standard.dir * shifted.dir === -1,
    // A share of the net change is misleading if the two effects cancel.
    openingShare: opening * closing < 0 || opening + closing === 0 ? null : Math.round(100 * opening / (opening + closing)),
  }
}
