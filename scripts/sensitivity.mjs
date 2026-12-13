/** How often does a candle change direction with its starting minute? Real prices against pure chance. */
import { Series } from '../src/core/series.ts'
import { steadiness } from '../src/core/analysis.ts'
import { random } from '../demo/_sim.ts'

const M = 60_000
const N = 15
function share(closes, start) {
  const s = new Series({ stepMs: M })
  s.reset(closes.map((b, i) => ({ t: b[2] ?? start + i * M, o: b[0], h: Math.max(...b), l: Math.min(...b), c: b[1], v: null, final: true })))
  let read = 0, fragile = 0, shifted = 0
  for (let t = Math.ceil((start + N * M) / (N * M)) * N * M; t + N * M <= (s.columns.t.at(-1) ?? start) + M; t += N * M) {
    const r = steadiness(s.columns, M, N * M, t)
    if (!r || r.read < N) continue
    read++
    if (r.agree < r.read) fragile++
    const at = (x) => s.valuesAt(x)
    if (Math.sign(at(t + (N - 1) * M).c - at(t).o) !== Math.sign(at(t + (N - 2) * M).c - at(t - M).o)) shifted++
  }
  return { candles: read, 'changed by one minute': `${((shifted / read) * 100).toFixed(1)}%`, 'changed by any start': `${((fragile / read) * 100).toFixed(1)}%` }
}

const r = random(1)
const normal = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r())
let p = 10_000_000
const walk = Array.from({ length: 200_000 }, () => [p, (p += Math.round(normal() * 2500))])
const rows = { 'random walk': share(walk, 0) }
const base = process.argv[2] ?? 'http://localhost:8787'
for (const symbol of ['BTC/USD', 'ETH/USD', 'BNB/USD']) {
  const { bars } = await (await fetch(`${base}/api/history?symbol=${encodeURIComponent(symbol)}`)).json()
  const gaps = bars.some((b, i) => i && b[0] - bars[i - 1][0] !== M)
  rows[symbol + (gaps ? ' (has gaps)' : '')] = share(bars.map((b) => [Math.round(b[1] * 100), Math.round(b[4] * 100), b[0]]), bars[0][0])
}
console.table(rows)
