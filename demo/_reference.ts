import type { Bar } from '../src/index.ts'
import type { Scenario } from './_sim.ts'

/**
 * What the one-minute bars should be, worked out the slow and obvious way from the complete
 * list of trades. It imports no library code, so agreement with the chart means something.
 */
export function referenceBars(s: Scenario, now: number, correctionKnown = true): Bar[] {
  const bars = s.history.map((b) => ({ ...b }))
  for (let minute = s.start; minute < s.end && minute <= now; minute += 60_000) {
    const prices = s.trades.filter((t) => t.time === minute && t.at <= now).map((t) => t.price)
    if (!prices.length) continue
    bars.push({ time: minute, open: prices[0], high: Math.max(...prices), low: Math.min(...prices), close: prices[prices.length - 1] })
  }
  if (s.correction && correctionKnown && s.correction.at <= now) {
    const i = bars.findIndex((b) => b.time === s.correction!.bar.time)
    bars[i] = { ...s.correction.bar }
  }
  return bars
}

/** Starts of the candles that differ, including missing and extra ones. */
export function differences(expected: readonly Bar[], actual: readonly Bar[]): number[] {
  const left = new Map(actual.map((b) => [b.time, b]))
  const out: number[] = []
  for (const e of expected) {
    const a = left.get(e.time)
    left.delete(e.time)
    if (!a || a.open !== e.open || a.high !== e.high || a.low !== e.low || a.close !== e.close) out.push(e.time)
  }
  return [...out, ...left.keys()].sort((a, b) => a - b)
}

/** Recompute the four containing buckets with only one correction applied.
 * Partial coverage stays explicit. Never call an incomplete bucket unchanged. */
export function repairImpact(before: readonly Bar[], replacement: Bar, horizon: number) {
  const minute = 60_000
  const values = (bars: Bar[]) => ({
    open: bars[0].open, high: Math.max(...bars.map(b => b.high)),
    low: Math.min(...bars.map(b => b.low)), close: bars[bars.length - 1].close,
  })
  return [1, 5, 15, 60].map(n => {
    const start = Math.floor(replacement.time / (n * minute)) * n * minute
    const end = Math.min(horizon, start + n * minute)
    const expected = (end - start) / minute
    const bars = before.filter(b => b.time >= start && b.time < end)
    const patched = bars.filter(b => b.time !== replacement.time).concat(replacement).sort((a,b) => a.time - b.time)
    let effect: string
    if (bars.length !== expected) {
      effect = patched.length === expected ? 'Gap filled' : bars.length + ' → ' + patched.length + ' of ' + expected + ' min'
    } else {
      const a = values(bars)
      const b = values(patched)
      const changes = (['open', 'high', 'low', 'close'] as const).filter(k => a[k] !== b[k])
      effect = (a.close - a.open) * (b.close - b.open) < 0 ? 'Direction reversed' :
        changes.length ? 'Changed ' + changes.join(', ') : 'Unchanged'
    }
    const label = n === 60 ? '1h' : n + 'm'
    return { interval: end < start + n * minute ? label + ' · forming' : label, effect }
  })
}
