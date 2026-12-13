import { indexOfSlot, lowerBound } from './types.ts'
import type { Columns } from './types.ts'
import type { TradingClock } from './time.ts'

export interface FlipContext {
  /** Positive means earlier starts. */
  shift: number
  checked: number
  reversed: number
  excluded: number
  flat: number
  randomRate: number
}

/**
 * Look back at the same displacement, never at the best displacement per candle.
 * Compare the last 200 loaded standard starts before BOTH target windows.
 * Require published contiguous minutes in both windows. Flat pairs are not reversals.
 */
export function flipContext(bars: Columns, starts: readonly number[], clock: TradingClock, step: number,
  size: number, target: number, shift: number): FlipContext | null {
  const n = size / step
  if (!Number.isInteger(shift) || !shift || Math.abs(shift) >= n) return null
  const delta = shift * step
  const cutoff = Math.min(target, target - delta)
  let checked = 0, reversed = 0, flat = 0, excluded = 0
  for (let i = lowerBound(starts, cutoff) - 1; i >= 0 && checked + excluded < 200; i--) {
    const start = starts[i]
    const first = Math.min(start, start - delta)
    const end = Math.max(start, start - delta) + size
    if (end > cutoff) continue
    const base = indexOfSlot(bars.t, first)
    const last = base + n + Math.abs(shift) - 1
    if (base < 0 || bars.t[last] !== end - step || clock.openTime(first, end) !== end - first) {
      excluded++
      continue
    }
    let final = true
    for (let j = base; j <= last; j++) if (!bars.final[j]) { final = false; break }
    if (!final) { excluded++; continue }
    const a = bars.c[base + n - 1] - bars.o[base]
    const b = bars.c[last] - bars.o[base + Math.abs(shift)]
    checked++
    if (!a || !b) flat++
    else if ((a > 0) !== (b > 0)) reversed++
  }
  // Independent equal-variance normal steps: the shared fraction is correlation.
  // Opposite signs occupy angle / pi in the two-dimensional Gaussian projection.
  const randomRate = Math.acos(1 - Math.abs(shift) / n) / Math.PI
  return { shift, checked, reversed, excluded, flat, randomRate }
}

export interface PathBounds {
  start: number
  end: number
  have: number
  expected: number
  provisional: number
  /** Fractional change. Unknown if either endpoint is absent. */
  change: number | null
  /** Drawdown magnitudes as fractions, or null for missing or nonpositive prices. */
  minimum: number | null
  maximum: number | null
  /** Base bar responsible for the upper bound, including a possible within-bar fall. */
  peakTime: number | null
  troughTime: number | null
}

/**
 * Tight bounds on the maximum percentage drawdown compatible with the OHLC bars.
 * Low before high minimizes the fall, high before low maximizes it. Both paths
 * leave the same running peak for the next bar, so no path enumeration is needed.
 */
export function pathBounds(bars: Columns, clock: TradingClock, step: number, start: number, end: number): PathBounds {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start || start % step || end % step)
    throw new RangeError('Expected increasing base-bar boundaries in UTC milliseconds')
  let peak = 0, peakAt = start, minimum = 0, maximum = 0, have = 0, provisional = 0
  let peakTime = start, troughTime = start
  let positive = true
  const first = lowerBound(bars.t, start)
  const stop = lowerBound(bars.t, end)
  for (let i = first; i < stop; i++) {
    const t = bars.t[i]
    if (clock.isClosed(t)) continue
    have++
    if (!bars.final[i]) provisional++
    if (bars.l[i] <= 0) positive = false
    if (bars.o[i] > peak) { peak = bars.o[i]; peakAt = t }
    minimum = Math.max(minimum, (peak - bars.l[i]) / peak)
    if (bars.h[i] > peak) { peak = bars.h[i]; peakAt = t }
    minimum = Math.max(minimum, (peak - bars.c[i]) / peak)
    const fall = (peak - bars.l[i]) / peak
    if (fall > maximum) {
      maximum = fall
      peakTime = peakAt
      troughTime = t
    }
  }
  const expected = Math.round(clock.openTime(start, end) / step)
  const complete = have > 0 && have === expected && positive
  const endpoints = bars.t[first] === start && bars.t[stop - 1] === end - step &&
    !clock.isClosed(start) && !clock.isClosed(end - step) && bars.o[first] > 0
  return {
    start, end, have, expected, provisional,
    change: endpoints ? (bars.c[stop - 1] - bars.o[first]) / bars.o[first] : null,
    minimum: complete ? minimum : null, maximum: complete ? maximum : null,
    peakTime: complete && maximum ? peakTime : null, troughTime: complete && maximum ? troughTime : null,
  }
}
