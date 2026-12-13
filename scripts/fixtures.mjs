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
const r2 = random(5)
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
/**
 * One recorded session: data, gestures and mode changes, with every picture they lead to.
 * A complete port replays the steps and has to draw the same thing each time.
 */
const session = { width: 760, height: 420, start: s.start, steps: [], frames: [] }
{
  const T = s.start
  const data = new Series({ stepMs: M, journalLimit: 400 })
  const chart = new ChartModel({ intervalMs: 15 * M, measure: (text, face) => text.length * (face === 'axis' ? 6 : 7) })
  const actions = {
    reset: (rows) => (data.reset(rows.map(input)), chart.dataReplaced()),
    merge: (rows) => (data.merge(rows.map(input)), chart.dataChanged()),
    quote: (t, price, epoch, seq) => (data.quote({ sourceMs: t, price, epoch, seq }), chart.dataChanged()),
    closures: (list) => chart.setClosures(list),
    offline: (a, b) => chart.addOffline(a, b),
    resize: (w, h) => chart.resize(w, h),
    interval: (ms) => chart.setInterval(ms),
    range: (a, b) => chart.showRange(a, b),
    latest: () => chart.scrollToLatest(),
    select: (t) => chart.select(t),
    steadiness: (on) => (chart.showSteadiness = on),
    asSeen: (on) => chart.setAsSeen(on),
    shift: (k) => chart.shiftTo(k),
    down: (id, x, y, touch) => chart.pointerDown(id, x, y, touch),
    move: (id, x, y) => chart.pointerMove(id, x, y),
    up: (id, x, y, at) => chart.pointerUp(id, x, y, at),
    leave: () => chart.pointerLeave(),
    press: (id) => chart.longPress(id),
    wheel: (x, dx, dy) => chart.wheel(x, dx, dy),
    key: (name, shift) => chart.key(name, shift),
  }
  const step = (name, ...args) => {
    actions[name](...args)
    session.steps.push([name, ...args])
  }
  const draw = (now, tick) => {
    const scene = chart.frame(now, tick)
    chart.painted(now)
    const c = chart.compare()
    const r = chart.isInspecting ? chart.reading() : null
    const away = chart.away(T, now)
    session.steps.push(['draw', now, tick])
    session.frames.push({
      scene: round([...scene, ...chart.overlay()]),
      selected: chart.selected(),
      compare: c && [c.status, c.changes.map((x) => x.slot)],
      clock: r && [r.standard, r.up, r.down, r.flat, r.unknown],
      away: away && [away.added, away.corrected, away.open, away.close],
      steady: chart.visibleSteadiness(),
      follow: chart.follow,
      asSeen: chart.isAsSeen,
    })
  }
  const rows = s.history.map(row)
  const closed = { start: T - 300 * M, end: T - 240 * M }
  chart.setSeries(data, 2)
  step('resize', 760, 420)
  step('closures', [closed])
  step('reset', rows.filter((b, i) => i !== 352 && !(b[0] >= closed.start && b[0] < closed.end)))
  draw(T, 0)
  step('move', 1, 420, 180)
  draw(T, 16)
  // Drag with a finger, then pinch, then scroll.
  step('down', 1, 300, 200, true)
  for (let i = 1; i <= 5; i++) step('move', 1, 300 + i * 20, 200 + i)
  step('up', 1, 400, 205, 1000)
  draw(T, 32)
  step('down', 1, 250, 200, true)
  step('down', 2, 350, 200, true)
  step('move', 1, 200, 200)
  step('move', 2, 430, 210)
  draw(T, 48)
  step('up', 1, 200, 200, 2000)
  step('move', 2, 460, 210)
  step('up', 2, 460, 210, 2050)
  step('wheel', 300, 0, 120)
  step('wheel', 300, 40, 2)
  draw(T, 64)
  for (let i = 0; i < 14; i++) step('wheel', 500, 0, 120)
  draw(T, 80)
  step('key', 'End', false)
  step('interval', 5 * M)
  step('steadiness', true)
  draw(T, 96)
  // Stretch the price axis, then put it back with a double tap.
  step('down', 1, 740, 200, false)
  step('move', 1, 740, 260)
  step('up', 1, 740, 260, 3000)
  draw(T, 112)
  for (const at of [4000, 4100]) {
    step('down', 1, 740, 260, false)
    step('up', 1, 740, 260, at)
  }
  step('interval', 15 * M)
  step('latest')
  draw(T, 128)
  // Live prices, a lost minute, a disconnect and later repairs.
  let seq = 0
  let price = rows.at(-1)[4]
  for (let m = 0; m < 34; m++) {
    for (let i = 0; i < 4; i++) {
      price += Math.round((r2() - 0.5) * 120)
      if (m !== 21 && !(m >= 17 && m < 20)) step('quote', T + m * M, price, 1, ++seq)
    }
    if (m % 6 === 5 || m === 14) draw(T + (m + 1) * M, 200 + m)
    else {
      step('quote', T + m * M, price, 1, ++seq)
      draw(T + (m + 1) * M, 200 + m)
    }
  }
  step('offline', T + 17 * M, T + 20 * M)
  draw(T + 34 * M, 300)
  // The same minute corrected twice: first too little to earn a mark, then enough.
  {
    const slot = T + 8 * M
    const at = data.valuesAt(slot)
    step('select', slot)
    const { high, low } = chart.selected()
    for (const [rev, share] of [[1, 0.07], [2, 0.14]]) {
      step('merge', [[slot, at.o, high + Math.round((high - low) * share), at.l, at.c, rev]])
      draw(T + 34 * M, 300 + rev)
      draw(T + 34 * M, 303 + rev)
    }
  }
  step('merge', [17, 18, 19, 21].map((m) => [T + m * M, 100_200, 101_900, 99_000, 100_900, 2]))
  step('merge', [[T + 3 * M, 100_000, 100_900, 99_900, 100_400, 1]])
  draw(T + 35 * M, 316)
  draw(T + 35 * M, 332)
  // Select, compare with the close, open the clock and move it in every way.
  step('select', T + 15 * M)
  draw(T + 35 * M, 348)
  step('asSeen', true)
  draw(T + 35 * M, 364)
  step('asSeen', false)
  const x = chart.xOf(T + 20 * M)
  for (const at of [9000, 9120]) {
    step('down', 1, x, 150, true)
    step('up', 1, x, 150, at)
  }
  for (const tick of [400, 460, 560, 700]) draw(T + 35 * M, tick)
  step('key', 'ArrowLeft', false)
  step('shift', 6)
  draw(T + 35 * M, 720)
  for (let i = 0; i < 4; i++) step('wheel', 300, 0, -9)
  draw(T + 35 * M, 724)
  step('wheel', 300, 45, 0)
  step('key', 'ArrowRight', false)
  draw(T + 35 * M, 728)
  step('asSeen', true)
  draw(T + 35 * M, 730)
  step('asSeen', false)
  step('down', 1, 600, 360, true)
  step('move', 1, 120, 360)
  step('up', 1, 120, 360, 9900)
  draw(T + 35 * M, 740)
  step('resize', 375, 500)
  draw(T + 35 * M, 760)
  step('key', 'Escape', false)
  for (const tick of [800, 900, 1200]) draw(T + 35 * M, tick)
  step('down', 1, 150, 200, true)
  step('press', 1)
  step('move', 1, 190, 220)
  draw(T + 35 * M, 1216)
  step('up', 1, 190, 220, 12000)
  step('leave')
  step('range', T - 390 * M, T + 30 * M)
  step('interval', M)
  draw(T + 35 * M, 1232)
  // A slow climb and a slow fall, to pin down the moment at which the price axis moves.
  step('resize', 240, 300)
  step('interval', 15 * M)
  step('latest')
  draw(T + 35 * M, 1300)
  const top = Math.max(...data.columns.h.slice(-120))
  for (let i = 0; i < 30; i++) {
    step('quote', T + 35 * M, top + i * 25, 1, ++seq)
    draw(T + 35 * M, 1316 + i * 16)
  }
  const bottom = Math.min(...data.columns.l.slice(-120))
  for (let i = 0; i < 30; i++) {
    step('quote', T + 35 * M, bottom - i * 25, 1, ++seq)
    draw(T + 35 * M, 1816 + i * 16)
  }
}
writeFileSync(`${folder}/session.json`, JSON.stringify(session))
console.log(`${session.frames.length} pictures in the session`)
console.log(`${cases.length} cases, ${overview.length + clock.length} drawing operations`)
