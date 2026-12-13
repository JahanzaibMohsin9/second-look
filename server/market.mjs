/** Instruments the demo offers, and the trading hours we can state with certainty. */

export const SYMBOLS = {
  'BTC/USD': { name: 'Bitcoin', venue: 'Binance', exchange: 'Binance', precision: 2, hours: 'always' },
  'ETH/USD': { name: 'Ethereum', venue: 'Binance', exchange: 'Binance', precision: 2, hours: 'always' },
  'BNB/USD': { name: 'BNB', venue: 'Binance', exchange: 'Binance', precision: 2, hours: 'always' },
  'AAPL': { name: 'Apple', venue: 'NASDAQ', exchange: 'NASDAQ', precision: 2, hours: 'us-equity' },
  'NVDA': { name: 'NVIDIA', venue: 'NASDAQ', exchange: 'NASDAQ', precision: 2, hours: 'us-equity' },
}

const HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03',
  '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
])
const HALF_DAYS = new Set(['2026-11-27', '2026-12-24', '2027-11-26'])

const DAY = 86_400_000
const newYork = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', hour: 'numeric', minute: 'numeric', day: 'numeric' })

/** UTC instant of a New York wall-clock time. */
function fromNewYork(day, hour, minute) {
  const guess = Date.parse(`${day}T00:00:00Z`) + (hour * 60 + minute) * 60_000
  for (const offset of [4, 5]) {
    const t = guess + offset * 3_600_000
    const p = Object.fromEntries(newYork.formatToParts(t).map((x) => [x.type, Number(x.value)]))
    if (p.hour === hour && p.minute === minute) return t
  }
  throw new Error(`cannot place ${day} ${hour}:${minute} in New York`)
}

/** Scheduled closures including the opening anchor of the first day. Empty for markets that never close. */
export function closuresFor(symbol, start, end) {
  if (SYMBOLS[symbol].hours !== 'us-equity') return []
  const sessions = []
  for (let t = Math.floor(start / DAY) * DAY - 5 * DAY; t < end + 6 * DAY; t += DAY) {
    const date = new Date(t)
    const day = date.toISOString().slice(0, 10)
    const weekday = date.getUTCDay()
    if (weekday === 0 || weekday === 6 || HOLIDAYS.has(day)) continue
    sessions.push([fromNewYork(day, 9, 30), fromNewYork(day, HALF_DAYS.has(day) ? 13 : 16, 0)])
  }
  const closures = []
  for (let i = 1; i < sessions.length; i++) {
    const closure = { start: sessions[i - 1][1], end: sessions[i][0] }
    if (closure.end >= Math.floor(start / DAY) * DAY && closure.start < end) closures.push(closure)
  }
  return closures
}

export function isOpen(symbol, now) {
  return !closuresFor(symbol, now, now + 1).some((c) => c.start <= now && now < c.end)
}
