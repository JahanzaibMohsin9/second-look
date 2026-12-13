import 'package:flutter/widgets.dart';

/// Draws the six operations of `src/core/scene.ts` with Flutter's canvas.
/// This is the only part of a port that touches the platform.

class SecondLookTheme {
  const SecondLookTheme(this.background, this.colors, {this.fontFamily});
  final Color background;
  final Map<String, Color> colors;
  final String? fontFamily;

  static const dark = SecondLookTheme(Color(0xff111315), {
    'grid': Color(0xff1c1f23), 'border': Color(0xff2b2f35), 'axis': Color(0xff8d929b), 'text': Color(0xffe9e6df), 'muted': Color(0xff8d929b),
    'up': Color(0xff35b89f), 'down': Color(0xfff0695f), 'flat': Color(0xffa7abb3), 'unknown': Color(0xff7d828b),
    'upSoft': Color(0x3d35b89f), 'downSoft': Color(0x3df0695f), 'flatSoft': Color(0x3da7abb3),
    'gap': Color(0x578d929b), 'offline': Color(0x6be8b04b), 'revised': Color(0xffe8b04b),
    'enter': Color(0x2b74a0ff), 'leave': Color(0x218d929b), 'bracket': Color(0xffe9e6df),
    'cross': Color(0xff6c727c), 'label': Color(0xff383d45), 'labelText': Color(0xffffffff), 'veil': Color(0x12e9e6df),
  });
}

class ScenePainter extends CustomPainter {
  ScenePainter(this.scene, {this.theme = SecondLookTheme.dark, this.ratio = 1});

  /// The operations exactly as the core produced them.
  final List<dynamic> scene;
  final SecondLookTheme theme;

  /// Device pixels per logical pixel, so straight lines land on whole pixels.
  final double ratio;

  double _snap(double n) => (n * ratio).roundToDouble() / ratio;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.drawRect(Offset.zero & size, Paint()..color = theme.background);
    var clipped = false;
    for (final Map<String, dynamic> op in scene.cast<Map<String, dynamic>>()) {
      final color = theme.colors[op['tone']] ?? theme.background;
      final fill = Paint()
        ..color = color
        ..isAntiAlias = false;
      final data = [for (final n in (op['data'] as List?) ?? const []) (n as num).toDouble()];
      switch (op['op']) {
        case 'clip':
          if (clipped) canvas.restore();
          final rect = op['rect'] as List?;
          clipped = rect != null;
          if (rect != null) {
            final r = [for (final n in rect) (n as num).toDouble()];
            canvas.save();
            canvas.clipRect(Rect.fromLTWH(r[0], r[1], r[2], r[3]));
          }
        case 'rect':
          for (var i = 0; i < data.length; i += 4) {
            canvas.drawRect(Rect.fromLTRB(_snap(data[i]), _snap(data[i + 1]), _snap(data[i] + data[i + 2]), _snap(data[i + 1] + data[i + 3])), fill);
          }
        case 'hatch':
          for (var i = 0; i < data.length; i += 4) {
            _hatch(canvas, Rect.fromLTWH(data[i], data[i + 1], data[i + 2], data[i + 3]), color);
          }
        case 'line':
          _lines(canvas, data, color, (op['width'] as num).toDouble(), (op['dash'] as num).toDouble());
        case 'candles':
          _candles(canvas, data, (op['width'] as num).toDouble(), op['style'] as String, fill);
        case 'text':
          for (final item in (op['items'] as List).cast<Map<String, dynamic>>()) {
            _text(canvas, item['s'] as String, (item['x'] as num).toDouble(), (item['y'] as num).toDouble(), op['align'] as String, op['face'] as String, color);
          }
      }
    }
    if (clipped) canvas.restore();
  }

  void _lines(Canvas canvas, List<double> data, Color color, double width, double dash) {
    final paint = Paint()
      ..color = color
      ..strokeWidth = width;
    final half = (width * ratio).round().isOdd ? 0.5 / ratio : 0.0;
    for (var i = 0; i < data.length; i += 4) {
      final a = Offset(_snap(data[i] - half) + half, _snap(data[i + 1] - half) + half);
      final b = Offset(_snap(data[i + 2] - half) + half, _snap(data[i + 3] - half) + half);
      final length = (b - a).distance;
      if (dash <= 0 || length == 0) {
        canvas.drawLine(a, b, paint);
        continue;
      }
      for (var d = 0.0; d < length; d += dash * 2) {
        canvas.drawLine(Offset.lerp(a, b, d / length)!, Offset.lerp(a, b, ((d + dash) / length).clamp(0, 1).toDouble())!, paint);
      }
    }
  }

  void _candles(Canvas canvas, List<double> data, double width, String style, Paint fill) {
    final wick = (ratio.floorToDouble()).clamp(1, 8) / ratio;
    final body = width < wick ? wick : width;
    final solid = style == 'solid' || body < wick * 4;
    for (var i = 0; i < data.length; i += 5) {
      final x = _snap(data[i] - wick / 2);
      final top = _snap(data[i + 2]);
      final raw = _snap(data[i + 3]);
      final bottom = raw < top + wick ? top + wick : raw;
      canvas.drawRect(Rect.fromLTRB(x, _snap(data[i + 1]), x + wick, top), fill);
      canvas.drawRect(Rect.fromLTRB(x, bottom, x + wick, _snap(data[i + 4])), fill);
      final box = Rect.fromLTRB(_snap(x + wick / 2 - body / 2), top, _snap(x + wick / 2 + body / 2), bottom);
      if (solid) {
        canvas.drawRect(box, fill);
        continue;
      }
      if (style == 'partial') _hatch(canvas, box, fill.color);
      canvas.drawRect(
          box.deflate(wick / 2),
          Paint()
            ..color = fill.color
            ..style = PaintingStyle.stroke
            ..strokeWidth = wick);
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

  void _text(Canvas canvas, String s, double x, double y, String align, String face, Color color) {
    final painter = TextPainter(
      textDirection: TextDirection.ltr,
      text: TextSpan(
        text: s,
        style: TextStyle(color: color, fontFamily: theme.fontFamily, fontSize: face == 'axis' ? 11 : 12, fontWeight: face == 'strong' ? FontWeight.w600 : FontWeight.w400),
      ),
    )..layout();
    final dx = align == 'center' ? painter.width / 2 : align == 'right' ? painter.width : 0;
    painter.paint(canvas, Offset(x - dx, y - painter.height / 2));
    painter.dispose();
  }

  @override
  bool shouldRepaint(ScenePainter old) => !identical(old.scene, scene) || old.theme != theme || old.ratio != ratio;
}
