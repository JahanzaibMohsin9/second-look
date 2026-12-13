# What I tried, what I rejected, and why

## Choosing the features

TradingView already has indicators, drawing tools, replay, alerts and volume tools. Copying a few of them in seven hours would produce a weaker TradingView. I looked for questions that its charts cannot answer, and measured how six existing tools treat a damaged feed. The results are in [RESEARCH.md](RESEARCH.md).

| Idea | Decision | Reason |
|---|---|---|
| Shift the Clock | Built | Session start can be changed in some tools, but none show every alignment of one candle and how often they disagree |
| As seen at the close | Built | Replay shows today's corrected history. It cannot show what you were actually looking at |
| Fragile candles on the whole chart | Built | It turns a curiosity about one candle into something you notice without looking for it |
| What changed while you were away | Built | It needs no extra data, because the record for As seen already has the answer |
| Volume bars | Left out | The crypto history of this feed has no volume. Where it exists, for stocks, the readout shows it |
| Drawing tools, indicator set | Rejected | Already done well elsewhere, and a lot of code |
| Switching interval automatically when zooming | Rejected | It changes what a candle means without being asked |
| Hiding price spikes | Rejected | A chart should not decide which prices were real |
| Prediction or AI commentary | Rejected | Nothing in the data supports it |

I checked the main idea on real data before building it. In 24 hours of BTC/USD, 19 of 94 fifteen-minute candles changed direction when the clock moved by one minute, and 72 of 94 changed for at least one starting minute.

Then I checked whether that means anything about the market. It mostly does not: random prices give almost the same share. The app and the README say so.

## What counts as evidence

**One fixed shift.** Find a flip searches many starts and returns a reversal by design. Repeating that search to estimate how unusual the result is would bias the answer. The inspector holds the offset fixed and checks up to 200 earlier loaded starts. Both windows must end before the earlier of the two selected starts. It reports the sample size and excludes provisional, incomplete or closed periods. An entirely absent start cannot enter the sample. Flat pairs stay in the denominator. Pairs can overlap, so the app gives no significance score.

For independent, zero-mean normal steps of equal variance, two sums of n steps displaced by k steps have correlation 1 − |k|/n. [Sheppard’s formula](https://www.cs.dartmouth.edu/~deepc/LecNotes/Appx/11b.%20SDP%20-%20Goemans-Williamson.pdf#page=7) gives the probability of opposite signs as acos(correlation)/π. For 14 shared minutes out of 15 that is 11.7%. A different question, whether *any* shift changes direction, is measured by `scripts/sensitivity.mjs`.

**A range that survives zoom.** A price ruler misses losses someone experienced on the way to the close. Store two UTC boundaries, inclusive then exclusive, and evaluate the minute bars between them. Within one minute, the path open → low → high → close minimizes the largest fall. Open → high → low → close maximizes it. The next minute inherits exactly the same running peak in either case. One scan therefore gives tight bounds, checked against 3,200 explicit paths in [the tests](../test/evidence.test.ts). Missing trading time suppresses both bounds. A return is still possible when both endpoints are present. Revisions update the measurement even though the endpoints stay fixed.

**Stock hours.** A fixed UTC grid split the first hour of the session. Starting from the first available price would move every bar when a missing first minute arrived. Both implementations now use the declared reopening. A short last bar ends at the close and cannot be passed off as a full hour. UTC grouping remains available to existing integrations.

## Data rules

**Merge rules instead of a list of seen messages.** The usual way to handle duplicates is to remember message ids. That list grows, or it is trimmed and then misses some. Here a price is merged so that order and repetition cannot matter: the open belongs to the smallest `(time, epoch, seq)`, the close to the largest, and high and low are a maximum and a minimum. Nothing has to be remembered beyond two keys per unfinished minute. A test runs 1,000 damaged feeds against a separate calculation.

**Two quotes with the same price are not duplicates.** The feed repeats prices often. Dropping equal ones breaks the sequence A, B, A, where the last A is the close.

**Longer candles are rebuilt from minutes, not updated in place.** Updating in place is faster but wrong. When a correction lowers a minute's high, the hour's high has to be able to come down again. Only candles from the changed minute onwards are rebuilt.

**Prices are whole numbers of the smallest unit.** Comparing 0.1 + 0.2 with 0.3 is not a good basis for calling a candle flat.

**Unexplained gaps stay visible.** Many charts close gaps up. I fold time only when the host declares a closure, because a gap nobody can explain is information.

## Live feed

Measured on the real feed before writing the relay:

- Live messages carry a time rounded to the minute and no sequence number. Order within a minute is only known on arrival, so the relay numbers messages.
- There is about one price per second. Highs and lows built from them are approximations, so the published one-minute bar replaces them when it appears, usually within a minute.

**Reconnecting.** History arrives with a position in the event log, and the socket continues from there. The position is set slightly early, so some messages arrive twice. That is safe because of the merge rules, and it removes the race between "history loaded" and "socket opened".

**A quiet feed is not called broken.** The page shows how old the last price is. Silence alone does not prove a fault.

## Drawing

**Canvas 2D, not WebGL or SVG.** SVG needs an element per candle, and puts prices into the page. WebGL is faster than needed here and harder to port, and text needs a second system. Canvas draws a busy frame in about a millisecond.

**Two canvases.** Moving the crosshair redraws only the top one.

**The core returns drawing operations.** I first considered an interface with methods such as `drawLine`. A list is easier: it can be tested without a browser, saved as a file and painted by Flutter. That is also how the Flutter version is checked.

**One frame per screen refresh at most.** Any number of messages between two frames costs one drawing. When nothing changes, nothing runs.

**The price axis does not react to every tick.** It grows at once when a candle would be cut off, and shrinks only when the data fills less than 55% of the height.

**Resizing paints in the same step.** Changing a canvas's size clears it. Waiting for the next frame would show one empty frame.

## Flutter

**A port, not a WebView.** Wrapping the web page would have taken ten minutes and proved nothing about the design. The Dart core is written by hand and follows the same files.

**Recorded sessions instead of matching tests.** Writing every test twice lets both versions be wrong in different ways. Instead the TypeScript chart records 128 pictures from one long session, and the Dart chart must reproduce them. To check that this can fail, I broke the Dart code on purpose in eight places. Half of the errors were not noticed at first, so the session was extended until all of them were.

**What did not carry over directly.** JavaScript rounds halves up and Dart rounds them away from zero. Dart on the web has no 64-bit integers. Text widths come from a different engine, so the core asks its host for them. Flutter lays out and paints in one pass, so events wait for a safe moment before they rebuild anything.

## Cleanup

Every listener, frame request, timer and observer is created through one small class, `Resources`. `destroy()` releases them together, so a new feature cannot forget its own. The harness does not trust that class: it wraps the browser's functions and counts for itself.

## What review and testing changed

- Marks for "changed after the close" first appeared on almost every candle, because published bars nearly always differ slightly from live ones. A mark now needs a different direction, a missing minute, or a price off by more than a tenth of the candle's height.
- Those marks were one frame late, so a quiet chart never showed them. A test covers it.
- Destroying the chart from inside one of its own events could crash the frame being built.
- If the record behind As seen expired while it was open, the chart silently showed current data. It now leaves that view.

- A new publication can repeat the exact prices of a previous one. Ignoring it entirely let a delayed older revision overwrite the newer observation. The series now advances its revision even when the drawing stays identical.
- Counting the current minute toward elapsed coverage hid earlier gaps. We track the last occupied slot separately and count completed minutes against completed slots.
- At hourly stock intervals, regular time ticks could all land outside trading hours. Coarse ticks now move to the next open with duplicate labels suppressed.
- Closing the comparison initially restored a time span calculated at the narrower panel width. Repeated inspections changed the zoom. Resizing during a return now preserves the target candle spacing.

## Why the comparison works this way

A red candle turning green is memorable. The useful question is which price moved the result. The comparison keeps a shared scale while the reader scrubs, and splits the difference into the old open minus the new open, plus the new close minus the old close. Percentage attribution disappears when those contributions fight each other. An unreadable window gets no attribution.

Find a flip searches only completed windows in view. It takes the smallest earlier shift with an opposite direction and skips flat candles, incomplete windows and gaps. It is an inspection shortcut. The selected cases cannot estimate a probability of future returns.

In Chaos Lab an all-clear result alone concealed the severity of the problem. The reader can now inspect each discrepancy before and after repair. Each wider interval is recomputed with just that one minute replaced. A bucket still missing other minutes reports coverage, since it would be misleading to call its high or low unchanged.

## Next

- Keep the As seen record on the server, so that it survives a reload.
- Pre- and post-market hours for stocks.
