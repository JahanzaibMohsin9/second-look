import { emptyColumns, floorTo, indexOfSlot, lowerBound } from './types.ts'
import type { BarValues, Columns, Diagnostic } from './types.ts'

/**
 * The single source of truth for one instrument.
 *
 * Update rules, in full:
 *
 *  1. A quote belongs to the slot its source time falls in, never to "the last bar".
 *  2. Inside a slot, quotes are ordered by (source time, epoch, seq). Open is the price
 *     with the lowest key, close the price with the highest, high/low are max/min.
 *     All four are idempotent and order-independent, so duplicated and shuffled
 *     deliveries produce the same bar. No "seen messages" set is needed.
 *  3. A final bar replaces whatever quotes built. Quotes never change a final bar.
 *  4. A final bar replaces an older final bar unless its revision is older.
 *  5. Every change to something already painted is journaled, so an earlier
 *     state can be restored exactly. See `asOf`.
 */

export interface Quote {
  sourceMs: number
  price: number
  /** Identifies one run of the sender. A restarted relay must use a larger epoch. */
  epoch: number
  /** Delivery order inside an epoch. This is our order of receipt, not exchange chronology. */
  seq: number
}

export interface BarInput extends BarValues {
  t: number
  revision?: number
}

/** Ordering keys of the first and last quote that built a provisional bar. */
interface LiveKeys {
  first: readonly [number, number, number]
  last: readonly [number, number, number]
}

interface JournalEntry {
  /** When the change was first painted. */
  at: number
  slot: number
  /** Value painted before the change, null when the slot was empty. */
  before: BarValues | null
}

export interface SeriesOptions {
  stepMs: number
  journalLimit?: number
  maxBars?: number
}

const compareKey = (a: readonly number[], b: readonly number[]): number =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

const sameValues = (a: BarValues | null, b: BarValues | null): boolean =>
  a === b ||
  (a !== null && b !== null && a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c && a.v === b.v && a.final === b.final)

export class Series {
  readonly stepMs: number
  readonly columns: Columns = emptyColumns()
  /** Increases on every accepted change. Caches key on it. */
  version = 0
  /** Increases when the observation record grows or is cleared. */
  recordVersion = 0
  /** Earliest slot changed since the aggregate cache last looked. */
  dirtyFrom = Infinity
  /** Rejected input, most recent last. Bounded. */
  readonly diagnostics: Diagnostic[] = []

  private readonly journalLimit: number
  private readonly maxBars: number
  private readonly revisions = new Map<number, number>()
  private readonly live = new Map<number, LiveKeys>()
  private journal: JournalEntry[] = []
  private pending = new Map<number, BarValues | null>()
  private recordedFrom: number | null = null
  private cache: { at: number; version: number; columns: Columns } | null = null

  constructor(options: SeriesOptions) {
    this.stepMs = options.stepMs
    this.journalLimit = options.journalLimit ?? 8192
    this.maxBars = options.maxBars ?? 250_000
    if (!Number.isSafeInteger(this.maxBars) || this.maxBars < 1) throw new RangeError('maxBars must be a positive integer')
    if (!Number.isSafeInteger(this.journalLimit) || this.journalLimit < 0) throw new RangeError('journalLimit must be a nonnegative integer')
  }

  get size(): number {
    return this.columns.t.length
  }

  get firstSlot(): number | null {
    return this.size ? this.columns.t[0] : null
  }

  get lastSlot(): number | null {
    return this.size ? this.columns.t[this.size - 1] : null
  }

  /** Earliest moment `asOf` can answer for, or null before the first paint. */
  get recordedSince(): number | null {
    return this.recordedFrom
  }

  // ---------------------------------------------------------------- input

  /** Replace everything. Starts a new observation record. */
  reset(bars: readonly BarInput[]): void {
    const c = this.columns
    for (const key of ['t', 'o', 'h', 'l', 'c', 'v', 'final'] as const) c[key].length = 0
    this.revisions.clear()
    this.live.clear()
    this.journal = []
    this.pending.clear()
    this.recordedFrom = null
    this.recordVersion++
    this.cache = null
    this.mergeSorted(this.accept(bars))
    this.trim(this.maxBars)
    this.version++
    this.dirtyFrom = -Infinity
  }

  /**
   * Merge bars in one commit. Returns how many slots changed.
   * Bars older than the first known slot extend the context and are not journaled:
   * loading more history is not a correction of anything that was shown.
   */
  merge(bars: readonly BarInput[]): number {
    const accepted = this.accept(bars)
    if (!accepted.length) return 0
    const first = this.firstSlot
    if (accepted.length > 64) {
      if (first !== null) {
        for (const bar of accepted) {
          if (bar.t >= first) this.remember(bar.t, this.valuesAt(bar.t))
        }
      }
      this.mergeSorted(accepted)
    } else {
      for (const bar of accepted) {
        if (first !== null && bar.t >= first) this.remember(bar.t, this.valuesAt(bar.t))
        this.write(bar.t, bar)
      }
    }
    this.touch(accepted[0].t)
    this.trim()
    return accepted.length
  }

  /** Apply one live quote. Returns true when a visible value changed. */
  quote(q: Quote): boolean {
    if (!Number.isSafeInteger(q.price) || !Number.isFinite(q.sourceMs)) {
      this.reject('not-finite', q.sourceMs, `price ${q.price}`)
      return false
    }
    const slot = floorTo(q.sourceMs, this.stepMs)
    const current = this.valuesAt(slot)
    if (current?.final) {
      if (q.price > current.h || q.price < current.l) {
        this.reject('superseded', slot, 'late quote lies outside the published bar')
      }
      return false
    }
    const key = [q.sourceMs, q.epoch, q.seq] as const
    const keys = this.live.get(slot)
    if (!current || !keys) {
      this.remember(slot, current)
      this.write(slot, { o: q.price, h: q.price, l: q.price, c: q.price, v: null, final: false })
      this.live.set(slot, { first: key, last: key })
      this.touch(slot)
      this.trim()
      return true
    }
    const isFirst = compareKey(key, keys.first) < 0
    const isLast = compareKey(key, keys.last) > 0
    const next: BarValues = {
      o: isFirst ? q.price : current.o,
      h: Math.max(current.h, q.price),
      l: Math.min(current.l, q.price),
      c: isLast ? q.price : current.c,
      v: current.v,
      final: false,
    }
    if (isFirst) keys.first = key
    if (isLast) keys.last = key
    if (sameValues(current, next)) return false
    this.remember(slot, current)
    this.write(slot, next)
    this.touch(slot)
    return true
  }

  // ---------------------------------------------------------------- observation record

  /**
   * Declare that the current state has just been painted. Everything that changed
   * since the previous call becomes one journaled step, so the record holds
   * frames a person could have seen and nothing in between.
   */
  observe(nowMs: number): void {
    if (this.recordedFrom === null) {
      this.recordedFrom = nowMs
      this.pending.clear()
      return
    }
    for (const [slot, before] of this.pending) {
      if (sameValues(before, this.valuesAt(slot))) continue
      this.journal.push({ at: nowMs, slot, before })
      this.recordVersion++
    }
    this.pending.clear()
    const excess = this.journal.length - this.journalLimit
    if (excess > 0) {
      // Evict whole frames: a half-evicted frame would restore a state nobody saw.
      const at = this.journal[excess - 1].at
      let cut = excess
      while (cut < this.journal.length && this.journal[cut].at === at) cut++
      this.journal.splice(0, cut)
      this.recordedFrom = at
    }
  }

  /** Bars as they were painted at `at`, or null when that moment was not recorded. */
  asOf(at: number): Columns | null {
    if (this.recordedFrom === null || at < this.recordedFrom) return null
    if (this.cache && this.cache.at === at && this.cache.version === this.version) return this.cache.columns
    const undo = new Map<number, BarValues | null>()
    for (let i = this.journal.length - 1; i >= 0 && this.journal[i].at > at; i--) {
      undo.set(this.journal[i].slot, this.journal[i].before)
    }
    for (const [slot, before] of this.pending) if (!undo.has(slot)) undo.set(slot, before)
    const source = this.columns
    const out = emptyColumns()
    const push = (t: number, b: BarValues): void => {
      out.t.push(t)
      out.o.push(b.o)
      out.h.push(b.h)
      out.l.push(b.l)
      out.c.push(b.c)
      out.v.push(b.v)
      out.final.push(b.final)
    }
    for (let i = 0; i < source.t.length; i++) {
      const slot = source.t[i]
      const restored = undo.get(slot)
      if (restored === null) continue
      push(slot, restored ?? this.valuesAtIndex(i))
    }
    this.cache = { at, version: this.version, columns: out }
    return out
  }

  /** Slots whose painted value changed after `at`. */
  changedSince(at: number): number[] {
    const slots = new Set<number>()
    for (let i = this.journal.length - 1; i >= 0 && this.journal[i].at > at; i--) slots.add(this.journal[i].slot)
    return [...slots].sort((a, b) => a - b)
  }

  /**
   * For every slot repainted after its bucket had closed, the value painted at that close.
   * One pass: the first late change of a slot holds exactly the value it replaced.
   */
  valuesAtClose(bucketMs: number, clock?: import('./time.ts').TradingClock): Map<number, BarValues | null> {
    const out = new Map<number, BarValues | null>()
    for (const { at, slot, before } of this.journal) {
      const close = clock ? clock.end(clock.bucket(slot, bucketMs), bucketMs) : floorTo(slot, bucketMs) + bucketMs
      if (at > close && this.recordedFrom !== null && close >= this.recordedFrom && !out.has(slot)) out.set(slot, before)
    }
    return out
  }

  // ---------------------------------------------------------------- reading

  valuesAt(slot: number): BarValues | null {
    const i = indexOfSlot(this.columns.t, slot)
    return i < 0 ? null : this.valuesAtIndex(i)
  }

  private valuesAtIndex(i: number): BarValues {
    const c = this.columns
    return { o: c.o[i], h: c.h[i], l: c.l[i], c: c.c[i], v: c.v[i], final: c.final[i] }
  }

  // ---------------------------------------------------------------- internals

  /** Validate, resolve duplicates inside the batch, drop no-ops, sort. */
  private accept(bars: readonly BarInput[]): BarInput[] {
    const batch = new Map<number, BarInput>()
    for (const bar of bars) {
      const { t, o, h, l, c } = bar
      if (![t, o, h, l, c].every(Number.isSafeInteger)) {
        this.reject('not-finite', t, 'time and prices must be finite')
        continue
      }
      if (t % this.stepMs !== 0) {
        this.reject('misaligned', t, `start is not a multiple of ${this.stepMs} ms`)
        continue
      }
      if (h < Math.max(o, c) || l > Math.min(o, c)) {
        this.reject('bad-ohlc', t, `o ${o} h ${h} l ${l} c ${c}`)
        continue
      }
      const inBatch = batch.get(t)
      const current: BarValues | null = inBatch ?? this.valuesAt(t)
      const currentRevision = inBatch?.revision ?? this.revisions.get(t)
      if (current) {
        if (current.final && !bar.final) {
          this.reject('superseded', t, 'provisional bar after a final one')
          continue
        }
        if (current.final === bar.final && bar.revision !== undefined && currentRevision !== undefined) {
          if (bar.revision < currentRevision) {
            this.reject('stale-revision', t, `${bar.revision} < ${currentRevision}`)
            continue
          }
          if (bar.revision === currentRevision && !sameValues(current, bar)) {
            this.reject('conflict', t, `revision ${bar.revision} has two different values`)
            continue
          }
        }
        if (sameValues(current, bar)) {
          // A newer publication still advances the watermark, even without a repaint.
          if (bar.revision !== undefined) {
            if (inBatch) batch.set(t, bar)
            else this.revisions.set(t, bar.revision)
          }
          continue
        }
      }
      batch.set(t, bar)
    }
    const accepted = [...batch.values()].sort((a, b) => a.t - b.t)
    for (const bar of accepted) {
      if (bar.revision !== undefined) this.revisions.set(bar.t, bar.revision)
      if (bar.final) this.live.delete(bar.t)
      // A provisional bar owns its open. Any later quote may still move the close.
      else this.live.set(bar.t, { first: [-Infinity, 0, 0], last: [bar.t, -Infinity, 0] })
    }
    return accepted
  }

  private write(slot: number, b: BarValues): void {
    const c = this.columns
    const i = lowerBound(c.t, slot)
    if (i < c.t.length && c.t[i] === slot) {
      c.o[i] = b.o
      c.h[i] = b.h
      c.l[i] = b.l
      c.c[i] = b.c
      c.v[i] = b.v
      c.final[i] = b.final
      return
    }
    c.t.splice(i, 0, slot)
    c.o.splice(i, 0, b.o)
    c.h.splice(i, 0, b.h)
    c.l.splice(i, 0, b.l)
    c.c.splice(i, 0, b.c)
    c.v.splice(i, 0, b.v)
    c.final.splice(i, 0, b.final)
  }

  /** Linear merge for large batches, where repeated insertion would be quadratic. */
  private mergeSorted(bars: readonly BarInput[]): void {
    const c = this.columns
    const old = { ...c, t: c.t.slice(), o: c.o.slice(), h: c.h.slice(), l: c.l.slice(), c: c.c.slice(), v: c.v.slice(), final: c.final.slice() }
    for (const key of ['t', 'o', 'h', 'l', 'c', 'v', 'final'] as const) c[key].length = 0
    let i = 0
    let j = 0
    while (i < old.t.length || j < bars.length) {
      const takeNew = j < bars.length && (i >= old.t.length || bars[j].t <= old.t[i])
      if (takeNew) {
        const b = bars[j++]
        if (i < old.t.length && old.t[i] === b.t) i++
        c.t.push(b.t)
        c.o.push(b.o)
        c.h.push(b.h)
        c.l.push(b.l)
        c.c.push(b.c)
        c.v.push(b.v)
        c.final.push(b.final)
      } else {
        c.t.push(old.t[i])
        c.o.push(old.o[i])
        c.h.push(old.h[i])
        c.l.push(old.l[i])
        c.c.push(old.c[i])
        c.v.push(old.v[i])
        c.final.push(old.final[i])
        i++
      }
    }
  }

  private remember(slot: number, before: BarValues | null): void {
    if (this.recordedFrom !== null && !this.pending.has(slot)) this.pending.set(slot, before)
  }

  private touch(slot: number): void {
    this.version++
    if (slot < this.dirtyFrom) this.dirtyFrom = slot
  }

  /** Drop the oldest tenth once the cap is exceeded, so memory stays flat on endless streams. */
  private trim(keep = Math.max(1, Math.floor(this.maxBars * 0.9))): void {
    const c = this.columns
    if (c.t.length <= this.maxBars) return
    const drop = c.t.length - keep
    for (const slot of c.t.slice(0, drop)) {
      this.revisions.delete(slot)
      this.live.delete(slot)
      this.pending.delete(slot)
    }
    for (const key of ['t', 'o', 'h', 'l', 'c', 'v', 'final'] as const) c[key].splice(0, drop)
    const first = c.t[0]
    this.journal = this.journal.filter((entry) => entry.slot >= first)
    this.dirtyFrom = -Infinity
  }

  private reject(reason: Diagnostic['reason'], slot: number, detail: string): void {
    this.diagnostics.push({ reason, slot, detail })
    if (this.diagnostics.length > 100) this.diagnostics.shift()
  }
}
