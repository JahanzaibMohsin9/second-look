/**
 * One instrument inside the relay: confirmed bars plus a numbered event log.
 *
 * The log is what makes reconnecting simple. Every quote and every bar repair gets the
 * next number. A client that says "I have everything up to 812" receives 813 onwards.
 * Numbers describe the order in which this relay handled events. They are not an
 * exchange sequence, and the feed does not provide one.
 */
export class Book {
  /** @type {number[][]} confirmed bars, oldest first */
  bars = []
  complete = false
  seq = 0
  #log = []
  #limit
  #listeners = new Set()

  constructor(epoch, limit = 6000) {
    this.epoch = epoch
    this.#limit = limit
  }

  get watchers() {
    return this.#listeners.size
  }

  #append(event) {
    const entry = { ...event, seq: ++this.seq }
    this.#log.push(entry)
    if (this.#log.length > this.#limit * 1.2) this.#log.splice(0, this.#log.length - this.#limit)
    for (const listener of this.#listeners) listener(entry)
  }

  quote(time, price) {
    this.#append({ type: 'quote', time, price, received: Date.now() })
  }

  /** Merge confirmed bars. Only new or changed ones are announced. */
  confirm(incoming, announce = true) {
    const index = new Map(this.bars.slice(-Math.max(incoming.length * 2, 500)).map((b) => [b[0], b]))
    const changed = []
    for (const bar of incoming) {
      const known = index.get(bar[0])
      if (known) {
        if (known.every((v, i) => v === bar[i])) continue
        known.splice(0, known.length, ...bar)
      } else this.bars.push(bar)
      changed.push(bar)
    }
    if (!changed.length) return 0
    this.bars.sort((a, b) => a[0] - b[0])
    if (announce) this.#append({ type: 'bars', bars: changed })
    return changed.length
  }

  /** Older context. It is served on request and never announced as a change. */
  prepend(older) {
    const first = this.bars[0]?.[0] ?? Infinity
    const fresh = older.filter((b) => b[0] < first)
    this.bars = fresh.concat(this.bars)
    return fresh.length
  }

  /**
   * Where a client holding the confirmed bars should continue from: just before the first
   * quote of a minute that has not been confirmed. Replaying more than needed is harmless.
   */
  cursor() {
    const last = this.bars.at(-1)?.[0] ?? -Infinity
    const open = this.#log.find((e) => e.type === 'quote' && e.time > last)
    return { epoch: this.epoch, seq: open ? open.seq - 1 : this.seq }
  }

  /** Events after `seq`, or null when the log no longer reaches back that far. */
  since(epoch, seq) {
    if (epoch !== this.epoch || seq > this.seq) return null
    const first = this.#log[0]?.seq ?? this.seq + 1
    if (seq < first - 1) return null
    return this.#log.filter((e) => e.seq > seq)
  }

  watch(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }
}
