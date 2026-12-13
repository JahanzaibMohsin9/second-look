/// Second Look for Flutter: a candlestick chart drawn on the canvas, without a WebView.
///
/// ```dart
/// final chart = SecondLookController(interval: const Duration(minutes: 15));
/// chart.setSeries(precision: 2);
/// chart.setHistory(bars);
/// chart.push(time: time, price: price, seq: seq);
/// ...
/// SecondLookChart(controller: chart)
/// ...
/// chart.dispose();
/// ```
library;

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/gestures.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import 'core.dart';
import 'model.dart';
import 'painter.dart';
import 'scene.dart';

export 'core.dart' show Closure, FlipContext, ClockReading, ClockWindow, WindowStatus, OffsetAt;
export 'model.dart' show CandleInfo, CompareStatus, Comparison, AwayReport, BarChange;
export 'painter.dart' show SecondLookTheme;
export 'scene.dart' show Tone;

/// A bar in ordinary decimals. [time] is the start, in UTC milliseconds.
class PriceBar {
  const PriceBar(this.time, this.open, this.high, this.low, this.close, {this.volume, this.isFinal = true, this.revision});
  final int time;
  final double open, high, low, close;
  final num? volume;
  final bool isFinal;
  final int? revision;
}

/// Holds the data and the state of one chart. Create it once and dispose it with its owner.
///
/// Values inside [selected], [clock] and [compare] are whole price units. Use [decimal]
/// to turn them into prices.
class SecondLookController extends ChangeNotifier {
  SecondLookController({Duration interval = const Duration(minutes: 15), OffsetAt? offset, int Function()? now, bool readout = true})
      : _now = now ?? (() => DateTime.now().millisecondsSinceEpoch) {
    _model = ChartModel(intervalMs: interval.inMilliseconds, measure: (s, f) => _texts.measure(s, f), offset: offset, readout: readout)
      ..onSelect = ((info) => _later(() => selected = info))
      ..onClock = ((reading, current) => _later(() => clock = (reading: reading, current: current)))
      ..onClockClosed = (() => _later(() => clock = null))
      ..onFollow = ((on) => _later(() => following = on))
      ..onNeedHistory = ((before) => scheduleMicrotask(() => _disposed ? null : onNeedHistory?.call(before)))
      ..onInvalidate = _invalidate;
  }

  late final ChartModel _model;
  final int Function() _now;
  TextCache _texts = TextCache(SecondLookTheme.dark);
  Series? _series;
  int _scale = 100;
  int _arrivals = 0;
  bool _disposed = false;

  /// The selected candle, or null.
  CandleInfo? selected;

  /// Shift the Clock while it is open, or null.
  ({ClockReading reading, ClockWindow current})? clock;

  /// Whether the newest candle is kept in view.
  bool following = true;

  /// Older bars are wanted. Answer with [patchHistory].
  void Function(int before)? onNeedHistory;

  /// The reader is back after the app was in the background or the feed was down.
  void Function(AwayReport report, {required bool offline})? onAway;

  // ---------------------------------------------------------------- data

  /// Start a new series. Returns a token for [isCurrent], so late responses can be ignored.
  Object setSeries({int precision = 2, Duration base = const Duration(minutes: 1)}) {
    _scale = math.pow(10, precision).toInt();
    _awayFrom = _lastPainted = null;
    _arrivals = 0;
    _series = Series(base.inMilliseconds, journalLimit: 20000);
    _model.setSeries(_series, precision);
    return _series!;
  }

  bool isCurrent(Object token) => !_disposed && identical(token, _series);

  void setHistory(Iterable<PriceBar> bars) {
    _series!.reset(bars.map(_toBar));
    _model.dataReplaced();
  }

  /// Merge corrections, late bars or older history in one step. Returns how many changed.
  int patchHistory(Iterable<PriceBar> bars) {
    final changed = _series!.merge(bars.map(_toBar));
    if (changed > 0) _model.dataChanged();
    return changed;
  }

  /// Apply one live price. With [seq], shuffled and repeated messages are harmless.
  bool push({required int time, required double price, int? seq, int epoch = 0}) {
    _checkTime(time);
    final changed = _series!.quote(Quote(time, roundHalfUp(price * _scale), epoch, seq ?? ++_arrivals));
    if (changed) _model.dataChanged();
    return changed;
  }

  void setClosures(Iterable<Closure> closures, {bool sessionAligned = false}) => _model.setClosures(closures, sessionAligned: sessionAligned);

  /// Report a known connection loss, after any repair has been merged.
  void reportOffline(int start, int end) {
    if (end <= start) return;
    _model.addOffline(start, end);
    _awayFrom = math.min(start, _awayFrom ?? start);
    _awayOffline = true;
  }

  Bar _toBar(PriceBar b) {
    _checkTime(b.time);
    int units(double n) => roundHalfUp(n * _scale);
    return Bar(b.time, units(b.open), units(b.high), units(b.low), units(b.close), v: b.volume, isFinal: b.isFinal, revision: b.revision);
  }

  void _checkTime(int time) {
    if (time > 0 && time < 100000000000) throw RangeError('second_look: time $time looks like seconds. Multiply by 1000.');
  }

  double decimal(int units) => units / _scale;

  // ---------------------------------------------------------------- view

  Duration get interval => Duration(milliseconds: _model.intervalMs);
  set interval(Duration value) {
    _model.setInterval(value.inMilliseconds);
    notifyListeners();
  }

  bool get steadiness => _model.showSteadiness;
  set steadiness(bool on) {
    _model.showSteadiness = on;
    notifyListeners();
  }

  ({int judged, int fragile}) visibleSteadiness() => _model.visibleSteadiness();
  bool select(int? time) => _model.select(time);
  void scrollToLatest() => _model.scrollToLatest();
  void showRange(int start, int end) => _model.showRange(start, end);

  /// Open the selected candle. Returns null, or the reason it cannot open.
  String? openClock() {
    final blocked = _model.clockBlocker();
    if (blocked == null) _model.openClock();
    return blocked;
  }

  FlipContext? flipContext() => _model.flipContext();
  void shiftClock(int k) => _model.shiftTo(k);
  void closeClock() => _model.closeClock();

  bool get isAsSeen => _model.isAsSeen;
  bool setAsSeen(bool on) {
    final result = _model.setAsSeen(on);
    notifyListeners();
    return result;
  }

  Comparison? compare() => _model.compare();

  // ---------------------------------------------------------------- drawing

  final _Layer _main = _Layer(), _overlay = _Layer();
  bool _attached = false;
  int? _frameId;
  bool _needsMain = true;
  int? _lastPainted, _awayFrom;
  bool _awayOffline = false, _hidden = false;

  /// Frames currently requested. Zero after [dispose], for tests.
  @visibleForTesting
  int get pendingFrames => _frameId == null ? 0 : 1;

  void _later(void Function() change) {
    // Events can fire while Flutter builds or paints. A microtask is always a safe moment.
    scheduleMicrotask(() {
      if (_disposed) return;
      change();
      notifyListeners();
    });
  }

  void _invalidate(bool overlayOnly) {
    if (!overlayOnly) _needsMain = true;
    if (_disposed || !_attached || _frameId != null) return;
    _frameId = SchedulerBinding.instance.scheduleFrameCallback((stamp) {
      _frameId = null;
      if (!_disposed && _attached) _build(stamp.inMicroseconds / 1000);
    });
  }

  double _lastTick = 0;

  void _build(double tick) {
    _lastTick = tick;
    if (_needsMain) {
      _needsMain = false;
      final now = _now();
      final scene = _model.frame(now, tick);
      _main.show(scene);
      if (scene.isNotEmpty && !_hidden) {
        _model.painted(now);
        _reportAway(now);
        _lastPainted = now;
      }
    }
    _overlay.show(_model.overlay());
    if (_model.isEasing) _invalidate(false);
  }

  void _resize(Size size) {
    if (size.width == _model.width && size.height == _model.height) return;
    _model.resize(size.width, size.height);
    // Laid out in the same frame, so a resize never shows a stretched or empty picture.
    _needsMain = true;
    _build(_lastTick);
  }

  void _restyle(SecondLookTheme theme) {
    if (identical(theme, _texts.theme)) return;
    _texts.clear();
    _texts = TextCache(theme);
    _invalidate(false);
  }

  void _background(bool hidden) {
    if (hidden == _hidden) return;
    _hidden = hidden;
    if (hidden) {
      _awayFrom ??= _lastPainted;
    } else {
      _invalidate(false);
    }
  }

  void _reportAway(int now) {
    final from = _awayFrom;
    if (from == null) return;
    final offline = _awayOffline;
    _awayFrom = null;
    _awayOffline = false;
    final report = now - from >= 5000 ? _model.away(from, now) : null;
    if (report != null) scheduleMicrotask(() => _disposed ? null : onAway?.call(report, offline: offline));
  }

  void _detach() {
    _attached = false;
    if (_frameId != null) SchedulerBinding.instance.cancelFrameCallbackWithId(_frameId!);
    _frameId = null;
  }

  @override
  void dispose() {
    if (_disposed) return;
    _detach();
    _model.setSeries(null, 2);
    _disposed = true;
    _texts.clear();
    _main.dispose();
    _overlay.dispose();
    super.dispose();
  }
}

class _Layer extends ChangeNotifier {
  List<Op> scene = const [];
  void show(List<Op> next) {
    if (next.isEmpty && scene.isEmpty) return;
    scene = next;
    notifyListeners();
  }
}

class _LayerPainter extends CustomPainter {
  _LayerPainter(this.layer, this.painter, {required this.background}) : super(repaint: layer);
  final _Layer layer;
  final ScenePainter painter;
  final bool background;

  @override
  void paint(Canvas canvas, Size size) => painter.paint(canvas, size, layer.scene, background: background);

  @override
  bool shouldRepaint(_LayerPainter old) => old.layer != layer || old.painter.texts != painter.texts || old.painter.ratio != painter.ratio;
}

class SecondLookChart extends StatefulWidget {
  const SecondLookChart({super.key, required this.controller, this.theme = SecondLookTheme.dark, this.label = 'Price chart'});
  final SecondLookController controller;
  final SecondLookTheme theme;

  /// Read out by screen readers.
  final String label;

  @override
  State<SecondLookChart> createState() => _SecondLookChartState();
}

class _SecondLookChartState extends State<SecondLookChart> {
  late final AppLifecycleListener _lifecycle;
  final FocusNode _focus = FocusNode(debugLabel: 'SecondLookChart');
  Timer? _press;
  SecondLookController get _c => widget.controller;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(onHide: () => _c._background(true), onShow: () => _c._background(false));
    _c._attached = true;
    _c._invalidate(false);
    _c._restyle(widget.theme);
  }

  @override
  void didUpdateWidget(SecondLookChart old) {
    super.didUpdateWidget(old);
    if (old.controller != widget.controller) {
      old.controller._detach();
      _c._attached = true;
      _c._invalidate(false);
    }
    _c._restyle(widget.theme);
  }

  @override
  void dispose() {
    _press?.cancel();
    _lifecycle.dispose();
    _focus.dispose();
    _c._detach();
    super.dispose();
  }

  bool _isTouch(PointerDeviceKind kind) => kind == PointerDeviceKind.touch || kind == PointerDeviceKind.stylus;

  void _down(PointerDownEvent e) {
    if (e.kind == PointerDeviceKind.mouse && e.buttons != kPrimaryButton) return;
    _focus.requestFocus();
    _c._model.pointerDown(e.pointer, e.localPosition.dx, e.localPosition.dy, _isTouch(e.kind));
    _press?.cancel();
    if (_isTouch(e.kind)) {
      _press = Timer(const Duration(milliseconds: 350), () {
        if (_c._model.longPress(e.pointer)) HapticFeedback.selectionClick();
      });
    }
  }

  KeyEventResult _key(FocusNode node, KeyEvent e) {
    if (e is KeyUpEvent) return KeyEventResult.ignored;
    final name = switch (e.logicalKey) {
      LogicalKeyboardKey.arrowLeft => 'ArrowLeft',
      LogicalKeyboardKey.arrowRight => 'ArrowRight',
      LogicalKeyboardKey.enter => 'Enter',
      LogicalKeyboardKey.escape => 'Escape',
      LogicalKeyboardKey.end => 'End',
      _ => e.character,
    };
    return name != null && _c._model.key(name, HardwareKeyboard.instance.isShiftPressed) ? KeyEventResult.handled : KeyEventResult.ignored;
  }

  @override
  Widget build(BuildContext context) {
    final painter = ScenePainter(_c._texts, ratio: MediaQuery.devicePixelRatioOf(context));
    final model = _c._model;
    return LayoutBuilder(builder: (context, box) {
      _c._resize(box.biggest);
      return Semantics(
        label: widget.label,
        child: Focus(
          focusNode: _focus,
          onKeyEvent: _key,
          child: MouseRegion(
            cursor: SystemMouseCursors.precise,
            onExit: (_) => model.pointerLeave(),
            child: Listener(
              behavior: HitTestBehavior.opaque,
              onPointerDown: _down,
              onPointerHover: (e) => model.pointerMove(-1, e.localPosition.dx, e.localPosition.dy),
              onPointerMove: (e) => model.pointerMove(e.pointer, e.localPosition.dx, e.localPosition.dy),
              onPointerUp: (e) {
                _press?.cancel();
                model.pointerUp(e.pointer, e.localPosition.dx, e.localPosition.dy, e.timeStamp.inMicroseconds / 1000);
              },
              onPointerCancel: (e) {
                _press?.cancel();
                model.pointerCancel(e.pointer);
              },
              onPointerSignal: (e) {
                if (e is PointerScrollEvent) {
                  GestureBinding.instance.pointerSignalResolver.register(e, (_) => model.wheel(e.localPosition.dx, e.scrollDelta.dx, e.scrollDelta.dy));
                }
              },
              // Trackpads on desktop report panning as its own gesture.
              onPointerPanZoomUpdate: (e) => model.wheel(e.localPosition.dx, -e.panDelta.dx, -e.panDelta.dy),
              // Wins horizontal drags inside a scrolling page. Vertical ones stay with the page.
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onHorizontalDragUpdate: (_) {},
                child: Stack(fit: StackFit.expand, children: [
                  RepaintBoundary(child: CustomPaint(painter: _LayerPainter(_c._main, painter, background: true))),
                  RepaintBoundary(child: CustomPaint(painter: _LayerPainter(_c._overlay, painter, background: false))),
                ]),
              ),
            ),
          ),
        ),
      );
    });
  }
}
