/// Draws the six operations with Flutter's canvas, and measures text for the core.
library;

import 'package:flutter/widgets.dart';

import 'scene.dart';

class SecondLookTheme {
  const SecondLookTheme({required this.background, required this.colors, this.fontFamily});
  final Color background;
  final Map<Tone, Color> colors;
  final String? fontFamily;

  SecondLookTheme withFont(String? family) => SecondLookTheme(background: background, colors: colors, fontFamily: family);

  static const dark = SecondLookTheme(background: Color(0xff111315), colors: {
    Tone.grid: Color(0xff1c1f23), Tone.border: Color(0xff2b2f35), Tone.axis: Color(0xff8d929b), Tone.text: Color(0xffe9e6df), Tone.muted: Color(0xff8d929b), //
    Tone.up: Color(0xff35b89f), Tone.down: Color(0xfff0695f), Tone.flat: Color(0xffa7abb3), Tone.unknown: Color(0xff7d828b),
    Tone.upSoft: Color(0x3d35b89f), Tone.downSoft: Color(0x3df0695f), Tone.flatSoft: Color(0x3da7abb3),
    Tone.gap: Color(0x578d929b), Tone.offline: Color(0x6be8b04b), Tone.revised: Color(0xffe8b04b),
    Tone.enter: Color(0x2b74a0ff), Tone.leave: Color(0x218d929b), Tone.bracket: Color(0xffe9e6df),
    Tone.cross: Color(0xff6c727c), Tone.label: Color(0xff383d45), Tone.labelText: Color(0xffffffff), Tone.veil: Color(0x12e9e6df),
  });

  static const light = SecondLookTheme(background: Color(0xfffbfaf7), colors: {
    Tone.grid: Color(0xffefece5), Tone.border: Color(0xffdcd8ce), Tone.axis: Color(0xff6b6e73), Tone.text: Color(0xff1d1f22), Tone.muted: Color(0xff6b6e73), //
    Tone.up: Color(0xff12806d), Tone.down: Color(0xffc9403a), Tone.flat: Color(0xff6f747c), Tone.unknown: Color(0xff8a8e95),
    Tone.upSoft: Color(0x2e12806d), Tone.downSoft: Color(0x2ec9403a), Tone.flatSoft: Color(0x2e6f747c),
    Tone.gap: Color(0x576b6e73), Tone.offline: Color(0x6bb0700c), Tone.revised: Color(0xffb0700c),
    Tone.enter: Color(0x1f3060d6), Tone.leave: Color(0x1f6b6e73), Tone.bracket: Color(0xff1d1f22),
    Tone.cross: Color(0xff9a9da2), Tone.label: Color(0xff3a3d42), Tone.labelText: Color(0xffffffff), Tone.veil: Color(0x0d1d1f22),
  });

  TextStyle style(Face face, [Color? color]) => TextStyle(
        color: color, fontFamily: fontFamily, fontSize: face == Face.axis ? 11 : 12, //
        fontWeight: face == Face.strong ? FontWeight.w600 : FontWeight.w400, fontFeatures: const [FontFeature.tabularFigures()],
      );
}

/// Laid-out text, kept between frames. Most labels on a chart repeat from one frame to the next.
class TextCache {
  TextCache(this.theme);
  final SecondLookTheme theme;
  final Map<(String, Face, Tone?), TextPainter> _laidOut = {};

  TextPainter get(String text, Face face, [Tone? tone]) {
    final found = _laidOut[(text, face, tone)];
    if (found != null) return found;
    if (_laidOut.length > 600) clear();
    return _laidOut[(text, face, tone)] = TextPainter(
      textDirection: TextDirection.ltr,
      text: TextSpan(text: text, style: theme.style(face, tone == null ? null : theme.colors[tone])),
    )..layout();
  }

  double measure(String text, Face face) => get(text, face).width;

  void clear() {
    for (final p in _laidOut.values) {
      p.dispose();
    }
    _laidOut.clear();
  }
}

class ScenePainter {
  const ScenePainter(this.texts, {this.ratio = 1});
  final TextCache texts;

  /// Device pixels per logical pixel, so straight lines land on whole pixels.
  final double ratio;
  SecondLookTheme get theme => texts.theme;

  double _snap(double n) => (n * ratio).roundToDouble() / ratio;

  void paint(Canvas canvas, Size size, List<Op> scene, {bool background = true}) {
    if (background) canvas.drawRect(Offset.zero & size, Paint()..color = theme.background);
    var clipped = false;
    for (final op in scene) {
      switch (op) {
        case ClipOp(:final rect):
          if (clipped) canvas.restore();
          clipped = rect != null;
          if (rect != null) {
            canvas.save();
            canvas.clipRect(Rect.fromLTWH(rect[0], rect[1], rect[2], rect[3]));
          }
        case RectOp(:final tone, :final data):
          final fill = _fill(tone);
          for (var i = 0; i < data.length; i += 4) {
            canvas.drawRect(Rect.fromLTRB(_snap(data[i]), _snap(data[i + 1]), _snap(data[i] + data[i + 2]), _snap(data[i + 1] + data[i + 3])), fill);
          }
        case HatchOp(:final tone, :final data):
          for (var i = 0; i < data.length; i += 4) {
            _hatch(canvas, Rect.fromLTWH(data[i], data[i + 1], data[i + 2], data[i + 3]), theme.colors[tone]!);
          }
        case LineOp():
          _lines(canvas, op);
        case CandlesOp():
          _candles(canvas, op);
        case TextOp(:final tone, :final face, :final align, :final items):
          for (final item in items) {
            final text = texts.get(item.s, face, tone);
            final dx = align == 'center' ? text.width / 2 : align == 'right' ? text.width : 0.0;
            text.paint(canvas, Offset(item.x - dx, item.y - text.height / 2));
          }
      }
    }
    if (clipped) canvas.restore();
  }

  Paint _fill(Tone tone) => Paint()
    ..color = theme.colors[tone]!
    ..isAntiAlias = false;

  void _lines(Canvas canvas, LineOp op) {
    final LineOp(:data, :width, :dash) = op;
    final paint = Paint()
      ..color = theme.colors[op.tone]!
      ..strokeWidth = width;
    final half = (width * ratio).round().isOdd ? 0.5 / ratio : 0.0;
    double place(double n) => _snap(n - half) + half;
    for (var i = 0; i < data.length; i += 4) {
      final a = Offset(place(data[i]), place(data[i + 1]));
      final b = Offset(place(data[i + 2]), place(data[i + 3]));
      final length = (b - a).distance;
      if (dash <= 0 || length == 0) {
        canvas.drawLine(a, b, paint);
        continue;
      }
      for (var d = 0.0; d < length; d += dash * 2) {
        canvas.drawLine(Offset.lerp(a, b, d / length)!, Offset.lerp(a, b, ((d + dash) / length).clamp(0.0, 1.0))!, paint);
      }
    }
  }

  void _candles(Canvas canvas, CandlesOp op) {
    final data = op.data;
    final fill = _fill(op.tone);
    final wick = ratio.floorToDouble().clamp(1.0, 8.0) / ratio;
    final body = op.width < wick ? wick : op.width;
    final solid = op.style == CandleStyle.solid || body < wick * 4;
    final outline = Paint()
      ..color = fill.color
      ..style = PaintingStyle.stroke
      ..strokeWidth = wick;
    for (var i = 0; i < data.length; i += 5) {
      final x = _snap(data[i] - wick / 2);
      final top = _snap(data[i + 2]);
      final raw = _snap(data[i + 3]);
      final bottom = raw < top + wick ? top + wick : raw;
      canvas.drawRect(Rect.fromLTRB(x, _snap(data[i + 1]), x + wick, top), fill);
      canvas.drawRect(Rect.fromLTRB(x, bottom, x + wick, _snap(data[i + 4])), fill);
      final box = Rect.fromLTRB(_snap(x + wick / 2 - body / 2), top, _snap(x + wick / 2 + body / 2), bottom);
      if (solid || box.height <= wick * 2) {
        canvas.drawRect(box, fill);
        continue;
      }
      if (op.style == CandleStyle.partial) _hatch(canvas, box, fill.color);
      canvas.drawRect(box.deflate(wick / 2), outline);
    }
  }

  void _hatch(Canvas canvas, Rect area, Color color) {
    final paint = Paint()
      ..color = color
      ..strokeWidth = 1;
    canvas.save();
    canvas.clipRect(area);
    // Lines share one origin, so neighbouring areas join without a seam.
    for (var c = ((area.left + area.top) / 6).floor() * 6.0; c < area.right + area.bottom; c += 6) {
      canvas.drawLine(Offset(c - area.top, area.top), Offset(c - area.bottom, area.bottom), paint);
    }
    canvas.restore();
  }
}
