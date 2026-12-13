/**
 * Plain data shared by every layer. Nothing here knows about a browser.
 *
 * Conventions used throughout the core:
 *  - time is UTC epoch milliseconds, ranges are [start, end)
 *  - prices are integers: the decimal price multiplied by 10^precision
 *  - a "slot" is the start time of one base bar (one minute by default)
 */

/** Column storage for bars, sorted by `t`, one entry per slot. */
export interface Columns {
  t: number[]
  o: number[]
  h: number[]
  l: number[]
  c: number[]
  v: (number | null)[]
  /** true when the provider has published this bar, false while it is built from quotes. */
  final: boolean[]
}

export interface BarValues {
  o: number
  h: number
  l: number
  c: number
  v: number | null
  final: boolean
}

/** A time range in which no trading is scheduled. Only the host can declare one. */
export interface Closure {
  start: number
  end: number
}

export type Direction = -1 | 0 | 1

export type Reject =
  | 'not-finite'
  | 'misaligned'
  | 'bad-ohlc'
  | 'conflict'
  | 'stale-revision'
  | 'superseded'

export interface Diagnostic {
  reason: Reject
  slot: number
  detail: string
}

export const emptyColumns = (): Columns => ({ t: [], o: [], h: [], l: [], c: [], v: [], final: [] })

/** First index whose time is >= `time`. */
export function lowerBound(t: readonly number[], time: number): number {
  let lo = 0
  let hi = t.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (t[mid] < time) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Index of an exact slot, or -1. */
export function indexOfSlot(t: readonly number[], slot: number): number {
  const i = lowerBound(t, slot)
  return i < t.length && t[i] === slot ? i : -1
}

export const floorTo = (time: number, step: number): number => Math.floor(time / step) * step
