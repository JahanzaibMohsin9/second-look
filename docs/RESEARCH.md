# What exists, and where it hurts

Checked on 13 December 2026. I gave the same 120 one-minute bars to each library in Chrome, with five minutes missing in the middle, then sent a late correction and one of the lost minutes. Sizes are a minimal candlestick page (a line for uPlot), bundled with esbuild and gzipped.

| | Version | Size | Five missing minutes | A lost minute arrives late |
|---|---|---|---|---|
| **Second Look** | 0.1.0 | 19 KiB | Gap keeps its width, and is marked | Inserted. Sending it again changes nothing |
| TradingView Lightweight Charts | 5.4.0 | 53 KiB | Closed up, no trace | `update()` throws, with or without its flag for old bars. The whole series has to be sent again |
| Highcharts Stock | 13.1.1 | 141 KiB | Closed up by default, kept with `ordinal: false` | Inserted. Sending it again adds a second candle for the same minute |
| ECharts | 6.1.0 | 181 KiB | Closed up on a category axis | Not tested |
| amCharts | 5.25.1 | 131 KiB | Kept on `DateAxis`, closed up on `GaplessDateAxis` | Not tested |
| uPlot | 1.6.32 | 23 KiB | Kept | Not tested. Candles have to be drawn by the host |
| D3 | 7.9.2 | | A toolbox, not a chart | |

The larger libraries do far more than this one: more chart types, indicators, export, years of use. The size says what a page pays, not which is better.

## Where people get stuck

**Late data.** A live feed delivers an older bar and the chart throws. The thread [Cannot update oldest data](https://github.com/tradingview/lightweight-charts/issues/592) describes a page crashing on it. The advice given there is to filter such updates out, which keeps the page alive and the wrong candle on screen. Here it is an ordinary case.

**The same candle, two different answers.** People compare two charts and the candles disagree, [for example between brokers](https://forums.babypips.com/t/tradingview-vs-metatrader-4/120792). One reason is where the counting starts. TradingView [counts intraday bars from the session open](https://www.tradingview.com/support/solutions/43000796857/). I found no chart that lets you see how much depends on that choice. That became *Shift the Clock*.

**What you saw is gone after a reload.** TradingView [documents that results can change after a refresh](https://www.tradingview.com/support/solutions/43000478429-script-or-strategy-gives-different-results-after-refreshing-the-page-repainting/), because live bars and stored bars hold different information. The explanation is good, but the earlier picture cannot be called back. That became *As seen*.

## What I took from them

| From | Idea |
|---|---|
| Lightweight Charts | Short API: create, add a series, update. Separate canvas for the crosshair. Stay at the newest candle until the reader scrolls away |
| uPlot | Small size as a goal, real time on the axis, lines placed on whole pixels |
| Highcharts and amCharts | Let the host declare breaks in trading time |
| D3 | Scales as plain functions, with steps of 1, 2 and 5 |
| ECharts | Describe a picture as data, and let a renderer draw it |

## What I left alone on purpose

Grouping candles automatically when zooming out (Highcharts does this by default) changes what a candle means without being asked. Here only the drawing is condensed, the chart says how many candles share a column, and every high and low stays visible.
