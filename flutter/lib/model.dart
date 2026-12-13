/// Chart state, gestures and layout, ported from `src/core/model.ts`. No Flutter import.
///
/// Input: data, sizes, pointer positions, key names and explicit times.
/// Output: scenes and events. No clock is read here and no timer is started.
library;

import 'dart:math' as math;

import 'core.dart';
import 'scene.dart';

class CandleInfo {
  const CandleInfo({
    required this.start, required this.end, required this.open, required this.high, required this.low, required this.close, //
    required this.volume, required this.have, required this.expected, required this.forming, required this.isFinal, required this.revised, required this.steady,
  });
  final int start, end, open, high, low, close, have, expected;
  final num? volume;
  final bool forming, isFinal, revised;
  final Steadiness? steady;
}

enum CompareStatus { forming, unrecorded, same, changed }

class BarChange {
  const BarChange(this.slot, this.before, this.after);
  final int slot;
  final Bar? before, after;
}

class Comparison {
  const Comparison(this.at, this.status, this.seen, this.now, this.changes);
  final int at;
  final CompareStatus status;
  final CandleInfo? seen, now;
  final List<BarChange> changes;
}

class AwayReport {
  const AwayReport(this.from, this.to, this.added, this.corrected, this.open, this.close);
  final int from, to, added, corrected;
  final int? open, close;
}

class _Pointer {
  _Pointer(this.x, this.y, this.touch)
      : startX = x,
        startY = y;
  double x, y;
  final double startX, startY;
  final bool touch;
  bool moved = false;
}

class _View {
  const _View(this.right, this.msPerPx);

  /// Axis time at the right edge of the plot.
  final double right, msPerPx;
}

sealed class _Drag {}

class _Pan extends _Drag {
  _Pan(this.right, this.x, this.range, this.y);
  final double right, x, y;
  final PriceRange? range;
}

class _Stretch extends _Drag {
  _Stretch(this.range, this.y);
  final PriceRange range;
  final double y;
}

class _Slide extends _Drag {
  _Slide(this.k, this.x);
  final int k;
  final double x;
}

class _Strip extends _Drag {}

class _Scrub extends _Drag {}

class _Pinch extends _Drag {
  _Pinch(this.distance, this.anchor, this.msPerPx);
  final double distance, anchor, msPerPx;
}

class _Inspection {
  _Inspection(this.k, this.view, this.follow, this.range, this.manual);
  int k;
  final _View view;
  final bool follow;
  final PriceRange? range, manual;
}

class _Easing {
  _Easing(this.fromL, this.fromR, this.toL, this.toR, this.then);
  final double fromL, fromR, toR;
  double toL;
  final void Function()? then;
  double? start;
}

const _axisH = 26.0, _stripH = 46.0, _rightGap = 56.0;
const _startSpacing = 8.0, _minSpacing = 0.4, _maxSpacing = 160.0;
const _maxWindows = 120;
const _easeMs = 260.0;

Tone toneOf(int direction) => direction > 0 ? Tone.up : direction < 0 ? Tone.down : Tone.flat;

bool _matters(Bar a, Bar b) =>
    (a.c - a.o).sign != (b.c - b.o).sign ||
    [(a.o - b.o).abs(), (a.h - b.h).abs(), (a.l - b.l).abs(), (a.c - b.c).abs()].reduce(math.max) > (b.h - b.l) * 0.1;

Bar? _extend(Bar? a, Bar? b) {
  if (b == null) return a;
  if (a == null) return b;
  return Bar(a.t, a.o, math.max(a.h, b.h), math.min(a.l, b.l), b.c, isFinal: a.isFinal && b.isFinal);
}

class ChartModel {
  ChartModel({required this.intervalMs, required this.measure, OffsetAt? offset, this.motion = true, this.readout = true})
      : _offset = offset ?? ((_) => 0),
        _view = _View(0, intervalMs / _startSpacing);

  int intervalMs;
  final Measure measure;
  final OffsetAt _offset;
  bool motion;
  final bool readout;

  void Function(CandleInfo?)? onSelect;
  void Function(ClockReading reading, ClockWindow current)? onClock;
  void Function()? onClockClosed;
  void Function(int before)? onNeedHistory;
  void Function(bool)? onFollow;

  /// Called when something changed. `overlayOnly` means the candles can stay as painted.
  void Function(bool overlayOnly)? onInvalidate;

  Series? series;
  int precision = 2;
  TradingClock clock = TradingClock();
  double width = 0, height = 0;

  /// The newest candle stays in view while true.
  bool follow = true;
  bool _steadiness = false;
  List<Closure> _offline = [];
  _View _view;
  _Easing? _easing;
  PriceRange? _range, _manualRange;
  double _gutter = 0;
  int? _pin;
  _Inspection? _inspecting;
  int? _seenAt;

  ({double x, double y})? _cursor;
  int? _hovered;
  final Map<int, _Pointer> _pointers = {};
  _Drag? _drag;
  double _tapAt = double.negativeInfinity, _tapX = 0, _tapY = 0;
  double _wheelSum = 0;
  int? _askedBefore;

  final Map<int, Candles> _candleCache = {};
  (int, int, int, Candles)? _seenCache;
  (String, Set<int>)? _lateCache;
  Set<int> _drawnLate = {};
  int _marketNow = 0;
  bool _unannounced = false;
  PriceScale _scale = const PriceScale(PriceRange(0, 1), 1);

  // ------------------------------------------------------------------ data

  void setSeries(Series? next, int decimals) {
    _view = _View(0, intervalMs / _startSpacing);
    _hovered = null;
    series = next;
    precision = decimals;
    clock = TradingClock();
    _offline = [];
    _candleCache.clear();
    _seenCache = null;
    _lateCache = null;
    _range = _manualRange = null;
    _gutter = 0;
    _askedBefore = _pin = _seenAt = null;
    _easing = null;
    _inspecting = null;
    _drag = null;
    _drawnLate = {};
    onClockClosed?.call();
    onSelect?.call(null);
    _setFollow(true);
    _invalidate();
  }

  /// For use after `Series.reset`.
  void dataReplaced() {
    _candleCache.clear();
    _seenCache = null;
    _lateCache = null;
    _askedBefore = null;
    _range = null;
    dataChanged();
  }

  /// Call after the series changed. Listeners hear about it once per frame.
  void dataChanged() {
    _unannounced = true;
    _invalidate();
  }

  void setClosures(Iterable<Closure> closures, {bool sessionAligned = false}) {
    final right = clock.toUtc(_view.right);
    clock = TradingClock(closures, sessionAligned);
    _lateCache = null;
    _view = _View(clock.toAxis(right), _view.msPerPx);
    _candleCache.clear();
    _seenCache = null;
    _invalidate();
  }

  void addOffline(int start, int end) {
    if (_offline.isNotEmpty && start <= _offline.last.end) {
      final last = _offline.removeLast();
      _offline.add(Closure(last.start, math.max(last.end, end)));
    } else {
      _offline.add(Closure(start, end));
    }
    if (_offline.length > 200) _offline.removeAt(0);
    _invalidate();
  }

  /// Call after the result of [frame] has been painted. This is what "as seen" means.
  void painted(int now) {
    if (_seenAt != null || series == null) return;
    series!.observe(now);
    final late = _lateStarts();
    if (late.length != _drawnLate.length || !late.containsAll(_drawnLate)) {
      _drawnLate = late;
      dataChanged();
    }
  }

  // ------------------------------------------------------------------ viewport

  double get plotWidth => math.max(1, width - _gutter);
  double get plotHeight => math.max(1, height - _axisH - (_inspecting != null ? _stripH : 0));
  double get spacing => intervalMs / _view.msPerPx;
  bool get isInspecting => _inspecting != null;
  bool get isAsSeen => _seenAt != null;
  bool get isEasing => _easing != null;

  bool get showSteadiness => _steadiness;
  set showSteadiness(bool on) {
    _steadiness = on;
    _invalidate();
  }

  void resize(double w, double h) {
    if (w == width && h == height) return;
    final oldWidth = plotWidth;
    width = math.max(0, w);
    height = math.max(0, h);
    final e = _easing;
    if (_inspecting != null) {
      _frameInspection(false);
    } else if (e != null) {
      e.toL = e.toR - (e.toR - e.toL) * plotWidth / oldWidth;
    }
    _invalidate();
  }

  void setInterval(int next) {
    if (next == intervalMs) return;
    _leaveInspection(false);
    _seenAt = null;
    final kept = spacing;
    final w = plotWidth;
    final pinX = _pin == null ? -1.0 : xOf(_pin!);
    final pinned = pinX >= 0 && pinX <= w;
    final anchorX = pinned ? pinX : w / 2;
    final anchor = pinned ? clock.toAxis(_pin!) : _view.right - (w - anchorX) * _view.msPerPx;
    intervalMs = next;
    _view = _View(_view.right, next / kept);
    if (pinned || !follow) {
      _setFollow(false);
      _view = _limit(anchor + (w - anchorX) * _view.msPerPx, _view.msPerPx);
    }
    _range = _manualRange = null;
    _hovered = null;
    if (_pin != null) onSelect?.call(selected());
    _invalidate();
  }

  void scrollToLatest() {
    _leaveInspection(false);
    _seenAt = null;
    _manualRange = null;
    _setFollow(true);
    _invalidate();
  }

  void showRange(int start, int end) {
    final a = clock.toAxis(start), b = clock.toAxis(end);
    if (!(b > a)) return;
    _leaveInspection(false);
    _setFollow(false);
    _view = _limit(b, (b - a) / plotWidth);
    _range = null;
    _invalidate();
  }

  ({double start, double end}) visibleRange() => (start: timeAt(0), end: timeAt(plotWidth));
  double xOf(num t) => plotWidth - (_view.right - clock.toAxis(t)) / _view.msPerPx;
  double timeAt(double x) => clock.toUtc(_view.right - (plotWidth - x) * _view.msPerPx);

  void _zoom(double factor, double x) {
    final anchor = _view.right - (plotWidth - x) * _view.msPerPx;
    final next = (_view.msPerPx * factor).clamp(intervalMs / _maxSpacing, intervalMs / _minSpacing).toDouble();
    if (next == _view.msPerPx) return;
    _easing = null;
    _view = follow ? _View(_view.right, next) : _limit(anchor + (plotWidth - x) * next, next);
    _invalidate();
  }

  void _panTo(double right) {
    _easing = null;
    _view = _limit(right, _view.msPerPx);
    final home = _homeRight();
    _setFollow(home != null && (_view.right - home).abs() < 2 * _view.msPerPx);
    _invalidate();
  }

  /// Always leave some candles on screen.
  _View _limit(double right, double msPerPx) {
    final first = series?.firstSlot, last = series?.lastSlot;
    if (first == null || last == null) return _View(right, msPerPx);
    final span = plotWidth * msPerPx;
    final lo = clock.toAxis(first) + span * 0.15;
    final hi = clock.toAxis(last + series!.stepMs) + span * 0.85;
    return _View(math.min(math.max(lo, hi), math.max(lo, right)), msPerPx);
  }

  double? _homeRight() {
    final last = series?.lastSlot;
    if (last == null) return null;
    return clock.toAxis(clock.end(clock.bucket(last, intervalMs), intervalMs)) + _rightGap * _view.msPerPx;
  }

  void _setFollow(bool on) {
    if (on == follow) return;
    follow = on;
    onFollow?.call(on);
  }

  // ------------------------------------------------------------------ reading

  Candles _liveCandles(int interval) {
    final s = series!;
    if (s.dirtyFrom != maxTime) {
      for (final c in _candleCache.values) {
        c.rebuild(s.data, s.stepMs, clock, s.dirtyFrom);
      }
      s.dirtyFrom = maxTime;
    }
    return _candleCache.putIfAbsent(interval, () => Candles(interval)..rebuild(s.data, s.stepMs, clock));
  }

  Candles? _candlesAsOf(int at, int interval) {
    final s = series!;
    final c = _seenCache;
    if (c != null && c.$1 == at && c.$2 == s.version && c.$3 == interval) return c.$4;
    final bars = s.asOf(at);
    if (bars == null) return null;
    final candles = Candles(interval)..rebuild(bars, s.stepMs, clock);
    _seenCache = (at, s.version, interval, candles);
    return candles;
  }

  Bars _bars() => (_seenAt == null ? null : series!.asOf(_seenAt!)) ?? series!.data;
  Candles _candles(int interval) => (_seenAt == null ? null : _candlesAsOf(_seenAt!, interval)) ?? _liveCandles(interval);
  int get _horizon => _seenAt ?? _marketNow;

  /// Candles that looked meaningfully different at their own close.
  Set<int> _lateStarts() {
    final s = series!;
    final key = '${s.version}/${s.recordVersion}/$intervalMs';
    if (_lateCache?.$1 == key) return _lateCache!.$2;
    final atClose = s.valuesAtClose(intervalMs, clock);
    final starts = <int>{};
    for (final start in {for (final slot in atClose.keys) clock.bucket(slot, intervalMs)}) {
      Bar? then, now;
      var absent = false;
      for (var slot = start; slot < clock.end(start, intervalMs); slot += s.stepMs) {
        final current = s.data.at(slot);
        final before = atClose.containsKey(slot) ? atClose[slot] : current;
        if (atClose.containsKey(slot) && before == null) absent = true;
        now = _extend(now, current);
        then = _extend(then, before);
      }
      if (absent || then == null || now == null || _matters(then, now)) starts.add(start);
    }
    _lateCache = (key, starts);
    return starts;
  }

  CandleInfo? _info(Candles candles, Bars bars, int start, int now) {
    final i = indexOfSlot(candles.t, start);
    if (i < 0) return null;
    final c = candles.list[i];
    final step = series!.stepMs;
    return CandleInfo(
      start: start, end: clock.end(start, candles.intervalMs), open: c.o, high: c.h, low: c.l, close: c.c, volume: c.v, //
      have: c.have, expected: c.have + candles.missing(i, step, clock, now), forming: clock.end(start, candles.intervalMs) > now,
      isFinal: c.isFinal, revised: _lateStarts().contains(start), steady: steadiness(bars, step, candles.intervalMs, start),
    );
  }

  CandleInfo? selected() => _pin == null || series == null ? null : _info(_candles(intervalMs), _bars(), clock.bucket(_pin!, intervalMs), _horizon);

  ({int judged, int fragile}) visibleSteadiness() {
    var judged = 0, fragile = 0;
    if ((series?.size ?? 0) > 0) {
      final (:start, :end) = visibleRange();
      final candles = _candles(intervalMs);
      final bars = _bars();
      for (var i = lowerBound(candles.t, clock.bucket(start, intervalMs)); i < candles.length && candles.t[i] < end; i++) {
        final s = steadiness(bars, series!.stepMs, intervalMs, candles.t[i]);
        if (s == null || s.read < 2) continue;
        judged++;
        if (s.agree < s.read) fragile++;
      }
    }
    return (judged: judged, fragile: fragile);
  }

  /// The selected candle as painted at its close, against what is known now.
  Comparison? compare() {
    final s = series;
    if (_pin == null || s == null) return null;
    final start = clock.bucket(_pin!, intervalMs);
    final at = clock.end(start, intervalMs);
    final now = _info(_liveCandles(intervalMs), s.data, start, _marketNow);
    if (at > _marketNow) return Comparison(at, CompareStatus.forming, null, now, const []);
    final then = s.asOf(at);
    final thenCandles = _candlesAsOf(at, intervalMs);
    if (then == null || thenCandles == null) return Comparison(at, CompareStatus.unrecorded, null, now, const []);
    final changes = <BarChange>[];
    for (var slot = start; slot < at; slot += s.stepMs) {
      final before = then.at(slot), after = s.data.at(slot);
      final same = before == null || after == null ? before == after : before.samePrices(after);
      if (!same) changes.add(BarChange(slot, before, after));
    }
    return Comparison(at, changes.isEmpty ? CompareStatus.same : CompareStatus.changed, _info(thenCandles, then, start, at), now, changes);
  }

  /// What the chart gained between two painted moments.
  AwayReport? away(int from, int to) {
    final s = series;
    final then = s?.asOf(from);
    if (s == null || then == null) return null;
    var added = 0, corrected = 0;
    for (final slot in s.changedSince(from)) {
      if (indexOfSlot(then.t, slot) < 0) {
        added++;
      } else if (slot + s.stepMs <= from) {
        corrected++;
      }
    }
    return AwayReport(from, to, added, corrected, then.bars.lastOrNull?.c, s.data.bars.lastOrNull?.c);
  }

  // ------------------------------------------------------------------ modes

  bool select(int? time) {
    final next = time == null || series == null ? null : floorTo(time, series!.stepMs);
    if (next != null && indexOfSlot(_liveCandles(intervalMs).t, clock.bucket(next, intervalMs)) < 0) return false;
    if (_inspecting != null && next != _pin) _leaveInspection(next != null);
    _seenAt = null;
    _pin = next;
    onSelect?.call(selected());
    _invalidate();
    return true;
  }

  /// Show the chart as it was painted when the selected candle closed. Returns whether it is on.
  bool setAsSeen(bool on) {
    final c = on ? compare() : null;
    final at = c?.status == CompareStatus.same || c?.status == CompareStatus.changed ? c!.at : null;
    if (at != _seenAt) {
      _seenAt = at;
      if (_inspecting != null) _emitClock();
      onSelect?.call(selected());
      _invalidate();
    }
    return at != null;
  }

  /// Why Shift the Clock cannot open, or null when it can.
  String? clockBlocker() {
    if (series == null || _pin == null) return 'Select a candle first.';
    final start = clock.bucket(_pin!, intervalMs);
    if (clock.end(start, intervalMs) < start + intervalMs) return 'Short session-end candle. Choose a shorter interval.';
    final n = intervalMs / series!.stepMs;
    if (n < 2) return 'This candle is already the smallest unit in the data. Choose a longer interval.';
    if (n > _maxWindows) return 'This interval has ${n.round()} possible starting points. Choose a shorter one.';
    return null;
  }

  bool openClock() {
    if (clockBlocker() != null) return false;
    if (_inspecting == null) {
      _finishReturn();
      _inspecting = _Inspection(reading().standard, _view, follow, _range, _manualRange);
      _manualRange = null;
      _setFollow(false);
      _frameInspection(true);
    }
    _emitClock();
    return true;
  }

  void closeClock() => _leaveInspection(true);

  /// Move the window so that it starts [k] base bars before the pin.
  void shiftTo(num k) {
    final i = _inspecting;
    if (i == null) return;
    final next = roundHalfUp(k).clamp(0, _windowCount - 1);
    if (next == i.k) return;
    i.k = next;
    _emitClock();
    _invalidate();
  }

  FlipContext? flipContext() {
    if (series == null || _inspecting == null || _pin == null) return null;
    final step = series!.stepMs;
    final start = clock.bucket(_pin!, intervalMs);
    final shift = _inspecting!.k - (_pin! - start) ~/ step;
    return compareShifts(_bars(), _candles(intervalMs).t, clock, step, intervalMs, start, shift);
  }

  ClockReading reading() => readClock(_bars(), series!.stepMs, intervalMs, clock, _pin ?? 0, _horizon);
  int get _windowCount => intervalMs ~/ series!.stepMs;

  void _emitClock() {
    final i = _inspecting;
    if (i == null) return;
    final r = reading();
    onClock?.call(r, r.at(i.k));
  }

  void _frameInspection(bool ease) {
    final a = clock.toAxis(_pin! - (intervalMs - series!.stepMs));
    final b = clock.toAxis(_pin! + intervalMs);
    final pad = (b - a) * 0.04;
    _moveView(a - pad, b + pad, ease);
  }

  void _finishReturn() {
    final e = _easing;
    if (e != null && e.then != null) _moveView(e.toL, e.toR, false, e.then);
  }

  void _leaveInspection(bool ease) {
    final saved = _inspecting;
    if (saved == null) {
      if (!ease) _finishReturn();
      return;
    }
    _inspecting = null;
    _range = saved.range;
    _manualRange = saved.manual;
    onClockClosed?.call();
    final span = plotWidth * saved.view.msPerPx;
    _moveView(saved.view.right - span, saved.view.right, ease, () => _setFollow(saved.follow));
  }

  void _moveView(double left, double right, bool ease, [void Function()? then]) {
    if (ease && motion) {
      _easing = _Easing(_view.right - plotWidth * _view.msPerPx, _view.right, left, right, then);
    } else {
      _easing = null;
      _view = _View(right, (right - left) / plotWidth);
      then?.call();
    }
    _invalidate();
  }

  void _stepEasing(double tick) {
    final e = _easing;
    if (e == null) return;
    e.start ??= tick;
    final p = ((tick - e.start!) / _easeMs).clamp(0.0, 1.0);
    final f = 1 - math.pow(1 - p, 3);
    final left = e.fromL + (e.toL - e.fromL) * f;
    final right = e.fromR + (e.toR - e.fromR) * f;
    _view = _View(right, (right - left) / plotWidth);
    if (p >= 1) {
      _easing = null;
      e.then?.call();
    }
  }

  // ------------------------------------------------------------------ gestures

  void pointerDown(int id, double x, double y, bool touch) {
    _pointers[id] = _Pointer(x, y, touch);
    if (_pointers.length == 2 && _inspecting == null) {
      final [a, b] = _pointers.values.toList();
      final mid = (a.x + b.x) / 2;
      a.moved = b.moved = true;
      _setFollow(false);
      _drag = _Pinch(math.max(10, _distance(a.x - b.x, a.y - b.y)), _view.right - (plotWidth - mid) * _view.msPerPx, _view.msPerPx);
      return;
    }
    if (_pointers.length > 1) return;
    if (_inspecting != null) {
      if (y >= plotHeight && y < plotHeight + _stripH && x <= plotWidth) {
        _drag = _Strip();
        _shiftToStrip(x);
      } else {
        _drag = _Slide(_inspecting!.k, x);
      }
    } else if (x > plotWidth) {
      _drag = _Stretch(_scale.range, y);
    } else {
      _drag = _Pan(_view.right, x, _manualRange, y);
    }
  }

  void pointerMove(int id, double x, double y) {
    final p = _pointers[id];
    if (p == null) return _setCursor(x, y);
    p.x = x;
    p.y = y;
    if (!p.moved && _distance(x - p.startX, y - p.startY) > (p.touch ? 8 : 3)) p.moved = true;
    switch (_drag) {
      case null:
        return;
      case final _Pinch d:
        if (_pointers.length < 2) return;
        final [a, b, ...] = _pointers.values.toList();
        final mid = (a.x + b.x) / 2;
        final distance = math.max(10.0, _distance(a.x - b.x, a.y - b.y));
        final msPerPx = (d.msPerPx * d.distance / distance).clamp(intervalMs / _maxSpacing, intervalMs / _minSpacing).toDouble();
        _view = _limit(d.anchor + (plotWidth - mid) * msPerPx, msPerPx);
        _invalidate();
      case _Strip():
        _shiftToStrip(x);
      case _Scrub():
        _setCursor(x, y);
      case final _Slide d:
        if (p.moved) shiftTo(d.k - (x - d.x) * _view.msPerPx / series!.stepMs);
      case final _Stretch d:
        if (!p.moved) return;
        final mid = (d.range.min + d.range.max) / 2;
        final half = math.max(2.0, (d.range.max - d.range.min) / 2 * math.exp((y - d.y) / 160));
        _manualRange = PriceRange(mid - half, mid + half);
        _invalidate();
      case final _Pan d:
        if (!p.moved) return;
        if (!p.touch) _setCursor(x, y);
        if (d.range != null) {
          final shift = (y - d.y) / plotHeight * (d.range!.max - d.range!.min);
          _manualRange = PriceRange(d.range!.min + shift, d.range!.max + shift);
        }
        _panTo(d.right - (x - d.x) * _view.msPerPx);
    }
  }

  /// [at] is a monotonic time used only to recognise a double tap.
  void pointerUp(int id, double x, double y, num at) {
    final p = _pointers.remove(id);
    final d = _drag;
    if (d is _Pinch) {
      // The finger that stays down continues as a pan from where it is now.
      final rest = _pointers.values.firstOrNull;
      _drag = rest == null ? null : _Pan(_view.right, rest.x, null, rest.y);
      return;
    }
    if (_pointers.isNotEmpty) return;
    _drag = null;
    if (p == null || p.moved || d is _Scrub || d is _Strip) return;
    final twice = at - _tapAt < 350 && _distance(x - _tapX, y - _tapY) < 24;
    _tapAt = twice ? double.negativeInfinity : at.toDouble();
    _tapX = twice ? 0 : x;
    _tapY = twice ? 0 : y;
    if (x > plotWidth) {
      if (twice) {
        _manualRange = null;
        _invalidate();
      }
      return;
    }
    if (y > plotHeight || _inspecting != null) return;
    if (p.touch) _setCursor(x, y);
    final bucket = _bucketAt(x);
    final same = bucket != null && _pin != null && clock.bucket(_pin!, intervalMs) == bucket;
    if (!same) select(bucket);
    if (twice && bucket != null) openClock();
  }

  void pointerCancel(int id) {
    _pointers.remove(id);
    _drag = null;
  }

  void pointerLeave() {
    if (_cursor == null) return;
    _cursor = null;
    _hovered = null;
    _invalidate(true);
  }

  /// The platform reports a press that stayed still. Dragging now reads values instead of panning.
  bool longPress(int id) {
    final p = _pointers[id];
    if (p == null || p.moved || _pointers.length != 1 || _drag is! _Pan) return false;
    _drag = _Scrub();
    _setCursor(p.x, p.y);
    return true;
  }

  void wheel(double x, double dx, double dy) {
    final sideways = dx.abs() > dy.abs();
    if (_inspecting != null) {
      final d = sideways ? dx : dy;
      _wheelSum = d.sign == _wheelSum.sign ? _wheelSum + d : d;
      if (_wheelSum.abs() < 30) return;
      _wheelSum = 0;
      shiftTo(_inspecting!.k - d.sign);
    } else if (sideways) {
      _panTo(_view.right + dx * _view.msPerPx);
    } else if (dy != 0) {
      _zoom(math.exp(dy.clamp(-120, 120) * 0.0022), x.clamp(0, plotWidth));
    }
  }

  /// Returns true when the key was used. Names follow the browser: "ArrowLeft", "Escape".
  bool key(String name, [bool shift = false]) {
    if ((series?.size ?? 0) == 0) return false;
    final side = name == 'ArrowLeft' ? -1 : name == 'ArrowRight' ? 1 : 0;
    if (side != 0) {
      if (_inspecting != null) {
        shiftTo(_inspecting!.k - side);
      } else if (shift) {
        _panTo(_view.right + side * plotWidth * 0.25 * _view.msPerPx);
      } else {
        _stepSelection(side);
      }
      return true;
    }
    switch (name) {
      case '+' || '=':
        _zoom(0.8, plotWidth / 2);
      case '-':
        _zoom(1.25, plotWidth / 2);
      case 'End':
        scrollToLatest();
      case 'Enter':
        if (_inspecting == null) return openClock();
        closeClock();
      case 'Escape':
        if (_seenAt != null) {
          setAsSeen(false);
        } else if (_inspecting != null) {
          closeClock();
        } else if (_pin != null) {
          select(null);
        } else {
          return false;
        }
      default:
        return false;
    }
    return true;
  }

  double _distance(double dx, double dy) => math.sqrt(dx * dx + dy * dy);

  void _stepSelection(int side) {
    final t = _liveCandles(intervalMs).t;
    final i = _pin == null ? t.length - 1 : (lowerBound(t, clock.bucket(_pin!, intervalMs)) + side).clamp(0, t.length - 1);
    select(t[i]);
    final x = xOf(clock.center(t[i], intervalMs));
    if (x < 20) {
      _panTo(_view.right + (x - 60) * _view.msPerPx);
    } else if (x > plotWidth - 20) {
      _panTo(_view.right + (x - plotWidth + 60) * _view.msPerPx);
    }
  }

  void _shiftToStrip(double x) {
    final n = _windowCount;
    shiftTo(n - 1 - (x / plotWidth * n).floor().clamp(0, n - 1));
  }

  int? _bucketAt(double x) {
    if (series == null) return null;
    final start = clock.bucket(timeAt(x), intervalMs);
    return indexOfSlot(_candles(intervalMs).t, start) >= 0 ? start : null;
  }

  void _setCursor(double x, double y) {
    _cursor = (x: x, y: y);
    _hovered = x <= plotWidth && series != null && _inspecting == null ? clock.bucket(timeAt(x), intervalMs) : null;
    _invalidate(true);
  }

  /// The candle under the pointer.
  CandleInfo? hovered() => _hovered == null || series == null ? null : _info(_candles(intervalMs), _bars(), _hovered!, _horizon);

  void _invalidate([bool overlayOnly = false]) => onInvalidate?.call(overlayOnly);

  // ------------------------------------------------------------------ scenes

  /// Build the main scene. [now] is market time, [tick] is a monotonic time for motion.
  List<Op> frame(int now, double tick) {
    _marketNow = now;
    final s = series;
    if (s == null || s.size == 0 || width < 40 || height < _axisH + _stripH + 20) return [];
    if (_seenAt != null && _candlesAsOf(_seenAt!, intervalMs) == null) setAsSeen(false);
    if (_unannounced) {
      _unannounced = false;
      if (_inspecting != null) _emitClock();
      if (_pin != null) onSelect?.call(selected());
      if (series != s) return [];
    }
    _stepEasing(tick);
    if (follow && _easing == null) _view = _View(_homeRight()!, _view.msPerPx);

    final candles = _candles(_inspecting != null ? s.stepMs : intervalMs);
    _layoutPrices(candles);
    final (:start, :end) = visibleRange();
    final w = plotWidth, h = plotHeight;
    final prices = _scale.ticks(46);
    final times = timeTicks(clock, start, end, _view.msPerPx, 76, s.stepMs, _offset);
    final scene = <Op>[
      ClipOp([0, 0, w, h]),
      LineOp(Tone.grid, 1, 0, [for (final p in prices) ...[0, _scale.y(p), w, _scale.y(p)]]),
      LineOp(Tone.grid, 1, 0, [for (final t in times) ...[xOf(t.t), 0, xOf(t.t), h]]),
    ];
    _drawBreaks(scene, start, end);
    if (_inspecting != null) _drawWindowBack(scene);
    _drawSelection(scene);
    final perColumn = _drawCandles(scene, candles, start, end);
    if (_seenAt != null) _drawAsSeen(scene, start);
    if (_inspecting != null) {
      _drawWindowFront(scene);
    } else {
      _drawLastPrice(scene);
    }
    scene.add(const ClipOp(null));
    _drawAxes(scene, prices, times, perColumn);
    if (_inspecting != null) _drawStrip(scene);
    if (_inspecting == null && _easing == null && _seenAt == null) _askForHistory(start);
    return scene;
  }

  /// Crosshair, its labels and the readout. Cheap enough to rebuild on every pointer move.
  List<Op> overlay() {
    final s = series;
    if (s == null || s.size == 0 || width < 40 || _gutter == 0) return [];
    final scene = <Op>[];
    final size = _inspecting != null ? s.stepMs : intervalMs;
    final w = plotWidth, h = plotHeight;
    final c = _cursor;
    int? bucket;
    if (c != null && c.x >= 0 && c.x <= w && c.y >= 0 && c.y <= h) {
      bucket = clock.bucket(timeAt(c.x), size);
      final x = xOf(clock.center(bucket, size));
      scene.add(LineOp(Tone.cross, 1, 3, [x, 0, x, h, 0, c.y, w, c.y]));
      _tag(scene, _between(c.y, 10, h - 10), formatPrice(_scale.price(c.y), precision), Tone.label);
      final label = '${formatDay(bucket, _offset)}  ${formatClock(bucket, _offset)}';
      final tw = measure(label, Face.axis) + 16;
      final tx = _between(x - tw / 2, 0, w - tw);
      final ty = height - _axisH;
      scene.add(RectOp(Tone.label, [tx, ty + 3, tw, 20]));
      scene.add(TextOp(Tone.labelText, Face.axis, 'center', [Label(tx + tw / 2, ty + 13, label)]));
    }
    if (readout && !(_inspecting != null && bucket == null)) {
      scene.addAll(_buildReadout(_candles(size), bucket, w, bucket != null && _offline.any((o) => o.start < clock.end(bucket!, size) && o.end > bucket)));
    }
    return scene;
  }

  /// Like JavaScript's min(hi, max(lo, n)), which accepts hi < lo.
  double _between(double n, double lo, double hi) => math.min(hi, math.max(lo, n));

  void _layoutPrices(Candles candles) {
    final (:start, :end) = visibleRange();
    num? low, high;
    void scan(Candles set) {
      for (var i = lowerBound(set.t, clock.bucket(start, set.intervalMs)); i < set.length && set.t[i] < end; i++) {
        low = low == null ? set.list[i].l : math.min(low!, set.list[i].l);
        high = high == null ? set.list[i].h : math.max(high!, set.list[i].h);
      }
    }

    scan(candles);
    // Both versions share one scale, so a difference on screen is a difference in the data.
    if (_seenAt != null) scan(_liveCandles(candles.intervalMs));
    if (low != null) {
      final reserve = _inspecting != null ? _bracketTop + 14 : !readout || plotHeight < 160 ? 0.0 : 34.0;
      if (reserve > 0 && low! < high!) high = high! + (high! - low!) * reserve / math.max(60, plotHeight - reserve);
      _range = holdRange(_easing != null ? null : _range, low!, high!, math.max(8, high!.abs() * 0.00005));
    }
    final range = _manualRange ?? _range ?? const PriceRange(0, 1);
    _scale = PriceScale(range, plotHeight);
    // The gutter only grows, so a longer label never shifts the plot back and forth.
    double label(double p) => measure(formatPrice(p, precision), Face.axis);
    _gutter = math.max(_gutter, math.max(label(range.max), label(range.min)).ceilToDouble() + 16);
  }

  void _drawBreaks(List<Op> scene, double start, double end) {
    final h = plotHeight;
    final folds = [for (final c in clock.within(start, end)) ...[xOf(c.start), 0.0, xOf(c.start), h]];
    if (folds.isNotEmpty) scene.add(LineOp(Tone.border, 1, 2, folds));
    final unknown = <double>[], offline = <double>[];
    for (final g in findGaps(_bars(), series!.stepMs, clock, _offline, start, end)) {
      final x = xOf(g.start);
      final w = xOf(g.end) - x;
      if (w >= 1) (g.offline ? offline : unknown).addAll([x, 0, w, h]);
    }
    if (unknown.isNotEmpty) scene.add(HatchOp(Tone.gap, unknown));
    if (offline.isNotEmpty) scene.add(HatchOp(Tone.offline, offline));
  }

  void _drawSelection(List<Op> scene) {
    if (_pin == null) return;
    final size = _inspecting != null ? series!.stepMs : intervalMs;
    final start = clock.bucket(_pin!, size);
    final x = xOf(start);
    scene.add(RectOp(Tone.veil, [x, 0, math.max(1, xOf(clock.end(start, size)) - x), plotHeight]));
  }

  int _drawCandles(List<Op> scene, Candles candles, double start, double end) {
    final size = candles.intervalMs;
    final gap = size / _view.msPerPx;
    final from = lowerBound(candles.t, clock.bucket(start, size));
    if (gap < 1.6) return _drawDense(scene, candles, from, end, gap);
    final step = series!.stepMs;
    final bars = _bars();
    final late = _seenAt == null && _inspecting == null ? _lateStarts() : const <int>{};
    final batches = <(Tone, CandleStyle, double), CandlesOp>{};
    final marks = <double>[];
    for (var i = from; i < candles.length && candles.t[i] < end; i++) {
      final c = candles.list[i];
      var style = CandleStyle.solid;
      if (size > step && candles.missing(i, step, clock, _horizon) > 0) {
        style = CandleStyle.partial;
      } else if (_steadiness && _inspecting == null) {
        final s = steadiness(bars, step, size, c.t);
        if (s != null && s.agree < s.read) style = CandleStyle.hollow;
      }
      final tone = toneOf(c.c - c.o);
      final span = (clock.end(c.t, size) - c.t) / _view.msPerPx;
      final w = math.max(1.0, math.min(span * 0.74, span - 1));
      final x = xOf(c.t) + span / 2;
      batches
          .putIfAbsent((tone, style, w), () => CandlesOp(tone, style, w, [])) //
          .data
          .addAll([x, _scale.y(c.h), _scale.y(math.max(c.o, c.c)), _scale.y(math.min(c.o, c.c)), _scale.y(c.l)]);
      if (late.contains(c.t)) marks.addAll([x - 2, plotHeight - 7, 4, 4]);
    }
    scene.addAll(batches.values);
    if (marks.isNotEmpty) scene.add(RectOp(Tone.revised, marks));
    return 1;
  }

  /// Several candles share a pixel column. Merge them exactly, keeping every high and low.
  int _drawDense(List<Op> scene, Candles candles, int from, double end, double gap) {
    final batches = {Tone.up: <double>[], Tone.down: <double>[], Tone.flat: <double>[]};
    int? column;
    Bar? merged;
    void flush() {
      final m = merged;
      if (m == null) return;
      batches[toneOf(m.c - m.o)]!.addAll([column! + 0.5, _scale.y(m.h), _scale.y(math.max(m.o, m.c)), _scale.y(math.min(m.o, m.c)), _scale.y(m.l)]);
    }

    for (var i = from; i < candles.length && candles.t[i] < end; i++) {
      final c = candles.list[i];
      final x = xOf(clock.center(c.t, candles.intervalMs)).floor();
      if (x != column) {
        flush();
        column = x;
        merged = null;
      }
      merged = _extend(merged, Bar(c.t, c.o, c.h, c.l, c.c));
    }
    flush();
    batches.forEach((tone, data) {
      if (data.isNotEmpty) scene.add(CandlesOp(tone, CandleStyle.solid, 1, data));
    });
    return math.max(1, roundHalfUp(1 / gap));
  }

  /// Outline candles whose values changed later, and cover the time that had not happened yet.
  void _drawAsSeen(List<Op> scene, double start) {
    final at = _seenAt!;
    final size = _inspecting != null ? series!.stepMs : intervalMs;
    final edge = xOf(at);
    if (edge < plotWidth) {
      scene.add(RectOp(Tone.veil, [edge, 0, plotWidth - edge, plotHeight]));
      scene.add(LineOp(Tone.revised, 1, 3, [edge, 0, edge, plotHeight]));
    }
    final now = _liveCandles(size), seen = _candles(size);
    final boxes = <double>[];
    for (var i = lowerBound(now.t, clock.bucket(start, size)); i < now.length && now.t[i] < at; i++) {
      final a = now.list[i];
      final j = indexOfSlot(seen.t, a.t);
      final b = j < 0 ? null : seen.list[j];
      if (b != null && a.o == b.o && a.h == b.h && a.l == b.l && a.c == b.c) continue;
      final left = xOf(a.t), right = xOf(clock.end(a.t, size)), top = _scale.y(a.h) - 3, bottom = _scale.y(a.l) + 3;
      boxes.addAll([left, top, right, top, right, top, right, bottom, right, bottom, left, bottom, left, bottom, left, top]);
    }
    if (boxes.isNotEmpty) scene.add(LineOp(Tone.revised, 1, 0, boxes));
  }

  Tone _lastTone() {
    final c = _candles(intervalMs).list.lastOrNull;
    return c == null ? Tone.flat : toneOf(c.c - c.o);
  }

  void _drawLastPrice(List<Op> scene) {
    final last = _bars().bars.lastOrNull;
    if (last == null) return;
    final y = _scale.y(last.c);
    scene.add(LineOp(_lastTone(), 1, 2, [0, y, plotWidth, y]));
  }

  void _drawAxes(List<Op> scene, List<int> prices, List<TimeTick> times, int perColumn) {
    final w = plotWidth, h = plotHeight, base = height - _axisH;
    scene.add(LineOp(Tone.border, 1, 0, [w, 0, w, height, 0, base, width, base]));
    scene.add(TextOp(Tone.axis, Face.axis, 'left', [
      for (final p in prices)
        if (_scale.y(p) > 8 && _scale.y(p) < h - 8) Label(w + 8, _scale.y(p), formatPrice(p, precision)),
    ]));
    for (final major in [false, true]) {
      final items = [
        for (final t in times)
          if (t.major == major && xOf(t.t) > 18 && xOf(t.t) < w - 18) Label(xOf(t.t), base + 13, t.label),
      ];
      if (items.isNotEmpty) scene.add(TextOp(major ? Tone.text : Tone.axis, Face.axis, 'center', items));
    }
    final last = _bars().bars.lastOrNull;
    if (_inspecting == null && last != null) _tag(scene, _between(_scale.y(last.c), 10, h - 10), formatPrice(last.c, precision), _lastTone());
    if (perColumn > 1) scene.add(TextOp(Tone.muted, Face.axis, 'right', [Label(w - 10, h - 12, '$perColumn candles per column')]));
  }

  /// The minutes that differ from the exchange's own candle, and the candle body they produce.
  void _drawWindowBack(List<Op> scene) {
    final r = reading();
    final window = r.at(_inspecting!.k), standard = r.at(r.standard);
    void band(Tone tone, int a, int b) => scene.add(RectOp(tone, [xOf(a), 0, xOf(b) - xOf(a), plotHeight]));
    if (window.start < standard.start) {
      band(Tone.enter, window.start, standard.start);
      band(Tone.leave, window.end, standard.end);
    } else if (window.start > standard.start) {
      band(Tone.leave, standard.start, window.start);
      band(Tone.enter, standard.end, window.end);
    }
    final d = window.direction;
    if (d == null) return;
    final x = xOf(window.start);
    final top = _scale.y(math.max(window.o!, window.c!)), bottom = _scale.y(math.min(window.o!, window.c!));
    scene.add(RectOp(d > 0 ? Tone.upSoft : d < 0 ? Tone.downSoft : Tone.flatSoft, [x, top, xOf(window.end) - x, math.max(2, bottom - top)]));
  }

  double get _bracketTop => readout ? 60 : 14;

  void _drawWindowFront(List<Op> scene) {
    final window = reading().at(_inspecting!.k);
    final x1 = xOf(window.start), x2 = xOf(window.end), top = _bracketTop, h = plotHeight;
    final tone = window.direction == null ? Tone.unknown : toneOf(window.direction!);
    scene.add(LineOp(tone, 2, 0, [x1, top, x2, top, x1, top, x1, h, x2, top, x2, h]));
    if (window.direction != null) {
      final yo = _scale.y(window.o!), yc = _scale.y(window.c!);
      scene.add(LineOp(tone, 3, 0, [x1, yo, x1 + 12, yo, x2 - 12, yc, x2, yc]));
    }
    final label = '${formatClock(window.start, _offset)} – ${formatClock(window.end, _offset)}';
    final w = measure(label, Face.strong) + 18;
    final x = _between((x1 + x2) / 2 - w / 2, 2, math.max(2, plotWidth - w - 2));
    scene.add(RectOp(tone, [x, top - 11, w, 22]));
    scene.add(TextOp(Tone.labelText, Face.strong, 'center', [Label(x + w / 2, top, label)]));
  }

  /// One cell per possible starting minute. Drag along it to move the clock.
  void _drawStrip(List<Op> scene) {
    final r = reading();
    final w = plotWidth, y = plotHeight, cell = w / r.n;
    final gap = cell > 10 ? 2 : cell > 5 ? 1 : 0;
    final rects = {Tone.up: <double>[], Tone.down: <double>[], Tone.flat: <double>[]};
    final blanks = <double>[];
    for (final (i, win) in r.windows.indexed) {
      (win.direction == null ? blanks : rects[toneOf(win.direction!)]!).addAll([i * cell + gap / 2, y + 10, math.max(1, cell - gap), 20]);
    }
    scene.add(LineOp(Tone.border, 1, 0, [0, y, w, y]));
    rects.forEach((tone, data) {
      if (data.isNotEmpty) scene.add(RectOp(tone, data));
    });
    if (blanks.isNotEmpty) scene.add(HatchOp(Tone.unknown, blanks));
    final x1 = (r.n - 1 - _inspecting!.k) * cell + 1, x2 = x1 + cell - 2;
    scene.add(LineOp(Tone.bracket, 2, 0, [x1, y + 7, x2, y + 7, x2, y + 7, x2, y + 33, x2, y + 33, x1, y + 33, x1, y + 33, x1, y + 7]));
    // The small bar under the strip marks the candle the exchange would draw.
    scene.add(RectOp(Tone.text, [(r.n - 0.5 - r.standard) * cell - 4, y + 38, 8, 3]));
  }

  void _tag(List<Op> scene, double y, String text, Tone tone) {
    final x = plotWidth + 1;
    scene.add(RectOp(tone, [x, y - 10, _gutter - 1, 20]));
    scene.add(TextOp(Tone.labelText, Face.axis, 'left', [Label(x + 7, y, text)]));
  }

  /// Open, high, low, close in fixed columns, so changing digits never push their neighbours.
  List<Op> _buildReadout(Candles candles, int? bucket, double w, bool offline) {
    final i = bucket == null ? candles.length - 1 : indexOfSlot(candles.t, bucket);
    final rows = <List<(String, Tone, double)>>[];
    if (i < 0) {
      if (bucket == null || bucket < candles.t.first || bucket > candles.t.last) return [];
      rows.add([(clock.isClosed(bucket) ? 'Market closed' : offline ? 'No data. The feed was disconnected.' : 'No data received for this time', Tone.text, 0)]);
    } else {
      final c = candles.list[i];
      final tone = toneOf(c.c - c.o);
      double size(String s) => measure(s, Face.body);
      final column = size(formatPrice(roundHalfUp(_scale.range.max), precision).replaceAll(RegExp(r'\d'), '0')) + 12;
      final cells = [
        for (final (name, n) in [('O', c.o), ('H', c.h), ('L', c.l), ('C', c.c)]) [(name, Tone.muted, size(name) + 5), (formatPrice(n, precision), tone, column)],
      ];
      final full = cells.expand((x) => x).fold(0.0, (sum, part) => sum + part.$3);
      if (full <= w - 24) {
        rows.add(cells.expand((x) => x).toList());
      } else {
        rows.add([...cells[0], ...cells[1]]);
        rows.add([...cells[2], ...cells[3]]);
      }
      final percent = c.o == 0 ? 0 : roundHalfUp((c.c - c.o) / c.o.abs() * 10000);
      final change = '${formatSigned(c.c - c.o, precision)} (${formatSigned(percent, 2)}%)';
      final notes = [(change, tone, size(change) + 12)];
      void note(String s) => notes.add((s, Tone.muted, size(s) + 12));
      if (candles.intervalMs > series!.stepMs) {
        final missing = candles.missing(i, series!.stepMs, clock, _horizon);
        if (missing > 0) {
          note('${c.have} of ${c.have + missing} bars');
        } else if (clock.end(c.t, candles.intervalMs) > _horizon) {
          note('forming');
        }
      }
      if (c.v != null) note('Vol ${formatPrice(c.v!, 0)}');
      rows.add(notes);
    }
    final scene = <Op>[];
    for (final (line, row) in rows.indexed) {
      var x = 12.0;
      for (final (s, tone, w) in row) {
        scene.add(TextOp(tone, Face.body, 'left', [Label(x, 18.0 + line * 18, s)]));
        x += w;
      }
    }
    return scene;
  }

  void _askForHistory(double start) {
    final oldest = series!.firstSlot!;
    if (_askedBefore == oldest) return;
    if (clock.toAxis(start) >= clock.toAxis(oldest) + plotWidth * _view.msPerPx * 0.5) return;
    _askedBefore = oldest;
    onNeedHistory?.call(oldest);
  }
}
