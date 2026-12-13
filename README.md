# Second Look

A small candlestick chart library, written from scratch, that answers one extra question: **how much of this candle came from the market, and how much came from the way it was drawn?**

**Live demo: https://jahan-charts.duckdns.org** (no login)<br>
**The same chart in Flutter: https://jahan-charts.duckdns.org/flutter/** or as an [Android app](https://jahan-charts.duckdns.org/flutter/second-look.apk) (16 MB, 64-bit ARM)

![A 15-minute BTC/USD candle opened into its minutes, next to the same candle started one minute earlier, with how often that shift flips other candles](docs/images/clock.png)

[90-second demo guide](docs/DEMO.md) · [Design decisions](docs/DECISIONS.md) · [Research](docs/RESEARCH.md)

On 12 December 2026, the 21:45 candle of BTC/USD on Binance fell by 73.51. Start the same 15 minutes one minute earlier and it rises by 12.46. Of the 15 possible starting minutes, 14 go up and only the usual one goes down. [Open that candle in the demo.](https://jahan-charts.duckdns.org/?example=1)

| | |
|---|---|
| Size | 21.0 KiB gzipped ES module, zero chart dependencies |
| Core | TypeScript, compiled with browser types switched off |
| Flutter | Dart core and CustomPainter with an example for Android, web and Windows |
| Tests | 58 in Node, 75 in Flutter, 11 in your own browser |

## What to try

**Shift the Clock.** Double-click a candle to open it into its minutes, then slide the starting minute. The strip under the chart shows the result of every possible start. A start that needs a missing minute is shown as unreadable, never guessed. *Fragile candles* applies the same test to everything on screen and hollows out the candles whose direction depends on the clock.

**Find a flip.** Search visible candles for a reversal, then compare the two candles on one scale. The example moves from −73.51 to +12.46 because the open drops by 75.52 and the close rises by 10.45. The lower starting price accounts for 88% of the difference. When the two effects oppose each other the chart shows both amounts and omits that percentage.

**How often does it flip?** The scanner looks for reversals on purpose. The panel puts one in context by repeating the chosen shift on up to 200 earlier starts. Select **?** for exclusions, flat moves and the assumptions behind the random walk. [How the calculation works](docs/DECISIONS.md#what-counts-as-evidence).

**Measure.** Pick two candles in either order. Switch from 15m to 1h and the return and maximum drawdown still describe the same minutes. When the order of a minute’s high and low matters, the chart gives a range. **Inspect drop** locates the peak and trough behind the upper bound. **Back to range** restores the previous interval and view.

![A measured span on the 15-minute chart with its return, its maximum drawdown and the minutes of the peak and the trough](docs/images/measure.png)

**As seen.** A late minute or a published bar can correct a live candle after the close. Hold the button to see the candle exactly as it was painted at its close, next to what is known now. Candles that closed before the page was open say that there is no record. The same record tells you what changed while you were away or offline.

It also does the expected work: live updates, pan, zoom, pinch, crosshair, price axis scaling, 1m to 1h intervals, keyboard control, light and dark themes, screen reader text.

## Use it

```html
<div id="chart" style="height: 400px"></div>
<script type="module">
  import { createChart } from 'https://jahan-charts.duckdns.org/lib/second-look.js'

  const chart = createChart(document.querySelector('#chart'), { interval: '15m' })
  const series = chart.setSeries({ id: 'BTC/USD', precision: 2 })

  series.setHistory(bars)                        // [{ time, open, high, low, close, volume? }]
  series.push({ time, price, seq })              // a live price
  series.patchHistory(bars)                      // corrections, repairs or older bars

  chart.setInterval('5m')
  chart.resize(800, 400)                         // optional, it follows its container otherwise
  const off = chart.on('select', (candle) => {})

  chart.destroy()                                // safe to call twice
</script>
```

In another page or a WebView, without any code:

```html
<iframe src="https://jahan-charts.duckdns.org/embed?symbol=BTC/USD&interval=15m&theme=dark" width="600" height="360"></iframe>
```

You supply one-minute bars. Longer candles are built from them. Times are UTC milliseconds, and passing seconds raises an error that says so. Without a module loader, use `second-look.global.js` and `SecondLook.createChart`.

[The test harness](https://jahan-charts.duckdns.org/harness) has an editable version of this code. The full interface is at the top of [`src/web/chart.ts`](src/web/chart.ts).

| Function | Purpose |
|---|---|
| `setHistory(bars)` | Replace everything, in any order |
| `push(event)` | One live price, or one live bar |
| `patchHistory(bars)` | Merge bars as one step. Returns how many changed |
| `setClosures(ranges, alignment?)` | Fold scheduled closures. Use `'session'` to group from each reopening, including the first. Default is `'utc'` |
| `reportOffline(start, end)` | Label a gap as a connection loss |
| `bars(from?, to?)` | Read back a copy |
| `diagnostics()` | Input that was refused, with reasons |
| `openClock()`, `shiftClock(k)`, `setSteadiness(on)` | Shift the Clock from code |
| `nextFlip(before?)` | Find the previous reversal in view, wrapping once. Returns `{start, k}` or `null` |
| `flipContext()` | Earlier pair counts and random-walk rate for the current shift. Returns null at the standard start or outside the inspector |
| `measurePath(start, end)` | Return and minimum/maximum drawdown as fractions, coverage and peak/trough minutes for [start, end). Align both boundaries to base bars |
| `setMeasurement({ start, end })` | Mark a fixed span. Pass null to clear it |
| `setAsSeen(on)`, `isAsSeen`, `compare()` | Show or inspect recorded state |
| `setHighlights(times)`, `setCrosshair(time)` | Mark time slots and link cursors between charts. Clear with `[]` and `null` |
| `describe()`, `resources()` | What is on screen, and what is held |

## What happens when the feed misbehaves

| Case | Result |
|---|---|
| Same message twice | Nothing changes the second time |
| Messages out of order | Open and close follow `seq`, high and low do not depend on order |
| Late correction | The published bar wins. An older `revision` cannot overwrite a newer one |
| Refused subscription | History stays visible. The symbol is never labelled live |
| Missing minutes | The gap keeps its width and is hatched. Candles that lack minutes are hatched too |
| Disconnect | The relay replays what was missed. If it cannot, history is fetched again |
| Lost messages | Cannot be detected from what arrived. Published bars repair them about a minute later |
| Symbol switched while history loads | The old handle no longer does anything, so the late response is harmless |
| Market closed | Folded only when the host declares it. Undeclared gaps stay visible |

[The Chaos Lab](https://jahan-charts.duckdns.org/lab) lets you cause these faults and compares the result with a separate calculation that shares no code with the library. Step through mismatches and isolate the effect of a single published minute on the 1m, 5m, 15m and 1h candles.

![Two charts of the same simulated market. The faulty one shows a hatched gap where four minutes were lost](docs/images/lab.png)

## How it is built

```
src/core    data, time, prices, gestures, layout. No browser types.
   |        produces a list of drawing operations (6 kinds)
src/web     Canvas painter, input, sizing, cleanup
flutter     the same core in Dart, a painter for the same 6 operations, a widget and an app
server      relay: holds the API key, numbers events, repairs bars. Optional.
demo        the pages. They only use the public interface.
fixtures    cases that the TypeScript and Dart versions must both reproduce
```

The core never draws and never reads a clock. It receives events and returns something like "a line from here to here in the grid colour". A new platform needs a painter for six operations and has to forward touches.

### In Flutter

```dart
final chart = SecondLookController(interval: const Duration(minutes: 15));
chart.setSeries(precision: 2);
chart.setHistory(bars);
chart.push(time: time, price: price, seq: seq);

SecondLookChart(controller: chart)   // the widget
chart.dispose();
```

`flutter/lib` is the chart and `flutter/example` is the live app. To prove that the port behaves the same, the TypeScript chart records a session: drags, pinches, scrolling, live prices, a lost minute, a disconnect, corrections and Shift the Clock. The Dart chart replays it and has to produce the same 128 pictures, number for number (`fixtures/session.json`). Both also run the same 60 damaged feeds.

The web demo adds pinned range measurements, a reversal finder, side-by-side comparison, linked chart cursors, Chaos Lab, the harness and spoken candle descriptions. Both apps support session alignment, shifting the clock, comparing earlier pairs, inspecting price contributions and replaying corrections.

Reasons and rejected ideas are in [docs/DECISIONS.md](docs/DECISIONS.md). How TradingView's library, Highcharts, ECharts, amCharts, uPlot and D3 treat the same damaged feed is in [docs/RESEARCH.md](docs/RESEARCH.md).

## Run it

You need Node 24 and a Twelve Data API key.

```sh
npm install
cp .env.example .env     # add your key
npm run build
npm start                # http://localhost:8787
# Open /?example=1, /lab, /harness and /docs on that server.
```

```sh
npm test                 # 58 tests
npm run check            # types, including the core without browser types
node scripts/soak.mjs    # follow live data through forced disconnects
cd flutter && flutter test                  # 71 tests
cd example && flutter test && flutter run   # 4 tests, then the live app
```

`docker compose up --build` runs the relay behind Caddy. Set `SITE` to your domain for automatic HTTPS.

## Measured

Local Windows runs in the in-app browser. Times vary by device. The [harness](https://jahan-charts.duckdns.org/harness) measures JavaScript drawing callbacks, excluding compositing and display latency.

| Check | Result |
|---|---|
| Load 100,000 one-minute bars | 21–47 ms |
| Pan and zoom across them, 95th percentile of work per frame | 1.00–1.50 ms |
| 17 live prices per frame for 120 frames, 95th percentile | 0.80–1.00 ms |
| Create, use and destroy 200 charts | 0 listeners, frames, timers or observers left |
| 100 resizes | No blank frame or moved right edge observed |
| BTC/USD, 207 quotes, 2 forced disconnects, 14 seconds offline | All 3 completed minutes matched published history after repair |

## Limits

- **A flip cannot predict the next move.** On 13 December, `node scripts/sensitivity.mjs` found a different direction with a one-minute shift for 14.5% of 331 BTC/USD candles and 11.3% of 13,332 random-walk candles. Checking every start raised those shares to 75.5% and 70.6%. This experiment counts changes to or from flat. The app counts only opposite signs. Live samples change over time.
- **As seen starts when the page opens** and keeps a bounded record in memory. It is lost on reload.
- **Data in a browser can be copied.** The API key stays on the server, prices are not stored in globals or in the page, and only visible candles are drawn. Anyone can still read the network traffic of their own browser. Controlling that takes accounts and limits on the server.
- The live feed sends about one price per second, rounded to the minute, without its own sequence number. The relay numbers messages in order of arrival.
- The stock demo covers regular sessions using a local calendar for 2026–27. It aligns hourly bars to 09:30 New York time and ends the last one at the bell. The host must supply a closure ending at the first open and keep the calendar current. Unscheduled halts remain visible as gaps. See [Nasdaq’s schedule](https://www.nasdaq.com/market-activity/stock-market-holiday-schedule).
