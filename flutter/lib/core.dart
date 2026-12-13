/// The Second Look data rules in plain Dart. This file does not import Flutter.
///
/// It follows `src/core` closely: time is UTC epoch milliseconds, ranges are
/// [start, end), prices are integers and a slot is the start of one base bar.
/// The tests run the same recorded cases as the TypeScript version.
library;

import 'dart:math' as math;

/// Safe on the web, where a Dart int is a JavaScript number.
const int minTime = -9007199254740991;
const int maxTime = 9007199254740991;

int floorTo(num time, int step) => time is int ? time - time % step : (time / step).floor() * step;

/// Rounds halves up, as JavaScript does.
int roundHalfUp(num n) => (n + 0.5).floor();

int lowerBound(List<int> t, num time) {
  var lo = 0, hi = t.length;
  while (lo < hi) {
    final mid = (lo + hi) ~/ 2;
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

// ------------------------------------------------------------------ series

class Bar {
  const Bar(this.t, this.o, this.h, this.l, this.c, {this.v, this.isFinal = true, this.revision});
  final int t, o, h, l, c;
  final num? v;
  final bool isFinal;
  final int? revision;

  bool samePrices(Bar other) => o == other.o && h == other.h && l == other.l && c == other.c;
  bool sameValues(Bar other) => samePrices(other) && v == other.v && isFinal == other.isFinal;
}

bool _same(Bar? a, Bar? b) => a == null || b == null ? a == null && b == null : a.sameValues(b);

class Quote {
  const Quote(this.sourceMs, this.price, this.epoch, this.seq);
  final int sourceMs, price, epoch, seq;

  int compareTo(Quote other) {
    if (sourceMs != other.sourceMs) return sourceMs.compareTo(other.sourceMs);
    if (epoch != other.epoch) return epoch.compareTo(other.epoch);
    return seq.compareTo(other.seq);
  }
}

/// Sorted bars with their start times kept apart for searching.
class Bars {
  final List<int> t = [];
  final List<Bar> bars = [];
  int get length => t.length;

  Bar? at(int slot) {
    final i = indexOfSlot(t, slot);
    return i < 0 ? null : bars[i];
  }

  void add(Bar bar) {
    t.add(bar.t);
    bars.add(bar);
  }
}

class _Entry {
  const _Entry(this.at, this.slot, this.before);
  final int at, slot;
  final Bar? before;
}

/// One bar per slot, plus a bounded record of what was painted and when.
/// Repeated and reordered input gives the same result as clean input.
class Series {
  Series(this.stepMs, {this.journalLimit = 8192, this.maxBars = 250000}) {
    if (maxBars < 1 || journalLimit < 0) throw ArgumentError('Invalid retention limit');
  }
  final int stepMs, journalLimit, maxBars;

  final Bars data = Bars();

  /// Increases on every accepted change.
  int version = 0;

  /// Increases when the observation record grows or is cleared.
  int recordVersion = 0;

  /// Earliest slot changed since the candle cache last looked, or [maxTime].
  int dirtyFrom = maxTime;

  final Map<int, int> _revisions = {};

  /// First and last quote of every bar that is still built from quotes.
  final Map<int, (Quote, Quote)> _live = {};
  List<_Entry> _journal = [];
  final Map<int, Bar?> _pending = {};
  int? _recordedFrom;
  (int, int, Bars)? _seenCache;

  int get size => data.length;
  int? get firstSlot => size == 0 ? null : data.t.first;
  int? get lastSlot => size == 0 ? null : data.t.last;
  int? get recordedSince => _recordedFrom;

  void reset(Iterable<Bar> bars) {
    data.t.clear();
    data.bars.clear();
    _revisions.clear();
    _live.clear();
    _journal = [];
    _pending.clear();
    _recordedFrom = null;
    recordVersion++;
    _seenCache = null;
    _mergeSorted(_accept(bars));
    _trim(maxBars);
    version++;
    dirtyFrom = minTime;
  }

  /// Merge bars as one step. Returns how many slots changed.
  int merge(Iterable<Bar> incoming) {
    final accepted = _accept(incoming);
    if (accepted.isEmpty) return 0;
    final first = firstSlot;
    if (first != null) {
      for (final bar in accepted) {
        // Bars before the first slot add context. They correct nothing that was shown.
        if (bar.t >= first) _remember(bar.t, data.at(bar.t));
      }
    }
    if (accepted.length > 64) {
      _mergeSorted(accepted);
    } else {
      accepted.forEach(_write);
    }
    _touch(accepted.first.t);
    _trim();
    return accepted.length;
  }

  bool quote(Quote q) {
    final slot = floorTo(q.sourceMs, stepMs);
    final current = data.at(slot);
    if (current != null && current.isFinal) return false;
    final keys = _live[slot];
    final Bar next;
    if (current == null || keys == null) {
      next = Bar(slot, q.price, q.price, q.price, q.price, isFinal: false);
      _live[slot] = (q, q);
    } else {
      final (first, last) = keys;
      final isFirst = q.compareTo(first) < 0;
      final isLast = q.compareTo(last) > 0;
      next = Bar(slot, isFirst ? q.price : current.o, math.max(current.h, q.price), math.min(current.l, q.price), isLast ? q.price : current.c, v: current.v, isFinal: false);
      _live[slot] = (isFirst ? q : first, isLast ? q : last);
      if (current.sameValues(next)) return false;
    }
    _remember(slot, current);
    _write(next);
    _touch(slot);
    _trim();
    return true;
  }

  // ---------------------------------------------------------------- observation record

  /// Declare that the current state has just been painted.
  void observe(int now) {
    if (_recordedFrom == null) {
      _recordedFrom = now;
      _pending.clear();
      return;
    }
    _pending.forEach((slot, before) {
      if (_same(before, data.at(slot))) return;
      _journal.add(_Entry(now, slot, before));
      recordVersion++;
    });
    _pending.clear();
    final excess = _journal.length - journalLimit;
    if (excess > 0) {
      // Evict whole frames: a half-evicted frame would restore a state nobody saw.
      final at = _journal[excess - 1].at;
      var cut = excess;
      while (cut < _journal.length && _journal[cut].at == at) {
        cut++;
      }
      _journal.removeRange(0, cut);
      _recordedFrom = at;
    }
  }

  /// Bars as they were painted at [at], or null when that moment was not recorded.
  Bars? asOf(int at) {
    if (_recordedFrom == null || at < _recordedFrom!) return null;
    final cached = _seenCache;
    if (cached != null && cached.$1 == at && cached.$2 == version) return cached.$3;
    final undo = <int, Bar?>{};
    for (var i = _journal.length - 1; i >= 0 && _journal[i].at > at; i--) {
      undo[_journal[i].slot] = _journal[i].before;
    }
    _pending.forEach((slot, before) => undo.putIfAbsent(slot, () => before));
    final out = Bars();
    for (final bar in data.bars) {
      final restored = undo.containsKey(bar.t) ? undo[bar.t] : bar;
      if (restored != null) out.add(restored);
    }
    _seenCache = (at, version, out);
    return out;
  }

  List<int> changedSince(int at) {
    final slots = <int>{};
    for (var i = _journal.length - 1; i >= 0 && _journal[i].at > at; i--) {
      slots.add(_journal[i].slot);
    }
    return slots.toList()..sort();
  }

  /// For every slot repainted after its candle had closed, the value painted at that close.
  Map<int, Bar?> valuesAtClose(int intervalMs, [TradingClock? clock]) {
    final out = <int, Bar?>{};
    for (final e in _journal) {
      final close = clock == null ? floorTo(e.slot, intervalMs) + intervalMs : clock.end(clock.bucket(e.slot, intervalMs), intervalMs);
      if (e.at > close && _recordedFrom != null && close >= _recordedFrom! && !out.containsKey(e.slot)) out[e.slot] = e.before;
    }
    return out;
  }

  // ---------------------------------------------------------------- internals

  List<Bar> _accept(Iterable<Bar> bars) {
    final batch = <int, Bar>{};
    for (final bar in bars) {
      if (bar.t % stepMs != 0 || bar.h < math.max(bar.o, bar.c) || bar.l > math.min(bar.o, bar.c)) continue;
      final inBatch = batch[bar.t];
      final current = inBatch ?? data.at(bar.t);
      final known = inBatch?.revision ?? _revisions[bar.t];
      if (current != null) {
        if (current.isFinal && !bar.isFinal) continue;
        if (current.isFinal == bar.isFinal && bar.revision != null && known != null) {
          if (bar.revision! < known) continue;
          if (bar.revision == known && !current.sameValues(bar)) continue;
        }
        if (current.sameValues(bar)) {
          if (bar.revision != null) {
            if (inBatch != null) {
              batch[bar.t] = bar;
            } else {
              _revisions[bar.t] = bar.revision!;
            }
          }
          continue;
        }
      }
      batch[bar.t] = bar;
    }
    final accepted = batch.values.toList()..sort((a, b) => a.t.compareTo(b.t));
    for (final bar in accepted) {
      if (bar.revision != null) _revisions[bar.t] = bar.revision!;
      if (bar.isFinal) {
        _live.remove(bar.t);
      } else {
        // A provisional bar owns its open. Any later quote may still move the close.
        _live[bar.t] = (const Quote(minTime, 0, 0, 0), Quote(bar.t, 0, minTime, 0));
      }
    }
    return accepted;
  }

  void _write(Bar bar) {
    final i = lowerBound(data.t, bar.t);
    if (i < data.length && data.t[i] == bar.t) {
      data.bars[i] = bar;
    } else {
      data.t.insert(i, bar.t);
      data.bars.insert(i, bar);
    }
  }

  void _mergeSorted(List<Bar> incoming) {
    final old = data.bars.toList();
    data.t.clear();
    data.bars.clear();
    var i = 0, j = 0;
    while (i < old.length || j < incoming.length) {
      if (j < incoming.length && (i >= old.length || incoming[j].t <= old[i].t)) {
        final bar = incoming[j++];
        if (i < old.length && old[i].t == bar.t) i++;
        data.add(bar);
      } else {
        data.add(old[i++]);
      }
    }
  }

  void _remember(int slot, Bar? before) {
    if (_recordedFrom != null && !_pending.containsKey(slot)) _pending[slot] = before;
  }

  void _touch(int slot) {
    version++;
    if (slot < dirtyFrom) dirtyFrom = slot;
  }

  void _trim([int? keep]) {
    if (data.length <= maxBars) return;
    final drop = data.length - math.max<int>(1, keep ?? (maxBars * 0.9).floor());
    for (final slot in data.t.take(drop)) {
      _revisions.remove(slot);
      _live.remove(slot);
      _pending.remove(slot);
    }
    data.t.removeRange(0, drop);
    data.bars.removeRange(0, drop);
    final first = data.t.first;
    _journal = _journal.where((e) => e.slot >= first).toList();
    dirtyFrom = minTime;
  }
}

// ------------------------------------------------------------------ time

class Closure {
  const Closure(this.start, this.end);
  final int start, end;
}

/// Axis time: real time with the closures declared by the host removed.
class TradingClock {
  final bool sessionAligned;
  TradingClock([Iterable<Closure> list = const [], this.sessionAligned = false]) {
    for (final c in list.toList()..sort((a, b) => a.start.compareTo(b.start))) {
      if (c.end <= c.start) continue;
      if (closures.isNotEmpty && c.start <= closures.last.end) {
        final last = closures.removeLast();
        closures.add(Closure(last.start, math.max(last.end, c.end)));
      } else {
        closures.add(c);
      }
    }
    for (final c in closures) {
      _closedBefore.add(_total);
      _total += c.end - c.start;
    }
  }

  final List<Closure> closures = [];
  final List<int> _closedBefore = [];
  int _total = 0;

  int _count(bool Function(int) started) {
    var lo = 0, hi = closures.length;
    while (lo < hi) {
      final mid = (lo + hi) ~/ 2;
      if (started(mid)) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  double toAxis(num t) {
    final n = _count((i) => closures[i].start <= t);
    if (n == 0) return t.toDouble();
    final c = closures[n - 1];
    return (t - _closedBefore[n - 1] - (math.min(t, c.end) - c.start)).toDouble();
  }

  double toUtc(num a) {
    final n = _count((i) => closures[i].start - _closedBefore[i] <= a);
    if (n == 0) return a.toDouble();
    return (a + (n < closures.length ? _closedBefore[n] : _total)).toDouble();
  }

  int bucket(num t, int size) {
    if (!sessionAligned) return floorTo(t, size);
    final i = _count((i) => closures[i].start <= t) - 1;
    final anchor = i >= 0 && t >= closures[i].end ? closures[i].end : 0;
    return anchor + floorTo(t - anchor, size);
  }

  int end(int start, int size) {
    if (!sessionAligned) return start + size;
    final i = _count((i) => closures[i].start <= start);
    return i == closures.length ? start + size : math.min(start + size, closures[i].start);
  }

  double center(int start, int size) => start + (end(start, size) - start) / 2;

  bool isClosed(num t) {
    final n = _count((i) => closures[i].start <= t);
    return n > 0 && t < closures[n - 1].end;
  }

  double openTime(num start, num end) => math.max(0, toAxis(end) - toAxis(start));

  Iterable<Closure> within(num start, num end) => closures.where((c) => c.start < end && c.end > start);
}

/// Offset from UTC in milliseconds at an instant.
typedef OffsetAt = int Function(int utcMs);

const _second = 1000, _minute = 60 * _second, _hour = 60 * _minute, _day = 24 * _hour;
const _steps = [
  _second, 5 * _second, 15 * _second, 30 * _second, _minute, 2 * _minute, 5 * _minute, 10 * _minute, 15 * _minute, 30 * _minute, //
  _hour, 2 * _hour, 3 * _hour, 6 * _hour, 12 * _hour, _day, 2 * _day, 7 * _day, 14 * _day, 30 * _day, 90 * _day, 365 * _day,
];
const _months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

String formatClock(int t, OffsetAt offset, {bool seconds = false}) {
  final d = DateTime.fromMillisecondsSinceEpoch(t + offset(t), isUtc: true);
  String two(int n) => n.toString().padLeft(2, '0');
  return '${two(d.hour)}:${two(d.minute)}${seconds ? ':${two(d.second)}' : ''}';
}

String formatDay(int t, OffsetAt offset) {
  final d = DateTime.fromMillisecondsSinceEpoch(t + offset(t), isUtc: true);
  return '${d.day} ${_months[d.month - 1]}';
}

class TimeTick {
  const TimeTick(this.t, this.label, this.major);
  final int t;
  final String label;
  final bool major;
}

List<TimeTick> timeTicks(TradingClock clock, double start, double end, double msPerPx, double minPx, int stepFloor, OffsetAt offset) {
  final wanted = minPx * msPerPx;
  final step = _steps.firstWhere((s) => s >= wanted && s >= stepFloor, orElse: () => _steps.last);
  final ticks = <TimeTick>[];
  int? previousDay;
  var previousAxis = double.negativeInfinity;
  var local = floorTo(start + offset(start.floor()), step);
  for (var guard = 0; guard < 2000; guard++, local += step) {
    var t = local - offset(local - offset(local));
    if (t >= end) break;
    if (t < start) continue;
    final closure = clock.within(t, t + 1).firstOrNull;
    if (closure != null) {
      local = math.max(local, floorTo(closure.end - 1 + offset(closure.end), step));
      if (step < 12 * _hour || closure.end >= end) continue;
      t = closure.end;
    }
    final axis = clock.toAxis(t);
    if (axis - previousAxis < wanted * 0.6) continue;
    final day = floorTo(t + offset(t), _day);
    final major = day != previousDay && (step >= _day || closure != null || previousDay != null);
    ticks.add(TimeTick(t, major || step >= _day ? formatDay(t, offset) : formatClock(t, offset, seconds: step < _minute), major));
    previousDay = day;
    previousAxis = axis;
  }
  return ticks;
}

// ------------------------------------------------------------------ candles

class Candle {
  Candle(this.t, this.o, this.h, this.l, this.c, this.v, this.full, this.isFinal);
  final int t, o, full;
  int h, l, c;
  num? v;
  int have = 1;
  late int lastSlot;
  bool isFinal;
}

/// Candles of one interval. Always derived from the bars, never stored by the host.
class Candles {
  Candles(this.intervalMs);
  final int intervalMs;
  final List<int> t = [];
  final List<Candle> list = [];
  int get length => t.length;

  /// Rebuild from the candle containing [from]. A correction may shrink a high, so a
  /// candle is always recomputed from its bars and never patched.
  void rebuild(Bars bars, int stepMs, TradingClock clock, [int from = minTime]) {
    final start = from == minTime ? minTime : clock.bucket(from, intervalMs);
    final keep = lowerBound(t, start);
    t.length = keep;
    list.length = keep;
    for (var i = lowerBound(bars.t, start); i < bars.length; i++) {
      final b = bars.bars[i];
      if (clock.sessionAligned && clock.isClosed(b.t)) continue;
      final bucket = clock.bucket(b.t, intervalMs);
      if (t.isNotEmpty && t.last == bucket) {
        final last = list.last;
        last.h = math.max(last.h, b.h);
        last.l = math.min(last.l, b.l);
        last.c = b.c;
        if (b.v != null) last.v = (last.v ?? 0) + b.v!;
        last.have++;
        last.lastSlot = b.t;
        if (!b.isFinal) last.isFinal = false;
      } else {
        t.add(bucket);
        list.add(Candle(bucket, b.o, b.h, b.l, b.c, b.v, roundHalfUp(clock.openTime(bucket, clock.end(bucket, intervalMs)) / stepMs), b.isFinal)..lastSlot = b.t);
      }
    }
  }

  /// Base bars that should exist by [now] but do not.
  int missing(int i, int stepMs, TradingClock clock, int now) {
    final start = t[i];
    final close = clock.end(start, intervalMs);
    final end = math.min(close, floorTo(now, stepMs));
    if (end >= close) return math.max(0, list[i].full - list[i].have);
    final completed = list[i].have - (list[i].lastSlot == end ? 1 : 0);
    return math.max(0, roundHalfUp(clock.openTime(start, math.max(start, end)) / stepMs) - completed);
  }
}

class Gap {
  const Gap(this.start, this.end, this.offline);
  final int start, end;
  final bool offline;
}

List<Gap> findGaps(Bars bars, int stepMs, TradingClock clock, List<Closure> offline, double from, double to) {
  final gaps = <Gap>[];
  for (var i = math.max(1, lowerBound(bars.t, from)); i < bars.length && bars.t[i - 1] < to; i++) {
    final start = bars.t[i - 1] + stepMs;
    final end = bars.t[i];
    if (end <= start || clock.openTime(start, end) <= 0) continue;
    gaps.add(Gap(start, end, offline.any((o) => o.start < end && o.end > start)));
  }
  return gaps;
}

// ------------------------------------------------------------------ shift the clock

enum WindowStatus { ok, missing, future, session }

class ClockWindow {
  const ClockWindow(this.k, this.start, this.end, this.status, {this.o, this.h, this.l, this.c, this.missing = const []});
  final int k, start, end;
  final WindowStatus status;
  final int? o, h, l, c;

  /// Slots that would have to arrive before this window can be read.
  final List<int> missing;
  int? get direction => c == null ? null : (c! - o!).sign;
}

class ClockReading {
  ClockReading(this.windows, this.standard) {
    for (final w in windows) {
      switch (w.direction) {
        case 1:
          up++;
        case -1:
          down++;
        case 0:
          flat++;
      }
    }
  }

  /// Ordered from the earliest window to the latest.
  final List<ClockWindow> windows;

  /// How far before the pin the exchange's own candle starts, in base bars.
  final int standard;
  int up = 0, down = 0, flat = 0;
  int get n => windows.length;
  int get unknown => n - up - down - flat;
  ClockWindow at(int k) => windows[n - 1 - k];
}

/// Every window of [intervalMs] that contains the pinned bar.
ClockReading readClock(Bars bars, int stepMs, int intervalMs, TradingClock clock, int pin, int now) {
  final n = intervalMs ~/ stepMs;
  final slot = floorTo(pin, stepMs);
  final windows = <ClockWindow>[];
  for (var k = n - 1; k >= 0; k--) {
    final start = slot - k * stepMs;
    final end = start + intervalMs;
    if (clock.openTime(start, end) < intervalMs) {
      windows.add(ClockWindow(k, start, end, WindowStatus.session));
      continue;
    }
    if (end > now) {
      windows.add(ClockWindow(k, start, end, WindowStatus.future));
      continue;
    }
    final missing = [
      for (var s = start; s < end; s += stepMs)
        if (indexOfSlot(bars.t, s) < 0) s
    ];
    if (missing.isNotEmpty) {
      windows.add(ClockWindow(k, start, end, WindowStatus.missing, missing: missing));
      continue;
    }
    final first = indexOfSlot(bars.t, start);
    final inside = bars.bars.sublist(first, first + n);
    windows.add(ClockWindow(k, start, end, WindowStatus.ok,
        o: inside.first.o, h: inside.map((b) => b.h).reduce(math.max), l: inside.map((b) => b.l).reduce(math.min), c: inside.last.c));
  }
  return ClockReading(windows, (slot - clock.bucket(slot, intervalMs)) ~/ stepMs);
}

typedef Steadiness = ({int read, int agree});

/// How many alignments ending no later than this candle share its direction.
Steadiness? steadiness(Bars bars, int stepMs, int intervalMs, int bucket) {
  final n = intervalMs ~/ stepMs;
  if (n < 2) return null;
  final base = indexOfSlot(bars.t, bucket);
  if (base < 0) return null;
  int? direction(int i, int start) {
    if (i < 0 || i + n > bars.length || bars.t[i] != start || bars.t[i + n - 1] != start + (n - 1) * stepMs) return null;
    return (bars.bars[i + n - 1].c - bars.bars[i].o).sign;
  }

  final own = direction(base, bucket);
  if (own == null) return null;
  var read = 1, agree = 1;
  for (var k = 1; k < n; k++) {
    final d = direction(base - k, bucket - k * stepMs);
    if (d == null) continue;
    read++;
    if (d == own) agree++;
  }
  return (read: read, agree: agree);
}

// ------------------------------------------------------------------ price

class PriceRange {
  const PriceRange(this.min, this.max);
  final double min, max;
}

/// Keep the current range while it still frames the data well.
PriceRange holdRange(PriceRange? previous, num low, num high, double minSpan) {
  final span = math.max((high - low).toDouble(), minSpan);
  final mid = (high + low) / 2;
  final fresh = PriceRange(mid - span * 0.6, mid + span * 0.6);
  if (previous == null) return fresh;
  final held = previous.max - previous.min;
  final clipped = low < previous.min + held * 0.02 || high > previous.max - held * 0.02;
  return clipped || span / held < 0.55 ? fresh : previous;
}

class PriceScale {
  const PriceScale(this.range, this.height);
  final PriceRange range;
  final double height;

  double y(num price) => (range.max - price) / (range.max - range.min) * height;
  double price(double y) => range.max - y / height * (range.max - range.min);

  /// Ticks on 1, 2 or 5 times a power of ten, at least [minPx] apart.
  List<int> ticks(double minPx) {
    final raw = (range.max - range.min) / height * minPx;
    final power = math.pow(10, (math.log(math.max(raw, 1)) / math.ln10 + 1e-12).floor()).toInt();
    final step = [1, 2, 5, 10].map((m) => m * power).firstWhere((s) => s >= raw, orElse: () => 10 * power);
    final out = <int>[];
    for (var i = (range.min / step).ceil(); i * step <= range.max && out.length < 100; i++) {
      out.add(i * step);
    }
    return out;
  }
}

final _thousands = RegExp(r'\B(?=(\d{3})+(?!\d))');

String formatPrice(num units, int precision) {
  final rounded = roundHalfUp(units);
  final digits = rounded.abs().toString().padLeft(precision + 1, '0');
  final whole = digits.substring(0, digits.length - precision).replaceAllMapped(_thousands, (_) => ',');
  return '${rounded < 0 ? '−' : ''}$whole${precision > 0 ? '.${digits.substring(digits.length - precision)}' : ''}';
}

String formatSigned(num units, int precision) => '${units > 0 ? '+' : ''}${formatPrice(units, precision)}';

/// Opposite directions among earlier, complete published pairs with this exact shift.
typedef FlipContext = ({int checked, int reversed, int excluded, int flat, double randomRate});

FlipContext? compareShifts(Bars bars, List<int> starts, TradingClock clock, int step, int size, int target, int shift) {
  final n = size ~/ step;
  if (shift == 0 || shift.abs() >= n) return null;
  final delta = shift * step;
  final cutoff = math.min(target, target - delta);
  var checked = 0, reversed = 0, flat = 0, excluded = 0;
  for (var i = lowerBound(starts, cutoff) - 1; i >= 0 && checked + excluded < 200; i--) {
    final start = starts[i];
    final first = math.min(start, start - delta);
    final end = math.max(start, start - delta) + size;
    if (end > cutoff) continue;
    final base = indexOfSlot(bars.t, first);
    final last = base + n + shift.abs() - 1;
    if (base < 0 || last >= bars.length || bars.t[last] != end - step || clock.openTime(first, end) != end - first) {
      excluded++;
      continue;
    }
    if (bars.bars.getRange(base, last + 1).any((bar) => !bar.isFinal)) {
      excluded++;
      continue;
    }
    final a = bars.bars[base + n - 1].c - bars.bars[base].o;
    final b = bars.bars[last].c - bars.bars[base + shift.abs()].o;
    checked++;
    if (a == 0 || b == 0) {
      flat++;
    } else if ((a > 0) != (b > 0)) {
      reversed++;
    }
  }
  return (checked: checked, reversed: reversed, excluded: excluded, flat: flat,
    randomRate: math.acos(1 - shift.abs() / n) / math.pi);
}
