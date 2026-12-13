import { clearComparison, compareWindows, drawPair } from './_comparison.ts'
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
const status = $<HTMLButtonElement>('status')
const actions = $('actions')

let replayNow: number | null = null
let interval = INTERVALS.includes(params.get('interval') ?? '') ? params.get('interval')! : '15m'
let symbol = params.get('symbol') ?? 'BTC/USD'
let page: HistoryPage | null = null
let handle: SeriesHandle | null = null
let feed: Feed | null = null
let feedState: FeedState = { link: 'loading', lastQuoteAt: null }
let request = 0
let previous = { symbol, interval }
let retry: ReturnType<typeof setTimeout> | undefined
let pending: AbortController | null = null
let example: { stage: 'plain' | 'withheld' | 'restored'; bars: Bar[] } | null = null
let selected: CandleInfo | null = null
let clock: ChartEvents['clock'] = null
let asSeen = false
let following = true
type Range = { start: number; end: number }
let measuring = false
let anchor: Range | null = null
let pinned: Range | null = null
let beforeDrop: { interval: string; visible: Range } | null = null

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

// Freeze the last elapsed minute when the endpoint is a forming candle.
function extent(c: CandleInfo): Range {
  const through = Math.floor((replayNow ?? Date.now()) / M) * M + M
  return { start: c.start, end: Math.min(c.end, Math.max(c.start + M, through)) }
}

function startMeasure(c: CandleInfo | null): void {
  measuring = true
  anchor = c && extent(c)
  pinned = null
  chart.setMeasurement(anchor)
  render()
}

function endMeasure(): void {
  measuring = false
  beforeDrop = null
  chart.setHighlights([])
  anchor = pinned = null
  chart.setMeasurement(null)
  chart.select(null)
}

const percent = (n: number) => (n * 100).toFixed(1) + '%'
const pct = (n: number) => (n * 100).toFixed(2) + '%'

function renderMeasure(title: HTMLElement, detail: HTMLElement): void {
  const range = pinned ?? anchor
  const list: Action[] = []
  if (!range) {
    $('kicker').textContent = 'Measure a move'
    write(title, 'Choose the first candle')
    write(detail, 'Choose two candles in either order to measure return and the largest fall along the way.')
  } else {
    const result = chart.measurePath(range.start, range.end)!
    const { start, end, have, expected, minimum, maximum, change, provisional } = result
    const date = dayText(start) === dayText(end) ? '' : dayText(end) + ' '
    $('kicker').textContent = dayText(start) + ' ' + clockText(start) + '–' + date + clockText(end) + ' UTC · ' +
      have + '/' + expected + ' min' + (provisional ? ' · provisional' : '')
    const drawdown = minimum === null || maximum === null ? 'unknown' :
      pct(minimum) === pct(maximum) ? pct(maximum) : pct(minimum) + '–' + pct(maximum)
    write(title, 'Return ', change === null ? 'unknown' : { text: (change > 0 ? '+' : '') + pct(change), tone: tone(change) },
      '  ·  Max drawdown ' + drawdown)
    const peak = result.peakTime, trough = result.troughTime
    const stamp = (t: number) => (date ? dayText(t) + ' ' : '') + clockText(t)
    write(detail, !pinned ? 'Choose another candle to extend this range, or keep just this candle.' :
      minimum === null || maximum === null ? 'A gap or nonpositive price prevents reliable drawdown bounds.' :
      peak === null || trough === null ? 'No fall from a prior peak in this range.' :
      minimum === maximum ? 'Peak at ' + stamp(peak) + ' → trough at ' + stamp(trough) + ' UTC. Switch intervals to keep comparing the same minutes.' :
      'The drop was at least ' + pct(minimum) + '. A ' + pct(maximum) + ' drop is possible if the high came first at ' + stamp(peak) + ' UTC.')
    if (!pinned) list.push({ id: 'keep', text: 'Keep one candle', run: () => { pinned = anchor; render() } })
    else {
      if (beforeDrop) {
        const back = beforeDrop
        list.push({ id: 'back', text: 'Back to range', main: true, run: () => {
          beforeDrop = null
          chart.setHighlights([])
          chooseInterval(back.interval)
          chart.showRange(back.visible.start, back.visible.end)
          render()
        } })
      } else if (peak !== null && trough !== null) {
        list.push({ id: 'fall', text: 'Inspect drop', main: true, run: () => {
          beforeDrop = { interval, visible: chart.describe().visible }
          chooseInterval('1m')
          chart.showRange(peak - 5 * M, trough + 6 * M)
          // At one minute the core marks the peak and trough using the latest corrections.
          render()
        } })
      }
      list.push({ id: 'again', text: 'New range', run: () => { endMeasure(); startMeasure(null) } })
    }
  }
  list.push({ id: 'cancel', text: 'Clear', run: endMeasure })
  showActions(list)
}

function renderContext(): void {
  const sample = chart.flipContext()
  $('baseline').hidden = false
  if (!sample) {
    $('history-label').textContent = 'Same start'
    $('history-value').textContent = $('random-value').textContent = '—'
    $('method-result').textContent = 'Move the start earlier or later to compare different windows.'
    return
  }
  const { reversed, checked, excluded, flat, randomRate, shift } = sample
  $('history-label').textContent = checked ? reversed + ' of ' + checked + ' prior pairs flipped' : 'No eligible pairs'
  $('history-value').textContent = checked ? percent(reversed / checked) : '—'
  $('random-value').textContent = percent(randomRate)
  $('method-result').textContent = 'For a start ' + Math.abs(shift) + ' min ' + (shift > 0 ? 'earlier' : 'later') +
    ', ' + reversed + ' of ' + checked + ' earlier pairs reversed. ' + flat + ' included a flat move. ' +
    excluded + ' skipped for gaps, closures or provisional data. We check up to 200 prior starts in loaded history.'
}
$('method').onclick = () => $<HTMLDialogElement>('method-dialog').showModal()

function findFlip(): void {
  const hit = chart.nextFlip(selected?.start)
  if (!hit) {
    notify('No completed reversal in view. Zoom out or try another interval.')
    return
  }
  $('notice').hidden = true
  if (chart.select(hit.start)) {
    openClock()
    chart.shiftClock(hit.k)
  }
}

function render(): void {
  const title = $('title')
  const detail = $('detail')
  asSeen = chart.isAsSeen
  const fragile = $('fragile').getAttribute('aria-pressed') === 'true'
  $('fragile').hidden = !!clock
  $('comparison').hidden = $('legend').hidden = !clock
  document.body.classList.toggle('reading', !!clock)
  $('kicker').textContent = clock ? 'Shift the clock' : selected ? 'Pinned candle' : fragile ? 'Fragile candles' : 'Explore the data'
  if (clock) return renderClock(title, detail)
  if (measuring) return renderMeasure(title, detail)
  if (selected) return renderSelected(title, detail, selected)
  if (fragile) {
    const { judged, fragile: count } = chart.visibleSteadiness()
    write(title, judged ? count + ' of ' + judged + ' visible candles change direction or turn flat' : 'No comparable candles in view')
    write(detail, judged ? 'Hollow bodies depend on the start time. Open one to compare a specific shift against a random walk.' : 'Use a longer interval with enough completed minutes.')
  } else {
    write(title, 'Can one minute turn a red candle green?')
    write(detail, 'Select a candle to inspect it, or shift the start of a real BTC/USD candle by one minute.')
  }
  const list: Action[] = []
  if (!example && handle) list.push({ id: 'measure', text: 'Measure', run: () => startMeasure(null) })
  if (!example && chart.interval > M && handle) list.push({ id: 'find', text: 'Find a flip', run: findFlip })
  list.push(example ? { id: 'live', text: 'Back to live', main: true, run: returnLive } :
    { id: 'example', text: 'See the reversal →', main: true, run: () => void openExample() })
  showActions(list)
}

function renderSelected(title: HTMLElement, detail: HTMLElement, c: CandleInfo): void {
  write(title, `${dayText(c.start)}, ${clockText(c.start)}–${clockText(c.end)} UTC: `, { text: moved(c.open, c.close), tone: tone(c.close - c.open) })
  const pieces: Piece[] = []
  const comparison = chart.compare()
  if (c.end - c.start < chart.interval) pieces.push('Short candle at the session close. ')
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
  if (!example && !asSeen) list.push({ id: 'measure', text: 'Measure', run: () => startMeasure(c) })
  if (c.end - c.start === chart.interval && chart.interval > M) list.push({ id: 'open', text: 'Shift the clock', main: true, run: openClock })
  if (recorded) list.push({ id: 'seen', text: 'As seen at ' + clockText(c.end), hold: true, pressed: asSeen })
  if (!example && chart.interval > M) list.push({ id: 'find', text: 'Next flip', disabled: asSeen, run: findFlip })
  if (example) list.push({ id: 'live', text: 'Back to live', run: returnLive })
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
  const replayCandle = selected?.start === EXAMPLE && interval === '15m' && reading.standard === 0 ? example : null
  compareWindows(reading, current, page?.precision ?? 2)
  renderContext()
  $('comparison-label').textContent = asSeen ? 'As seen at ' + clockText(selected!.end) : 'Candle comparison'
  $('clock-date').textContent = dayText(current.start) + ' · UTC'
  const totals: Piece[] = [{ text: reading.up + ' up', tone: 'up' }, '  ·  ', { text: reading.down + ' down', tone: 'down' }]
  if (reading.flat) totals.push('  ·  ' + reading.flat + ' flat')
  if (reading.unknown) totals.push('  ·  ', { text: reading.unknown + ' unknown', tone: 'late' })
  write($('counts'), ...totals)
  const difference = current.k - reading.standard
  const shift = Math.abs(difference) + ' min ' + (difference > 0 ? 'earlier' : 'later')
  const before = standard.dir === null ? 'unknown' : moved(standard.o!, standard.c!)
  const after = current.dir === null ? 'unknown' : moved(current.o!, current.c!)
  const closest = reading.windows.filter(w => w.dir !== null && standard.dir !== null && w.dir * standard.dir < 0)
    .sort((a, b) => Math.abs(a.k - reading.standard) - Math.abs(b.k - reading.standard))[0]
  $('kicker').textContent = (asSeen ? 'As seen · ' : example ? 'Historical replay · ' : '') + interval + ' candle' +
    (current.provisional || standard.provisional ? ' · provisional' : '')
  if (current.dir === null || standard.dir === null) {
    const win = current.dir === null ? current : standard
    const why = win.status === 'future' ? 'Window still forming' : win.status === 'session' ? 'Outside trading hours' :
      'Missing ' + win.missing.slice(0, 3).map(clockText).join(', ') + (win.missing.length > 3 ? '…' : '') + ' UTC'
    write(title, { text: why, tone: 'late' })
    write(detail, replayCandle && win.missing.includes(EXAMPLE - M) ? 'This replay withholds one minute. The standard candle survives, but 14 alternative starts need that minute.' :
      'The chart leaves incomplete windows unresolved.')
  } else {
    write(title, difference ? shift + '  ·  ' : 'Standard  ·  ', { text: before, tone: tone(standard.dir) },
      ...(difference ? [' → ', { text: after, tone: tone(current.dir) }] : []))
    const note = closest ? 'Nearest reversal at ' + clockText(closest.start) + ' UTC.' : 'No opposite direction among the readable starts.'
    write(detail, replayCandle?.stage === 'restored' && !asSeen ? '21:44 restored. Hold As seen to inspect the missing minute.' :
      replayCandle?.stage === 'withheld' || asSeen && replayCandle ? 'The simulated gap blocks 14 other starting times.' :
      note + ' ' + (difference && Math.abs(difference) === 1 ?
        clockText(difference > 0 ? current.start : standard.end) + ' enters, ' + clockText(difference > 0 ? current.end : standard.start) + ' leaves.' : 'Every window contains the pinned minute.'))
  }
  const list: Action[] = [
    { id: 'earlier', text: 'Earlier', disabled: current.k >= reading.n - 1, run: () => chart.shiftClock(current.k + 1) },
    { id: 'later', text: 'Later', disabled: current.k <= 0, run: () => chart.shiftClock(current.k - 1) },
  ]
  if (closest && !example) list.push({ id: 'nearest', text: 'Nearest flip', disabled: current.k === closest.k, run: () => chart.shiftClock(closest.k) })
  if (replayCandle) {
    if (replayCandle.stage === 'withheld') list.push({ id: 'minute', text: 'Restore 21:44', main: true, run: () => void restoreMinute() })
    else if (replayCandle.stage === 'plain') list.push({ id: 'minute', text: 'Remove 21:44', run: () => void withholdMinute() })
  }
  const since = chart.describe().recordedSince
  if (example?.stage !== 'withheld' && selected && selected.end <= (replayNow ?? Date.now()) && since !== null && since <= selected.end) {
    list.push({ id: 'seen', text: 'As seen at ' + clockText(selected.end), hold: true, pressed: asSeen })
  }
  list.push({ id: 'done', text: 'Done', run: () => chart.closeClock() })
  showActions(list)
}

// ---------------------------------------------------------------- the recorded example

const painted = (): Promise<void> => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))

function returnLive(): void {
  chooseInterval(previous.interval)
  symbolSelect.value = previous.symbol
  void load(previous.symbol)
}

async function openExample(): Promise<void> {
  if (!example) previous = { symbol, interval }
  const mine = ++request
  closeFeed()
  pending = new AbortController()
  setStatus('loading', 'Loading example')
  try {
    const history = await fetchHistory('BTC/USD', { before: EXAMPLE + 135 * M, limit: 600, signal: pending.signal })
    if (mine !== request) return
    const slots = history.bars.filter(b => b[0] >= EXAMPLE - 14 * M && b[0] < EXAMPLE + 15 * M)
    if (slots.length !== 29 || slots.some(([time], i) => time !== EXAMPLE + (i - 14) * M)) {
      throw new Error('Incomplete replay')
    }
    page = history
    symbol = symbolSelect.value = 'BTC/USD'
    example = { stage: 'plain', bars: toBars(history.bars) }
    chooseInterval('15m')
    replayNow = EXAMPLE + 135 * M
    handle = chart.setSeries({ id: 'BTC/USD example', precision: history.precision })
    handle.setHistory(example.bars)
    setStatus('paused', 'Recorded 12 Dec 2026')
    await painted()
    if (mine !== request) return
    chart.select(EXAMPLE)
    openClock()
    chart.shiftClock(1)
  } catch {
    if (mine === request) {
      returnLive()
      notify('The recording is unavailable. Try Find a flip on live history.')
    }
  }
}

/** Replays the close of the candle as it would have looked with one minute missing from the feed. */
async function withholdMinute(): Promise<void> {
  if (!example) return
  const mine = ++request
  const { bars } = example
  example.stage = 'withheld'
  const gone = EXAMPLE - M
  replayNow = EXAMPLE + 5 * M
  handle = chart.setSeries({ id: 'BTC/USD example', precision: page!.precision })
  handle.setHistory(bars.filter((b) => b.time < replayNow! && b.time !== gone))
  await painted()
  if (mine !== request) return
  replayNow = EXAMPLE + 15 * M
  handle.patchHistory(bars.filter((b) => b.time < replayNow! && b.time !== gone))
  await painted()
  if (mine !== request) return
  replayNow += 2 * M
  chart.select(EXAMPLE)
  openClock()
  chart.shiftClock(1)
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

function notify(message: string) {
  $('notice-text').textContent = message
  $('notice').hidden = false
}

function closeFeed(): void {
  if (measuring) endMeasure()
  clearTimeout(retry)
  pending?.abort()
  $('notice').hidden = true
  feed?.stop()
  feed = null
}

async function load(next: string): Promise<void> {
  const mine = ++request
  closeFeed()
  pending = new AbortController()
  example = null
  replayNow = null
  symbol = next
  setStatus('loading', 'Loading')
  try {
    const history = await fetchHistory(next, { signal: pending.signal })
    if (mine !== request) return
    page = history
    handle = chart.setSeries({ id: next, precision: history.precision, journalLimit: 20_000 })
    chart.scrollToLatest()
    feed = new Feed(handle, next, (state) => {
      feedState = state
      showFeed()
    })
    feed.start(history)
    render()
  } catch {
    if (mine !== request) return
    setStatus('failed', 'No connection. Retrying.')
    retry = setTimeout(() => mine === request && void load(next), 4000)
  }
}

function setStatus(link: FeedState['link'], text: string): void {
  const live = !!feed && !example && link !== 'loading' && link !== 'failed' && text !== 'Market closed'
  status.disabled = !live
  status.title = live ? (link === 'paused' ? 'Reconnect the live feed' : 'Pause this connection to test recovery') : text
  status.dataset.link = link
  const quote = $('quote')
  const latest = example || link === 'loading' ? null : chart.describe().last
  const value = latest == null ? '' : price(latest)
  if (quote.textContent !== value) quote.textContent = value
  if (status.textContent !== text) status.textContent = text
}

function showFeed(): void {
  if (example || !feed || !page) return
  const { link, lastQuoteAt } = feedState
  const closed = page.closures.some((c) => c.start <= Date.now() && Date.now() < c.end)
  if (link === 'paused') return setStatus('paused', 'Disconnected. Reconnect')
  if (link === 'failed') return setStatus('failed', 'History only')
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
  if (measuring && anchor && !pinned) pinned = anchor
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
  asSeen = chart.isAsSeen
  selected = c
  if (measuring && c && !pinned) {
    if (!anchor) anchor = extent(c)
    else if (c.start !== anchor.start) {
      pinned = { start: Math.min(c.start, anchor.start), end: Math.max(extent(c).end, anchor.end) }
    }
    chart.setMeasurement(pinned ?? anchor)
  }
  render()
})
chart.on('clock', (c) => {
  clock = c
  if (c && measuring) {
    measuring = false
    beforeDrop = null
    anchor = pinned = null
    chart.setMeasurement(null)
    chart.setHighlights([])
  }
  if (!c) clearComparison()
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
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && measuring) endMeasure()
})
$('notice-close').onclick = () => ($('notice').hidden = true)
$('latest').onclick = () => {
  chart.scrollToLatest()
  if (example) returnLive()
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
  drawPair()
}
status.onclick = () => {
  if (feedState.link === 'paused') feed?.resume()
  else feed?.pause()
}
symbolSelect.onchange = () => void load(symbolSelect.value)
setInterval(() => {
  showFeed()
  if (measuring && pinned && pinned.end >= Date.now() - 3 * M) render()
  else if (!selected && !clock && $('fragile').getAttribute('aria-pressed') === 'true') render()
}, 1000)

render()
fetch('/api/symbols').then((r) => r.json()).then((list: { symbol: string; name: string; open: boolean }[]) => {
  symbolSelect.replaceChildren()
  for (const s of list) symbolSelect.append(new Option(`${s.symbol}${s.open ? '' : ' (closed)'}`, s.symbol))
  if (!list.some((s) => s.symbol === symbol)) symbol = 'BTC/USD'
  symbolSelect.value = symbol
}).catch(() => symbolSelect.replaceChildren(new Option(symbol, symbol)))

if (params.has('example')) void openExample()
else void load(symbol)
