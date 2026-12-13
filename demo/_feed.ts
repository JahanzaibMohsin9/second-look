import type { Bar, SeriesHandle } from '../src/index.ts'

/** Connects one chart series to the relay: history first, then numbered live events. */

export interface FeedState {
  link: 'loading' | 'live' | 'waiting' | 'paused' | 'failed'
  lastQuoteAt: number | null
}

export interface HistoryPage {
  symbol: string
  name: string
  venue: string
  precision: number
  hours: string
  cursor: { epoch: number; seq: number }
  bars: [number, number, number, number, number, number | null][]
  more: boolean
  closures: { start: number; end: number }[]
}

type Message =
  | { type: 'quote'; seq: number; time: number; price: number; received: number }
  | { type: 'bars'; seq: number; bars: HistoryPage['bars'] }
  | { type: 'ready'; epoch: number; seq: number; upstream: boolean; refused?: boolean }
  | { type: 'upstream'; up: boolean; refused?: boolean }
  | { type: 'reset' }

export const toBars = (rows: HistoryPage['bars']): Bar[] =>
  rows.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume }))

export async function fetchHistory(symbol: string, options: { before?: number; limit?: number; signal?: AbortSignal } = {}): Promise<HistoryPage> {
  const query = new URLSearchParams({ symbol })
  if (options.before) query.set('before', String(options.before))
  if (options.limit) query.set('limit', String(options.limit))
  const r = await fetch(`/api/history?${query}`, { signal: options.signal })
  const body = await r.json()
  if (!r.ok) throw new Error(body.error ?? `History request failed (${r.status})`)
  return body
}

export class Feed {
  private readonly series: SeriesHandle
  private readonly symbol: string
  private readonly onState: (state: FeedState) => void
  private readonly abort = new AbortController()
  private cursor = { epoch: 0, seq: 0 }
  private socket: WebSocket | null = null
  private retry: ReturnType<typeof setTimeout> | null = null
  private attempt = 0
  private downSince: number | null = null
  private paused = false
  private stopped = false
  private more = true
  private loadingOlder = false
  private state: FeedState = { link: 'loading', lastQuoteAt: null }

  constructor(series: SeriesHandle, symbol: string, onState: (state: FeedState) => void) {
    this.series = series
    this.symbol = symbol
    this.onState = onState
  }

  /** `first` is the page that was already fetched to learn the precision. */
  start(first: HistoryPage): void {
    this.series.setClosures(first.closures, first.hours === 'us-equity' ? 'session' : 'utc')
    this.series.setHistory(toBars(first.bars))
    this.cursor = first.cursor
    this.more = first.more
    this.connect()
  }

  async loadOlder(before: number): Promise<void> {
    if (!this.more || this.loadingOlder || this.stopped) return
    this.loadingOlder = true
    try {
      const page = await fetchHistory(this.symbol, { before, signal: this.abort.signal })
      if (this.stopped) return
      this.more = page.more && page.bars.length > 0
      if (page.closures.length) this.series.setClosures(page.closures, page.hours === 'us-equity' ? 'session' : 'utc')
      this.series.patchHistory(toBars(page.bars))
    } catch {
      // The reader can pan again. Nothing on screen is wrong in the meantime.
    } finally {
      this.loadingOlder = false
    }
  }

  /** Drop the connection on purpose, to show what a disconnect looks like. */
  pause(): void {
    this.paused = true
    // A browser may take seconds to confirm the close. Stop listening now.
    const socket = this.socket
    this.socket = null
    this.downSince ??= Date.now()
    socket?.close()
    this.clearRetry()
    this.update({ link: 'paused' })
  }

  resume(): void {
    if (!this.paused) return
    this.paused = false
    this.attempt = 0
    this.connect()
  }

  stop(): void {
    this.stopped = true
    this.abort.abort()
    this.clearRetry()
    const socket = this.socket
    this.socket = null
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = null
      socket.close()
    }
  }

  private connect(): void {
    if (this.stopped || this.paused) return
    const url = new URL('/stream', location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = (this.socket = new WebSocket(url))
    this.update({ link: this.state.link === 'loading' ? 'loading' : 'waiting' })
    socket.onopen = () => {
      if (this.socket === socket && !this.stopped) socket.send(JSON.stringify({ symbol: this.symbol, ...this.cursor }))
    }
    socket.onmessage = (e) => {
      if (this.socket === socket && !this.stopped) this.receive(JSON.parse(e.data))
    }
    socket.onclose = () => {
      if (this.socket !== socket || this.stopped) return
      this.socket = null
      this.downSince ??= Date.now()
      if (this.paused) return
      this.update({ link: 'waiting' })
      const wait = Math.min(15_000, 400 * 2 ** this.attempt++) * (0.7 + Math.random() * 0.6)
      this.retry = setTimeout(() => this.connect(), wait)
    }
  }

  private receive(message: Message): void {
    switch (message.type) {
      case 'quote':
        this.cursor.seq = Math.max(this.cursor.seq, message.seq)
        this.series.push({ time: message.time, price: message.price, seq: message.seq, epoch: this.cursor.epoch })
        this.update({ lastQuoteAt: message.received })
        return
      case 'bars':
        this.cursor.seq = Math.max(this.cursor.seq, message.seq)
        this.series.patchHistory(toBars(message.bars))
        return
      case 'reset':
        // The relay restarted or the gap is longer than its log. Repair from history instead.
        void this.refetch()
        return
      case 'ready':
        this.attempt = 0
        if (message.epoch === this.cursor.epoch) this.recovered()
        this.update({ link: message.refused ? 'failed' : message.upstream ? 'live' : 'waiting' })
        return
      case 'upstream':
        this.update({ link: message.refused ? 'failed' : message.up ? 'live' : 'waiting' })
    }
  }

  private async refetch(): Promise<void> {
    const socket = this.socket
    try {
      const page = await fetchHistory(this.symbol, { signal: this.abort.signal })
      if (this.stopped || this.socket !== socket) return
      this.cursor = page.cursor
      // Keep the wider session calendar from any older pages already loaded.
      this.series.patchHistory(toBars(page.bars))
      this.recovered()
      this.socket?.send(JSON.stringify({ symbol: this.symbol, ...this.cursor }))
    } catch {
      if (!this.stopped && this.socket === socket) socket?.close()
    }
  }

  private recovered(): void {
    if (this.downSince === null) return
    this.series.reportOffline(this.downSince, Date.now())
    this.downSince = null
  }

  private clearRetry(): void {
    if (this.retry !== null) clearTimeout(this.retry)
    this.retry = null
  }

  private update(change: Partial<FeedState>): void {
    this.state = { ...this.state, ...change }
    this.onState(this.state)
  }
}
