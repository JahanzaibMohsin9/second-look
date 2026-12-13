import { aggregate, emptyCandles, findGaps, missingIn } from './candles.ts'
import type { Candles } from './candles.ts'
import type { PathBounds } from './evidence.ts'
import { flipContext, pathBounds } from './evidence.ts'
import { readClock, steadiness } from './analysis.ts'
import type { ClockReading, ClockWindow } from './analysis.ts'
import { PriceScale, formatPrice, holdRange, priceTicks } from './price.ts'
import type { PriceRange } from './price.ts'
import { buildReadout } from './readout.ts'
import type { CandleBatch, CandleStyle, Measure, Scene, Tone } from './scene.ts'
import type { Series } from './series.ts'
import { TradingClock, formatClock, formatDay, timeTicks } from './time.ts'
import type { OffsetAt, TimeTick } from './time.ts'
import { floorTo, indexOfSlot, lowerBound } from './types.ts'
import type { BarValues, Closure, Columns, Direction } from './types.ts'

/**
 * Chart state and gestures, free of any platform.
 *
 * Input: data, sizes, pointer positions, key names and explicit times.
 * Output: scenes and events. No clock is read here and no timer is started.
 */

export interface ModelOptions {
  intervalMs: number
  measure: Measure
  offset?: OffsetAt
  /** Ease the viewport when a mode changes. */
  motion?: boolean
  /** Draw the price readout in the top left corner. */
  readout?: boolean
  emit?: <K extends keyof ModelEvents>(name: K, payload: ModelEvents[K]) => void
  /** Called when something changed. 'overlay' means the candles can stay as painted. */
  invalidate?: (what: 'all' | 'overlay') => void
}

export interface CandleInfo {
  start: number
  end: number
  open: number
  high: number
  low: number
  close: number
  volume: number | null
  /** Base bars present, and how many should exist by now. */
  have: number
  expected: number
  forming: boolean
  /** Every base bar has been published by the provider. */
  final: boolean
  /** Changed after its own close, according to what this chart painted. */
  revised: boolean
  steady: { read: number; agree: number } | null
}

export interface Comparison {
  /** The moment being compared: the candle's own close. */
  at: number
  status: 'forming' | 'unrecorded' | 'same' | 'changed'
  recordedSince: number | null
  seen: CandleInfo | null
  now: CandleInfo | null
  /** Base bars inside the candle that arrived or changed after the close. */
  changes: { slot: number; before: BarValues | null; after: BarValues | null }[]
}

export interface AwayReport {
  from: number
  to: number
  /** Base bars that were not on screen before. */
  added: number
  /** Earlier base bars whose values changed. */
  corrected: number
  open: number | null
  close: number | null
}

export interface ModelEvents {
  /** The pinned candle, sent again whenever its values change. null when released. */
  select: CandleInfo | null
  /** Shift the Clock opened, moved, received new data, or closed (null). */
  clock: { reading: ClockReading; current: ClockWindow } | null
  /** The viewport is close to the oldest bar. */
  needhistory: { before: number }
  /** The pointer moved to another candle. */
  hover: CandleInfo | null
  follow: boolean
}

interface Pointer {
  x: number
  y: number
  startX: number
  startY: number
  touch: boolean
  moved: boolean
}

interface View {
  /** Axis time at the right edge of the plot. */
  right: number
  msPerPx: number
}

type Drag =
  | { kind: 'pan'; right: number; x: number; range: PriceRange | null; y: number }
  | { kind: 'price'; range: PriceRange; y: number }
  | { kind: 'clock'; k: number; x: number }
  | { kind: 'strip' }
  | { kind: 'scrub' }
  | { kind: 'pinch'; distance: number; anchor: number; msPerPx: number }

interface Inspection {
  /** Base bars the window starts before the pin. */
  k: number
  /** Restored exactly on exit. */
  view: View
  follow: boolean
  range: PriceRange | null
  manual: PriceRange | null
}

interface Easing {
  fromL: number
  fromR: number
  toL: number
  toR: number
  start: number | null
  then?: () => void
}

const AXIS_H = 26
const STRIP_H = 46
const RIGHT_GAP = 56
const START_SPACING = 8
const MIN_SPACING = 0.4
const MAX_SPACING = 160
const MAX_WINDOWS = 120
const EASE_MS = 260

export const dirTone = (d: Direction): 'up' | 'down' | 'flat' => (d > 0 ? 'up' : d < 0 ? 'down' : 'flat')
export const direction = (o: number, c: number): Direction => (c > o ? 1 : c < o ? -1 : 0)
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n))
const sameOhlc = (a: BarValues | null, b: BarValues | null): boolean =>
  a === null || b === null ? a === b : a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c

const matters = (a: BarValues, b: BarValues): boolean =>
  direction(a.o, a.c) !== direction(b.o, b.c) ||
  Math.max(Math.abs(a.o - b.o), Math.abs(a.h - b.h), Math.abs(a.l - b.l), Math.abs(a.c - b.c)) > (b.h - b.l) * 0.1

export class ChartModel {
  series: Series | null = null
  precision = 2
  intervalMs: number
  clock = new TradingClock()
  width = 0
  height = 0
  /** The newest candle stays in view while true. */
  follow = true
  private pathCache: { version: number; at: number | null; bounds: PathBounds } | null = null
  private measured: { start: number; end: number } | null = null
  private steadinessShown = false

  private readonly options: ModelOptions
  private readonly offset: OffsetAt
  private offline: { start: number; end: number }[] = []
  private view: View
  private easing: Easing | null = null
  private range: PriceRange | null = null
  private manualRange: PriceRange | null = null
  private gutter = 0
  private pin: number | null = null
  private inspecting: Inspection | null = null
  private seenAt: number | null = null

  private cursor: { x: number; y: number } | null = null
  private hovered: number | null = null
  private highlights: number[] = []
  private linkedTime: number | null = null
  private readonly pointers = new Map<number, Pointer>()
  private drag: Drag | null = null
  private lastTap = { at: -Infinity, x: 0, y: 0 }
  private askedBefore: number | null = null

  private readonly candleCache = new Map<number, Candles>()
  private seenCache: { at: number; version: number; intervalMs: number; candles: Candles } | null = null
  private lateCache: { key: string; starts: Set<number> } | null = null
  private marketNow = 0
  private unannounced = false
  private wheelSum = 0
  private drawnLate: Set<number> = new Set()
  private scale = new PriceScale({ min: 0, max: 1 }, 1)

  constructor(options: ModelOptions) {
    this.options = options
    this.intervalMs = options.intervalMs
    this.offset = options.offset ?? (() => 0)
    this.view = { right: 0, msPerPx: options.intervalMs / START_SPACING }
  }

  // ------------------------------------------------------------------ data

  setSeries(series: Series | null, precision: number): void {
    // An inspection or an unfinished transition has its own temporary scale.
    this.view = { right: 0, msPerPx: this.intervalMs / START_SPACING }
    this.hovered = this.cursor = this.linkedTime = null
    this.highlights = []
    this.measured = this.pathCache = null
    this.pointers.clear()
    this.series = series
    this.precision = precision
    this.clock = new TradingClock()
    this.offline = []
    this.candleCache.clear()
    this.seenCache = this.lateCache = null
    this.range = this.manualRange = null
    this.gutter = 0
    this.askedBefore = this.pin = this.seenAt = null
    this.easing = this.inspecting = this.drag = null
    this.drawnLate = new Set()
    this.options.emit?.('clock', null)
    this.options.emit?.('select', null)
    this.setFollow(true)
    this.invalidate()
  }

  /** Forget derived data and return to the newest candle. For use after `Series.reset`. */
  dataReplaced(): void {
    this.candleCache.clear()
    this.seenCache = this.lateCache = null
    this.askedBefore = null
    this.range = null
    this.dataChanged()
  }

  /** Call after the series changed. Listeners hear about it once per frame, not once per message. */
  dataChanged(): void {
    this.unannounced = true
    this.invalidate()
  }

  setClosures(closures: readonly Closure[], sessionAligned = false): void {
    const rightUtc = this.clock.toUtc(this.view.right)
    const saved = this.inspecting?.view
    const savedUtc = saved && this.clock.toUtc(saved.right)
    this.clock = new TradingClock(closures, sessionAligned)
    this.pathCache = null
    if (saved && savedUtc !== undefined) saved.right = this.clock.toAxis(savedUtc)
    this.lateCache = null
    this.view.right = this.clock.toAxis(rightUtc)
    this.candleCache.clear()
    this.seenCache = null
    this.invalidate()
  }

  /** Report that the feed is known to have been down between two moments. */
  addOffline(start: number, end: number): void {
    const last = this.offline[this.offline.length - 1]
    if (last && start <= last.end) last.end = Math.max(last.end, end)
    else this.offline.push({ start, end })
    if (this.offline.length > 200) this.offline.shift()
    this.invalidate()
  }

  isOffline(start: number, end: number): boolean {
    return this.offline.some((o) => o.start < end && o.end > start)
  }

  /** Call after the result of `frame` has been painted. This is what "as seen" means. */
  painted(now: number): void {
    // Looking back does not count as seeing the present.
    if (this.seenAt !== null || !this.series) return
    this.series.observe(now)
    // The record grows after drawing. When that adds a mark, one more frame has to show it.
    const drawn = this.drawnLate
    const late = this.lateStarts()
    if (late.size !== drawn.size || [...late].some((t) => !drawn.has(t))) {
      this.drawnLate = late
      this.dataChanged()
    }
  }

  // ------------------------------------------------------------------ viewport

  get plotWidth(): number {
    return Math.max(1, this.width - this.gutter)
  }

  get plotHeight(): number {
    return Math.max(1, this.height - AXIS_H - (this.inspecting ? STRIP_H : 0))
  }

  /** Pixels per candle. */
  get spacing(): number {
    return this.intervalMs / this.view.msPerPx
  }

  get isInspecting(): boolean {
    return this.inspecting !== null
  }

  get isAsSeen(): boolean {
    return this.seenAt !== null
  }

  get isEasing(): boolean {
    return this.easing !== null
  }

  get showSteadiness(): boolean {
    return this.steadinessShown
  }

  set showSteadiness(on: boolean) {
    this.steadinessShown = on
    this.invalidate()
  }

  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) return
    // Closing a side panel changes the width during the zoom-out.
    // Preserve the destination candle spacing, not the old time span.
    const oldWidth = this.plotWidth
    this.width = Math.max(0, width)
    this.height = Math.max(0, height)
    const e = this.easing
    if (this.inspecting) this.frameInspection(false)
    else if (e) e.toL = e.toR - (e.toR - e.toL) * this.plotWidth / oldWidth
    this.invalidate()
  }

  setInterval(intervalMs: number): void {
    if (intervalMs === this.intervalMs) return
    this.leaveInspection(false)
    this.seenAt = null
    const spacing = this.spacing
    const w = this.plotWidth
    // Keep whatever the reader is looking at under the same pixel.
    const pinX = this.pin === null ? -1 : this.xOf(this.pin)
    const pinned = pinX >= 0 && pinX <= w
    const anchorX = pinned ? pinX : w / 2
    const anchor = pinned ? this.clock.toAxis(this.pin!) : this.view.right - (w - anchorX) * this.view.msPerPx
    this.intervalMs = intervalMs
    this.view.msPerPx = intervalMs / spacing
    if (pinned || !this.follow) {
      this.setFollow(false)
      this.view = this.limit({ msPerPx: this.view.msPerPx, right: anchor + (w - anchorX) * this.view.msPerPx })
    }
    this.range = this.manualRange = null
    this.hovered = null
    if (this.pin !== null) this.options.emit?.('select', this.selected())
    this.invalidate()
  }

  scrollToLatest(): void {
    this.leaveInspection(false)
    this.seenAt = null
    this.manualRange = null
    this.setFollow(true)
    this.invalidate()
  }

  /** Show [start, end). */
  showRange(start: number, end: number): void {
    const a = this.clock.toAxis(start)
    const b = this.clock.toAxis(end)
    if (!(b > a)) return
    this.leaveInspection(false)
    this.setFollow(false)
    this.view = this.limit({ right: b, msPerPx: (b - a) / this.plotWidth })
    this.range = null
    this.invalidate()
  }

  visibleRange(): { start: number; end: number } {
    return { start: this.timeAt(0), end: this.timeAt(this.plotWidth) }
  }

  xOf(t: number): number {
    return this.plotWidth - (this.view.right - this.clock.toAxis(t)) / this.view.msPerPx
  }

  timeAt(x: number): number {
    return this.clock.toUtc(this.view.right - (this.plotWidth - x) * this.view.msPerPx)
  }

  priceAt(y: number): number {
    return this.scale.price(y)
  }

  yOf(price: number): number {
    return this.scale.y(price)
  }

  private zoom(factor: number, x: number): void {
    const anchor = this.view.right - (this.plotWidth - x) * this.view.msPerPx
    const next = clamp(this.view.msPerPx * factor, this.intervalMs / MAX_SPACING, this.intervalMs / MIN_SPACING)
    if (next === this.view.msPerPx) return
    this.easing = null
    // While following, the newest candle is the natural anchor.
    if (this.follow) this.view.msPerPx = next
    else this.view = this.limit({ msPerPx: next, right: anchor + (this.plotWidth - x) * next })
    this.invalidate()
  }

  private panTo(right: number): void {
    this.easing = null
    this.view = this.limit({ right, msPerPx: this.view.msPerPx })
    const home = this.homeRight()
    this.setFollow(home !== null && Math.abs(this.view.right - home) < 2 * this.view.msPerPx)
    this.invalidate()
  }

  /** Always leave some candles on screen. */
  private limit(view: View): View {
    const first = this.series?.firstSlot
    const last = this.series?.lastSlot
    if (first == null || last == null) return view
    const span = this.plotWidth * view.msPerPx
    const lo = this.clock.toAxis(first) + span * 0.15
    const hi = this.clock.toAxis(last + this.series!.stepMs) + span * 0.85
    return { msPerPx: view.msPerPx, right: clamp(view.right, lo, Math.max(lo, hi)) }
  }

  private homeRight(): number | null {
    const last = this.series?.lastSlot
    if (last == null) return null
    return this.clock.toAxis(this.clock.end(this.clock.bucket(last, this.intervalMs), this.intervalMs)) + RIGHT_GAP * this.view.msPerPx
  }

  private setFollow(on: boolean): void {
    if (on === this.follow) return
    this.follow = on
    this.options.emit?.('follow', on)
  }

  // ------------------------------------------------------------------ reading

  private liveCandles(intervalMs: number): Candles {
    const series = this.series!
    if (series.dirtyFrom !== Infinity) {
      for (const candles of this.candleCache.values()) aggregate(candles, series.columns, series.stepMs, this.clock, series.dirtyFrom)
      series.dirtyFrom = Infinity
    }
    let candles = this.candleCache.get(intervalMs)
    if (!candles) {
      candles = aggregate(emptyCandles(intervalMs), series.columns, series.stepMs, this.clock)
      this.candleCache.set(intervalMs, candles)
    }
    return candles
  }

  private candlesAsOf(at: number, intervalMs: number): Candles | null {
    const series = this.series!
    const c = this.seenCache
    if (c && c.at === at && c.version === series.version && c.intervalMs === intervalMs) return c.candles
    const columns = series.asOf(at)
    if (!columns) return null
    const candles = aggregate(emptyCandles(intervalMs), columns, series.stepMs, this.clock)
    this.seenCache = { at, version: series.version, intervalMs, candles }
    return candles
  }

  private columns(): Columns {
    const series = this.series!
    return (this.seenAt === null ? null : series.asOf(this.seenAt)) ?? series.columns
  }

  private candles(intervalMs = this.intervalMs): Candles {
    return (this.seenAt === null ? null : this.candlesAsOf(this.seenAt, intervalMs)) ?? this.liveCandles(intervalMs)
  }

  /** The moment calculations may look up to. Looking back never uses a later price. */
  private horizon(): number {
    return this.seenAt ?? this.marketNow
  }

  /**
   * Candles that looked meaningfully different at their own close: another direction, a
   * missing minute, or a price off by more than a tenth of the candle's height. Smaller
   * differences are normal for live prices and are listed when the candle is selected.
   */
  private lateStarts(): Set<number> {
    const series = this.series!
    const key = `${series.version}/${series.recordVersion}/${this.intervalMs}`
    if (this.lateCache?.key === key) return this.lateCache.starts
    const atClose = series.valuesAtClose(this.intervalMs, this.clock)
    const starts = new Set<number>()
    const checked = new Set<number>()
    for (const changed of atClose.keys()) {
      const start = this.clock.bucket(changed, this.intervalMs)
      if (checked.has(start)) continue
      checked.add(start)
      let then: BarValues | null = null
      let now: BarValues | null = null
      let absent = false
      for (let slot = start; slot < this.clock.end(start, this.intervalMs); slot += series.stepMs) {
        const current = series.valuesAt(slot)
        const before = atClose.get(slot)
        if (before === null) absent = true
        now = extend(now, current)
        then = extend(then, before === undefined ? current : before)
      }
      if (absent || !then || !now || matters(then, now)) starts.add(start)
    }
    this.lateCache = { key, starts }
    return starts
  }

  private info(candles: Candles, columns: Columns, start: number, now: number): CandleInfo | null {
    const i = indexOfSlot(candles.t, start)
    if (i < 0) return null
    const step = this.series!.stepMs
    return {
      start,
      end: this.clock.end(start, candles.intervalMs),
      open: candles.o[i],
      high: candles.h[i],
      low: candles.l[i],
      close: candles.c[i],
      volume: candles.v[i],
      have: candles.have[i],
      expected: candles.have[i] + missingIn(candles, i, step, this.clock, now),
      forming: this.clock.end(start, candles.intervalMs) > now,
      final: candles.final[i],
      revised: this.lateStarts().has(start),
      steady: steadiness(columns, step, candles.intervalMs, start, this.clock),
    }
  }

  selected(): CandleInfo | null {
    if (this.pin === null || !this.series) return null
    return this.info(this.candles(), this.columns(), this.clock.bucket(this.pin, this.intervalMs), this.horizon())
  }

  /** Of the visible candles that can be judged, how many depend on the starting minute. */
  visibleSteadiness(): { judged: number; fragile: number } {
    let judged = 0
    let fragile = 0
    if (this.series?.size) {
      const { start, end } = this.visibleRange()
      const candles = this.candles()
      const columns = this.columns()
      for (let i = lowerBound(candles.t, this.clock.bucket(start, this.intervalMs)); i < candles.t.length && candles.t[i] < end; i++) {
        const s = steadiness(columns, this.series.stepMs, this.intervalMs, candles.t[i], this.clock)
        if (!s || s.read < 2) continue
        judged++
        if (s.agree < s.read) fragile++
      }
    }
    return { judged, fragile }
  }

  /** Compare a fixed offset with earlier observations. No scanned winners in the denominator. */
  flipContext() {
    if (!this.series || !this.inspecting || this.pin === null) return null
    const start = this.clock.bucket(this.pin, this.intervalMs)
    const shift = this.inspecting.k - (this.pin - start) / this.series.stepMs
    return flipContext(this.columns(), this.candles().t, this.clock, this.series.stepMs, this.intervalMs, start, shift)
  }

  measurePath(start: number, end: number) {
    if (!this.series) return null
    const { version, stepMs } = this.series
    const cached = this.pathCache
    if (cached && cached.version === version && cached.at === this.seenAt &&
        cached.bounds.start === start && cached.bounds.end === end) return { ...cached.bounds }
    const bounds = pathBounds(this.columns(), this.clock, stepMs, start, end)
    this.pathCache = { version, at: this.seenAt, bounds }
    return { ...bounds }
  }

  setMeasurement(range: { start: number; end: number } | null): void {
    if (range && (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.start >= range.end))
      throw new RangeError('Expected an increasing time range')
    this.measured = range && { ...range }
    this.invalidate()
  }

  /** Closest earlier reversal of a completed visible candle. Search newest first and wrap. */
  nextFlip(before: number): { start: number; k: number } | null {
    const series = this.series
    if (!series || this.intervalMs <= series.stepMs || this.intervalMs / series.stepMs > MAX_WINDOWS) return null
    const { start, end } = this.visibleRange()
    const bars = this.columns()
    const times = this.candles().t
    const first = lowerBound(times, start)
    const last = lowerBound(times, end)
    const pivot = Math.max(first, Math.min(last, lowerBound(times, before)))
    const n = this.intervalMs / series.stepMs
    for (let j = 0; j < last - first; j++) {
      const i = first + (pivot - first - 1 - j + last - first) % (last - first)
      const t = times[i]
      if (t + this.intervalMs > this.horizon() || this.clock.openTime(t, t + this.intervalMs) !== this.intervalMs) continue
      const base = indexOfSlot(bars.t, t)
      if (base < 0 || bars.t[base + n - 1] !== t + this.intervalMs - series.stepMs) continue
      const own = direction(bars.o[base], bars.c[base + n - 1])
      if (!own) continue
      for (let k = 1; k < n && k <= base; k++) {
        if (bars.t[base - k] !== t - k * series.stepMs || this.clock.isClosed(bars.t[base - k])) break
        if (direction(bars.o[base - k], bars.c[base - k + n - 1]) === -own) return { start: t, k }
      }
    }
    return null
  }

  /** Highlight time slots, including gaps. Useful for comparing independent charts. */
  setHighlights(times: readonly number[]): void {
    this.highlights = [...new Set(times.filter(Number.isFinite))].sort((a, b) => a - b)
    this.invalidate('overlay')
  }

  setCrosshair(time: number | null): void {
    this.linkedTime = time
    this.invalidate('overlay')
  }

  /** What was on screen when the pinned candle closed, against what is known now. */
  compare(): Comparison | null {
    const series = this.series
    if (this.pin === null || !series) return null
    const start = this.clock.bucket(this.pin, this.intervalMs)
    const at = this.clock.end(start, this.intervalMs)
    const now = this.info(this.liveCandles(this.intervalMs), series.columns, start, this.marketNow)
    const base = { at, recordedSince: series.recordedSince, now }
    if (at > this.marketNow) return { ...base, status: 'forming', seen: null, changes: [] }
    const then = series.asOf(at)
    const thenCandles = this.candlesAsOf(at, this.intervalMs)
    if (!then || !thenCandles) return { ...base, status: 'unrecorded', seen: null, changes: [] }
    const changes: Comparison['changes'] = []
    for (let slot = start; slot < at; slot += series.stepMs) {
      const i = indexOfSlot(then.t, slot)
      const before = i < 0 ? null : { o: then.o[i], h: then.h[i], l: then.l[i], c: then.c[i], v: then.v[i], final: then.final[i] }
      const after = series.valuesAt(slot)
      if (!sameOhlc(before, after)) changes.push({ slot, before, after })
    }
    return { ...base, status: changes.length ? 'changed' : 'same', seen: this.info(thenCandles, then, start, at), changes }
  }

  /** What the chart gained between two painted moments. */
  away(from: number, to: number): AwayReport | null {
    const series = this.series
    const then = series?.asOf(from)
    if (!series || !then) return null
    let added = 0
    let corrected = 0
    for (const slot of series.changedSince(from)) {
      const i = indexOfSlot(then.t, slot)
      if (i < 0) added++
      // The minute that was still open when the reader left is not a correction.
      else if (slot + series.stepMs <= from) corrected++
    }
    const now = series.columns
    return { from, to, added, corrected, open: then.c.at(-1) ?? null, close: now.c.at(-1) ?? null }
  }

  // ------------------------------------------------------------------ modes

  /** Pin the candle that contains `time`, or release the pin with null. */
  select(time: number | null): boolean {
    const next = time === null || !this.series ? null : floorTo(time, this.series.stepMs)
    if (next !== null && indexOfSlot(this.liveCandles(this.intervalMs).t, this.clock.bucket(next, this.intervalMs)) < 0) return false
    if (this.inspecting && next !== this.pin) this.leaveInspection(next !== null)
    this.seenAt = null
    this.pin = next
    this.options.emit?.('select', this.selected())
    this.invalidate()
    return true
  }

  /** Show the chart as it was painted when the pinned candle closed. Returns whether it is on. */
  setAsSeen(on: boolean): boolean {
    const comparison = on ? this.compare() : null
    const at = comparison?.status === 'same' || comparison?.status === 'changed' ? comparison.at : null
    if (at !== this.seenAt) {
      this.seenAt = at
      if (this.inspecting) this.emitClock()
      this.options.emit?.('select', this.selected())
      this.invalidate()
    }
    return at !== null
  }

  /** Why Shift the Clock cannot open for the pinned candle, or null when it can. */
  clockBlocker(): string | null {
    if (!this.series || this.pin === null) return 'Select a candle first.'
    const start = this.clock.bucket(this.pin, this.intervalMs)
    if (this.clock.end(start, this.intervalMs) < start + this.intervalMs) return 'Short session-end candle. Choose a shorter interval to compare equal windows.'
    const n = this.intervalMs / this.series.stepMs
    if (n < 2) return 'This candle is already the smallest unit in the data. Choose a longer interval.'
    if (n > MAX_WINDOWS) return `This interval has ${n} possible starting points. Choose a shorter one.`
    return null
  }

  /** Open the pinned candle and let its starting minute move. */
  openClock(): boolean {
    if (this.clockBlocker() !== null) return false
    if (!this.inspecting) {
      this.finishReturn()
      this.inspecting = { k: this.reading().standard, view: { ...this.view }, follow: this.follow, range: this.range, manual: this.manualRange }
      this.manualRange = null
      this.setFollow(false)
      this.frameInspection(true)
    }
    this.emitClock()
    return true
  }

  closeClock(): void {
    this.leaveInspection(true)
  }

  /** Move the window so that it starts `k` base bars before the pin. */
  shiftTo(k: number): void {
    if (!this.inspecting) return
    const next = clamp(Math.round(k), 0, this.windowCount - 1)
    if (next === this.inspecting.k) return
    this.inspecting.k = next
    this.emitClock()
    this.invalidate()
  }

  reading(): ClockReading {
    return readClock(this.columns(), this.series!.stepMs, this.intervalMs, this.clock, this.pin ?? 0, this.horizon())
  }

  private get windowCount(): number {
    return Math.round(this.intervalMs / this.series!.stepMs)
  }

  private emitClock(): void {
    if (!this.inspecting) return
    const reading = this.reading()
    this.options.emit?.('clock', { reading, current: reading.windows[reading.n - 1 - this.inspecting.k] })
  }

  private frameInspection(ease: boolean): void {
    const step = this.series!.stepMs
    const a = this.clock.toAxis(this.pin! - (this.intervalMs - step))
    const b = this.clock.toAxis(this.pin! + this.intervalMs)
    const pad = (b - a) * 0.04
    this.moveView(a - pad, b + pad, ease)
  }

  private finishReturn(): void {
    const e = this.easing
    if (e?.then) this.moveView(e.toL, e.toR, false, e.then)
  }

  private leaveInspection(ease: boolean): void {
    const saved = this.inspecting
    if (!saved) {
      if (!ease) this.finishReturn()
      return
    }
    this.inspecting = null
    this.range = saved.range
    this.manualRange = saved.manual
    this.options.emit?.('clock', null)
    const span = this.plotWidth * saved.view.msPerPx
    this.moveView(saved.view.right - span, saved.view.right, ease, () => this.setFollow(saved.follow))
  }

  private moveView(left: number, right: number, ease: boolean, then?: () => void): void {
    if (ease && this.options.motion !== false) {
      const fromR = this.view.right
      this.easing = { fromL: fromR - this.plotWidth * this.view.msPerPx, fromR, toL: left, toR: right, start: null, then }
    } else {
      this.easing = null
      this.view = { right, msPerPx: (right - left) / this.plotWidth }
      then?.()
    }
    this.invalidate()
  }

  private stepEasing(tick: number): void {
    const e = this.easing
    if (!e) return
    e.start ??= tick
    const p = clamp((tick - e.start) / EASE_MS, 0, 1)
    const f = 1 - Math.pow(1 - p, 3)
    const left = e.fromL + (e.toL - e.fromL) * f
    const right = e.fromR + (e.toR - e.fromR) * f
    this.view = { right, msPerPx: (right - left) / this.plotWidth }
    if (p >= 1) {
      this.easing = null
      e.then?.()
    }
  }

  // ------------------------------------------------------------------ gestures

  pointerDown(id: number, x: number, y: number, touch: boolean): void {
    this.pointers.set(id, { x, y, startX: x, startY: y, touch, moved: false })
    if (this.pointers.size === 2 && !this.inspecting) {
      const [a, b] = [...this.pointers.values()]
      const mid = (a.x + b.x) / 2
      a.moved = b.moved = true
      this.setFollow(false)
      this.drag = {
        kind: 'pinch',
        distance: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)),
        anchor: this.view.right - (this.plotWidth - mid) * this.view.msPerPx,
        msPerPx: this.view.msPerPx,
      }
      return
    }
    if (this.pointers.size > 1) return
    if (this.inspecting) {
      if (y >= this.plotHeight && y < this.plotHeight + STRIP_H && x <= this.plotWidth) {
        this.drag = { kind: 'strip' }
        this.shiftToStrip(x)
      } else this.drag = { kind: 'clock', k: this.inspecting.k, x }
    } else if (x > this.plotWidth) this.drag = { kind: 'price', range: this.scale.range, y }
    else this.drag = { kind: 'pan', right: this.view.right, x, range: this.manualRange, y }
  }

  pointerMove(id: number, x: number, y: number): void {
    const p = this.pointers.get(id)
    if (!p) return this.setCursor(x, y)
    p.x = x
    p.y = y
    if (!p.moved && Math.hypot(x - p.startX, y - p.startY) > (p.touch ? 8 : 3)) p.moved = true
    const d = this.drag
    if (!d) return
    switch (d.kind) {
      case 'pinch': {
        const [a, b] = [...this.pointers.values()]
        if (!a || !b) return
        const mid = (a.x + b.x) / 2
        const distance = Math.max(10, Math.hypot(a.x - b.x, a.y - b.y))
        const msPerPx = clamp((d.msPerPx * d.distance) / distance, this.intervalMs / MAX_SPACING, this.intervalMs / MIN_SPACING)
        this.view = this.limit({ msPerPx, right: d.anchor + (this.plotWidth - mid) * msPerPx })
        this.invalidate()
        return
      }
      case 'strip':
        return this.shiftToStrip(x)
      case 'scrub':
        return this.setCursor(x, y)
      case 'clock':
        if (p.moved) this.shiftTo(d.k - ((x - d.x) * this.view.msPerPx) / this.series!.stepMs)
        return
      case 'price': {
        if (!p.moved) return
        const mid = (d.range.min + d.range.max) / 2
        const half = Math.max(2, ((d.range.max - d.range.min) / 2) * Math.exp((y - d.y) / 160))
        this.manualRange = { min: mid - half, max: mid + half }
        this.invalidate()
        return
      }
      case 'pan':
        if (!p.moved) return
        if (!p.touch) this.setCursor(x, y)
        if (d.range) {
          const shift = ((y - d.y) / this.plotHeight) * (d.range.max - d.range.min)
          this.manualRange = { min: d.range.min + shift, max: d.range.max + shift }
        }
        this.panTo(d.right - (x - d.x) * this.view.msPerPx)
    }
  }

  /** `at` is a monotonic time used only to recognise a double tap. */
  pointerUp(id: number, x: number, y: number, at: number): void {
    const p = this.pointers.get(id)
    const d = this.drag
    this.pointers.delete(id)
    if (d?.kind === 'pinch') {
      // The finger that stays down continues as a pan from where it is now.
      const rest = [...this.pointers.values()][0]
      this.drag = rest ? { kind: 'pan', right: this.view.right, x: rest.x, range: null, y: rest.y } : null
      return
    }
    if (this.pointers.size) return
    this.drag = null
    if (!p || p.moved || d?.kind === 'scrub' || d?.kind === 'strip') return
    const double = at - this.lastTap.at < 350 && Math.hypot(x - this.lastTap.x, y - this.lastTap.y) < 24
    this.lastTap = double ? { at: -Infinity, x: 0, y: 0 } : { at, x, y }
    if (x > this.plotWidth) {
      if (double) {
        this.manualRange = null
        this.invalidate()
      }
      return
    }
    if (y > this.plotHeight || this.inspecting) return
    if (p.touch) this.setCursor(x, y)
    const bucket = this.bucketAt(x)
    const same = bucket !== null && this.pin !== null && this.clock.bucket(this.pin, this.intervalMs) === bucket
    if (double && bucket !== null) {
      if (!same) this.select(bucket)
      this.openClock()
    } else if (!same) this.select(bucket)
  }

  pointerCancel(id: number): void {
    this.pointers.delete(id)
    this.drag = null
  }

  pointerLeave(): void {
    if (!this.cursor) return
    this.cursor = null
    this.hovered = null
    this.options.emit?.('hover', null)
    this.invalidate('overlay')
  }

  /** The platform reports a press that stayed still. Dragging now reads values instead of panning. */
  longPress(id: number): boolean {
    const p = this.pointers.get(id)
    if (!p || p.moved || this.pointers.size !== 1 || this.drag?.kind !== 'pan') return false
    this.drag = { kind: 'scrub' }
    this.setCursor(p.x, p.y)
    return true
  }

  wheel(x: number, dx: number, dy: number): void {
    const sideways = Math.abs(dx) > Math.abs(dy)
    if (this.inspecting) {
      // One step per 30 px. A mouse notch is larger, a trackpad sends many tiny steps.
      const d = sideways ? dx : dy
      this.wheelSum = Math.sign(d) === Math.sign(this.wheelSum) ? this.wheelSum + d : d
      if (Math.abs(this.wheelSum) < 30) return
      this.wheelSum = 0
      this.shiftTo(this.inspecting.k - Math.sign(d))
    } else if (sideways) this.panTo(this.view.right + dx * this.view.msPerPx)
    else if (dy) this.zoom(Math.exp(clamp(dy, -120, 120) * 0.0022), clamp(x, 0, this.plotWidth))
  }

  /** Returns true when the key was used. */
  key(name: string, shift = false): boolean {
    if (!this.series?.size) return false
    const side = name === 'ArrowLeft' ? -1 : name === 'ArrowRight' ? 1 : 0
    if (side) {
      if (this.inspecting) this.shiftTo(this.inspecting.k - side)
      else if (shift) this.panTo(this.view.right + side * this.plotWidth * 0.25 * this.view.msPerPx)
      else this.stepSelection(side)
      return true
    }
    switch (name) {
      case '+':
      case '=':
        this.zoom(0.8, this.plotWidth / 2)
        return true
      case '-':
        this.zoom(1.25, this.plotWidth / 2)
        return true
      case 'End':
        this.scrollToLatest()
        return true
      case 'Enter':
        if (!this.inspecting) return this.openClock()
        this.closeClock()
        return true
      case 'Escape':
        if (this.seenAt !== null) this.setAsSeen(false)
        else if (this.inspecting) this.closeClock()
        else if (this.pin !== null) this.select(null)
        else return false
        return true
    }
    return false
  }

  private stepSelection(side: number): void {
    const t = this.liveCandles(this.intervalMs).t
    const i = this.pin === null ? t.length - 1 : clamp(lowerBound(t, this.clock.bucket(this.pin, this.intervalMs)) + side, 0, t.length - 1)
    this.select(t[i])
    const x = this.xOf(this.clock.center(t[i], this.intervalMs))
    if (x < 20) this.panTo(this.view.right + (x - 60) * this.view.msPerPx)
    else if (x > this.plotWidth - 20) this.panTo(this.view.right + (x - this.plotWidth + 60) * this.view.msPerPx)
  }

  private shiftToStrip(x: number): void {
    const n = this.windowCount
    this.shiftTo(n - 1 - clamp(Math.floor((x / this.plotWidth) * n), 0, n - 1))
  }

  private bucketAt(x: number): number | null {
    if (!this.series) return null
    const start = this.clock.bucket(this.timeAt(x), this.intervalMs)
    return indexOfSlot(this.candles().t, start) >= 0 ? start : null
  }

  private setCursor(x: number, y: number): void {
    this.cursor = { x, y }
    const bucket = x <= this.plotWidth && this.series && !this.inspecting ? this.clock.bucket(this.timeAt(x), this.intervalMs) : null
    if (bucket !== this.hovered) {
      this.hovered = bucket
      this.options.emit?.('hover', bucket === null ? null : this.info(this.candles(), this.columns(), bucket, this.horizon()))
    }
    this.invalidate('overlay')
  }

  private invalidate(what: 'all' | 'overlay' = 'all'): void {
    this.options.invalidate?.(what)
  }

  // ------------------------------------------------------------------ scenes

  /**
   * Build the main scene. `now` is market time, `tick` is a monotonic time for motion.
   * The work is proportional to what is visible, not to the length of the history.
   */
  frame(now: number, tick: number): Scene {
    this.marketNow = now
    const scene: Scene = []
    const series = this.series
    if (!series?.size || this.width < 40 || this.height < AXIS_H + STRIP_H + 20) return scene
    // The record is bounded. Once this moment has left it, say so instead of showing the present.
    if (this.seenAt !== null && !this.candlesAsOf(this.seenAt, this.intervalMs)) this.setAsSeen(false)
    if (this.unannounced) {
      this.unannounced = false
      if (this.inspecting) this.emitClock()
      if (this.pin !== null) this.options.emit?.('select', this.selected())
      // A listener may switch the series or tear the chart down.
      if (this.series !== series) return []
    }
    this.stepEasing(tick)
    if (this.follow && !this.easing) this.view.right = this.homeRight()!

    const candles = this.candles(this.inspecting ? series.stepMs : this.intervalMs)
    this.layoutPrices(candles)
    const { start, end } = this.visibleRange()
    const w = this.plotWidth
    const h = this.plotHeight
    const prices = priceTicks(this.scale, 46)
    const times = timeTicks(this.clock, start, end, this.view.msPerPx, 76, series.stepMs, this.offset)

    scene.push({ op: 'clip', rect: [0, 0, w, h] })
    scene.push({ op: 'line', tone: 'grid', width: 1, dash: 0, data: prices.flatMap((p) => [0, this.scale.y(p), w, this.scale.y(p)]) })
    scene.push({ op: 'line', tone: 'grid', width: 1, dash: 0, data: times.flatMap((t) => [this.xOf(t.t), 0, this.xOf(t.t), h]) })
    this.drawBreaks(scene, start, end)
    if (this.inspecting) this.drawWindowBack(scene)
    this.drawSelection(scene)
    const perColumn = this.drawCandles(scene, candles, start, end)
    if (this.measured && !this.inspecting && this.intervalMs === series.stepMs) this.drawDrop(scene, this.measured)
    if (this.seenAt !== null) this.drawAsSeen(scene, start)
    if (this.inspecting) this.drawWindowFront(scene)
    else this.drawLastPrice(scene)
    scene.push({ op: 'clip', rect: null })
    this.drawAxes(scene, prices, times, perColumn)
    if (this.inspecting) this.drawStrip(scene)

    if (!this.inspecting && !this.easing && this.seenAt === null) this.askForHistory(start)
    return scene
  }

  /** Crosshair, its labels and the readout. Cheap enough to rebuild on every pointer move. */
  overlay(): Scene {
    const scene: Scene = []
    const series = this.series
    if (!series?.size || this.width < 40 || this.gutter === 0) return scene
    const size = this.inspecting ? series.stepMs : this.intervalMs
    const w = this.plotWidth
    const h = this.plotHeight
    const marks: number[] = []
    const { start, end } = this.visibleRange()
    for (let i = lowerBound(this.highlights, start - size); i < this.highlights.length && this.highlights[i] < end; i++) {
      const t = this.highlights[i]
      const x = this.xOf(t)
      const width = Math.max(2, this.xOf(this.clock.end(t, size)) - x)
      marks.push(x, h - 6, width, 5, x + width / 2 - 1, 0, 2, 5)
    }
    if (marks.length) scene.push({ op: 'rect', tone: 'revised', data: marks })
    const c = this.cursor
    let bucket: number | null = null
    if (!c && this.linkedTime !== null) {
      const x = this.xOf(this.clock.center(this.linkedTime, size))
      if (x >= 0 && x <= w) {
        bucket = this.linkedTime
        scene.push({ op: 'line', tone: 'cross', width: 1, dash: 3, data: [x, 0, x, h] })
      }
    }
    if (c && c.x >= 0 && c.x <= w && c.y >= 0 && c.y <= h) {
      bucket = this.clock.bucket(this.timeAt(c.x), size)
      const x = this.xOf(this.clock.center(bucket, size))
      scene.push({ op: 'line', tone: 'cross', width: 1, dash: 3, data: [x, 0, x, h, 0, c.y, w, c.y] })
      this.tag(scene, clamp(c.y, 10, h - 10), formatPrice(this.scale.price(c.y), this.precision), 'label')
      const label = `${formatDay(bucket, this.offset)}  ${formatClock(bucket, this.offset)}`
      const tw = this.options.measure(label, 'axis') + 16
      const tx = clamp(x - tw / 2, 0, w - tw)
      const ty = this.height - AXIS_H
      scene.push({ op: 'rect', tone: 'label', data: [tx, ty + 3, tw, 20] })
      scene.push({ op: 'text', tone: 'labelText', face: 'axis', align: 'center', items: [{ x: tx + tw / 2, y: ty + 13, s: label }] })
    }
    if (this.options.readout !== false && !(this.inspecting && bucket === null)) {
      scene.push(...buildReadout({
        candles: this.candles(size),
        bucket,
        stepMs: series.stepMs,
        clock: this.clock,
        now: this.horizon(),
        precision: this.precision,
        widest: this.scale.range.max,
        width: w,
        measure: this.options.measure,
        offline: bucket !== null && this.isOffline(bucket, this.clock.end(bucket, size)),
      }))
    }
    return scene
  }

  private askForHistory(start: number): void {
    const oldest = this.series!.firstSlot!
    if (this.askedBefore === oldest) return
    const margin = this.plotWidth * this.view.msPerPx * 0.5
    if (this.clock.toAxis(start) >= this.clock.toAxis(oldest) + margin) return
    this.askedBefore = oldest
    this.options.emit?.('needhistory', { before: oldest })
  }

  private layoutPrices(candles: Candles): void {
    const { start, end } = this.visibleRange()
    let low = Infinity
    let high = -Infinity
    const scan = (set: Candles): void => {
      for (let i = lowerBound(set.t, this.clock.bucket(start, set.intervalMs)); i < set.t.length && set.t[i] < end; i++) {
        if (set.l[i] < low) low = set.l[i]
        if (set.h[i] > high) high = set.h[i]
      }
    }
    scan(candles)
    // Both versions share one scale, so a difference on screen is a difference in the data.
    if (this.seenAt !== null) scan(this.liveCandles(candles.intervalMs))
    // Keep the candles below the readout, the bracket and its label.
    const reserve = this.inspecting ? this.bracketTop + 14 : this.options.readout === false || this.plotHeight < 160 ? 0 : 34
    if (reserve && low < high) high += ((high - low) * reserve) / Math.max(60, this.plotHeight - reserve)
    if (low <= high) this.range = holdRange(this.easing ? null : this.range, low, high, Math.max(8, Math.abs(high) * 0.00005))
    const range = this.manualRange ?? this.range ?? { min: 0, max: 1 }
    this.scale = new PriceScale(range, this.plotHeight)
    // The gutter only grows, so a longer label never shifts the plot back and forth.
    const label = (p: number): number => this.options.measure(formatPrice(p, this.precision), 'axis')
    const need = Math.ceil(Math.max(label(range.max), label(range.min))) + 16
    if (need > this.gutter) this.gutter = need
  }

  private drawBreaks(scene: Scene, start: number, end: number): void {
    const h = this.plotHeight
    const folds = this.clock.within(start, end).flatMap((c) => [this.xOf(c.start), 0, this.xOf(c.start), h])
    if (folds.length) scene.push({ op: 'line', tone: 'border', width: 1, dash: 2, data: folds })
    const unknown: number[] = []
    const offline: number[] = []
    for (const g of findGaps(this.columns(), this.series!.stepMs, this.clock, this.offline, start, end)) {
      const x = this.xOf(g.start)
      const width = this.xOf(g.end) - x
      if (width >= 1) (g.cause === 'offline' ? offline : unknown).push(x, 0, width, h)
    }
    if (unknown.length) scene.push({ op: 'hatch', tone: 'gap', data: unknown })
    if (offline.length) scene.push({ op: 'hatch', tone: 'offline', data: offline })
  }

  private drawSelection(scene: Scene): void {
    if (this.measured && !this.inspecting) {
      const x = this.xOf(this.measured.start)
      const y = this.xOf(this.measured.end)
      scene.push({ op: 'rect', tone: 'veil', data: [x, 0, y - x, this.plotHeight] })
      scene.push({ op: 'line', tone: 'cross', width: 1, dash: 3, data: [x, 0, x, this.plotHeight, y, 0, y, this.plotHeight] })
      return
    }
    if (this.pin === null) return
    const size = this.inspecting ? this.series!.stepMs : this.intervalMs
    const start = this.clock.bucket(this.pin, size)
    const x = this.xOf(start)
    scene.push({ op: 'rect', tone: 'veil', data: [x, 0, Math.max(1, this.xOf(this.clock.end(start, size)) - x), this.plotHeight] })
  }

  /** Mark minute extremes only at native resolution. The dashed chord is a measurement. */
  private drawDrop(scene: Scene, { start, end }: { start: number; end: number }): void {
    const step = this.series!.stepMs
    if (start % step || end % step || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return
    const { peakTime, troughTime, minimum, maximum } = this.measurePath(start, end)!
    if (peakTime === null || troughTime === null || maximum === null) return
    const x1 = this.xOf(peakTime + step / 2), x2 = this.xOf(troughTime + step / 2)
    if (x2 < 0 || x1 > this.plotWidth) return
    const bars = this.columns()
    const y1 = this.scale.y(bars.h[indexOfSlot(bars.t, peakTime)])
    const y2 = this.scale.y(bars.l[indexOfSlot(bars.t, troughTime)])
    scene.push({ op: 'line', tone: 'bracket', width: 1.5, dash: 4, data: [x1, y1, x2, y2] })
    scene.push({ op: 'rect', tone: 'bracket', data: [x1 - 4, y1 - 4, 8, 8, x2 - 4, y2 - 4, 8, 8] })
    const s = (maximum === minimum ? 'Drop ' : 'Up to ') + (maximum * 100).toFixed(2) + '%'
    const width = this.options.measure(s, 'strong') + 16
    const x = (x1 + x2) / 2, y = (y1 + y2) / 2
    if (x < 0 || x > this.plotWidth || y < 14 || y > this.plotHeight - 14 || width > this.plotWidth) return
    const left = clamp(x - width / 2, 0, this.plotWidth - width)
    scene.push({ op: 'rect', tone: 'label', data: [left, y - 11, width, 22] })
    scene.push({ op: 'text', tone: 'labelText', face: 'strong', align: 'center', items: [{ x: left + width / 2, y, s }] })
  }

  private drawCandles(scene: Scene, candles: Candles, start: number, end: number): number {
    const size = candles.intervalMs
    const spacing = size / this.view.msPerPx
    const from = lowerBound(candles.t, this.clock.bucket(start, size))
    if (spacing < 1.6) return this.drawDense(scene, candles, from, end, spacing)

    const step = this.series!.stepMs
    const columns = this.columns()
    const now = this.horizon()
    const late = this.seenAt === null && !this.inspecting ? this.lateStarts() : null
    const batches = new Map<string, CandleBatch>()
    const marks: number[] = []
    for (let i = from; i < candles.t.length && candles.t[i] < end; i++) {
      const t = candles.t[i]
      const o = candles.o[i]
      const c = candles.c[i]
      let style: CandleStyle = 'solid'
      if (size > step && missingIn(candles, i, step, this.clock, now) > 0) style = 'partial'
      else if (this.steadinessShown && !this.inspecting) {
        const s = steadiness(columns, step, size, t, this.clock)
        if (s && s.agree < s.read) style = 'hollow'
      }
      const tone = dirTone(direction(o, c))
      const span = (this.clock.end(t, size) - t) / this.view.msPerPx
      const width = Math.max(1, Math.min(span * 0.74, span - 1))
      const key = tone + style + (span === spacing ? '' : width)
      let batch = batches.get(key)
      if (!batch) batches.set(key, (batch = { op: 'candles', tone, style, width, data: [] }))
      const x = this.xOf(t) + span / 2
      batch.data.push(x, this.scale.y(candles.h[i]), this.scale.y(Math.max(o, c)), this.scale.y(Math.min(o, c)), this.scale.y(candles.l[i]))
      if (late?.has(t)) marks.push(x - 2, this.plotHeight - 7, 4, 4)
    }
    scene.push(...batches.values())
    if (marks.length) scene.push({ op: 'rect', tone: 'revised', data: marks })
    return 1
  }

  /** Several candles share a pixel column. Merge them exactly, keeping every high and low. */
  private drawDense(scene: Scene, candles: Candles, from: number, end: number, spacing: number): number {
    const batches: Record<'up' | 'down' | 'flat', number[]> = { up: [], down: [], flat: [] }
    let column = NaN
    let merged: BarValues | null = null
    const flush = (): void => {
      if (!merged) return
      const { o, h, l, c } = merged
      batches[dirTone(direction(o, c))].push(column + 0.5, this.scale.y(h), this.scale.y(Math.max(o, c)), this.scale.y(Math.min(o, c)), this.scale.y(l))
    }
    for (let i = from; i < candles.t.length && candles.t[i] < end; i++) {
      const x = Math.floor(this.xOf(this.clock.center(candles.t[i], candles.intervalMs)))
      if (x !== column) {
        flush()
        column = x
        merged = null
      }
      merged = extend(merged, { o: candles.o[i], h: candles.h[i], l: candles.l[i], c: candles.c[i], v: null, final: true })
    }
    flush()
    for (const tone of ['up', 'down', 'flat'] as const) {
      if (batches[tone].length) scene.push({ op: 'candles', tone, style: 'solid', width: 1, data: batches[tone] })
    }
    return Math.max(1, Math.round(1 / spacing))
  }

  /** Outline candles whose values changed later, and cover the time that had not happened yet. */
  private drawAsSeen(scene: Scene, start: number): void {
    const at = this.seenAt!
    const size = this.inspecting ? this.series!.stepMs : this.intervalMs
    const h = this.plotHeight
    const edge = this.xOf(at)
    if (edge < this.plotWidth) {
      scene.push({ op: 'rect', tone: 'veil', data: [edge, 0, this.plotWidth - edge, h] })
      scene.push({ op: 'line', tone: 'revised', width: 1, dash: 3, data: [edge, 0, edge, h] })
    }
    const now = this.liveCandles(size)
    const seen = this.candles(size)
    const boxes: number[] = []
    for (let i = lowerBound(now.t, this.clock.bucket(start, size)); i < now.t.length && now.t[i] < at; i++) {
      const j = indexOfSlot(seen.t, now.t[i])
      if (j >= 0 && seen.o[j] === now.o[i] && seen.h[j] === now.h[i] && seen.l[j] === now.l[i] && seen.c[j] === now.c[i]) continue
      const left = this.xOf(now.t[i])
      const right = this.xOf(this.clock.end(now.t[i], size))
      const top = this.scale.y(now.h[i]) - 3
      const bottom = this.scale.y(now.l[i]) + 3
      boxes.push(left, top, right, top, right, top, right, bottom, right, bottom, left, bottom, left, bottom, left, top)
    }
    if (boxes.length) scene.push({ op: 'line', tone: 'revised', width: 1, dash: 0, data: boxes })
  }

  private drawLastPrice(scene: Scene): void {
    const last = this.columns().c.at(-1)
    if (last === undefined) return
    const y = this.scale.y(last)
    scene.push({ op: 'line', tone: this.lastTone(), width: 1, dash: 2, data: [0, y, this.plotWidth, y] })
  }

  private lastTone(): Tone {
    const candles = this.candles()
    const i = candles.t.length - 1
    return i < 0 ? 'flat' : dirTone(direction(candles.o[i], candles.c[i]))
  }

  private drawAxes(scene: Scene, prices: number[], times: TimeTick[], perColumn: number): void {
    const w = this.plotWidth
    const h = this.plotHeight
    const base = this.height - AXIS_H
    scene.push({ op: 'line', tone: 'border', width: 1, dash: 0, data: [w, 0, w, this.height, 0, base, this.width, base] })
    const visible = prices.map((p) => ({ x: w + 8, y: this.scale.y(p), s: formatPrice(p, this.precision) })).filter((p) => p.y > 8 && p.y < h - 8)
    scene.push({ op: 'text', tone: 'axis', face: 'axis', align: 'left', items: visible })
    const labels = times.map((t) => ({ x: this.xOf(t.t), y: base + 13, s: t.label, major: t.major })).filter((t) => t.x > 18 && t.x < w - 18)
    for (const major of [false, true]) {
      const items = labels.filter((t) => t.major === major).map(({ x, y, s }) => ({ x, y, s }))
      if (items.length) scene.push({ op: 'text', tone: major ? 'text' : 'axis', face: 'axis', align: 'center', items })
    }
    const last = this.columns().c.at(-1)
    if (!this.inspecting && last !== undefined) this.tag(scene, clamp(this.scale.y(last), 10, h - 10), formatPrice(last, this.precision), this.lastTone())
    if (perColumn > 1) {
      scene.push({ op: 'text', tone: 'muted', face: 'axis', align: 'right', items: [{ x: w - 10, y: h - 12, s: `${perColumn} candles per column` }] })
    }
  }

  private currentWindow(): { reading: ClockReading; window: ClockWindow } {
    const reading = this.reading()
    return { reading, window: reading.windows[reading.n - 1 - this.inspecting!.k] }
  }

  /** The minutes that differ from the exchange's own candle, and the candle body they produce. */
  private drawWindowBack(scene: Scene): void {
    const { reading, window } = this.currentWindow()
    const standard = reading.windows[reading.n - 1 - reading.standard]
    const band = (tone: Tone, a: number, b: number): void => {
      scene.push({ op: 'rect', tone, data: [this.xOf(a), 0, this.xOf(b) - this.xOf(a), this.plotHeight] })
    }
    if (window.start < standard.start) {
      band('enter', window.start, standard.start)
      band('leave', window.end, standard.end)
    } else if (window.start > standard.start) {
      band('leave', standard.start, window.start)
      band('enter', standard.end, window.end)
    }
    if (window.dir === null) return
    const x = this.xOf(window.start)
    const top = this.scale.y(Math.max(window.o!, window.c!))
    const bottom = this.scale.y(Math.min(window.o!, window.c!))
    scene.push({ op: 'rect', tone: `${dirTone(window.dir)}Soft`, data: [x, top, this.xOf(window.end) - x, Math.max(2, bottom - top)] })
  }

  private get bracketTop(): number {
    return this.options.readout === false ? 14 : 60
  }

  private drawWindowFront(scene: Scene): void {
    const { window } = this.currentWindow()
    const x1 = this.xOf(window.start)
    const x2 = this.xOf(window.end)
    const tone: Tone = window.dir === null ? 'unknown' : dirTone(window.dir)
    const top = this.bracketTop
    const h = this.plotHeight
    scene.push({ op: 'line', tone, width: 2, dash: 0, data: [x1, top, x2, top, x1, top, x1, h, x2, top, x2, h] })
    if (window.dir !== null) {
      const yo = this.scale.y(window.o!)
      const yc = this.scale.y(window.c!)
      scene.push({ op: 'line', tone, width: 3, dash: 0, data: [x1, yo, x1 + 12, yo, x2 - 12, yc, x2, yc] })
    }
    const label = `${formatClock(window.start, this.offset)} – ${formatClock(window.end, this.offset)}`
    const width = this.options.measure(label, 'strong') + 18
    const x = clamp((x1 + x2) / 2 - width / 2, 2, Math.max(2, this.plotWidth - width - 2))
    scene.push({ op: 'rect', tone, data: [x, top - 11, width, 22] })
    scene.push({ op: 'text', tone: 'labelText', face: 'strong', align: 'center', items: [{ x: x + width / 2, y: top, s: label }] })
  }

  /** One cell per possible starting minute. Drag along it to move the clock. */
  private drawStrip(scene: Scene): void {
    const { reading } = this.currentWindow()
    const w = this.plotWidth
    const y = this.plotHeight
    const cell = w / reading.n
    const gap = cell > 10 ? 2 : cell > 5 ? 1 : 0
    const rects: Record<'up' | 'down' | 'flat', number[]> = { up: [], down: [], flat: [] }
    const blanks: number[] = []
    reading.windows.forEach((win, i) => {
      const box = [i * cell + gap / 2, y + 10, Math.max(1, cell - gap), 20]
      ;(win.dir === null ? blanks : rects[dirTone(win.dir)]).push(...box)
    })
    scene.push({ op: 'line', tone: 'border', width: 1, dash: 0, data: [0, y, w, y] })
    for (const tone of ['up', 'down', 'flat'] as const) if (rects[tone].length) scene.push({ op: 'rect', tone, data: rects[tone] })
    if (blanks.length) scene.push({ op: 'hatch', tone: 'unknown', data: blanks })
    const x1 = (reading.n - 1 - this.inspecting!.k) * cell + 1
    const x2 = x1 + cell - 2
    scene.push({ op: 'line', tone: 'bracket', width: 2, dash: 0, data: [x1, y + 7, x2, y + 7, x2, y + 7, x2, y + 33, x2, y + 33, x1, y + 33, x1, y + 33, x1, y + 7] })
    // The small bar under the strip marks the candle the exchange would draw.
    scene.push({ op: 'rect', tone: 'text', data: [(reading.n - 0.5 - reading.standard) * cell - 4, y + 38, 8, 3] })
  }

  private tag(scene: Scene, y: number, text: string, tone: Tone): void {
    const x = this.plotWidth + 1
    scene.push({ op: 'rect', tone, data: [x, y - 10, this.gutter - 1, 20] })
    scene.push({ op: 'text', tone: 'labelText', face: 'axis', align: 'left', items: [{ x: x + 7, y, s: text }] })
  }
}

/** Fold the next bar into a running candle. */
function extend(a: BarValues | null, b: BarValues | null): BarValues | null {
  if (!b) return a
  if (!a) return { ...b }
  return { o: a.o, h: Math.max(a.h, b.h), l: Math.min(a.l, b.l), c: b.c, v: null, final: a.final && b.final }
}
