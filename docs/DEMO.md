# Second Look in 90 seconds

Start at [the live chart](https://jahan-charts.duckdns.org/), or at http://localhost:8787 after `npm start`. Open Chaos Lab, Harness and Flutter ahead of the walkthrough. Run the harness once and leave its results visible.

## 0–25 seconds · One minute changes the answer

“How much of this candle’s colour comes from where the clock starts?”

Choose **See the reversal →**. The BTC/USD price history is from 12 December 2026. Compare 21:45–22:00 UTC with 21:44–21:59. One candle falls 73.51 and the other rises 12.46. The opening price accounts for 75.52 of the 85.97 difference. Point to **How often does it flip?** The scanner chose an exception. The panel repeats just this shift on earlier pairs and shows how often even a random walk would reverse. The two candles share one price scale.

## 25–45 seconds · What could you have known?

Choose **Remove 21:44**. This is a simulated outage using real history. Only the standard start is still readable. The other fourteen require a minute we cannot see. Choose **Restore 21:44** and hold **As seen at 22:00**. The replay preserves the view before the repair. Release to see what is known now.

## 45–62 seconds · Measure the fall inside the move

Choose **Done**, **Back to live**, then **Measure**. Pick two completed candles several bars apart. Switch to **1h**. Point out that the same minute boundaries, return and drawdown survive. Choose **Inspect drop**. If you see two drawdown numbers, explain that a minute bar can hide which extreme happened first.

## 62–77 seconds · Break and repair the feed

In **Chaos Lab**, use the default faults. Choose **Skip to result** if the run is still moving. Choose **First mismatch**, then **Repair from history**. Follow the same minute across four intervals. The reference uses every synthetic trade. The damaged chart only gets delivered events and the eventual repair.

## 77–90 seconds · Prove the library works

Show the **Harness** results, including the count after 200 mount and destroy cycles. Open **Flutter** to show the Dart chart. The shared fixture compares drawing instructions across 128 frames. End with “You can change the clock, lose a minute, or change the screen. You can still see exactly which conclusions the data supports.”

## Questions worth anticipating

- **Can the relay recover the true order of tied prices?** It records arrival order. Published bars reconcile sampled live prices later.
- **Can you prove the chart never leaks?** The harness independently counts listeners, animation frames, timers, observers and remaining elements in a bounded run. That check cannot prove the absence of every possible heap leak.
- **Is this predictive?** The flip depends on the choice of interval boundary. The scanner deliberately selects reversals and cannot estimate future returns.
- **What happens without the provider?** Chaos Lab and the browser checks run locally with synthetic data. The historical example requires provider history or a populated relay cache. There is no simulated live fallback.
