import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Series } from '../src/core/series.ts'
import type { BarInput, Quote } from '../src/core/series.ts'
import { TradingClock, civil, timeTicks } from '../src/core/time.ts'
import { aggregate, emptyCandles, findGaps, missingIn } from '../src/core/candles.ts'
import { explainShift, readClock, steadiness } from '../src/core/analysis.ts'
import { PriceScale, formatPrice, holdRange, priceTicks } from '../src/core/price.ts'

const M = 60_000
const open247 = new TradingClock()

/** Small seeded generator, so every failure can be replayed from its seed. */
function random(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let z = s
    z = Math.imul(z ^ (z >>> 15), z | 1)
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61)
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296
  }
}

const bar = (minute: number, o: number, h: number, l: number, c: number, extra: Partial<BarInput> = {}): BarInput =>
  ({ t: minute * M, o, h, l, c, v: null, final: true, ...extra })
const q = (minute: number, price: number, seq: number, epoch = 1): Quote => ({ sourceMs: minute * M, price, epoch, seq })
const snapshot = (s: Series): string => JSON.stringify(s.columns)

test('duplicated and shuffled quotes build the same bars as clean ones, 1000 seeds', () => {
  for (let seed = 1; seed <= 1000; seed++) {
    const r = random(seed)
    const quotes: Quote[] = []
    for (let i = 0; i < 60; i++) quotes.push(q(Math.floor(i / 12), 1000 + Math.floor(r() * 50), i))
    const clean = new Series({ stepMs: M })
    for (const x of quotes) clean.quote(x)
    // Independent reference: sort first, then fold. Two copies of one algorithm could share a bug.
    for (let minute = 0; minute < 5; minute++) {
      const p = quotes.filter((x) => x.sourceMs === minute * M).map((x) => x.price)
      assert.deepEqual(clean.valuesAt(minute * M), { o: p[0], h: Math.max(...p), l: Math.min(...p), c: p.at(-1), v: null, final: false })
    }
    const messy = [...quotes, ...quotes.filter(() => r() < 0.4)]
    for (let i = messy.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      [messy[i], messy[j]] = [messy[j], messy[i]]
    }
    const dirty = new Series({ stepMs: M })
    for (const x of messy) dirty.quote(x)
    assert.equal(snapshot(dirty), snapshot(clean), `seed ${seed}`)
  }
})

test('A, B, A at one timestamp keeps the second A as the close', () => {
  const s = new Series({ stepMs: M })
  s.quote(q(0, 100, 1))
  s.quote(q(0, 105, 2))
  s.quote(q(0, 100, 3))
  assert.equal(s.valuesAt(0)?.c, 100)
  assert.equal(s.valuesAt(0)?.h, 105)
})

test('a late quote changes the extremes of its own minute and never a newer close', () => {
  const s = new Series({ stepMs: M })
  s.quote(q(0, 100, 1))
  s.quote(q(1, 110, 3))
  s.quote(q(0, 90, 2))
  assert.deepEqual([s.valuesAt(0)?.l, s.valuesAt(0)?.c, s.valuesAt(M)?.c], [90, 90, 110])
})

test('quotes cannot downgrade a published bar, published bars can shrink a high', () => {
  const s = new Series({ stepMs: M })
  s.quote(q(0, 100, 1))
  s.quote(q(0, 150, 2))
  s.merge([bar(0, 100, 120, 95, 110)])
  assert.equal(s.quote(q(0, 500, 3)), false)
  assert.deepEqual(s.valuesAt(0), { o: 100, h: 120, l: 95, c: 110, v: null, final: true })
  const candles = aggregate(emptyCandles(5 * M), s.columns, M, open247)
  assert.equal(candles.h[0], 120)
})

test('revisions: stale is ignored, equal revision with different values is a conflict', () => {
  const s = new Series({ stepMs: M })
  s.merge([bar(0, 1, 2, 1, 2, { revision: 5 })])
  assert.equal(s.merge([bar(0, 1, 9, 1, 9, { revision: 4 })]), 0)
  assert.equal(s.merge([bar(0, 1, 9, 1, 9, { revision: 5 })]), 0)
  assert.equal(s.merge([bar(0, 1, 3, 1, 3, { revision: 6 })]), 1)
  assert.deepEqual(s.diagnostics.map((d) => d.reason), ['stale-revision', 'conflict'])
})

test('bad input is refused with a reason and changes nothing', () => {
  const s = new Series({ stepMs: M })
  s.merge([bar(0, 5, 4, 1, 2), { ...bar(1, 1, 1, 1, 1), t: 61_000 }, bar(2, NaN, 1, 1, 1)])
  assert.equal(s.size, 0)
  assert.deepEqual(s.diagnostics.map((d) => d.reason), ['bad-ohlc', 'misaligned', 'not-finite'])
})

test('large and small merges agree', () => {
  const r = random(7)
  const bars = Array.from({ length: 400 }, (_, i) => bar(i, 100, 110 + Math.floor(r() * 5), 90, 100 + Math.floor(r() * 9)))
  const big = new Series({ stepMs: M })
  big.merge(bars.filter((_, i) => i % 3 === 0))
  big.merge(bars)
  const small = new Series({ stepMs: M })
  for (const b of [...bars].reverse()) small.merge([b])
  assert.equal(snapshot(big), snapshot(small))
})

test('incremental candles equal a full rebuild after random late changes', () => {
  const r = random(11)
  const s = new Series({ stepMs: M })
  s.reset(Array.from({ length: 500 }, (_, i) => bar(i, 100, 110, 90, 105)))
  const live = emptyCandles(15 * M)
  for (let i = 0; i < 300; i++) {
    const c = 91 + Math.floor(r() * 18)
    s.merge([bar(Math.floor(r() * 520), 100, 110 + Math.floor(r() * 20), 90 - Math.floor(r() * 20), c)])
    aggregate(live, s.columns, M, open247, s.dirtyFrom)
    s.dirtyFrom = Infinity
    assert.deepEqual(live, aggregate(emptyCandles(15 * M), s.columns, M, open247))
  }
})

test('as seen: an earlier painted state is restored exactly, later minutes excluded', () => {
  const r = random(3)
  const s = new Series({ stepMs: M })
  s.reset([bar(0, 100, 110, 90, 100)])
  s.observe(1000)
  const frames: [number, string][] = [[1000, snapshot(s)]]
  for (let i = 1; i < 400; i++) {
    const at = 1000 + i * 1000
    if (r() < 0.8) s.quote(q(1 + Math.floor(i / 60), 100 + Math.floor(r() * 30), i))
    if (r() < 0.1) s.merge([bar(Math.floor(r() * 4), 100, 140, 80, 120 + Math.floor(r() * 9))])
    s.observe(at)
    frames.push([at, snapshot(s)])
  }
  for (const [at, expected] of frames) assert.equal(JSON.stringify(s.asOf(at)), expected, `at ${at}`)
  assert.equal(s.asOf(999), null, 'a moment before the first paint is unavailable, not guessed')
})

test('as seen: evicted evidence becomes unavailable instead of wrong', () => {
  const s = new Series({ stepMs: M, journalLimit: 10 })
  s.reset([bar(0, 1, 1, 1, 1)])
  s.observe(0)
  const frames: [number, string][] = []
  for (let i = 1; i <= 50; i++) {
    s.quote(q(1, 100 + i, i))
    s.observe(i)
    frames.push([i, snapshot(s)])
  }
  let available = 0
  for (const [at, expected] of frames) {
    const seen = s.asOf(at)
    if (!seen) continue
    available++
    assert.equal(JSON.stringify(seen), expected)
  }
  assert.ok(available >= 10 && available < 50)
})

test('older history extends the context without being reported as a correction', () => {
  const s = new Series({ stepMs: M })
  s.reset([bar(100, 1, 1, 1, 1)])
  s.observe(0)
  s.merge(Array.from({ length: 90 }, (_, i) => bar(i, 2, 2, 2, 2)))
  s.observe(1)
  assert.deepEqual(s.changedSince(0), [])
})

test('shift the clock: every omitted minute blocks exactly the windows that need it', () => {
  const r = random(21)
  const minutes = Array.from({ length: 29 }, (_, i) => bar(i, 100 + Math.floor(r() * 9), 120, 90, 100 + Math.floor(r() * 9)))
  for (let gone = 0; gone < 29; gone++) {
    const s = new Series({ stepMs: M })
    s.reset(minutes.filter((_, i) => i !== gone))
    const reading = readClock(s.columns, M, 15 * M, open247, 14 * M, 1e12)
    for (const w of reading.windows) {
      const needs = gone * M >= w.start && gone * M < w.end
      assert.equal(w.status, needs ? 'missing' : 'ok')
      assert.deepEqual(w.missing, needs ? [gone * M] : [])
    }
    assert.equal(reading.up + reading.down + reading.flat + reading.unknown, 15)
  }
})

test('shift the clock: windows that have not finished stay unknown', () => {
  const s = new Series({ stepMs: M })
  s.reset(Array.from({ length: 29 }, (_, i) => bar(i, 1, 2, 1, 2)))
  const reading = readClock(s.columns, M, 15 * M, open247, 14 * M, 20 * M)
  assert.deepEqual(reading.windows.filter((w) => w.status === 'future').map((w) => w.k), [8, 7, 6, 5, 4, 3, 2, 1, 0])
})

test('steadiness agrees with the full reading pinned at the opening minute', () => {
  const r = random(5)
  const s = new Series({ stepMs: M })
  s.reset(Array.from({ length: 300 }, (_, i) => bar(i, 100 + Math.floor(r() * 9), 120, 90, 100 + Math.floor(r() * 9))).filter((_, i) => i % 71 !== 70))
  for (let bucket = 15; bucket < 270; bucket += 15) {
    const reading = readClock(s.columns, M, 15 * M, open247, bucket * M, 1e12)
    const standard = reading.windows.find((w) => w.k === reading.standard)!
    const quick = steadiness(s.columns, M, 15 * M, bucket * M)
    if (standard.status !== 'ok') {
      assert.equal(quick, null)
      continue
    }
    const ok = reading.windows.filter((w) => w.status === 'ok')
    assert.deepEqual(quick, { read: ok.length, agree: ok.filter((w) => w.dir === standard.dir).length })
  }
})

test('trading clock: folding is reversible outside closures and gaps ignore closures', () => {
  const clock = new TradingClock([{ start: 100 * M, end: 200 * M }, { start: 150 * M, end: 220 * M }, { start: 400 * M, end: 500 * M }])
  assert.equal(clock.closures.length, 2)
  for (let m = 0; m < 700; m++) {
    if (!clock.isClosed(m * M)) assert.equal(clock.toUtc(clock.toAxis(m * M)), m * M)
  }
  const s = new Series({ stepMs: M })
  s.reset([bar(98, 1, 1, 1, 1), bar(99, 1, 1, 1, 1), bar(220, 1, 1, 1, 1), bar(225, 1, 1, 1, 1)])
  assert.deepEqual(findGaps(s.columns, M, clock, [{ start: 222 * M, end: 223 * M }], 0, 1e12), [{ start: 221 * M, end: 225 * M, cause: 'offline' }])
})

test('civil dates match the platform calendar', () => {
  for (const iso of ['1969-12-31T23:59:59Z', '1970-01-01T00:00:00Z', '2000-02-29T12:00:00Z', '2026-12-13T09:05:07Z', '2100-03-01T00:00:00Z']) {
    const d = new Date(iso)
    assert.deepEqual(civil(d.getTime()), { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), min: d.getUTCMinutes(), s: d.getUTCSeconds() })
  }
})

test('price scale: round trip, negative prices, readable ticks, steady range', () => {
  const scale = new PriceScale({ min: -500, max: 1500 }, 400)
  for (const p of [-500, -3, 0, 777, 1500]) assert.ok(Math.abs(scale.price(scale.y(p)) - p) < 1e-9)
  assert.deepEqual(priceTicks(scale, 60), [-500, 0, 500, 1000, 1500])
  assert.equal(formatPrice(4808062, 2), '48,080.62')
  assert.equal(formatPrice(-5, 2), '−0.05')
  assert.equal(formatPrice(107896, 5), '1.07896')
  const held = holdRange(null, 100, 200, 10)
  assert.equal(holdRange(held, 100, 203, 10), held, 'a small new high does not move the axis')
  assert.notEqual(holdRange(held, 100, 400, 10), held)
})

test('time ticks respect the display offset and skip closures', () => {
  const start = Date.UTC(2026, 11, 13, 17)
  const ticks = timeTicks(open247, start, start + 8 * 3600_000, 3600_000 / 100, 80, 0, () => 5 * 3600_000)
  assert.ok(ticks.some((t) => t.major && t.label === '14 Dec'))
  assert.equal(ticks[0].label, '22:00')
  const shut = new TradingClock([{ start: start + 3600_000, end: start + 400 * 3600_000 }])
  const folded = timeTicks(shut, start, start + 410 * 3600_000, 1000, 80, 0, () => 0)
  assert.ok(folded.length > 5 && folded.every((t) => !shut.isClosed(t.t)))
  assert.ok(folded.at(-1)!.t > start + 400 * 3600_000)
})

test('a new publication with identical prices still blocks stale corrections', () => {
  const s = new Series({ stepMs: M })
  const rev = (revision: number, close: number) => bar(0, 100, 110, 90, close, { revision })
  s.reset([rev(1, 100)])
  assert.equal(s.merge([rev(3, 100)]), 0)
  assert.equal(s.merge([rev(2, 98)]), 0)
  assert.equal(s.valuesAt(0)?.c, 100)
  s.reset([rev(1, 100), rev(3, 100), rev(2, 98)])
  assert.equal(s.valuesAt(0)?.c, 100)
  assert.equal(s.merge([rev(3, 99)]), 0)
})

test('initial history and streaming retain only the newest bars, even with a single slot', () => {
  for (const maxBars of [1, 10]) {
    const s = new Series({ stepMs: M, maxBars })
    s.reset(Array.from({ length: 100 }, (_, i) => bar(99 - i, 1, 1, 1, 1)))
    assert.equal(s.size, maxBars)
    assert.equal(s.firstSlot, (100 - maxBars) * M)
    s.quote(q(100, 10, 1))
    assert.equal(s.lastSlot, 100 * M)
    assert.ok(s.size <= maxBars)
  }
})

test('a forming minute cannot hide a completed minute that never arrived', () => {
  const s = new Series({ stepMs: M })
  s.reset([bar(0, 1, 1, 1, 1)])
  s.quote(q(2, 2, 1))
  const a = aggregate(emptyCandles(5 * M), s.columns, M, open247)
  assert.equal(missingIn(a, 0, M, open247, 2.5 * M), 1)
  s.merge([bar(1, 1, 1, 1, 1)])
  aggregate(a, s.columns, M, open247, M)
  assert.equal(missingIn(a, 0, M, open247, 2.5 * M), 0)
})

test('coarse stock ticks land on session opens even if every noon and midnight is closed', () => {
  const day = 1440 * M
  const clock = new TradingClock(Array.from({ length: 22 }, (_, i) => ({ start: i * day - 180 * M, end: i * day + 870 * M })))
  const ticks = timeTicks(clock, 0, 21 * day, 60 * M / 8, 76, M, () => 0)
  assert.ok(ticks.length > 4)
  assert.ok(ticks.every((t, i) => t.major && !clock.isClosed(t.t) && (!i || t.t > ticks[i - 1].t)))
})

test('price contributions add to the observed flip, with no shares for cancellation or gaps', () => {
  const s = new Series({ stepMs: M })
  s.reset([bar(0, 4800510, 4810000, 4800000, 4808062), bar(1, 4808062, 4810000, 4800000, 4801756), bar(2, 4801756, 4802000, 4800000, 4800711)])
  const [shift, usual] = readClock(s.columns, M, 2 * M, open247, M, 3 * M).windows.map(w => ({ ...w, o: w.o! / 100, c: w.c! / 100 }))
  assert.deepEqual(explainShift(usual, shift, 2), { opening: 75.52, closing: 10.45, difference: 85.97, reversed: true, openingShare: 88 })
  assert.equal(explainShift(usual, { ...shift, c: 48001 }, 2)?.openingShare, null)
  assert.equal(explainShift(usual, { ...shift, dir: null, status: 'missing' }, 2), null)
})
