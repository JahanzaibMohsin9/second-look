import { createChart } from 'second-look'
import type { Bar, CandleInfo, ChartEvents, SeriesHandle } from '../src/index.ts'
import { Feed, fetchHistory, toBars } from './_feed.ts'
import type { FeedState, HistoryPage } from './_feed.ts'

const M = 60_000
const INTERVALS = ['1m', '5m', '15m', '1h']
/** A real Binance BTC/USD candle: 12 December 2026, 21:45 UTC. */
const EXAMPLE = Date.UTC(2026, 11, 12, 21, 45)

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const params = new URLSearchParams(location.search)
const symbolSelect = $<HTMLSelectElement>('symbol')
const status = $('status')
const actions = $('actions')

let replayNow: number | null = null
let interval = INTERVALS.includes(params.get('interval') ?? '') ? params.get('interval')! : '15m'
let symbol = params.get('symbol') ?? 'BTC/USD'
let page: HistoryPage | null = null
let handle: SeriesHandle | null = null
let feed: Feed | null = null
let feedState: FeedState = { link: 'loading', lastQuoteAt: null }
let request = 0
let example: { stage: 'plain' | 'withheld' | 'restored'; bars: Bar[] } | null = null
let selected: CandleInfo | null = null
let clock: ChartEvents['clock'] = null
let asSeen = false
let following = true

const chart = createChart($('chart'), {
  interval,
  theme: document.documentElement.dataset.theme as 'dark' | 'light',
  label: 'Price chart. Arrow keys move between candles, Enter opens one, End returns to the latest.',
  now: () => replayNow ?? Date.now(),
})

// ---------------------------------------------------------------- text

const clockText = (t: number): string => new Date(t).toISOString().slice(11, 16)
const dayText = (t: number): string => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const price = (n: number): string => n.toLocaleString('en-US', { minimumFractionDigits: page?.precision ?? 2, maximumFractionDigits: page?.precision ?? 2 })
const tone = (d: number): string => (d > 0 ? 'up' : d < 0 ? 'down' : '')
const moved = (open: number, close: number): string =>
  close === open ? 'unchanged' : `${close > open ? 'up' : 'down'} ${price(Math.abs(close - open))}`

type Piece = string | { text: string; tone: string }
function write(element: HTMLElement, ...pieces: Piece[]): void {
  element.replaceChildren(...pieces.map((p) => {
    if (typeof p === 'string') return document.createTextNode(p)
    const span = document.createElement('span')
    span.className = p.tone
    span.textContent = p.text
    return span
  }))
}

interface Action {
  id: string
  text: string
  main?: boolean
  pressed?: boolean
  disabled?: boolean
  run?: () => void
  hold?: boolean
}

/** Update buttons in place, so a live tick never steals focus or cancels a press. */
function showActions(list: Action[]): void {
  const existing = new Map([...actions.children].map((b) => [(b as HTMLElement).dataset.id!, b as HTMLButtonElement]))
  const wanted = list.map((a) => {
    let b = existing.get(a.id)
    if (!b) {
      b = document.createElement('button')
      b.dataset.id = a.id
      if (a.hold) bindHold(b)
    }
    if (!a.hold) b.onclick = a.run ?? null
    b.className = a.hold ? 'hold' : a.main ? 'main' : ''
    b.disabled = a.disabled ?? false
    if (b.textContent !== a.text) b.textContent = a.text
    if (a.pressed === undefined) b.removeAttribute('aria-pressed')
    else b.setAttribute('aria-pressed', String(a.pressed))
    return b
  })
  if (wanted.length !== actions.children.length || wanted.some((b, i) => actions.children[i] !== b)) actions.replaceChildren(...wanted)
}

/** Hold to peek, tap to keep. The same button serves a mouse, a finger and a keyboard. */
function bindHold(button: HTMLButtonElement): void {
  let pressedAt = 0
  let wasOn = false
  const set = (on: boolean): void => {
    asSeen = chart.setAsSeen(on)
    render()
  }
  button.addEventListener('pointerdown', (e) => {
    button.setPointerCapture(e.pointerId)
    pressedAt = e.timeStamp
    wasOn = asSeen
    set(true)
  })
  button.addEventListener('pointerup', (e) => {
    const held = e.timeStamp - pressedAt > 350
    if (held || wasOn) set(false)
  })
  button.addEventListener('pointercancel', () => set(false))
  button.addEventListener('keydown', (e) => {
    if (e.key !== ' ' && e.key !== 'Enter') return
    e.preventDefault()
    if (!e.repeat) set(!asSeen)
  })
}

// ---------------------------------------------------------------- inspector

function render(): void {
  const title = $('title')
  const detail = $('detail')
  if (clock) return renderClock(title, detail)
  if (selected) return renderSelected(title, detail, selected)
  if ($('fragile').getAttribute('aria-pressed') === 'true') {
    const { judged, fragile } = chart.visibleSteadiness()
    write(title, judged ? `${fragile} of ${judged} candles on screen change colour` : 'One-minute candles cannot be split further')
    write(detail, judged
      ? 'Hollow candles point the other way, or nowhere, for at least one other starting minute. Random prices do this almost as often, so it is a limit of candles and not a signal.'
      : 'Choose a longer interval to see which candles depend on where the clock starts.')
  } else {
    write(title, 'Pick a candle to check it')
    write(detail, 'Click any candle, or open a real one that turns from red to green when the clock moves by one minute.')
  }
  showActions([{ id: 'example', text: 'Show the real example', main: true, run: () => void openExample() }])
}

function renderSelected(title: HTMLElement, detail: HTMLElement, c: CandleInfo): void {
  write(title, `${dayText(c.start)}, ${clockText(c.start)}–${clockText(c.end)} UTC: `, { text: moved(c.open, c.close), tone: tone(c.close - c.open) })
  const pieces: Piece[] = []
  const comparison = chart.compare()
  if (c.forming) pieces.push('This candle is still forming. ')
  else if (c.have < c.expected) pieces.push(`Only ${c.have} of its ${c.expected} minutes have arrived. `)
  else if (c.steady && c.steady.read > 1) {
    const other = c.steady.read - c.steady.agree
    pieces.push(other ? `${other} of the other ${c.steady.read - 1} starting minutes give a different direction. ` : `All ${c.steady.read} starting minutes agree on the direction. `)
  }
  let recorded = false
  if (comparison?.status === 'unrecorded') pieces.push('It closed before this page was open, so there is no record of how it looked then.')
  else if (comparison?.status === 'same') {
    recorded = true
    pieces.push('Nothing in it has changed since it closed.')
  } else if (comparison?.status === 'changed') {
    recorded = true
    const { seen, now, changes } = comparison
    const added = changes.filter((x) => !x.before).length
    const fixed = changes.length - added
    const what = [added ? `${added} ${added === 1 ? 'minute' : 'minutes'} arrived` : '', fixed ? `${fixed} ${fixed === 1 ? 'minute was' : 'minutes were'} corrected` : ''].filter(Boolean).join(' and ')
    pieces.push({ text: `${what} after it closed. `, tone: 'late' })
    if (seen && now) pieces.push(describeChange(seen, now))
  }
  write(detail, ...pieces)
  const list: Action[] = []
  if (c.end - c.start > M) list.push({ id: 'open', text: 'Shift the clock', main: true, run: openClock })
  list.push({ id: 'seen', text: `As seen at ${clockText(c.end)}`, hold: true, pressed: asSeen, disabled: !recorded })
  if (example) list.push({ id: 'live', text: 'Back to live', run: () => void load(symbol) })
  else list.push({ id: 'clear', text: 'Deselect', run: () => chart.select(null) })
  showActions(list)
}

function describeChange(seen: CandleInfo, now: CandleInfo): string {
  const parts = (['open', 'high', 'low', 'close'] as const).filter((k) => seen[k] !== now[k]).map((k) => `${k} ${price(seen[k])} → ${price(now[k])}`)
  if (!parts.length) return 'Its open, high, low and close stayed the same.'
  const text = `${parts.join(', ')}.`
  return text[0].toUpperCase() + text.slice(1)
}

function openClock(): void {
  const blocked = chart.openClock()
  if (blocked) write($('detail'), blocked)
}

function renderClock(title: HTMLElement, detail: HTMLElement): void {
  const { reading, current } = clock!
  const standard = reading.windows[reading.n - 1 - reading.standard]
  const at = `Start at ${clockText(current.start)}: `
  if (current.dir === null) {
    const why = current.status === 'future' ? 'not finished yet' : current.status === 'session' ? 'crosses a market closure' : `cannot be read without ${current.missing.slice(0, 3).map(clockText).join(', ')}${current.missing.length > 3 ? ' and more' : ''}`
    write(title, at, { text: why, tone: 'late' })
  } else write(title, at, { text: moved(current.o!, current.c!), tone: tone(current.dir) })

  const counts: Piece[] = [`Of ${reading.n} possible starting minutes, `, { text: `${reading.up} go up`, tone: 'up' }, ', ', { text: `${reading.down} go down`, tone: 'down' }]
  if (reading.flat) counts.push(`, ${reading.flat} end flat`)
  if (reading.unknown) counts.push(', ', { text: `${reading.unknown} cannot be read`, tone: 'late' })
  counts.push('. ')
  if (current === standard || current.k === reading.standard) counts.push(`This is the usual ${interval} candle.`)
  else if (current.dir !== null && standard.dir !== null) counts.push(`Compared with the usual candle, the open is ${price(current.o!)} instead of ${price(standard.o!)} and the close is ${price(current.c!)} instead of ${price(standard.c!)}.`)
  if (asSeen) counts.unshift({ text: `As known at ${clockText(selected?.end ?? current.end)}. `, tone: 'late' })
  write(detail, ...counts)

  const list: Action[] = [
    { id: 'earlier', text: 'Earlier', disabled: current.k >= reading.n - 1, run: () => chart.shiftClock(current.k + 1) },
    { id: 'later', text: 'Later', disabled: current.k <= 0, run: () => chart.shiftClock(current.k - 1) },
  ]
  if (example) {
    if (example.stage === 'withheld') list.push({ id: 'minute', text: 'Let 21:44 arrive', main: true, run: () => void restoreMinute() })
    else list.push({ id: 'minute', text: 'Replay without 21:44', run: () => void withholdMinute() })
    if (example.stage === 'restored') list.push({ id: 'seen', text: 'As seen at 22:00', hold: true, pressed: asSeen })
  }
  list.push({ id: 'done', text: 'Done', run: () => chart.closeClock() })
  showActions(list)
}

// ---------------------------------------------------------------- the recorded example

const painted = (): Promise<void> => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))

async function openExample(): Promise<void> {
  const mine = ++request
  closeFeed()
  setStatus('loading', 'Loading the example')
  try {
    const history = await fetchHistory('BTC/USD', { before: EXAMPLE + 135 * M, limit: 600 })
    if (mine !== request) return
    page = history
    symbol = symbolSelect.value = 'BTC/USD'
    example = { stage: 'plain', bars: toBars(history.bars) }
    chooseInterval('15m')
    replayNow = EXAMPLE + 135 * M
    handle = chart.setSeries({ id: 'BTC/USD example', precision: history.precision })
    handle.setHistory(example.bars)
    setStatus('paused', 'Recorded 12 December 2026')
    chart.select(EXAMPLE)
    await painted()
    openClock()
  } catch {
    if (mine === request) setStatus('failed', 'The example could not be loaded. Try again.')
  }
}

/** Replays the close of the candle as it would have looked with one minute missing from the feed. */
async function withholdMinute(): Promise<void> {
  if (!example) return
  const { bars } = example
  example.stage = 'withheld'
  const gone = EXAMPLE - M
  replayNow = EXAMPLE + 5 * M
  handle = chart.setSeries({ id: 'BTC/USD example', precision: page!.precision })
  handle.setHistory(bars.filter((b) => b.time < replayNow! && b.time !== gone))
  await painted()
  replayNow = EXAMPLE + 15 * M
  handle.patchHistory(bars.filter((b) => b.time < replayNow! && b.time !== gone))
  await painted()
  replayNow += 2 * M
  chart.select(EXAMPLE)
  openClock()
}

async function restoreMinute(): Promise<void> {
  if (!example || !handle) return
  example.stage = 'restored'
  replayNow! += 1 * M
  handle.patchHistory(example.bars.filter((b) => b.time === EXAMPLE - M))
  await painted()
  render()
}

// ---------------------------------------------------------------- live

function closeFeed(): void {
  feed?.stop()
  feed = null
}

async function load(next: string): Promise<void> {
  const mine = ++request
  closeFeed()
  example = null
  replayNow = null
  symbol = next
  setStatus('loading', 'Loading')
  try {
    const history = await fetchHistory(next)
    if (mine !== request) return
    page = history
    handle = chart.setSeries({ id: next, precision: history.precision, journalLimit: 20_000 })
    chart.scrollToLatest()
    feed = new Feed(handle, next, (state) => {
      feedState = state
      showFeed()
    })
    feed.start(history)
  } catch {
    if (mine !== request) return
    setStatus('failed', 'No connection. Retrying.')
    setTimeout(() => mine === request && void load(next), 4000)
  }
}

function setStatus(link: FeedState['link'], text: string): void {
  status.dataset.link = link
  if (status.textContent !== text) status.textContent = text
}

function showFeed(): void {
  if (example || !feed || !page) return
  const { link, lastQuoteAt } = feedState
  const closed = page.closures.some((c) => c.start <= Date.now() && Date.now() < c.end)
  if (link === 'paused') return setStatus('paused', 'Disconnected. Reconnect')
  if (link === 'waiting') return setStatus('waiting', 'Reconnecting')
  if (link === 'loading') return setStatus('loading', 'Loading')
  if (closed) return setStatus('paused', 'Market closed')
  const age = lastQuoteAt === null ? null : Math.round((Date.now() - lastQuoteAt) / 1000)
  // A quiet stream is not proof of a fault, so say how old the price is and leave it there.
  setStatus(link, age !== null && age >= 15 ? `Live, last price ${age} s ago` : `Live from ${page.venue}`)
}

function showLatest(): void {
  $('latest').hidden = following || clock !== null
}

function chooseInterval(next: string): void {
  interval = next
  chart.setInterval(next)
  for (const b of $('intervals').children) b.setAttribute('aria-pressed', String(b.textContent === next))
}

// ---------------------------------------------------------------- wiring

for (const name of INTERVALS) {
  const b = document.createElement('button')
  b.textContent = name
  b.setAttribute('aria-pressed', String(name === interval))
  b.onclick = () => {
    chooseInterval(name)
    render()
  }
  $('intervals').append(b)
}

chart.on('select', (c) => {
  if (!c || !selected || c.start !== selected.start) asSeen = false
  selected = c
  render()
})
chart.on('clock', (c) => {
  clock = c
  showLatest()
  render()
})
chart.on('follow', (on) => {
  following = on
  showLatest()
})
chart.on('needhistory', ({ before }) => void feed?.loadOlder(before))
chart.on('away', (r) => {
  // Nothing to report is not worth an interruption.
  if (r.cause === 'hidden' && (r.to - r.from < M || (r.open === r.close && !r.added && !r.corrected))) return
  const minutes = Math.max(1, Math.round((r.to - r.from) / M))
  const parts = [`${r.cause === 'offline' ? 'Connection was lost' : 'You were away'} for ${minutes === 1 ? 'about a minute' : `${minutes} minutes`}.`]
  if (r.open !== null && r.close !== null) parts.push(r.open === r.close ? 'The price is where you left it.' : `Price is ${moved(r.open, r.close)} since then.`)
  if (r.added) parts.push(`${r.added} new ${r.added === 1 ? 'minute' : 'minutes'} filled in.`)
  if (r.corrected) parts.push(`${r.corrected} earlier ${r.corrected === 1 ? 'minute was' : 'minutes were'} corrected.`)
  $('notice-text').textContent = parts.join(' ')
  $('notice').hidden = false
})
$('notice-close').onclick = () => ($('notice').hidden = true)
$('latest').onclick = () => {
  chart.scrollToLatest()
  if (example) void load(symbol)
}
$('fragile').onclick = () => {
  const on = $('fragile').getAttribute('aria-pressed') !== 'true'
  $('fragile').setAttribute('aria-pressed', String(on))
  chart.setSteadiness(on)
  render()
}
$('theme').onclick = () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'
  document.documentElement.dataset.theme = next
  chart.setTheme(next)
}
status.onclick = () => {
  if (feedState.link === 'paused') feed?.resume()
  else feed?.pause()
}
symbolSelect.onchange = () => void load(symbolSelect.value)
setInterval(() => {
  showFeed()
  if (!selected && !clock) render()
}, 1000)

render()
fetch('/api/symbols').then((r) => r.json()).then((list: { symbol: string; name: string; open: boolean }[]) => {
  for (const s of list) symbolSelect.append(new Option(`${s.symbol}${s.open ? '' : ' (closed)'}`, s.symbol))
  if (!list.some((s) => s.symbol === symbol)) symbol = 'BTC/USD'
  symbolSelect.value = symbol
}).catch(() => symbolSelect.append(new Option(symbol, symbol)))

if (params.has('example')) void openExample()
else void load(symbol)
