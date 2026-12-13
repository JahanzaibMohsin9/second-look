/**
 * Follows a live relay through repeated forced disconnects, then compares every finished
 * minute with freshly published bars. Usage: node scripts/soak.mjs [url] [minutes] [symbol]
 */
import { Series } from '../src/core/series.ts'

const [base = 'http://localhost:8787', minutes = '10', symbol = 'BTC/USD'] = process.argv.slice(2)
const M = 60_000
const toBar = ([t, o, h, l, c]) => ({ t, o: Math.round(o * 100), h: Math.round(h * 100), l: Math.round(l * 100), c: Math.round(c * 100), v: null, final: true })
const history = async (limit) => (await fetch(`${base}/api/history?symbol=${encodeURIComponent(symbol)}&limit=${limit}`)).json()
const wait = (ms) => new Promise((done) => setTimeout(done, ms))

const started = Date.now()
const first = await history(200)
const series = new Series({ stepMs: M })
series.reset(first.bars.map(toBar))
const cursor = { ...first.cursor }
const seen = { quotes: 0, repairs: 0, changedByRepair: 0, cuts: 0, resets: 0 }
let offline = 0

function open() {
  const socket = new WebSocket(`${base.replace(/^http/, 'ws')}/stream`)
  socket.onopen = () => socket.send(JSON.stringify({ symbol, ...cursor }))
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data)
    if (m.type === 'reset') seen.resets++
    if (m.seq && m.type !== 'ready') cursor.seq = Math.max(cursor.seq, m.seq)
    if (m.type === 'quote') {
      seen.quotes++
      const q = { sourceMs: m.time, price: Math.round(m.price * 100), epoch: cursor.epoch, seq: m.seq }
      series.quote(q)
      if (Math.random() < 0.2) series.quote(q)
    }
    if (m.type === 'bars') {
      seen.repairs += m.bars.length
      seen.changedByRepair += m.bars.filter((b) => {
        const was = series.valuesAt(b[0])
        const now = toBar(b)
        return was && (was.o !== now.o || was.h !== now.h || was.l !== now.l || was.c !== now.c)
      }).length
      series.merge(m.bars.map(toBar))
    }
  }
  return socket
}

while (Date.now() - started < Number(minutes) * M) {
  const socket = open()
  await wait(15_000 + Math.random() * 45_000)
  socket.close()
  seen.cuts++
  const pause = 2000 + Math.random() * (seen.cuts % 4 === 0 ? 100_000 : 10_000)
  offline += pause
  await wait(pause)
}
// Stay connected long enough for the last minutes to be published.
const last = open()
await wait(150_000)
last.close()

const fresh = (await history(400)).bars.map(toBar).filter((b) => b.t >= Math.floor(started / M) * M)
const wrong = fresh.filter((b) => {
  const mine = series.valuesAt(b.t)
  return !mine || mine.o !== b.o || mine.h !== b.h || mine.l !== b.l || mine.c !== b.c
})
console.log(JSON.stringify({ symbol, minutesCompared: fresh.length, wrong: wrong.length, offlineSeconds: Math.round(offline / 1000), ...seen, rejected: series.diagnostics.length }, null, 1))
process.exit(wrong.length ? 1 : 0)
