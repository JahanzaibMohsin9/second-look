import type { Bar, Quote } from '../src/index.ts'

/**
 * A repeatable market and an unreliable network between it and the chart.
 * The same seed always gives the same prices and the same faults.
 */

const M = 60_000

export interface Faults {
  duplicate: boolean
  shuffle: boolean
  drop: boolean
  disconnect: boolean
  correct: boolean
}

export interface Trade extends Required<Quote> {
  /** The moment it happened, to the millisecond. The feed only reports the minute. */
  at: number
}

export interface Delivery {
  at: number
  kind: 'quote' | 'bar' | 'offline'
  quote?: Trade
  bar?: Bar
  offline?: { start: number; end: number }
  copy?: boolean
}

export interface Scenario {
  start: number
  end: number
  history: Bar[]
  trades: Trade[]
  correction: { at: number; bar: Bar } | null
  deliveries: Delivery[]
  lost: number
  copies: number
  late: number
}

export function random(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const cents = (n: number): number => Math.round(n * 100) / 100

export function simulate(seed: number, faults: Faults, options: { historyMinutes?: number; liveMinutes?: number; perMinute?: number } = {}): Scenario {
  const { historyMinutes = 90, liveMinutes = 30, perMinute = 30 } = options
  // Separate streams of chance, so switching a fault on never changes the market itself.
  const market = random(seed)
  const network = random(seed ^ 0x5bd1e995)
  const start = Date.UTC(2026, 0, 5, 12)
  const end = start + liveMinutes * M
  let price = 1000
  let drift = 0
  const step = (size: number): number => {
    drift = drift * 0.97 + (market() - 0.5) * 0.12
    price = cents(price + drift * size + (market() - 0.5) * size)
    return price
  }

  const history: Bar[] = []
  for (let i = historyMinutes; i > 0; i--) {
    const path = Array.from({ length: 12 }, () => step(1.3))
    history.push({ time: start - i * M, open: path[0], high: Math.max(...path), low: Math.min(...path), close: path[11] })
  }

  const trades: Trade[] = []
  for (let m = 0; m < liveMinutes; m++) {
    for (let i = 0; i < perMinute; i++) {
      const at = start + m * M + Math.floor(((i + market() * 0.9) / perMinute) * M)
      trades.push({ at, time: start + m * M, price: step(0.8), seq: trades.length + 1, epoch: 1 })
    }
  }

  const down = { start: start + Math.floor(liveMinutes * 0.4) * M, end: start + Math.floor(liveMinutes * 0.55) * M }
  const deliveries: Delivery[] = []
  let lost = 0
  let copies = 0
  let late = 0
  const offline = (t: number): boolean => faults.disconnect && t >= down.start && t < down.end
  for (const quote of trades) {
    const dropped = faults.drop && network() < 0.12
    if (dropped || offline(quote.at)) {
      lost++
      continue
    }
    const send = (copy: boolean): void => {
      let at = quote.at + 40
      if (faults.shuffle && network() < 0.35) at += network() * 100_000
      else if (copy) at += network() * 5000
      if (offline(at)) at = down.end + 1
      if (at > quote.at + 5000) late++
      deliveries.push({ at, kind: 'quote', quote, copy })
    }
    send(false)
    if (faults.duplicate && network() < 0.3) {
      copies++
      send(true)
    }
  }
  if (faults.disconnect) deliveries.push({ at: down.end, kind: 'offline', offline: down })

  let correction: Scenario['correction'] = null
  if (faults.correct) {
    const minute = start + Math.floor(liveMinutes * 0.2) * M
    const inside = trades.filter((t) => t.time === minute).map((t) => t.price)
    const bar: Bar = { time: minute, open: inside[0], high: cents(Math.max(...inside) + 2.4), low: Math.min(...inside), close: inside.at(-1)!, revision: 2 }
    correction = { at: start + Math.floor(liveMinutes * 0.7) * M, bar }
    deliveries.push({ at: correction.at, kind: 'bar', bar })
  }
  deliveries.sort((a, b) => a.at - b.at)
  return { start, end, history, trades, correction, deliveries, lost, copies, late }
}
