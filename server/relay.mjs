/**
 * Serves the demo, history over HTTP and live events over one WebSocket per chart.
 * The charting library does not depend on anything in this folder.
 */
import { createServer } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzip } from 'node:zlib'
import { promisify } from 'node:util'
import { WebSocketServer } from 'ws'
import { Book } from './book.mjs'
import { SYMBOLS, closuresFor, isOpen } from './market.mjs'
import { Provider } from './provider.mjs'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'))
const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST ?? '127.0.0.1'
const TRUST_PROXY = process.env.TRUST_PROXY === '1'
const MAX_BARS = 45_000
const PAGE = 5000
const zip = promisify(gzip)

const provider = new Provider([process.env.TWELVE_DATA_EVENT_KEY, process.env.TWELVE_DATA_API_KEY])
const epoch = Date.now()
const books = new Map(Object.keys(SYMBOLS).map((s) => [s, new Book(epoch)]))
let upstream = false
let available = new Set()
const linkFor = (symbol) => ({ up: upstream && available.has(symbol), refused: upstream && !available.has(symbol) })

// ---------------------------------------------------------------- data

/** Concurrent requests for the same thing share one upstream call. */
const inFlight = new Map()
function once(key, work) {
  let job = inFlight.get(key)
  if (!job) inFlight.set(key, (job = work().finally(() => inFlight.delete(key))))
  return job
}

const load = (symbol) =>
  once(`load ${symbol}`, async () => {
    const book = books.get(symbol)
    if (!book.bars.length) book.confirm(await provider.bars(symbol, SYMBOLS[symbol].exchange), false)
  })

const loadOlder = (symbol) =>
  once(`older ${symbol}`, async () => {
    const book = books.get(symbol)
    if (book.complete) return
    const added = book.prepend(await provider.bars(symbol, SYMBOLS[symbol].exchange, { end: book.bars[0][0] - 60_000 }))
    if (!added || book.bars.length >= MAX_BARS) book.complete = true
  })

/**
 * Live candles are built from about one price per second, so their highs and lows are
 * approximations. The published bar follows within two minutes. Ask twice per minute and
 * re-read the last few, because a published bar can itself be corrected.
 */
async function repair() {
  const generous = provider.creditsPerMinute >= 100
  for (const [symbol, book] of books) {
    if (!book.bars.length || (!generous && !book.watchers)) continue
    const behind = Math.ceil((Date.now() - book.bars.at(-1)[0]) / 60_000)
    if (!isOpen(symbol, Date.now() - 180_000) && behind > 5) continue
    const size = Math.min(PAGE, Math.max(4, behind + 3))
    await provider.bars(symbol, SYMBOLS[symbol].exchange, { size }).then(
      (bars) => book.confirm(bars),
      (error) => console.warn('[repair]', symbol, provider.redact(error.message)),
    )
  }
}

function scheduleRepair() {
  const seconds = (Date.now() / 1000) % 60
  const marks = provider.creditsPerMinute >= 100 ? [8, 22, 50, 68] : [25, 85]
  setTimeout(() => repair().finally(scheduleRepair), (marks.find((m) => m > seconds + 1) - seconds) * 1000)
}

// ---------------------------------------------------------------- http

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ts': 'text/plain; charset=utf-8', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.apk': 'application/vnd.android.package-archive' }
const PAGES = { '/': 'index.html', '/lab': 'lab.html', '/harness': 'harness.html', '/docs': 'docs.html', '/embed': 'embed.html', '/flutter/': 'flutter/index.html' }

const visitors = new Map()
setInterval(() => visitors.clear(), 60_000).unref()
const addressOf = (req) => (TRUST_PROXY && String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim()) || req.socket.remoteAddress
function allowed(req) {
  const address = addressOf(req)
  const count = (visitors.get(address) ?? 0) + 1
  visitors.set(address, count)
  return count <= 240
}

async function sendJson(req, res, status, body) {
  let data = Buffer.from(JSON.stringify(body))
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
  if (data.length > 2000 && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
    data = await zip(data)
    headers['content-encoding'] = 'gzip'
  }
  res.writeHead(status, headers).end(data)
}

// Keep the dated demo available after it ages out of the rolling live book.
// Only this fixed window may bypass pagination. No arbitrary historical queries.
const exampleEnd = Date.UTC(2026, 11, 13, 0, 0)
let exampleBars

async function history(req, res, url) {
  const symbol = url.searchParams.get('symbol')
  const info = SYMBOLS[symbol]
  if (!info) return sendJson(req, res, 404, { error: 'Unknown symbol' })
  const limit = Math.min(PAGE, Math.max(1, Number(url.searchParams.get('limit')) || PAGE))
  const before = Number(url.searchParams.get('before')) || Infinity
  const book = books.get(symbol)
  if (symbol === 'BTC/USD' && before === exampleEnd && limit === 600 &&
      (!book.bars.length || book.bars[0][0] > before - limit * 60_000)) {
    const bars = exampleBars ?? await once('example', () => provider.bars(symbol, info.exchange, { size: limit, end: before - 60_000 }))
    if (bars.length === limit) exampleBars = bars
    return sendJson(req, res, 200, { symbol, ...info, cursor: book.cursor(), bars, more: false, closures: [] })
  }
  await load(symbol)
  while (before !== Infinity && !book.complete && (book.bars[0]?.[0] ?? 0) > before - limit * 60_000) await loadOlder(symbol)
  // The cursor is read before the bars. Anything in between is delivered twice, never missed.
  const cursor = book.cursor()
  const usable = before === Infinity ? book.bars : book.bars.filter((b) => b[0] < before)
  const bars = usable.slice(-limit)
  const from = bars[0]?.[0] ?? Date.now()
  await sendJson(req, res, 200, {
    symbol, ...info, cursor, bars,
    more: usable.length > bars.length || !book.complete,
    closures: closuresFor(symbol, from, Date.now() + 7 * 86_400_000),
  })
}

function sendFile(req, res, path) {
  const base = join(root, 'public')
  const file = normalize(join(base, PAGES[path] ?? path))
  if (!file.startsWith(base + sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found')
    return
  }
  const { size, mtimeMs } = statSync(file)
  const tag = `"${size.toString(36)}-${Math.round(mtimeMs).toString(36)}"`
  const headers = {
    'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
    etag: tag,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
  }
  // The library can be imported from any page. Everything else stays same-origin.
  if (path.startsWith('/lib/')) headers['access-control-allow-origin'] = '*'
  // A browser asks every time, but unchanged files are not sent again.
  if (req.headers['if-none-match']?.includes(tag.slice(1, -1))) return void res.writeHead(304, headers).end()
  res.writeHead(200, headers)
  createReadStream(file).pipe(res)
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://relay')
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end()
    if (!url.pathname.startsWith('/api/')) return sendFile(req, res, decodeURIComponent(url.pathname))
    if (!allowed(req)) return void (await sendJson(req, res, 429, { error: 'Too many requests. Try again in a minute.' }))
    if (url.pathname === '/api/history') return void (await history(req, res, url))
    if (url.pathname === '/api/symbols') return void (await sendJson(req, res, 200, Object.entries(SYMBOLS).map(([symbol, s]) => ({ symbol, name: s.name, venue: s.venue, open: isOpen(symbol, Date.now()) }))))
    if (url.pathname === '/api/health') return void (await sendJson(req, res, upstream ? 200 : 503, { upstream, uptime: Math.round(process.uptime()) }))
    await sendJson(req, res, 404, { error: 'Not found' })
  } catch (error) {
    console.error('[http]', provider.redact(error.message))
    if (!res.headersSent) await sendJson(req, res, 502, { error: 'Market data is unavailable right now' })
    else res.destroy()
  }
})

// ---------------------------------------------------------------- live

const sockets = new WebSocketServer({ server, path: '/stream', maxPayload: 1024 })
sockets.on('connection', (socket, req) => {
  // Pages on other sites may not use this relay. History has the same limit through CORS.
  const origin = req.headers.origin
  if (origin && URL.parse(origin)?.host !== req.headers.host) return socket.close(1008, 'origin')
  if (sockets.clients.size > 600 || !allowed(req)) return socket.close(1013, 'busy')
  let release = null
  socket.alive = true
  socket.on('pong', () => (socket.alive = true))
  socket.on('error', () => {})
  socket.on('close', () => release?.())
  const send = (message) => {
    // A reader that cannot keep up is disconnected. It resumes from its own cursor.
    if (socket.bufferedAmount > 1_000_000) return socket.terminate()
    if (socket.readyState === 1) socket.send(JSON.stringify(message))
  }
  socket.on('message', (raw) => {
    let ask
    try {
      ask = JSON.parse(raw)
    } catch {
      return socket.close(1003, 'bad message')
    }
    const book = books.get(ask?.symbol)
    if (!book) return socket.close(1008, 'unknown symbol')
    release?.()
    socket.symbol = ask.symbol
    const missed = book.since(Number(ask.epoch), Number(ask.seq))
    if (!missed) send({ type: 'reset' })
    else for (const event of missed) send(event)
    const { up, refused } = linkFor(ask.symbol)
    send({ type: 'ready', epoch: book.epoch, seq: book.seq, upstream: up, refused })
    release = book.watch(send)
  })
})
setInterval(() => {
  for (const socket of sockets.clients) {
    if (!socket.alive) socket.terminate()
    else {
      socket.alive = false
      socket.ping()
    }
  }
}, 20_000).unref()

// ---------------------------------------------------------------- start

await provider.start()
for (const symbol of books.keys()) {
  await load(symbol).catch((error) => console.warn('[load]', symbol, provider.redact(error.message)))
  if (provider.creditsPerMinute < 100) break
}
provider.stream([...books.keys()], {
  onQuote: (symbol, time, price) => books.get(symbol)?.quote(time, price),
  onState: (up, accepted = new Set()) => {
    upstream = up
    available = accepted
    for (const socket of sockets.clients) {
      if (socket.readyState === 1 && socket.symbol) socket.send(JSON.stringify({ type: 'upstream', ...linkFor(socket.symbol) }))
    }
  },
})
scheduleRepair()
server.listen(PORT, HOST, () => console.log(`second-look relay on http://${HOST}:${PORT}`))

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    provider.stop()
    for (const socket of sockets.clients) socket.close(1001, 'restarting')
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 2000).unref()
  })
}
