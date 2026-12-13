/**
 * Writes the cases that every implementation of the core must reproduce.
 * Run it after an intended change to the rules, then review the difference.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { simulate, random } from '../demo/_sim.ts'
import { readClock, steadiness } from '../src/core/analysis.ts'
import { aggregate, emptyCandles } from '../src/core/candles.ts'
import { ChartModel } from '../src/core/model.ts'
import { PriceScale, formatPrice, holdRange, priceTicks } from '../src/core/price.ts'
import { Series } from '../src/core/series.ts'
import { TradingClock } from '../src/core/time.ts'

const M = 60_000
const folder = fileURLToPath(new URL('../fixtures', import.meta.url))
mkdirSync(folder, { recursive: true })
const units = (n) => Math.round(n * 100)
const row = (b) => [b.time, units(b.open), units(b.high), units(b.low), units(b.close), b.revision ?? null]
const input = ([t, o, h, l, c, revision]) => ({ t, o, h, l, c, v: null, final: true, revision: revision ?? undefined })
const columns = (c) => ({ t: [...c.t], o: [...c.o], h: [...c.h], l: [...c.l], c: [...c.c], final: [...c.final] })

const cases = []
for (let seed = 1; seed <= 60; seed++) {
  const bit = (n) => Boolean((seed >> n) & 1)
  const s = simulate(seed, { duplicate: bit(0), shuffle: bit(1), drop: bit(2), disconnect: bit(3), correct: bit(4) }, { historyMinutes: 40, liveMinutes: 25, perMinute: 6 })
  const r = random(seed)
  // Every third case folds away a declared closure, every fourth loses a bar of history.
  const closures = seed % 3 === 0 ? [{ start: s.start - 30 * M, end: s.start - 20 * M }] : []
  const history = s.history
    .filter((b) => !closures.some((c) => b.time >= c.start && b.time < c.end))
    .filter((_, i) => seed % 4 !== 0 || i !== 22)
    .map(row)
  const events = s.deliveries.filter((d) => d.kind !== 'offline').map((d) => (d.quote ? ['q', d.quote.time, units(d.quote.price), d.quote.epoch, d.quote.seq] : ['b', ...row(d.bar)]))

  const series = new Series({ stepMs: M })
  series.reset(history.map(input))
  for (const e of events) {
    if (e[0] === 'q') series.quote({ sourceMs: e[1], price: e[2], epoch: e[3], seq: e[4] })
    else series.merge([input(e.slice(1))])
  }
  const clock = new TradingClock(closures)
  const intervalMs = [5, 15, 10][seed % 3] * M
  const candles = aggregate(emptyCandles(intervalMs), series.columns, M, clock)
  const pins = Array.from({ length: 4 }, () => series.columns.t[Math.floor(r() * series.size)])
  const now = s.end
  cases.push({
    seed, stepMs: M, intervalMs, now, closures, history, events,
    expect: {
      bars: columns(series.columns),
      candles: { t: candles.t, o: candles.o, h: candles.h, l: candles.l, c: candles.c, have: candles.have, full: candles.full },
      clocks: pins.map((pin) => {
        const k = readClock(series.columns, M, intervalMs, clock, pin, now)
        return { pin, standard: k.standard, up: k.up, down: k.down, flat: k.flat, unknown: k.unknown, windows: k.windows.map((w) => [w.start, w.status, w.o, w.h, w.l, w.c]) }
      }),
      steadiness: candles.t.map((t) => {
        const x = steadiness(series.columns, M, intervalMs, t)
        return x && [x.read, x.agree]
      }),
    },
  })
}

const scales = [[4_793_010, 4_809_950, 384], [99, 101, 200], [-5000, 1200, 300], [1_098_765, 1_098_790, 420]].map(([low, high, height]) => {
  const range = holdRange(null, low, high, 8)
  const scale = new PriceScale(range, height)
  return { low, high, height, min: range.min, max: range.max, ticks: priceTicks(scale, 46), y: scale.y(low), labels: priceTicks(scale, 46).map((t) => formatPrice(t, 2)) }
})
writeFileSync(`${folder}/core.json`, JSON.stringify({ about: 'Synthetic data. Regenerate with: node scripts/fixtures.mjs', cases, scales }))

/** One complete picture, so a painter can be checked without porting anything else. */
const s = simulate(11, { duplicate: false, shuffle: false, drop: false, disconnect: false, correct: false }, { historyMinutes: 400, liveMinutes: 1 })
const series = new Series({ stepMs: M })
series.reset(s.history.filter((_, i) => i !== 352).map(row).map(input))
const model = new ChartModel({ intervalMs: 15 * M, measure: (text, face) => text.length * (face === 'axis' ? 6 : 7), motion: false })
model.setSeries(series, 2)
model.resize(760, 420)
model.frame(s.start, 0)
const round = (scene) => JSON.parse(JSON.stringify(scene, (_, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v)))
const overview = round([...model.frame(s.start, 0), ...model.overlay()])
model.select(s.start - 45 * M)
model.openClock()
model.shiftTo(4)
model.frame(s.start, 0)
const clock = round([...model.frame(s.start, 0), ...model.overlay()])
writeFileSync(`${folder}/scenes.json`, JSON.stringify({ width: 760, height: 420, overview, clock }))
console.log(`${cases.length} cases, ${overview.length + clock.length} drawing operations`)
