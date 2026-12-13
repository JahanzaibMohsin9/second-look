import { floorTo } from './types.ts'
import type { Closure } from './types.ts'

/**
 * Axis time: real UTC time with declared closures removed.
 *
 * Only a closure the host has declared is folded away. An unexplained hole keeps its
 * real width, because hiding it would hide the fact that data is missing.
 */
export class TradingClock {
  readonly closures: readonly Closure[]
  /** closedBefore[i] is the total closed time before closures[i]. */
  private readonly closedBefore: number[] = []
  private readonly total: number

  readonly sessionAligned: boolean

  constructor(closures: readonly Closure[] = [], sessionAligned = false) {
    this.sessionAligned = sessionAligned
    const merged: Closure[] = []
    for (const c of [...closures].sort((a, b) => a.start - b.start)) {
      if (!(c.end > c.start)) continue
      const last = merged[merged.length - 1]
      if (last && c.start <= last.end) last.end = Math.max(last.end, c.end)
      else merged.push({ start: c.start, end: c.end })
    }
    this.closures = merged
    let sum = 0
    for (const c of merged) {
      this.closedBefore.push(sum)
      sum += c.end - c.start
    }
    this.total = sum
  }

  /** Number of closures starting at or before `t`. */
  private countStarted(t: number): number {
    let lo = 0
    let hi = this.closures.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.closures[mid].start <= t) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  /** UTC to axis time. Every instant inside a closure maps to the fold. */
  toAxis(t: number): number {
    const n = this.countStarted(t)
    if (n === 0) return t
    const c = this.closures[n - 1]
    return t - this.closedBefore[n - 1] - (Math.min(t, c.end) - c.start)
  }

  /** Axis time to UTC. The fold itself resolves to the moment trading resumes. */
  toUtc(a: number): number {
    let lo = 0
    let hi = this.closures.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.closures[mid].start - this.closedBefore[mid] <= a) lo = mid + 1
      else hi = mid
    }
    if (lo === 0) return a
    const closed = lo < this.closures.length ? this.closedBefore[lo] : this.total
    return a + closed
  }

  isClosed(t: number): boolean {
    const n = this.countStarted(t)
    return n > 0 && t < this.closures[n - 1].end
  }

  /** Intraday sessions restart at the most recent declared reopening. */
  bucket(t: number, size: number): number {
    if (!this.sessionAligned) return floorTo(t, size)
    const previous = this.closures[this.countStarted(t) - 1]
    const anchor = previous && t >= previous.end ? previous.end : 0
    return anchor + floorTo(t - anchor, size)
  }

  /** The final candle may be shorter than its nominal interval. */
  end(start: number, size: number): number {
    if (!this.sessionAligned) return start + size
    const next = this.closures[this.countStarted(start)]
    return Math.min(start + size, next?.start ?? Infinity)
  }

  center(start: number, size: number): number {
    return start + (this.end(start, size) - start) / 2
  }

  /** Open time inside [start, end). */
  openTime(start: number, end: number): number {
    return Math.max(0, this.toAxis(end) - this.toAxis(start))
  }

  /** Closures that overlap [start, end). */
  within(start: number, end: number): Closure[] {
    const from = Math.max(0, this.countStarted(start) - 1)
    const out: Closure[] = []
    for (let i = from; i < this.closures.length && this.closures[i].start < end; i++) {
      if (this.closures[i].end > start) out.push(this.closures[i])
    }
    return out
  }
}

const S = 1000
const M = 60 * S
const H = 60 * M
const D = 24 * H
const STEPS = [S, 5 * S, 15 * S, 30 * S, M, 2 * M, 5 * M, 10 * M, 15 * M, 30 * M, H, 2 * H, 3 * H, 6 * H, 12 * H, D, 2 * D, 7 * D, 14 * D, 30 * D, 90 * D, 365 * D]

export interface TimeTick {
  t: number
  label: string
  /** First tick of a new calendar day. */
  major: boolean
}

/** UTC offset in ms for an instant. Injected so the core needs no time zone database. */
export type OffsetAt = (utcMs: number) => number

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (n: number): string => (n < 10 ? `0${n}` : `${n}`)

/** Civil date from epoch days, so ports do not depend on a platform calendar. */
export function civil(localMs: number): { y: number; m: number; d: number; h: number; min: number; s: number } {
  const days = Math.floor(localMs / D)
  const rest = localMs - days * D
  const z = days + 719468
  const era = Math.floor(z / 146097)
  const doe = z - era * 146097
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365)
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const m = mp < 10 ? mp + 3 : mp - 9
  return {
    y: yoe + era * 400 + (m <= 2 ? 1 : 0),
    m,
    d: doy - Math.floor((153 * mp + 2) / 5) + 1,
    h: Math.floor(rest / H),
    min: Math.floor((rest % H) / M),
    s: Math.floor((rest % M) / S),
  }
}

export function formatClock(t: number, offset: OffsetAt, seconds = false): string {
  const c = civil(t + offset(t))
  return `${two(c.h)}:${two(c.min)}${seconds ? `:${two(c.s)}` : ''}`
}

export function formatDay(t: number, offset: OffsetAt): string {
  const c = civil(t + offset(t))
  return `${c.d} ${MONTHS[c.m - 1]}`
}

export function timeTicks(clock: TradingClock, start: number, end: number, msPerPx: number, minPx: number, stepFloor: number, offset: OffsetAt): TimeTick[] {
  const wanted = minPx * msPerPx
  const step = STEPS.find((s) => s >= wanted && s >= stepFloor) ?? STEPS[STEPS.length - 1]
  const ticks: TimeTick[] = []
  let previousDay = NaN
  let previousAxis = -Infinity
  let local = floorTo(start + offset(start), step)
  // The loop runs over visible ticks only. The cap guards against absurd host input.
  for (let guard = 0; guard < 2000; guard++, local += step) {
    let t = local - offset(local - offset(local))
    if (t >= end) break
    if (t < start) continue
    const closure = clock.within(t, t + 1)[0]
    if (closure) {
      // Jump over the closure instead of walking through it one step at a time.
      local = Math.max(local, floorTo(closure.end - 1 + offset(closure.end), step))
      // Midnight and noon can both be closed. Anchor coarse labels at session opens.
      if (step < 12 * H || closure.end >= end) continue
      t = closure.end
    }
    const axis = clock.toAxis(t)
    if (axis - previousAxis < wanted * 0.6) continue
    const day = Math.floor((t + offset(t)) / D)
    const major = day !== previousDay && (step >= D || !!closure || !Number.isNaN(previousDay))
    ticks.push({ t, major, label: major || step >= D ? formatDay(t, offset) : formatClock(t, offset, step < M) })
    previousDay = day
    previousAxis = axis
  }
  return ticks
}
