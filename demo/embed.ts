import { createChart } from 'second-look'
import { Feed, fetchHistory } from './_feed.ts'

/** Chart only, for WebViews and iframes. The address sets it up and messages control it. */

const params = new URLSearchParams(location.search)
const symbol = params.get('symbol') ?? 'BTC/USD'
const theme = params.get('theme') === 'light' || (!params.has('theme') && matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark'
document.documentElement.dataset.theme = theme

const chart = createChart(document.getElementById('chart')!, { interval: params.get('interval') ?? '15m', theme, wheel: 'modifier' })
let feed: Feed | null = null
const lifetime = new AbortController()

// Flutter's webview_flutter injects a channel object. Browsers use the parent frame.
const channel = (window as { SecondLook?: { postMessage(text: string): void } }).SecondLook
const tell = (message: object): void => {
  if (channel) channel.postMessage(JSON.stringify(message))
  else if (parent !== window) parent.postMessage({ source: 'second-look', ...message }, '*')
}

chart.on('select', (candle) => tell({ type: 'select', candle }))
chart.on('needhistory', ({ before }) => void feed?.loadOlder(before))

const onMessage = (event: MessageEvent): void => {
  if (event.source !== parent && event.source !== window) return
  const { type, value } = (event.data ?? {}) as { type?: string; value?: unknown }
  try {
    if (type === 'setInterval') chart.setInterval(String(value))
    else if (type === 'select') chart.select(value === null ? null : Number(value))
    else if (type === 'destroy') {
      lifetime.abort()
      feed?.stop()
      feed = null
      chart.destroy()
      removeEventListener('message', onMessage)
    }
  } catch (error) {
    tell({ type: 'error', message: (error as Error).message })
  }
}
addEventListener('message', onMessage)

fetchHistory(symbol, { signal: lifetime.signal }).then((page) => {
  if (lifetime.signal.aborted) return
  feed = new Feed(chart.setSeries({ id: symbol, precision: page.precision }), symbol, (state) => tell({ type: 'state', link: state.link }))
  feed.start(page)
  tell({ type: 'ready', symbol })
}).catch((error: Error) => {
  if (!lifetime.signal.aborted) tell({ type: 'error', message: error.message })
})
