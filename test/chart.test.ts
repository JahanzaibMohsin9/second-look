import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ChartModel } from '../src/core/model.ts'
import type { ModelEvents } from '../src/core/model.ts'
import { Series } from '../src/core/series.ts'
import type { BarInput } from '../src/core/series.ts'
import { simulate } from '../demo/_sim.ts'
import { differences, referenceBars, repairImpact } from '../demo/_reference.ts'
import type { Bar } from '../src/index.ts'

/** The whole chart runs here without a browser: the model only produces drawing instructions. */

const M = 60_000
const T0 = Date.UTC(2026, 0, 5, 12)
const measure = (s: string): number => s.length * 6

function setup(minutes = 600, intervalMs = 15 * M, motion = false) {
  const events: [keyof ModelEvents, unknown][] = []
  let dirty = 0
  const model = new ChartModel({ intervalMs, measure, motion, emit: (n, p) => events.push([n, p]), invalidate: () => dirty++ })
  const series = new Series({ stepMs: M })
  const bars: BarInput[] = Array.from({ length: minutes }, (_, i) => {
    const o = 10_000 + Math.round(Math.sin(i / 9) * 300)
    const c = 10_000 + Math.round(Math.sin((i + 1) / 9) * 300)
    return { t: T0 + (i - minutes) * M, o, h: Math.max(o, c) + 5, l: Math.min(o, c) - 5, c, v: null, final: true }
  })
  series.reset(bars)
  model.setSeries(series, 2)
  model.resize(800, 400)
  let now = T0
  const paint = (at = now): ReturnType<ChartModel['frame']> => {
    now = at
    const scene = model.frame(at, at)
    model.painted(at)
    return scene
  }
  paint()
  return { model, series, events, paint, count: () => dirty }
}

test('one thousand damaged feeds: order and repeats never matter, loss only until repair', () => {
  let damaged = 0
  for (let seed = 1; seed <= 1000; seed++) {
    const lossy = seed % 2 === 0
    const s = simulate(seed, { duplicate: true, shuffle: true, correct: true, drop: lossy, disconnect: lossy }, { historyMinutes: 5, liveMinutes: 10, perMinute: 8 })
    const series = new Series({ stepMs: M })
    const toInput = (b: Bar): BarInput => ({ t: b.time, o: Math.round(b.open * 100), h: Math.round(b.high * 100), l: Math.round(b.low * 100), c: Math.round(b.close * 100), v: null, final: true, revision: b.revision })
    const read = (): Bar[] => [...series.columns.t].map((time, i) => ({ time, open: series.columns.o[i] / 100, high: series.columns.h[i] / 100, low: series.columns.l[i] / 100, close: series.columns.c[i] / 100 }))
    series.reset(s.history.map(toInput))
    for (const d of s.deliveries) {
      if (d.quote) series.quote({ sourceMs: d.quote.time, price: Math.round(d.quote.price * 100), epoch: d.quote.epoch, seq: d.quote.seq })
      if (d.bar) series.merge([toInput(d.bar)])
    }
    const expected = referenceBars(s, s.end)
    const wrong = differences(expected, read())
    if (!lossy) assert.deepEqual(wrong, [], `seed ${seed}`)
    else if (wrong.length) damaged++
    series.merge(expected.map(toInput))
    assert.deepEqual(differences(expected, read()), [], `seed ${seed} after repair`)
  }
  // If loss never showed, the comparison itself would be broken.
  assert.ok(damaged > 450, `only ${damaged} of 500 lossy feeds were visibly wrong`)
})

test('panning keeps the time under the finger, zooming keeps the time under the pointer', () => {
  const { model, paint } = setup()
  const held = model.timeAt(300)
  model.pointerDown(1, 300, 200, false)
  model.pointerMove(1, 380, 200)
  assert.equal(Math.round(model.timeAt(380)), Math.round(held))
  model.pointerUp(1, 380, 200, 1000)
  assert.equal(model.follow, false)
  paint()
  const under = model.timeAt(200)
  model.wheel(200, 0, -100)
  assert.ok(Math.abs(model.timeAt(200) - under) < 2)
})

test('new candles move the view only while it follows the latest one', () => {
  const { model, series, paint } = setup()
  const push = (minute: number): void => {
    series.quote({ sourceMs: T0 + minute * M, price: 10_050, epoch: 1, seq: minute + 1 })
    model.dataChanged()
    paint(T0 + minute * M)
  }
  push(0)
  const following = model.visibleRange().end
  push(15)
  assert.equal(model.visibleRange().end - following, 15 * M)
  model.pointerDown(1, 300, 200, false)
  model.pointerMove(1, 460, 200)
  model.pointerUp(1, 460, 200, 1000)
  const still = model.visibleRange()
  push(30)
  push(45)
  assert.deepEqual(model.visibleRange(), still)
  model.scrollToLatest()
  paint()
  assert.equal(model.follow, true)
})

test('a resize keeps the latest candle in place and the same scale', () => {
  const { model, paint } = setup()
  const before = model.visibleRange()
  model.resize(500, 300)
  paint()
  const after = model.visibleRange()
  assert.equal(after.end, before.end)
  assert.ok(after.start > before.start)
  model.resize(800, 400)
  paint()
  assert.equal(Math.round(model.visibleRange().start), Math.round(before.start))
})

test('changing the interval recomputes candles from the same minutes', () => {
  const { model, paint } = setup()
  model.select(T0 - 60 * M)
  const quarter = model.selected()!
  model.setInterval(5 * M)
  paint()
  let open = 0
  let high = -Infinity
  for (let i = 0; i < 3; i++) {
    model.select(quarter.start + i * 5 * M)
    const c = model.selected()!
    if (i === 0) open = c.open
    high = Math.max(high, c.high)
    if (i === 2) assert.equal(c.close, quarter.close)
  }
  assert.equal(open, quarter.open)
  assert.equal(high, quarter.high)
})

test('drawing work depends on what is visible, not on how much is loaded', () => {
  const size = (minutes: number): number => {
    const { paint } = setup(minutes, M)
    return paint().reduce((n, op) => n + (op.op === 'candles' ? op.data.length / 5 : 0), 0)
  }
  const short = size(1000)
  const long = size(50_000)
  assert.equal(long, short)
  assert.ok(long < 800)
})

test('many messages between two frames are announced once', () => {
  const { model, series, events, paint } = setup()
  model.select(T0 - 15 * M)
  events.length = 0
  for (let i = 0; i < 500; i++) {
    series.quote({ sourceMs: T0 - M, price: 10_000 + i, epoch: 1, seq: i })
    model.dataChanged()
  }
  paint()
  assert.equal(events.filter(([n]) => n === 'select').length, 1)
})

test('as seen: a minute that arrived after the close is reported and can be rewound', () => {
  const { model, series, paint } = setup()
  const start = T0
  for (let m = 0; m < 15; m++) {
    if (m !== 7) series.merge([{ t: start + m * M, o: 10_000, h: 10_010, l: 9_990, c: 10_001, v: null, final: true }])
    paint(start + (m + 1) * M)
  }
  paint(start + 16 * M)
  series.merge([{ t: start + 7 * M, o: 10_001, h: 10_400, l: 9_990, c: 10_000, v: null, final: true }])
  model.dataChanged()
  paint(start + 17 * M)
  model.select(start)
  const c = model.compare()!
  assert.equal(c.status, 'changed')
  assert.equal(c.seen!.high, 10_010)
  assert.equal(c.now!.high, 10_400)
  assert.equal(c.changes.length, 1)
  assert.equal(c.changes[0].before, null)
  assert.equal(model.setAsSeen(true), true)
  paint()
  assert.equal(model.isAsSeen, true)
  model.setAsSeen(false)
  paint()
  assert.equal(model.selected()!.high, 10_400)
})

test('a repaired hole is marked without waiting for the next price', () => {
  const { model, series, paint, count } = setup(100, M)
  paint(T0 + 10 * M)
  series.merge([{ t: T0 + 2 * M, o: 10_000, h: 10_010, l: 9_990, c: 10_001, v: null, final: true }])
  model.dataChanged()
  const before = count()
  paint(T0 + 10 * M)
  assert.equal(count(), before + 1, 'asks for one more frame')
  assert.ok(paint(T0 + 10 * M).some((op) => op.op === 'rect' && op.tone === 'revised'))
  assert.equal(count(), before + 1, 'and then rests')
})

test('as seen: a candle that closed before the chart opened has no record', () => {
  const { model, paint } = setup()
  paint(T0 + M)
  model.select(T0 - 60 * M)
  assert.equal(model.compare()!.status, 'unrecorded')
  assert.equal(model.setAsSeen(true), false)
})

test('shift the clock: opens, slides with the pointer, restores the view on escape', () => {
  const { model, events, paint } = setup()
  const before = model.visibleRange()
  model.select(T0 - 60 * M)
  assert.equal(model.openClock(), true)
  paint()
  const read = (): number => (events.filter(([n]) => n === 'clock').at(-1)![1] as { current: { k: number } }).current.k
  assert.equal(read(), 0)
  model.key('ArrowLeft', false)
  assert.equal(read(), 1)
  model.shiftTo(99)
  assert.equal(read(), 14)
  model.key('Escape', false)
  paint()
  assert.equal(events.filter(([n]) => n === 'clock').at(-1)![1], null)
  assert.deepEqual(model.visibleRange(), before)
})

test('a one-minute candle cannot be opened, and says why', () => {
  const { model } = setup(100, M)
  model.select(T0 - 10 * M)
  assert.match(model.clockBlocker()!, /smallest unit/)
})

test('every coordinate in every scene is a finite number', () => {
  const { model, series, paint } = setup()
  const look = (): void => {
    for (const op of [...paint(), ...model.overlay()]) {
      const numbers = op.op === 'text' ? op.items.flatMap((i) => [i.x, i.y]) : op.op === 'clip' ? op.rect ?? [] : op.data
      for (const n of numbers) assert.ok(Number.isFinite(n), `${op.op} has ${n}`)
    }
  }
  model.pointerMove(1, 200, 200)
  look()
  for (const [w, h] of [[41, 100], [2000, 1200], [120, 93], [0, 0], [375, 500]]) {
    model.resize(w, h)
    look()
  }
  model.select(T0 - 60 * M)
  model.openClock()
  look()
  model.showSteadiness = true
  model.key('Escape', false)
  look()
  // A market that has not moved has no height to scale by.
  series.reset([{ t: T0, o: 5, h: 5, l: 5, c: 5, v: null, final: true }])
  model.dataReplaced()
  look()
  series.reset([])
  model.dataReplaced()
  look()
})

test('a listener may tear the chart down while a frame is being built', () => {
  const series = new Series({ stepMs: M })
  series.reset([{ t: T0, o: 5, h: 5, l: 5, c: 5, v: null, final: true }])
  let armed = false
  const model = new ChartModel({ intervalMs: M, measure, motion: false, emit: (name) => {
    if (name === 'select' && armed) {
      armed = false
      model.setSeries(null, 2)
    }
  } })
  model.setSeries(series, 2)
  model.resize(800, 400)
  model.frame(T0, 0)
  model.select(T0)
  model.dataChanged()
  armed = true
  assert.deepEqual(model.frame(T0, 1), [])
})

test('as seen ends when its evidence has been dropped, instead of showing the present', () => {
  const series = new Series({ stepMs: M, journalLimit: 20 })
  series.reset([{ t: T0 - M, o: 5, h: 5, l: 5, c: 5, v: null, final: true }])
  const model = new ChartModel({ intervalMs: M, measure, motion: false })
  model.setSeries(series, 2)
  model.resize(800, 400)
  let seq = 0
  const tick = (minute: number): void => {
    series.quote({ sourceMs: T0 + minute * M, price: 100 + ++seq, epoch: 1, seq })
    model.dataChanged()
    model.frame(T0 + minute * M + seq, 0)
    model.painted(T0 + minute * M + seq)
  }
  for (let i = 0; i < 5; i++) tick(0)
  tick(1)
  model.select(T0)
  assert.equal(model.setAsSeen(true), true)
  model.setAsSeen(false)
  for (let i = 0; i < 40; i++) tick(2)
  assert.equal(model.setAsSeen(true), false)
})

test('small trackpad steps add up before the clock moves', () => {
  const { model, events, paint } = setup()
  model.select(T0 - 60 * M)
  model.openClock()
  paint()
  const k = (): number => (events.filter(([n]) => n === 'clock').at(-1)![1] as { current: { k: number } }).current.k
  for (let i = 0; i < 9; i++) model.wheel(100, 0, -3)
  assert.equal(k(), 0)
  model.wheel(100, 0, -3)
  assert.equal(k(), 1)
  model.wheel(100, 0, -100)
  assert.equal(k(), 2)
})

test('replacing the chart during a repair replay never inherits inspection magnification', () => {
  const { model, series, paint } = setup()
  const spacing = model.spacing
  for (let pass = 0; pass < 3; pass++) {
    model.select(T0 - 15 * M)
    model.openClock()
    paint()
    model.setSeries(series, 2)
    paint()
    assert.equal(model.spacing, spacing)
    assert.equal(model.isInspecting, false)
    assert.equal(model.follow, true)
  }
})

test('find a genuine visible reversal and wrap without changing the viewport', () => {
  const { model, paint } = setup()
  const initial = model.visibleRange()
  const hit = model.nextFlip(Infinity)!
  assert.ok(hit)
  assert.deepEqual(model.visibleRange(), initial)
  model.select(hit.start)
  const windows = model.reading().windows
  assert.equal(windows[14 - hit.k].dir, -windows[14].dir!)
  assert.deepEqual(model.nextFlip(-Infinity), hit)
  model.setInterval(M)
  paint()
  assert.equal(model.nextFlip(Infinity), null)
})

test('linked cursor and fault marks also work on gaps and are cleared on series switch', () => {
  const { model, series, paint } = setup(600, M)
  const before = model.overlay()
  model.setHighlights([T0 - M, T0 - M, 100])
  model.setCrosshair(T0 - M)
  const layer = model.overlay()
  assert.ok(layer.some(op => op.op === 'rect' && op.tone === 'revised' && op.data.length === 8))
  assert.ok(layer.some(op => op.op === 'line' && op.tone === 'cross'))
  model.setSeries(series, 2)
  paint()
  assert.deepEqual(model.overlay(), before)
})

test('closing a side panel and interrupting the return cannot compound zoom', () => {
  const { model, paint } = setup(600, 15 * M, true)
  const original = model.spacing
  model.select(T0 - 15 * M)
  for (let i = 0; i < 3; i++) {
    model.openClock()
    model.resize(510, 400)
    paint()
    model.closeClock()
    model.resize(800, 400)
    paint()
    if (i === 0) paint(T0 + 500)
    if (i === 2) model.setInterval(5 * M)
    if (i !== 1) assert.ok(Math.abs(model.spacing - original) < 0.00001)
  }
})

test('one corrected minute can reverse, change a high or leave wider candles unchanged', () => {
  const bars = Array.from({ length: 30 }, (_, i) => ({
    time: T0 + i * M, open: 10, high: i === 8 ? 14 : 11, low: 9, close: 9,
  }))
  const fixed = { ...bars[2], high: 12, close: 11 }
  assert.deepEqual(repairImpact(bars, fixed, T0 + 30 * M), [
    { interval: '1m', effect: 'Direction reversed' },
    { interval: '5m', effect: 'Changed high' },
    { interval: '15m', effect: 'Unchanged' },
    { interval: '1h · forming', effect: 'Unchanged' },
  ])
  const partial = repairImpact(bars.filter((_, i) => i !== 2 && i !== 6), fixed, T0 + 30 * M)
  assert.equal(partial[1].effect, 'Gap filled')
  assert.equal(partial[2].effect, '13 → 14 of 15 min')
})

test('selection, close-time replay and readout agree for a shortened last candle', () => {
  const { model, paint } = setup(430, 60 * M)
  const open = T0 - 390 * M
  model.setClosures([{ start: open - 60 * M, end: open }, { start: T0, end: T0 + 18 * 60 * M }], true)
  paint()
  assert.equal(model.select(T0 - M), true)
  assert.equal(model.selected()?.start, T0 - 30 * M)
  assert.equal(model.selected()?.expected, 30)
  assert.equal(model.selected()?.forming, false)
  assert.equal(model.compare()?.at, T0)
  assert.match(model.clockBlocker()!, /short/i)
  model.setInterval(15 * M)
  assert.equal(model.selected()?.start, T0 - 15 * M)
  assert.equal(model.clockBlocker(), null)
})

test('measurement remains fixed across interval changes and session replay', () => {
  const { model, paint } = setup()
  const range = { start: T0 - 33 * M, end: T0 - 5 * M }
  const before = model.measurePath(range.start, range.end)
  model.setMeasurement(range)
  for (const size of [M, 5 * M, 15 * M, 60 * M]) {
    model.setInterval(size)
    paint()
    assert.deepEqual(model.measurePath(range.start, range.end), before)
  }
  model.setMeasurement(null)
})

test('the drop guide follows revisions, ignores caller mutations and clears with the range', () => {
  const { model, series, paint } = setup(60, M)
  const start = T0 - 10 * M
  model.showRange(start - 5 * M, T0 + 2 * M)
  model.setMeasurement({ start, end: T0 })
  const label = () => paint().flatMap(op => op.op === 'text' ? op.items.map(i => i.s) : [])
    .find(s => /^(Drop|Up to) /.test(s))
  const before = label()
  assert.ok(before)
  const copy = model.measurePath(start, T0)!
  copy.maximum = null
  assert.equal(label(), before)
  series.merge([{ t: start + 5 * M, o: 10000, h: 12000, l: 6000, c: 11000, v: null, final: true }])
  model.dataChanged()
  assert.equal(label(), 'Up to 50.00%')
  model.setMeasurement(null)
  assert.equal(label(), undefined)
})
