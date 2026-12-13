import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aggregate, emptyCandles, flipContext, pathBounds, steadiness, Series, TradingClock } from '../src/core/index.ts'
import { closuresFor } from '../server/market.mjs'

const M = 60_000
const clock = new TradingClock()
const bar = (i: number, o: number, h: number, l: number, c: number) => ({ t: i * M, o, h, l, c, v: null, final: true })

test('the same shift is compared only against earlier published non-target pairs', () => {
  const s = new Series({ stepMs: M })
  const bars = Array.from({ length: 20 }, (_, i) => bar(i, 10, 11, 9, i === 8 ? 9 : 11))
  s.reset(bars)
  const starts = [0, 5 * M, 10 * M, 15 * M]
  const get = (shift: number) => flipContext(s.columns, starts, clock, M, 5 * M, 15 * M, shift)
  const result = get(1)!
  assert.equal(result.checked, 1)
  assert.equal(result.reversed, 1)
  assert.equal(result.excluded, 1)
  assert.ok(Math.abs(result.randomRate - 0.20483) < 0.0001)
  assert.equal(get(0), null)
  assert.equal(get(-1)?.checked, 2)
  s.reset(bars.map((b, i) => i === 7 ? { ...b, final: false } : b))
  assert.equal(get(1)?.checked, 0)
  s.reset(bars.filter((_, i) => i !== 7))
  assert.equal(get(1)?.checked, 0)
})

test('a flat move never counts as a reversal and only 200 historical starts are checked', () => {
  const s = new Series({ stepMs: M })
  s.reset(Array.from({ length: 2000 }, (_, i) => bar(i, 10, 10, 10, 10)))
  const starts = aggregate(emptyCandles(5 * M), s.columns, M, clock).t
  const r = flipContext(s.columns, starts, clock, M, 5 * M, 1995 * M, 4)!
  assert.equal(r.checked, 200)
  assert.equal(r.flat, 200)
  assert.equal(r.reversed, 0)
})

test('the maximum drawdown bounds match exhaustive intrabar high/low permutations', () => {
  const s = new Series({ stepMs: M })
  for (let trial = 1; trial <= 50; trial++) {
    const bars = Array.from({ length: 6 }, (_, i) => {
      const o = 90 + (trial * 13 + i * 31) % 19
      const c = 90 + (trial * 7 + i * 5) % 23
      return bar(i, o, Math.max(o, c) + i, Math.min(o, c) - trial % 10, c)
    })
    s.reset(bars)
    const measured = pathBounds(s.columns, clock, M, 0, 6 * M)
    const possible = Array.from({ length: 64 }, (_, mask) => {
      const prices = bars.flatMap(({ o, h, l, c }, i) => mask & (1 << i) ? [o, h, l, c] : [o, l, h, c])
      let worst = 0
      for (let a = 0; a < prices.length; a++) for (let b = a + 1; b < prices.length; b++)
        worst = Math.max(worst, (prices[a] - prices[b]) / prices[a])
      return worst
    })
    assert.equal(measured.minimum, Math.min(...possible))
    assert.equal(measured.maximum, Math.max(...possible))
  }
})

test('one missing interior minute leaves endpoint return readable and suppresses drawdown', () => {
  const s = new Series({ stepMs: M })
  s.reset([bar(0, 100, 120, 90, 105), bar(2, 110, 110, 80, 90)])
  const get = () => pathBounds(s.columns, clock, M, 0, 3 * M)
  assert.equal(get().change, -0.1)
  assert.equal(get().maximum, null)
  assert.equal(get().minimum, null)
  assert.equal(get().have, 2)
  s.merge([bar(1, 105, 110, 100, 110)])
  assert.equal(get().minimum, 1 / 3)
  assert.equal(get().maximum, 1 / 3)
  assert.equal(get().peakTime, 0)
  assert.equal(get().troughTime, 2 * M)
  assert.throws(() => pathBounds(s.columns, clock, M, 2, 0))
})

test('the bell anchors a partial first page, DST, early closes and corrected history', () => {
  for (const [month, day, hour, minutes] of [[9, 14, 13, 390], [10, 27, 14, 210], [11, 14, 14, 390]]) {
    const open = Date.UTC(2026, month, day, hour, 30)
    const end = open + minutes * M
    const trading = new TradingClock(closuresFor('AAPL', open + 27 * M, end + 10 * M), true)
    const s = new Series({ stepMs: M })
    s.reset(Array.from({ length: minutes + 1 }, (_, i) => bar(open / M + i, 10, 11, 9, 10)))
    const candles = aggregate(emptyCandles(60 * M), s.columns, M, trading)
    assert.equal(candles.t[0], open)
    assert.equal(steadiness(s.columns, M, 60 * M, end - 30 * M, trading), null)
    assert.equal(candles.t.length, Math.ceil(minutes / 60))
    assert.equal(candles.full.at(-1), 30)
    assert.equal(candles.have.at(-1), 30)
    assert.equal(trading.end(candles.t.at(-1)!, 60 * M), end)
    assert.equal(trading.center(candles.t.at(-1)!, 60 * M), end - 15 * M)
    s.merge([bar(open / M + 62, 10, 22, 9, 11)])
    aggregate(candles, s.columns, M, trading, open + 62 * M)
    assert.equal(candles.h[1], 22)
    assert.deepEqual(candles, aggregate(emptyCandles(60 * M), s.columns, M, trading))
  }
})
