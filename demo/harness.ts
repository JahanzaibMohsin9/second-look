import { createChart } from 'second-look'
import type { Bar, Chart } from '../src/index.ts'
import { random } from './_sim.ts'

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const M = 60_000
const theme = document.documentElement.dataset.theme as 'dark' | 'light'

const SAMPLE = `const chart = createChart(container, { interval: '5m', theme })
const series = chart.setSeries({ id: 'DEMO', precision: 2 })

// 1. History, in any order
const start = Math.floor(Date.now() / 60000) * 60000 - 600 * 60000
let price = 100
const bars = Array.from({ length: 600 }, (_, i) => {
  const open = price
  const close = (price += Math.random() - 0.5)
  return { time: start + i * 60000, open, close,
    high: Math.max(open, close) + 0.2, low: Math.min(open, close) - 0.2 }
})
series.setHistory(bars)

// 2. Live prices
let seq = 0
const timer = setInterval(() => {
  price += (Math.random() - 0.5) * 0.3
  series.push({ time: Date.now(), price, seq: ++seq })
}, 250)

// 3. Events
chart.on('select', (candle) => console.log('selected', candle))

// Return your own cleanup. The chart cleans up after itself.
return { chart, stop: () => clearInterval(timer) }`

// ---------------------------------------------------------------- playground

let running: { chart?: Chart; stop?: () => void } | null = null
const say = (text: string, tone = ''): void => {
  $('message').textContent = text
  $('message').className = tone
}

function stop(): void {
  running?.stop?.()
  running?.chart?.destroy()
  running = null
}

function run(): void {
  stop()
  $('chart').replaceChildren()
  try {
    running = new Function('createChart', 'container', 'theme', $<HTMLTextAreaElement>('code').value)(createChart, $('chart'), theme)
    say('Running.')
  } catch (error) {
    say(String(error), 'down')
  }
}

$<HTMLTextAreaElement>('code').value = SAMPLE
$('run').onclick = run
$('reset').onclick = () => {
  $<HTMLTextAreaElement>('code').value = SAMPLE
  run()
}
$('destroy').onclick = () => {
  const chart = running?.chart
  stop()
  if (!chart) return say('Nothing is running.')
  const left = Object.entries(chart.resources()).map(([k, v]) => `${v} ${k}`).join(', ')
  say(`Destroyed. Still held: ${left}. Elements left in the container: ${$('chart').childElementCount}.`)
}

// ---------------------------------------------------------------- independent leak counter

/** Wraps the browser's own functions for the length of one test. */
function watchBrowser(): { open(): Record<string, number>; restore(): void } {
  const listeners = new Set<string>()
  const frames = new Set<number>()
  const timers = new Set<unknown>()
  const observers = new Set<object>()
  const ids = new WeakMap<object, number>()
  let nextId = 0
  const id = (o: object): number => {
    if (!ids.has(o)) ids.set(o, ++nextId)
    return ids.get(o)!
  }
  const key = (target: object, type: string, fn: unknown): string => `${id(target)}:${type}:${fn ? id(fn as object) : 0}`
  const et = EventTarget.prototype
  const real = { add: et.addEventListener, remove: et.removeEventListener, raf: window.requestAnimationFrame, caf: window.cancelAnimationFrame, st: window.setTimeout, ct: window.clearTimeout, RO: window.ResizeObserver }
  et.addEventListener = function (type, fn, o) {
    listeners.add(key(this ?? window, type, fn))
    return real.add.call(this, type, fn, o)
  }
  et.removeEventListener = function (type, fn, o) {
    listeners.delete(key(this ?? window, type, fn))
    return real.remove.call(this, type, fn, o)
  }
  window.requestAnimationFrame = (fn) => {
    const n = real.raf.call(window, (t) => {
      frames.delete(n)
      fn(t)
    })
    frames.add(n)
    return n
  }
  window.cancelAnimationFrame = (n) => {
    frames.delete(n)
    real.caf.call(window, n)
  }
  window.setTimeout = ((fn: () => void, ms?: number) => {
    const n = real.st.call(window, () => {
      timers.delete(n)
      fn()
    }, ms)
    timers.add(n)
    return n
  }) as typeof window.setTimeout
  window.clearTimeout = (n) => {
    timers.delete(n)
    real.ct.call(window, n as number)
  }
  window.ResizeObserver = class extends real.RO {
    constructor(cb: ResizeObserverCallback) {
      super(cb)
      observers.add(this)
    }
    override disconnect(): void {
      observers.delete(this)
      super.disconnect()
    }
  }
  return {
    open: () => ({ listeners: listeners.size, frames: frames.size, timers: timers.size, observers: observers.size }),
    restore: () => {
      et.addEventListener = real.add
      et.removeEventListener = real.remove
      window.requestAnimationFrame = real.raf
      window.cancelAnimationFrame = real.caf
      window.setTimeout = real.st
      window.clearTimeout = real.ct
      window.ResizeObserver = real.RO
    },
  }
}

// ---------------------------------------------------------------- checks

const END = Date.UTC(2026, 11, 1)
function makeBars(count: number): Bar[] {
  const next = random(42)
  let price = 50_000
  return Array.from({ length: count }, (_, i) => {
    const open = price
    const close = (price = Math.round((price + (next() - 0.5) * 60) * 100) / 100)
    return { time: END - (count - i) * M, open, close, high: Math.max(open, close) + Math.round(next() * 1000) / 100, low: Math.min(open, close) - Math.round(next() * 1000) / 100 }
  })
}

const nextFrame = (): Promise<number> => new Promise((done) => requestAnimationFrame(done))
const ms = (n: number): string => `${n < 10 ? n.toFixed(2) : n.toFixed(0)} ms`
const p95 = (list: number[]): number => list.sort((a, b) => a - b)[Math.floor(list.length * 0.95)]
interface Result { ok: boolean; text: string; measured: string }

/** Time spent inside animation frames, which is the work the chart adds to the page. */
async function workPerFrame(act: (i: number) => void, count: number): Promise<number[]> {
  const real = window.requestAnimationFrame
  const spent: number[] = []
  window.requestAnimationFrame = (fn) => real.call(window, (t) => {
    const from = performance.now()
    fn(t)
    spent.push(performance.now() - from)
  })
  try {
    for (let i = 0; i < count; i++) {
      act(i)
      await new Promise((done) => real.call(window, done))
    }
    return spent
  } finally {
    window.requestAnimationFrame = real
  }
}

const CHECKS: [string, () => Promise<Result>][] = [
  ['Create, use and destroy 200 charts', async () => {
    const bars = makeBars(300)
    const box = $('bench')
    let during = 0
    const watch = watchBrowser()
    try {
      for (let i = 0; i < 200; i++) {
        const chart = createChart(box, { interval: '5m', theme, now: () => END })
        try {
          const series = chart.setSeries({ id: 'x' })
          series.setHistory(bars)
          series.push({ time: END, price: 50_000, seq: 1 })
          chart.select(END - 30 * M)
          if (i % 2) chart.openClock()
          during = Math.max(during, watch.open().listeners)
          if (i % 20 === 0) await nextFrame()
        } finally {
          chart.destroy()
          chart.destroy()
        }
      }
      await nextFrame()
      const open = watch.open()
      const left = Object.values(open).reduce((a, b) => a + b, 0) + box.childElementCount
      return { ok: left === 0 && during > 0, text: left ? `Left behind: ${JSON.stringify(open)}` : 'No listeners, frames, timers, observers or elements left', measured: `${left} left` }
    } finally {
      watch.restore()
    }
  }],
  ['Load 100,000 one-minute bars', async () => {
    const bars = makeBars(100_000)
    const chart = createChart($('bench'), { interval: '15m', theme, now: () => END })
    const from = performance.now()
    const series = chart.setSeries({ id: 'x' })
    series.setHistory(bars)
    const loaded = performance.now() - from
    await nextFrame()
    await nextFrame()
    const ok = series.length === 100_000
    chart.destroy()
    return { ok, text: 'Parsed, checked and stored', measured: ms(loaded) }
  }],
  ['Pan and zoom across 100,000 bars', async () => {
    const chart = createChart($('bench'), { interval: '15m', theme, now: () => END })
    chart.setSeries({ id: 'x' }).setHistory(makeBars(100_000))
    await nextFrame()
    const spent = await workPerFrame((i) => {
      const span = (2 + 8 * Math.abs(Math.sin(i / 20))) * 86_400_000
      const right = END - i * 6 * 3_600_000
      chart.showRange(right - span, right)
    }, 120)
    chart.destroy()
    const worst = p95(spent)
    return { ok: worst < 16.7, text: '95th percentile of chart callback time', measured: ms(worst) }
  }],
  ['17 prices per frame (1,020/s at 60 Hz)', async () => {
    const chart = createChart($('bench'), { interval: '1m', theme, now: () => END + 1000 })
    const series = chart.setSeries({ id: 'x' })
    series.setHistory(makeBars(10_000))
    const next = random(3)
    let seq = 0
    const spent = await workPerFrame(() => {
      for (let k = 0; k < 17; k++) series.push({ time: END, price: 50_000 + next() * 40, seq: ++seq })
    }, 120)
    chart.destroy()
    return { ok: spent.length > 0 && spent.length <= 122 && p95(spent) < 16.7, text: `${seq} prices processed in ${spent.length} callbacks`, measured: ms(p95(spent)) }
  }],
  ['Resize 100 times', async () => {
    const chart = createChart($('bench'), { interval: '15m', theme, now: () => END })
    chart.setSeries({ id: 'x' }).setHistory(makeBars(5000))
    await nextFrame()
    const before = chart.describe().visible.end
    let total = 0
    let blank = false
    let shifted = false
    for (let i = 0; i < 100; i++) {
      const from = performance.now()
      chart.resize(300 + (i % 10) * 40, 200 + (i % 7) * 20)
      total += performance.now() - from
      blank ||= isBlank()
      shifted ||= before !== chart.describe().visible.end
    }
    const spent = total / 100
    chart.destroy()
    return { ok: !blank && !shifted, text: blank ? 'A resize left a blank frame' : shifted ? 'The right edge moved' : 'Never blank, and the latest candle stays at the right edge', measured: `${ms(spent)} each` }
  }],
  ['Preserve a measured move through zoom and four intervals', async () => {
    const chart = createChart($('bench'), { theme, now: () => END })
    try {
      const start = END - 33 * M, end = END - 5 * M
      chart.setSeries({ id: 'range' }).setHistory(makeBars(500))
      chart.setMeasurement({ start, end })
      const expected = chart.measurePath(start, end)!
      let ok = expected.have === 28 && expected.minimum !== null && expected.maximum! >= expected.minimum
      for (const interval of ['1m', '5m', '15m', '1h']) {
        chart.setInterval(interval)
        chart.showRange(start - M, end + M)
        await nextFrame()
        ok = ok && JSON.stringify(expected) === JSON.stringify(chart.measurePath(start, end))
      }
      return { ok, text: ok ? 'UTC endpoints, return and drawdown bounds stayed fixed' : 'Measurement drift', measured: '28 min' }
    } finally { chart.destroy() }
  }],
  ['Align an hourly chart to a 09:30 open and a short closing candle', async () => {
    const chart = createChart($('bench'), { interval: '1h', theme, now: () => END })
    try {
      const start = END - 24 * 60 * M + 570 * M
      const end = start + 390 * M
      const series = chart.setSeries({ id: 'session' })
      series.setClosures([{ start: start - 18 * 60 * M, end: start }, { start: end, end: END + M }], 'session')
      series.setHistory(makeBars(390).map((b, i) => ({ ...b, time: start + i * M })))
      await nextFrame()
      const seen: number[] = []
      chart.on('select', c => { if (c) seen.push(c.start, c.end) })
      chart.select(start + M)
      chart.select(end - M)
      const ok = seen.join() === [start, start + 60 * M, end - 30 * M, end].join()
      return { ok, text: ok ? '09:30–10:30 and 15:30–16:00' : 'Session mismatch', measured: '390 min' }
    } finally { chart.destroy() }
  }],
  ['Keep the newest publication after a repeated price', async () => {
    const chart = createChart($('bench'), { theme, now: () => END })
    try {
      const series = chart.setSeries({ id: 'revision' })
      const bar = { time: END - M, open: 10, high: 12, low: 8, close: 11 }
      series.setHistory([{ ...bar, revision: 1 }])
      series.patchHistory([{ ...bar, revision: 3 }])
      series.patchHistory([{ ...bar, close: 8, revision: 2 }])
      const ok = series.bars()[0]?.close === 11
      return { ok, text: ok ? 'Stale revision ignored' : 'Stale price accepted', measured: '1 → 3 → 2' }
    } finally { chart.destroy() }
  }],
  ['Load the plain script in an iframe and destroy it', async () => {
    const frame = document.createElement('iframe')
    frame.title = 'Classic script integration check'
    frame.width = '360'
    frame.height = '230'
    let timeout: number | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        timeout = window.setTimeout(() => reject(new Error('Iframe load timed out')), 7000)
        frame.onload = () => resolve()
        frame.srcdoc = '<!doctype html><div id="host" style="height:200px"></div><script src="/lib/second-look.global.js"></script>'
        $('bench').append(frame)
      })
      const host = frame.contentDocument!.getElementById('host')!
      const api = (frame.contentWindow as Window & { SecondLook: { createChart: typeof createChart } }).SecondLook
      const chart = api.createChart(host, { theme, now: () => END })
      let drawn = false
      try {
        chart.setSeries({ id: 'frame' }).setHistory(makeBars(100))
        chart.resize(320, 200)
        drawn = chart.describe().bars === 100 && host.querySelectorAll('canvas').length === 2
      } finally { chart.destroy() }
      const ok = drawn && !host.childElementCount && Object.values(chart.resources()).every(n => !n)
      return { ok, text: ok ? 'Standalone build mounted and released inside the frame' : 'Iframe mount or cleanup failed', measured: '320 × 200' }
    } finally {
      clearTimeout(timeout)
      frame.onload = null
      frame.remove()
    }
  }],
  ['Pass seconds instead of milliseconds', async () => {
    const chart = createChart($('bench'), { theme })
    let message = ''
    try {
      chart.setSeries({ id: 'x' }).setHistory([{ time: 1_790_000_000, open: 1, high: 1, low: 1, close: 1 }])
    } catch (error) {
      message = (error as Error).message
    }
    chart.destroy()
    return { ok: /seconds/.test(message), text: message || 'No error was raised', measured: '' }
  }],
  ['Switch symbol while an old response is on its way', async () => {
    const chart = createChart($('bench'), { theme, now: () => END })
    const old = chart.setSeries({ id: 'OLD' })
    const now = chart.setSeries({ id: 'NEW' })
    now.setHistory(makeBars(50))
    old.setHistory(makeBars(500))
    old.push({ time: END, price: 1, seq: 1 })
    const { id, bars } = chart.describe()
    chart.destroy()
    return { ok: id === 'NEW' && bars === 50, text: 'The late response is ignored', measured: '' }
  }],
]

function isBlank(): boolean {
  const canvas = $('bench').querySelector('canvas')!
  const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
  for (let i = 4; i < data.length; i += 4) if (data[i] !== data[0] || data[i + 1] !== data[1]) return false
  return true
}

$('checks').onclick = async () => {
  const button = $<HTMLButtonElement>('checks')
  const controls = [button, ...['run', 'destroy', 'reset'].map(id => $<HTMLButtonElement>(id))]
  for (const control of controls) control.disabled = true
  stop()
  say('Playground paused during checks.')
  let passed = 0
  const summary = $('summary')
  summary.textContent = 'Running checks…'
  summary.className = ''
  const body = $('results')
  body.replaceChildren()
  for (const [name, check] of CHECKS) {
    const row = document.createElement('tr')
    const cells = [name, 'Running', ''].map((text) => {
      const td = document.createElement('td')
      td.textContent = text
      row.append(td)
      return td
    })
    cells[2].className = 'num'
    body.append(row)
    await nextFrame()
    const result = await check().catch((error): Result => ({ ok: false, text: String(error), measured: '' }))
    if (result.ok) passed++
    cells[1].textContent = `${result.ok ? 'Pass' : 'Fail'}. ${result.text}`
    cells[1].className = result.ok ? '' : 'down'
    cells[2].textContent = result.measured
  }
  summary.textContent = `${passed} of ${CHECKS.length} checks passed`
  summary.className = passed === CHECKS.length ? 'up' : 'down'
  for (const control of controls) control.disabled = false
  run()
}
run()
