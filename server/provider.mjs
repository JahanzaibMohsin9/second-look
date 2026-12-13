/** Everything that talks to Twelve Data. API keys never leave this file. */

const REST = 'https://api.twelvedata.com'
const STREAM = 'wss://ws.twelvedata.com/v1/quotes/price'

/** A partial subscription is common when a key covers only some instruments. */
export function availableSymbols(symbols, event) {
  const names = (items) => new Set((items ?? []).map((x) => typeof x === 'string' ? x : x.symbol))
  const failed = names(event.fails)
  const accepted = names(event.success)
  return new Set(symbols.filter((s) => !failed.has(s) && (accepted.size ? accepted.has(s) : event.status === 'ok')))
}

export class Provider {
  #keys
  #active = 0
  #socket = null
  #timers = new Set()
  #attempt = 0
  #lastMessage = 0
  #stopped = false
  /** Credits we allow ourselves this minute. Refilled from the plan the key reports. */
  #budget = { limit: 8, used: 0, minute: 0 }

  constructor(keys, { log = console.log } = {}) {
    this.#keys = keys.filter(Boolean)
    if (!this.#keys.length) throw new Error('No Twelve Data API key found. Set TWELVE_DATA_EVENT_KEY or TWELVE_DATA_API_KEY.')
    this.log = (...args) => log('[provider]', ...args.map((a) => this.redact(a)))
  }

  redact(text) {
    let out = String(text)
    for (const key of this.#keys) out = out.replaceAll(key, '[key]')
    return out
  }

  /** Pick the first key that works and learn its limits. */
  async start() {
    for (let i = 0; i < this.#keys.length; i++) {
      const r = await fetch(`${REST}/api_usage`, { headers: { Authorization: `apikey ${this.#keys[i]}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null)
      const usage = r?.ok ? await r.json() : null
      if (!usage?.plan_limit) continue
      this.#active = i
      this.#budget.limit = usage.plan_limit
      this.log(`using key ${i + 1} of ${this.#keys.length}, ${usage.plan_category}, ${usage.plan_limit} credits per minute`)
      return
    }
    throw new Error('None of the configured Twelve Data keys was accepted')
  }

  get creditsPerMinute() {
    return this.#budget.limit
  }

  #spend() {
    const minute = Math.floor(Date.now() / 60_000)
    if (minute !== this.#budget.minute) this.#budget = { ...this.#budget, minute, used: 0 }
    // Keep a tenth in reserve, at least one credit.
    if (this.#budget.used >= this.#budget.limit - Math.max(1, Math.floor(this.#budget.limit / 10))) return false
    this.#budget.used++
    return true
  }

  /** One-minute bars, oldest first, as [time, open, high, low, close, volume]. Unfinished minutes are dropped. */
  async bars(symbol, exchange, { size = 5000, end = null } = {}) {
    if (!this.#spend()) throw new Error('rate budget for this minute is used up')
    const query = new URLSearchParams({ symbol, exchange, interval: '1min', timezone: 'UTC', outputsize: String(size) })
    if (end !== null) query.set('end_date', new Date(end).toISOString().slice(0, 19).replace('T', ' '))
    const r = await fetch(`${REST}/time_series?${query}`, { headers: { Authorization: `apikey ${this.#keys[this.#active]}` }, signal: AbortSignal.timeout(20_000) })
    const body = await r.json()
    if ((r.status === 401 || r.status === 403 || body.code === 401 || body.code === 403) && this.#active + 1 < this.#keys.length) {
      this.log('key refused, switching to the next one')
      this.#active++
      await this.start()
      this.#socket?.close()
      return this.bars(symbol, exchange, { size, end })
    }
    if (!Array.isArray(body.values)) {
      if (body.code === 400 && /no data/i.test(body.message ?? '')) return []
      throw new Error(this.redact(body.message ?? `status ${r.status}`))
    }
    const now = Date.now()
    const out = []
    for (const v of body.values) {
      const t = Date.parse(`${v.datetime.replace(' ', 'T')}Z`)
      if (t + 60_000 <= now) out.push([t, +v.open, +v.high, +v.low, +v.close, v.volume === undefined ? null : +v.volume])
    }
    return out.sort((a, b) => a[0] - b[0])
  }

  /** Keep one upstream connection alive for all symbols. */
  stream(symbols, { onQuote, onState }) {
    const connect = () => {
      if (this.#stopped) return
      const socket = (this.#socket = new WebSocket(`${STREAM}?apikey=${this.#keys[this.#active]}`))
      this.#lastMessage = Date.now()
      socket.onopen = () => socket.send(JSON.stringify({ action: 'subscribe', params: { symbols: symbols.join(',') } }))
      socket.onmessage = (message) => {
        if (socket !== this.#socket) return
        this.#lastMessage = Date.now()
        let event
        try {
          event = JSON.parse(message.data)
        } catch {
          return
        }
        if (event.event === 'price') {
          if (Number.isFinite(event.price) && Number.isFinite(event.timestamp)) onQuote(event.symbol, event.timestamp * 1000, event.price)
        } else if (event.event === 'subscribe-status') {
          this.#attempt = 0
          const available = availableSymbols(symbols, event)
          const refused = symbols.filter((s) => !available.has(s))
          if (refused.length) this.log('live prices refused for', refused.join(', '))
          onState(true, available)
        }
      }
      socket.onerror = () => {}
      socket.onclose = () => {
        if (this.#socket !== socket) return
        this.#socket = null
        onState(false)
        if (this.#stopped) return
        const wait = Math.min(30_000, 500 * 2 ** this.#attempt++) * (0.6 + Math.random() * 0.8)
        this.log(`stream closed, retrying in ${Math.round(wait)} ms`)
        this.#later(connect, wait)
      }
    }
    connect()
    const beat = setInterval(() => {
      const socket = this.#socket
      if (!socket) return
      if (Date.now() - this.#lastMessage > 45_000) socket.close()
      else if (socket.readyState === 1) socket.send('{"action":"heartbeat"}')
    }, 10_000)
    this.#timers.add(beat)
  }

  #later(fn, ms) {
    const id = setTimeout(() => {
      this.#timers.delete(id)
      fn()
    }, ms)
    this.#timers.add(id)
  }

  stop() {
    this.#stopped = true
    for (const id of this.#timers) clearTimeout(id)
    this.#socket?.close()
  }
}
