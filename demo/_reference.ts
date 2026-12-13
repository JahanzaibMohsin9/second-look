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
