/// The Second Look data rules in plain Dart. This file does not import Flutter.
///
/// It follows `src/core` line by line where it can: time is UTC epoch milliseconds,
/// ranges are [start, end), prices are integers and a slot is the start of one base bar.
/// `test/core_test.dart` runs the cases in `fixtures/core.json`, which the TypeScript
/// tests run as well.
library;

import 'dart:math' as math;

int floorTo(int time, int step) => time - time % step;

int lowerBound(List<int> t, int time) {
  var lo = 0, hi = t.length;
  while (lo < hi) {
    final mid = (lo + hi) >> 1;
    if (t[mid] < time) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

int indexOfSlot(List<int> t, int slot) {
  final i = lowerBound(t, slot);
  return i < t.length && t[i] == slot ? i : -1;
}

class Bar {
  const Bar(this.t, this.o, this.h, this.l, this.c, {this.isFinal = true, this.revision});
  final int t, o, h, l, c;
  final bool isFinal;
  final int? revision;

  bool sameValues(Bar other) => o == other.o && h == other.h && l == other.l && c == other.c && isFinal == other.isFinal;
}

class Quote {
  const Quote(this.sourceMs, this.price, this.epoch, this.seq);
  final int sourceMs, price, epoch, seq;

  int compareTo(Quote other) {
    if (sourceMs != other.sourceMs) return sourceMs.compareTo(other.sourceMs);
    if (epoch != other.epoch) return epoch.compareTo(other.epoch);
    return seq.compareTo(other.seq);
  }
}

/// Sorted bars, one per slot. Repeated and reordered input gives the same result as clean input.
class Series {
  Series(this.stepMs);
  final int stepMs;
  final List<int> times = [];
  final List<Bar> bars = [];
  final Map<int, int> _revisions = {};

  /// First and last quote of every bar that is still built from quotes.
  final Map<int, (Quote, Quote)> _live = {};

  Bar? at(int slot) {
    final i = indexOfSlot(times, slot);
    return i < 0 ? null : bars[i];
  }

  int merge(Iterable<Bar> incoming) {
    var changed = 0;
    for (final bar in incoming) {
      if (bar.t % stepMs != 0 || bar.h < math.max(bar.o, bar.c) || bar.l > math.min(bar.o, bar.c)) continue;
      final current = at(bar.t);
      if (current != null) {
        if (current.isFinal && !bar.isFinal) continue;
        final known = _revisions[bar.t];
        if (current.isFinal == bar.isFinal && bar.revision != null && known != null) {
          if (bar.revision! < known) continue;
          if (bar.revision == known && !current.sameValues(bar)) continue;
        }
        if (current.sameValues(bar)) continue;
      }
      if (bar.revision != null) _revisions[bar.t] = bar.revision!;
      if (bar.isFinal) {
        _live.remove(bar.t);
      } else {
        // A provisional bar owns its open. Any later quote may still move the close.
        _live[bar.t] = (Quote(-1 << 62, 0, 0, 0), Quote(bar.t, 0, -1 << 62, 0));
      }
      _write(bar);
      changed++;
    }
    return changed;
  }

  bool quote(Quote q) {
    final slot = floorTo(q.sourceMs, stepMs);
    final current = at(slot);
    if (current != null && current.isFinal) return false;
    final keys = _live[slot];
    if (current == null || keys == null) {
      _write(Bar(slot, q.price, q.price, q.price, q.price, isFinal: false));
      _live[slot] = (q, q);
      return true;
    }
    final (first, last) = keys;
    final isFirst = q.compareTo(first) < 0;
    final isLast = q.compareTo(last) > 0;
    final next = Bar(slot, isFirst ? q.price : current.o, math.max(current.h, q.price), math.min(current.l, q.price), isLast ? q.price : current.c, isFinal: false);
    _live[slot] = (isFirst ? q : first, isLast ? q : last);
    if (current.sameValues(next)) return false;
    _write(next);
    return true;
  }

  void _write(Bar bar) {
    final i = lowerBound(times, bar.t);
    if (i < times.length && times[i] == bar.t) {
      bars[i] = bar;
    } else {
      times.insert(i, bar.t);
      bars.insert(i, bar);
    }
  }
}

class Closure {
  const Closure(this.start, this.end);
  final int start, end;
}

/// Trading time inside [start, end), with closures declared by the host removed.
int openTime(List<Closure> closures, int start, int end) {
  var open = end - start;
  for (final c in closures) {
    open -= math.max(0, math.min(end, c.end) - math.max(start, c.start));
  }
  return open;
}

class Candle {
  Candle(this.t, this.o, this.h, this.l, this.c, this.full);
  final int t, o, full;
  int h, l, c;
  int have = 1;
}

List<Candle> aggregate(Series series, int intervalMs, List<Closure> closures) {
  final out = <Candle>[];
  for (final b in series.bars) {
    final bucket = floorTo(b.t, intervalMs);
    if (out.isNotEmpty && out.last.t == bucket) {
      final last = out.last;
      last.h = math.max(last.h, b.h);
      last.l = math.min(last.l, b.l);
      last.c = b.c;
      last.have++;
    } else {
      out.add(Candle(bucket, b.o, b.h, b.l, b.c, (openTime(closures, bucket, bucket + intervalMs) / series.stepMs).round()));
    }
  }
  return out;
}

enum WindowStatus { ok, missing, future, session }

class ClockWindow {
  ClockWindow(this.k, this.start, this.end, this.status, [this.o, this.h, this.l, this.c]);
  final int k, start, end;
  final WindowStatus status;
  final int? o, h, l, c;
}

class ClockReading {
  ClockReading(this.windows, this.standard);

  /// Ordered from the earliest window to the latest.
  final List<ClockWindow> windows;

  /// How far before the pin the exchange's own candle starts, in base bars.
  final int standard;

  int _count(bool Function(int) test) => windows.where((w) => w.status == WindowStatus.ok && test(w.c! - w.o!)).length;
  int get up => _count((d) => d > 0);
  int get down => _count((d) => d < 0);
  int get flat => _count((d) => d == 0);
  int get unknown => windows.length - up - down - flat;
}

/// Every window of `intervalMs` that contains the pinned bar.
ClockReading readClock(Series series, int intervalMs, List<Closure> closures, int pin, int now) {
  final step = series.stepMs;
  final n = intervalMs ~/ step;
  final slot = floorTo(pin, step);
  final windows = <ClockWindow>[];
  for (var k = n - 1; k >= 0; k--) {
    final start = slot - k * step;
    final end = start + intervalMs;
    if (openTime(closures, start, end) < intervalMs) {
      windows.add(ClockWindow(k, start, end, WindowStatus.session));
      continue;
    }
    if (end > now) {
      windows.add(ClockWindow(k, start, end, WindowStatus.future));
      continue;
    }
    final first = indexOfSlot(series.times, start);
    // Sorted and unique: a window is complete when its last slot sits n - 1 places later.
    if (first < 0 || first + n > series.times.length || series.times[first + n - 1] != end - step) {
      windows.add(ClockWindow(k, start, end, WindowStatus.missing));
      continue;
    }
    final inside = series.bars.sublist(first, first + n);
    windows.add(ClockWindow(k, start, end, WindowStatus.ok, inside.first.o, inside.map((b) => b.h).reduce(math.max), inside.map((b) => b.l).reduce(math.min), inside.last.c));
  }
  return ClockReading(windows, (slot - floorTo(slot, intervalMs)) ~/ step);
}

/// How many alignments ending no later than this candle share its direction.
({int read, int agree})? steadiness(Series series, int intervalMs, int bucket) {
  final step = series.stepMs;
  final n = intervalMs ~/ step;
  int? direction(int start) {
    final i = indexOfSlot(series.times, start);
    if (i < 0 || i + n > series.times.length || series.times[i + n - 1] != start + (n - 1) * step) return null;
    return (series.bars[i + n - 1].c - series.bars[i].o).sign;
  }

  final own = n < 2 ? null : direction(bucket);
  if (own == null) return null;
  var read = 1, agree = 1;
  for (var k = 1; k < n; k++) {
    final d = direction(bucket - k * step);
    if (d == null) continue;
    read++;
    if (d == own) agree++;
  }
  return (read: read, agree: agree);
}

class PriceScale {
  const PriceScale(this.min, this.max, this.height);

  factory PriceScale.fit(num low, num high, double height, {num minSpan = 8, double pad = 0.1}) {
    final span = math.max(high - low, minSpan);
    final mid = (high + low) / 2;
    return PriceScale(mid - span * (0.5 + pad), mid + span * (0.5 + pad), height);
  }

  final double min, max, height;
  double y(num price) => (max - price) / (max - min) * height;
  double price(double y) => max - y / height * (max - min);

  /// Ticks on 1, 2 or 5 times a power of ten, at least `minPx` apart.
  List<int> ticks(double minPx) {
    final raw = (max - min) / height * minPx;
    final power = math.pow(10, (math.log(math.max(raw, 1)) / math.ln10 + 1e-12).floor()).toInt();
    final step = [1, 2, 5, 10].map((m) => m * power).firstWhere((s) => s >= raw, orElse: () => 10 * power);
    return [for (var i = (min / step).ceil(); i * step <= max; i++) i * step];
  }
}

String formatPrice(int units, int precision) {
  final digits = units.abs().toString().padLeft(precision + 1, '0');
  final whole = digits.substring(0, digits.length - precision);
  final grouped = whole.replaceAllMapped(RegExp(r'\B(?=(\d{3})+(?!\d))'), (_) => ',');
  final fraction = precision > 0 ? '.${digits.substring(digits.length - precision)}' : '';
  return '${units < 0 ? '−' : ''}$grouped$fraction';
}
