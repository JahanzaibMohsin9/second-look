import type { FlipContext, PathBounds } from '../core/evidence.ts'
import type { ClockReading, ClockWindow } from '../core/analysis.ts'
import { ChartModel } from '../core/model.ts'
import type { AwayReport, CandleInfo, Comparison, ModelEvents } from '../core/model.ts'
import { Series } from '../core/series.ts'
import type { BarInput } from '../core/series.ts'
import type { OffsetAt } from '../core/time.ts'
import { lowerBound } from '../core/types.ts'
import type { BarValues, Closure, Diagnostic } from '../core/types.ts'
import { Painter, darkTheme, lightTheme } from './painter.ts'
import type { Theme } from './painter.ts'
import { Resources } from './resources.ts'

/** Public interface. Times are UTC epoch milliseconds. Prices are ordinary decimals. */

export interface Bar {
  /** Start of the bar. */
  time: number
  open: number
  high: number
  low: number
  close: number
  volume?: number | null
  /** false while the bar may still change. Defaults to true. */
  final?: boolean
  /** Optional provider revision. A lower number never replaces a higher one. */
  revision?: number
}

export interface Quote {
  /** When the provider says the price occurred. */
  time: number
  price: number
  /**
   * Order of delivery. With it, shuffled and repeated messages are harmless.
   * Without it, quotes are ordered by the moment they are pushed.
   */
  seq?: number
  /** Which run of the sender `seq` belongs to. A restarted sender must use a larger number. */
  epoch?: number
}

export interface SeriesSpec {
  id: string
  /** Decimals to keep. Prices are stored as whole numbers of this unit. Defaults to 2. */
  precision?: number
  /** Length of the bars you will supply. Defaults to one minute. */
  base?: string | number
  /** Painted changes to remember for "as seen". Defaults to 8192. */
  journalLimit?: number
  /** Oldest bars are dropped beyond this number. Defaults to 250 000. */
  maxBars?: number
}

export interface ChartOptions {
  /** "1m", "15m", "1h", "1d" or milliseconds. Defaults to "15m". */
  interval?: string | number
  /** "UTC", "local" or an IANA name. Defaults to "UTC". */
  timeZone?: string
  theme?: 'dark' | 'light' | Theme
  /** Show the price readout inside the chart. Defaults to true. */
  readout?: boolean
  /** "modifier" leaves plain wheel scrolling to the page and zooms with Ctrl or ⌘. Defaults to "always". */
  wheel?: 'always' | 'modifier'
  /** Market clock. Replace it for replays. Defaults to Date.now. */
  now?: () => number
  /** Name read out by screen readers. */
  label?: string
}

export interface ChartEvents {
  /** The pinned candle, sent again whenever its values change. null when released. */
  select: CandleInfo | null
  hover: CandleInfo | null
  /** Shift the Clock opened, moved or received new data. null when it closed. */
  clock: { reading: ClockReading; current: ClockWindow } | null
  /** Older bars are wanted. Answer with `patchHistory`. */
  needhistory: { before: number }
  follow: boolean
  /** The reader is back after the page was hidden or the feed was down. */
  away: AwayReport & { cause: 'hidden' | 'offline' }
}

export interface SeriesHandle {
  readonly id: string
  /** Number of bars held. */
  readonly length: number
  /** Replace all bars, in any order. */
  setHistory(bars: readonly Bar[]): void
  /** Merge bars in one step: corrections, late bars, or older history. Returns how many changed. */
  patchHistory(bars: readonly Bar[]): number
  /** Apply one live quote or one live bar. Returns true when something visible changed. */
  push(event: Quote | Bar): boolean
  /** Read back a copy of the bars held, oldest first. */
  bars(from?: number, to?: number): Bar[]
  /** Declare hours without trading. They are folded away. Undeclared holes stay visible. */
  setClosures(closures: readonly Closure[], alignment?: 'utc' | 'session'): void
  /** Report a known connection loss, after any repair has been merged. */
  reportOffline(start: number, end: number): void
  /** Recently refused input, with reasons. */
  diagnostics(): readonly Diagnostic[]
}

export interface Chart {
  /** Start a new series. The previous handle stops working, so a late response for it is harmless. */
  setSeries(spec: SeriesSpec): SeriesHandle
  setInterval(interval: string | number): void
  readonly interval: number
  /** Fix the size. Without a call the chart follows its container. */
  resize(width: number, height: number): void
  setTheme(theme: 'dark' | 'light' | Theme): void

  /** Pin the candle containing `time`, or release it with null. */
  select(time: number | null): boolean
  showRange(start: number, end: number): void
  scrollToLatest(): void

  /** Open the pinned candle. Returns null, or the reason it cannot open. */
  openClock(): string | null
  /** Start the window `k` bars before the pinned bar. */
  shiftClock(k: number): void
  closeClock(): void
  /** Hollow out candles whose direction depends on the starting bar. */
  setSteadiness(on: boolean): void
  visibleSteadiness(): { judged: number; fragile: number }
  /** Fixed-shift comparison with earlier published pairs while Shift the Clock is open. */
  flipContext(): FlipContext | null
  /** Inspect a half-open range in base-bar time, independent of the displayed timeframe. */
  measurePath(start: number, end: number): PathBounds | null
  setMeasurement(range: { start: number; end: number } | null): void
  /** Previous completed visible candle that reverses with an earlier start, wrapping at the left edge. */
  nextFlip(before?: number): { start: number; k: number } | null
  setHighlights(times: readonly number[]): void
  setCrosshair(time: number | null): void
  readonly isAsSeen: boolean

  /** Show the chart as it was painted when the pinned candle closed. Returns whether it is on. */
  setAsSeen(on: boolean): boolean
  compare(): Comparison | null

  /** Plain data about what is on screen, for tests, agents and assistive tools. */
  describe(): ChartDescription
  on<K extends keyof ChartEvents>(name: K, handler: (payload: ChartEvents[K]) => void): () => void
  /** Listeners, frames, timers and observers currently held. All zero after `destroy`. */
  resources(): Readonly<{ listeners: number; frames: number; timers: number; observers: number }>
  destroy(): void
}

export interface ChartDescription {
  id: string | null
  interval: number
  bars: number
  visible: { start: number; end: number }
  following: boolean
  recordedSince: number | null
  selected: CandleInfo | null
  last: number | null
}

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }

export function parseInterval(value: string | number): number {
  if (typeof value === 'number' && value > 0 && Number.isInteger(value)) return value
  const match = /^(\d+)([smhdw])$/.exec(String(value))
  if (!match || match[1] === '0') throw new TypeError(`second-look: "${value}" is not an interval. Use "1m", "15m", "1h" or milliseconds.`)
  return Number(match[1]) * UNITS[match[2]]
}

function offsetFor(timeZone: string): OffsetAt {
  if (timeZone === 'UTC') return () => 0
  if (timeZone === 'local') return (t) => -new Date(t).getTimezoneOffset() * 60_000
  const format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
  const cache = new Map<number, number>()
  return (t) => {
    // Offsets only change on quarter hours, so one lookup per quarter is enough.
    const key = Math.floor(t / 900_000)
    let offset = cache.get(key)
    if (offset === undefined) {
      const at = key * 900_000
      const p: Record<string, number> = {}
      for (const part of format.formatToParts(at)) p[part.type] = Number(part.value)
      offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - at
      if (cache.size > 5000) cache.clear()
      cache.set(key, offset)
    }
    return offset
  }
}

const themeOf = (theme: 'dark' | 'light' | Theme | undefined): Theme => (theme === 'light' ? lightTheme : theme === 'dark' || !theme ? darkTheme : theme)

export function createChart(container: HTMLElement, options: ChartOptions = {}): Chart {
  return new WebChart(container, options)
}

class WebChart implements Chart {
  private readonly owned = new Resources()
  private readonly handlers = new Map<keyof ChartEvents, Set<(payload: never) => void>>()
  private readonly root: HTMLDivElement
  private readonly axisPad: HTMLDivElement
  private readonly live: HTMLDivElement
  private readonly main: Painter
  private readonly over: Painter
  private readonly model: ChartModel
  private readonly now: () => number
  private readonly wheelMode: 'always' | 'modifier'
  private spec: { id: string; scale: number } | null = null
  private handle: Handle | null = null
  private dirty: 'all' | 'overlay' | null = null
  private cancelFrame: (() => void) | null = null
  private cancelPress: (() => void) | null = null
  private stopObserving: () => void
  private width = 0
  private height = 0
  private lastPainted: number | null = null
  private awaySince: { at: number; cause: 'hidden' | 'offline' } | null = null
  private speak = false
  private destroyed = false

  constructor(container: HTMLElement, options: ChartOptions) {
    const doc = container.ownerDocument
    const theme = themeOf(options.theme)
    this.now = options.now ?? Date.now
    this.wheelMode = options.wheel ?? 'always'

    const root = (this.root = doc.createElement('div'))
    // pan-y hands vertical swipes to the page and horizontal ones to the chart.
    root.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;touch-action:pan-y;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;cursor:crosshair;outline-offset:-2px'
    root.tabIndex = 0
    root.setAttribute('role', 'application')
    root.setAttribute('aria-label', options.label ?? 'Price chart. Use the arrow keys to move between candles and Enter to open one.')
    const canvas = (): HTMLCanvasElement => {
      const c = doc.createElement('canvas')
      c.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none'
      c.setAttribute('aria-hidden', 'true')
      root.append(c)
      return c
    }
    this.main = new Painter(canvas(), theme, true)
    this.over = new Painter(canvas(), theme, false)
    this.axisPad = doc.createElement('div')
    this.axisPad.style.cssText = 'position:absolute;top:0;right:0;bottom:0;width:0;touch-action:none;cursor:ns-resize'
    this.live = doc.createElement('div')
    this.live.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap'
    this.live.setAttribute('aria-live', 'polite')
    root.append(this.axisPad, this.live)
    container.append(root)

    const reduced = doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    this.model = new ChartModel({
      intervalMs: parseInterval(options.interval ?? '15m'),
      measure: (text, face) => this.main.measure(text, face),
      offset: offsetFor(options.timeZone ?? 'UTC'),
      motion: !reduced,
      readout: options.readout,
      emit: (name, payload) => this.relay(name, payload),
      invalidate: (what) => this.schedule(what),
    })

    const box = container.getBoundingClientRect()
    this.applySize(box.width, box.height)
    this.stopObserving = this.owned.observeSize(container, (w, h) => this.applySize(w, h))
    this.bind(doc)
  }

  // ------------------------------------------------------------------ public

  get interval(): number {
    return this.model.intervalMs
  }

  setSeries(spec: SeriesSpec): SeriesHandle {
    this.assertAlive()
    const stepMs = parseInterval(spec.base ?? 60_000)
    const precision = spec.precision ?? 2
    if (!Number.isInteger(precision) || precision < 0 || precision > 10) throw new TypeError('second-look: precision must be a whole number from 0 to 10')
    this.checkInterval(this.model.intervalMs, stepMs)
    const series = new Series({ stepMs, journalLimit: spec.journalLimit, maxBars: spec.maxBars })
    this.handle?.release()
    this.spec = { id: spec.id, scale: 10 ** precision }
    this.lastPainted = this.awaySince = null
    this.model.setSeries(series, precision)
    this.handle = new Handle(spec.id, series, this.model, 10 ** precision, (start) => {
      this.awaySince = { at: Math.min(start, this.awaySince?.at ?? Infinity), cause: 'offline' }
      this.schedule('all')
    })
    return this.handle
  }

  setInterval(interval: string | number): void {
    this.assertAlive()
    const ms = parseInterval(interval)
    if (this.model.series) this.checkInterval(ms, this.model.series.stepMs)
    this.model.setInterval(ms)
  }

  resize(width: number, height: number): void {
    this.assertAlive()
    this.stopObserving()
    this.root.style.width = `${width}px`
    this.root.style.height = `${height}px`
    this.applySize(width, height)
  }

  setTheme(theme: 'dark' | 'light' | Theme): void {
    this.assertAlive()
    this.main.setTheme(themeOf(theme))
    this.over.setTheme(themeOf(theme))
    this.schedule('all')
  }

  select(time: number | null): boolean {
    return this.model.select(time)
  }

  showRange(start: number, end: number): void {
    this.model.showRange(start, end)
  }

  scrollToLatest(): void {
    this.model.scrollToLatest()
  }

  openClock(): string | null {
    const blocker = this.model.clockBlocker()
    if (blocker === null) this.model.openClock()
    return blocker
  }

  shiftClock(k: number): void {
    this.model.shiftTo(k)
  }

  closeClock(): void {
    this.model.closeClock()
  }

  setSteadiness(on: boolean): void {
    this.model.showSteadiness = on
  }

  visibleSteadiness(): { judged: number; fragile: number } {
    return this.model.visibleSteadiness()
  }

  flipContext(): FlipContext | null { return this.model.flipContext() }

  measurePath(start: number, end: number): PathBounds | null { return this.model.measurePath(start, end) }

  setMeasurement(range: { start: number; end: number } | null): void { this.model.setMeasurement(range) }

  nextFlip(before = Infinity): { start: number; k: number } | null {
    return this.model.nextFlip(before)
  }

  setHighlights(times: readonly number[]): void {
    this.model.setHighlights(times)
  }

  setCrosshair(time: number | null): void {
    this.model.setCrosshair(time)
  }

  get isAsSeen(): boolean {
    return this.model.isAsSeen
  }

  setAsSeen(on: boolean): boolean {
    return this.model.setAsSeen(on)
  }

  compare(): Comparison | null {
    const c = this.model.compare()
    if (!c) return null
    return {
      ...c,
      seen: this.decimals(c.seen),
      now: this.decimals(c.now),
      changes: c.changes.map((x) => ({ slot: x.slot, before: this.decimalBar(x.before), after: this.decimalBar(x.after) })),
    }
  }

  describe(): ChartDescription {
    const series = this.model.series
    const last = series?.columns.c.at(-1)
    return {
      id: this.spec?.id ?? null,
      interval: this.model.intervalMs,
      bars: series?.size ?? 0,
      visible: this.model.visibleRange(),
      following: this.model.follow,
      recordedSince: series?.recordedSince ?? null,
      selected: this.decimals(this.model.selected()),
      last: last === undefined ? null : last / this.spec!.scale,
    }
  }

  on<K extends keyof ChartEvents>(name: K, handler: (payload: ChartEvents[K]) => void): () => void {
    let set = this.handlers.get(name)
    if (!set) this.handlers.set(name, (set = new Set()))
    set.add(handler)
    return () => set.delete(handler)
  }

  resources(): ReturnType<Resources['count']> {
    return this.owned.count()
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.owned.close()
    this.handle?.release()
    this.handle = null
    this.handlers.clear()
    this.model.setSeries(null, 2)
    this.main.destroy()
    this.over.destroy()
    this.root.remove()
  }

  // ------------------------------------------------------------------ drawing

  private schedule(what: 'all' | 'overlay'): void {
    if (this.destroyed) return
    if (this.dirty !== 'all') this.dirty = what
    this.cancelFrame ??= this.owned.frame((tick) => this.draw(tick))
  }

  private draw(tick: number): void {
    this.cancelFrame = null
    const what = this.dirty
    this.dirty = null
    if (this.width < 1 || this.height < 1) return
    const now = this.now()
    if (what === 'all') {
      const scene = this.model.frame(now, tick)
      if (this.destroyed) return
      this.main.paint(scene, true)
      if (scene.length) {
        this.model.painted(now)
        this.reportAway(now)
        if (this.destroyed) return
        this.lastPainted = now
      }
      const gutter = `${Math.round(this.width - this.model.plotWidth)}px`
      if (this.axisPad.style.width !== gutter) this.axisPad.style.width = gutter
    }
    this.over.paint(this.model.overlay(), false)
    if (this.model.isEasing) this.schedule('all')
  }

  private applySize(width: number, height: number): void {
    if (this.destroyed) return
    this.width = width
    this.height = height
    const ratio = this.root.ownerDocument.defaultView?.devicePixelRatio || 1
    this.main.resize(width, height, ratio)
    this.over.resize(width, height, ratio)
    this.model.resize(width, height)
    if (width < 1 || height < 1) return
    // Setting a canvas size clears it. Drawing in the same task avoids a blank frame.
    this.cancelFrame?.()
    this.dirty = 'all'
    this.draw(performance.now())
  }

  private reportAway(now: number): void {
    const away = this.awaySince
    if (!away || this.root.ownerDocument.visibilityState === 'hidden') return
    this.awaySince = null
    const report = now - away.at >= 5000 ? this.model.away(away.at, now) : null
    if (!report) return
    const f = this.spec!.scale
    this.fire('away', { ...report, cause: away.cause, open: report.open === null ? null : report.open / f, close: report.close === null ? null : report.close / f })
  }

  // ------------------------------------------------------------------ input

  private bind(doc: Document): void {
    const { root, owned, model } = this
    const at = (e: PointerEvent | WheelEvent): [number, number] => {
      const r = root.getBoundingClientRect()
      return [e.clientX - r.left, e.clientY - r.top]
    }
    owned.listen<PointerEvent>(root, 'pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      const [x, y] = at(e)
      root.setPointerCapture?.(e.pointerId)
      model.pointerDown(e.pointerId, x, y, e.pointerType !== 'mouse')
      this.cancelPress?.()
      this.cancelPress = null
      if (e.pointerType !== 'mouse') {
        this.cancelPress = owned.timeout(() => {
          this.cancelPress = null
          model.longPress(e.pointerId)
        }, 350)
      }
    })
    owned.listen<PointerEvent>(root, 'pointermove', (e) => model.pointerMove(e.pointerId, ...at(e)))
    owned.listen<PointerEvent>(root, 'pointerup', (e) => {
      this.cancelPress?.()
      this.cancelPress = null
      model.pointerUp(e.pointerId, ...at(e), e.timeStamp)
    })
    owned.listen<PointerEvent>(root, 'pointercancel', (e) => {
      this.cancelPress?.()
      this.cancelPress = null
      model.pointerCancel(e.pointerId)
    })
    owned.listen<PointerEvent>(root, 'pointerleave', (e) => {
      if (e.pointerType === 'mouse') model.pointerLeave()
    })
    owned.listen<WheelEvent>(root, 'wheel', (e) => {
      const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY)
      if (this.wheelMode === 'modifier' && !e.ctrlKey && !e.metaKey && !sideways && !model.isInspecting) return
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.height : 1
      // Trackpad pinches arrive as small wheel steps with ctrlKey set.
      const boost = e.ctrlKey ? 5 : 1
      model.wheel(at(e)[0], e.deltaX * unit, e.deltaY * unit * boost)
    }, { passive: false })
    owned.listen<KeyboardEvent>(root, 'keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return
      this.speak = true
      if (model.key(e.key, e.shiftKey)) e.preventDefault()
      this.speak = false
    })
    owned.listen(doc, 'visibilitychange', () => {
      if (doc.visibilityState === 'hidden') {
        if (this.lastPainted !== null) this.awaySince ??= { at: this.lastPainted, cause: 'hidden' }
      } else this.schedule('all')
    })
    const view = doc.defaultView
    // Moving the window to another screen changes the pixel ratio without a resize event.
    if (view) owned.listen(view, 'resize', () => this.applySize(this.width, this.height))
  }

  private relay<K extends keyof ModelEvents>(name: K, payload: ModelEvents[K]): void {
    if (this.destroyed) return
    if (name === 'select' || name === 'hover') {
      const info = this.decimals(payload as CandleInfo | null)
      this.fire(name as 'select', info)
      if (this.speak && name === 'select' && info) {
        this.live.textContent = `${new Date(info.start).toUTCString()}. Open ${info.open}, high ${info.high}, low ${info.low}, close ${info.close}.`
      }
    } else if (name === 'clock') {
      const c = payload as ModelEvents['clock']
      if (!c) return this.fire('clock', null)
      const windows = c.reading.windows.map((w) => this.decimalWindow(w))
      const current = windows[c.reading.windows.indexOf(c.current)]
      this.fire('clock', { reading: { ...c.reading, windows }, current })
      if (this.speak) this.live.textContent = current.dir === null ? 'This window cannot be read yet.' : `Open ${current.o}, close ${current.c}. ${c.reading.up} up, ${c.reading.down} down.`
    } else this.fire(name as 'follow', payload as boolean)
  }

  private fire<K extends keyof ChartEvents>(name: K, payload: ChartEvents[K]): void {
    for (const handler of [...(this.handlers.get(name) ?? [])]) (handler as (p: ChartEvents[K]) => void)(payload)
  }

  private decimals(info: CandleInfo | null): CandleInfo | null {
    if (!info || !this.spec) return null
    const f = this.spec.scale
    return { ...info, open: info.open / f, high: info.high / f, low: info.low / f, close: info.close / f }
  }

  private decimalBar(b: BarValues | null): BarValues | null {
    const f = this.spec!.scale
    return b && { ...b, o: b.o / f, h: b.h / f, l: b.l / f, c: b.c / f }
  }

  private decimalWindow(w: ClockWindow): ClockWindow {
    if (w.o === null || w.h === null || w.l === null || w.c === null) return w
    const f = this.spec!.scale
    return { ...w, o: w.o / f, h: w.h / f, l: w.l / f, c: w.c / f }
  }

  private checkInterval(interval: number, step: number): void {
    if (interval % step !== 0) throw new RangeError(`second-look: an interval of ${interval} ms cannot be built from bars of ${step} ms`)
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error('second-look: this chart has been destroyed')
  }
}

class Handle implements SeriesHandle {
  readonly id: string
  private series: Series | null
  private model: ChartModel | null
  private readonly scale: number
  private onOffline: ((start: number) => void) | null
  private arrivals = 0

  constructor(id: string, series: Series, model: ChartModel, scale: number, onOffline: (start: number) => void) {
    this.id = id
    this.series = series
    this.model = model
    this.scale = scale
    this.onOffline = onOffline
  }

  release(): void {
    this.series = this.model = this.onOffline = null
  }

  get length(): number {
    return this.series?.size ?? 0
  }

  setHistory(bars: readonly Bar[]): void {
    if (!this.series || !this.model) return
    this.series.reset(bars.map((b) => this.toInput(b)))
    this.model.dataReplaced()
  }

  patchHistory(bars: readonly Bar[]): number {
    if (!this.series || !this.model) return 0
    const changed = this.series.merge(bars.map((b) => this.toInput(b)))
    if (changed) this.model.dataChanged()
    return changed
  }

  push(event: Quote | Bar): boolean {
    if (!this.series || !this.model) return false
    if ('open' in event) return this.patchHistory([event]) > 0
    const changed = this.series.quote({
      sourceMs: checkTime(event.time),
      price: Math.round(event.price * this.scale),
      epoch: event.epoch ?? 0,
      seq: event.seq ?? ++this.arrivals,
    })
    if (changed) this.model.dataChanged()
    return changed
  }

  bars(from = -Infinity, to = Infinity): Bar[] {
    if (!this.series) return []
    const { t, o, h, l, c, v, final } = this.series.columns
    const f = this.scale
    const out: Bar[] = []
    for (let i = from === -Infinity ? 0 : lowerBound(t, from); i < t.length && t[i] < to; i++) {
      out.push({ time: t[i], open: o[i] / f, high: h[i] / f, low: l[i] / f, close: c[i] / f, volume: v[i], final: Boolean(final[i]) })
    }
    return out
  }

  setClosures(closures: readonly Closure[], alignment: 'utc' | 'session' = 'utc'): void {
    this.model?.setClosures(closures, alignment === 'session')
  }

  reportOffline(start: number, end: number): void {
    if (!this.model || !this.onOffline || !(end > start)) return
    this.model.addOffline(start, end)
    this.onOffline(start)
  }

  diagnostics(): readonly Diagnostic[] {
    return this.series?.diagnostics.slice() ?? []
  }

  private toInput(b: Bar): BarInput {
    const f = this.scale
    return {
      t: checkTime(b.time),
      o: Math.round(b.open * f),
      h: Math.round(b.high * f),
      l: Math.round(b.low * f),
      c: Math.round(b.close * f),
      v: b.volume ?? null,
      final: b.final ?? true,
      revision: b.revision,
    }
  }
}

/** The most common integration mistake is passing seconds. Say so instead of drawing 1970. */
function checkTime(time: number): number {
  if (typeof time !== 'number') throw new TypeError('second-look: time must be a number of milliseconds since 1970 (UTC)')
  if (time > 0 && time < 1e11) throw new RangeError(`second-look: time ${time} looks like seconds. Multiply by 1000.`)
  return time
}
