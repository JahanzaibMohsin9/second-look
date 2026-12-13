import { createChart } from 'second-look'
import type { Chart, SeriesHandle } from '../src/index.ts'
import { differences, referenceBars } from './_reference.ts'
import { simulate } from './_sim.ts'
import type { Delivery, Faults, Scenario } from './_sim.ts'

/** Simulated milliseconds per real millisecond. Thirty minutes play in twenty seconds. */
const SPEED = 90

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const params = new URLSearchParams(location.search)
const LABELS: Record<keyof Faults, string> = {
  duplicate: 'Repeat messages', shuffle: 'Shuffle order', correct: 'Late correction', drop: 'Lose messages', disconnect: 'Disconnect',
}
const faults: Faults = { duplicate: true, shuffle: true, correct: true, drop: false, disconnect: false }
for (const name of (params.get('faults') ?? '').split(',')) if (name in LABELS) faults[name as keyof Faults] = true

let seed = Number(params.get('seed')) || 7
let scenario: Scenario
let simNow = 0
let startedAt = 0
let next = 0
let received = 0
let repaired = false
let frame = 0
let handles: { clean: SeriesHandle; faulty: SeriesHandle }
let cleanNext = 0

const theme = document.documentElement.dataset.theme as 'dark' | 'light'
const make = (id: string, label: string): Chart => createChart($(id), { interval: '1m', theme, label, now: () => simNow, wheel: 'modifier' })
const charts = { clean: make('clean', 'Chart with a perfect connection'), faulty: make('faulty', 'Chart with a faulty connection') }

function run(): void {
  cancelAnimationFrame(frame)
  scenario = simulate(seed, faults)
  simNow = scenario.start
  next = cleanNext = received = 0
  repaired = false
  handles = {
    clean: charts.clean.setSeries({ id: 'clean', precision: 2 }),
    faulty: charts.faulty.setSeries({ id: 'faulty', precision: 2 }),
  }
  for (const h of Object.values(handles)) h.setHistory(scenario.history)
  for (const c of Object.values(charts)) c.scrollToLatest()
  startedAt = performance.now()
  frame = requestAnimationFrame(step)
}

function deliver(d: Delivery): void {
  if (d.kind === 'offline') return handles.faulty.reportOffline(d.offline!.start, d.offline!.end)
  received++
  handles.faulty.push(d.kind === 'bar' ? d.bar! : { time: d.quote!.time, price: d.quote!.price, seq: d.quote!.seq, epoch: d.quote!.epoch })
}

function step(now: number): void {
  // Draw exactly on each minute, so a close is recorded with everything that came before it.
  const minute = (Math.floor(simNow / 60_000) + 1) * 60_000
  simNow = Math.min(minute, scenario.start + (now - startedAt) * SPEED)
  while (cleanNext < scenario.trades.length && scenario.trades[cleanNext].at <= simNow) {
    const t = scenario.trades[cleanNext++]
    handles.clean.push({ time: t.time, price: t.price, seq: t.seq, epoch: t.epoch })
    // The clean chart gets the correction the moment it is published.
    if (scenario.correction && t.at >= scenario.correction.at) handles.clean.push(scenario.correction.bar)
  }
  while (next < scenario.deliveries.length && scenario.deliveries[next].at <= simNow) deliver(scenario.deliveries[next++])
  const done = next === scenario.deliveries.length && cleanNext === scenario.trades.length
  if (done) simNow = Math.max(scenario.end, scenario.deliveries.at(-1)!.at)
  report(done)
  if (!done) frame = requestAnimationFrame(step)
}

function report(done: boolean): void {
  const expected = referenceBars(scenario, simNow)
  const wrong = differences(expected, handles.faulty.bars())
  const cleanWrong = differences(expected, handles.clean.bars())
  $('clean-count').textContent = `${cleanNext} messages`
  $('faulty-count').textContent = `${received} messages`
  const verdict = $('verdict')
  const set = (text: string, reason: string, tone: string): void => {
    if (verdict.textContent !== text) verdict.textContent = text
    if ($('reason').textContent !== reason) $('reason').textContent = reason
    verdict.className = tone
  }
  const button = $<HTMLButtonElement>('repair')
  button.disabled = !done || !wrong.length
  button.classList.toggle('main', !button.disabled)
  if (!done) {
    set(`Running. ${wrong.length} of ${expected.length} candles differ right now`, 'Some messages are still on their way.', '')
    return
  }
  const facts = `${scenario.copies} repeated, ${scenario.late} late or out of order, ${scenario.lost} lost.`
  if (cleanWrong.length) set(`The clean chart is wrong in ${cleanWrong.length} places`, 'This is a bug. Please report the market number in the address bar.', 'down')
  else if (!wrong.length) set(repaired ? `Repaired. All ${expected.length} candles are correct` : `All ${expected.length} candles are correct`, facts, 'up')
  else set(`${wrong.length} of ${expected.length} candles are wrong`, `${facts} Lost prices cannot be worked out from the ones that arrived. The chart needs the published bars.`, 'down')
}

for (const name of Object.keys(LABELS) as (keyof Faults)[]) {
  const b = document.createElement('button')
  b.textContent = LABELS[name]
  b.setAttribute('aria-pressed', String(faults[name]))
  b.onclick = () => {
    faults[name] = !faults[name]
    b.setAttribute('aria-pressed', String(faults[name]))
    run()
  }
  $('faults').append(b)
}
$('run').onclick = run
$('seed').onclick = () => {
  seed = 1 + Math.floor(Math.random() * 99_999)
  history.replaceState(null, '', `?seed=${seed}`)
  run()
}
$('repair').onclick = () => {
  repaired = true
  handles.faulty.patchHistory(referenceBars(scenario, simNow).filter((b) => b.time >= scenario.start))
  report(true)
}
run()
