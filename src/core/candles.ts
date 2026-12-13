import { floorTo, lowerBound } from './types.ts'
import type { Columns } from './types.ts'
import type { TradingClock } from './time.ts'

/** Candles of the chosen interval, derived from base bars. Never stored by the host. */
export interface Candles {
  intervalMs: number
  t: number[]
  o: number[]
  h: number[]
  l: number[]
  c: number[]
  v: (number | null)[]
  /** Base bars present. */
  have: number[]
  lastSlot: number[]
  /** Base bars a full candle holds, with declared closures already removed. */
  full: number[]
  /** true when every base bar in the candle has been published by the provider. */
  final: boolean[]
}

export const emptyCandles = (intervalMs: number): Candles => ({
  intervalMs, t: [], o: [], h: [], l: [], c: [], v: [], have: [], lastSlot: [], full: [], final: [],
})

/**
 * Rebuild candles from the bucket containing `from` to the end.
 *
 * Parents are always recomputed from their children. Patching a parent in place is
 * faster but wrong: when a correction lowers a child's high, the parent's high has
 * to be able to shrink.
 */
export function aggregate(out: Candles, bars: Columns, stepMs: number, clock: TradingClock, from = -Infinity): Candles {
  const size = out.intervalMs
  const start = from === -Infinity ? -Infinity : clock.bucket(from, size)
  const keep = start === -Infinity ? 0 : lowerBound(out.t, start)
  for (const key of ['t', 'o', 'h', 'l', 'c', 'v', 'have', 'lastSlot', 'full', 'final'] as const) out[key].length = keep
  for (let i = start === -Infinity ? 0 : lowerBound(bars.t, start); i < bars.t.length; i++) {
    if (clock.sessionAligned && clock.isClosed(bars.t[i])) continue
    const bucket = clock.bucket(bars.t[i], size)
    const n = out.t.length - 1
    if (n >= 0 && out.t[n] === bucket) {
      if (bars.h[i] > out.h[n]) out.h[n] = bars.h[i]
      if (bars.l[i] < out.l[n]) out.l[n] = bars.l[i]
      out.c[n] = bars.c[i]
      const v = bars.v[i]
      if (v !== null) out.v[n] = (out.v[n] ?? 0) + v
      out.have[n]++
      out.lastSlot[n] = bars.t[i]
      if (!bars.final[i]) out.final[n] = false
      continue
    }
    out.t.push(bucket)
    out.o.push(bars.o[i])
    out.h.push(bars.h[i])
    out.l.push(bars.l[i])
    out.c.push(bars.c[i])
    out.v.push(bars.v[i])
    out.have.push(1)
    out.lastSlot.push(bars.t[i])
    out.full.push(Math.round(clock.openTime(bucket, clock.end(bucket, size)) / stepMs))
    out.final.push(bars.final[i])
  }
  return out
}

/** Base bars that should exist by `now` but do not. */
export function missingIn(candles: Candles, i: number, stepMs: number, clock: TradingClock, now: number): number {
  const start = candles.t[i]
  const close = clock.end(start, candles.intervalMs)
  const end = Math.min(close, floorTo(now, stepMs))
  if (end >= close) return Math.max(0, candles.full[i] - candles.have[i])
  // Only a completed slot can satisfy the count of elapsed minutes.
  const completed = candles.have[i] - Number(candles.lastSlot[i] === end)
  return Math.max(0, Math.round(clock.openTime(start, Math.max(start, end)) / stepMs) - completed)
}

export interface Gap {
  start: number
  end: number
  /** 'offline' when it overlaps a reported disconnect, otherwise the cause is unknown. */
  cause: 'offline' | 'unknown'
}

/** Holes between consecutive base bars in [from, to), declared closures excluded. */
export function findGaps(bars: Columns, stepMs: number, clock: TradingClock, offline: readonly { start: number; end: number }[], from: number, to: number): Gap[] {
  const gaps: Gap[] = []
  const first = Math.max(1, lowerBound(bars.t, from))
  for (let i = first; i < bars.t.length && bars.t[i - 1] < to; i++) {
    const start = bars.t[i - 1] + stepMs
    const end = bars.t[i]
    if (end <= start || clock.openTime(start, end) <= 0) continue
    const cause = offline.some((o) => o.start < end && o.end > start) ? 'offline' : 'unknown'
    gaps.push({ start, end, cause })
  }
  return gaps
}
