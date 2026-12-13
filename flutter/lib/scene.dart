/// Drawing instructions, the same six as `src/core/scene.ts`. No Flutter import.
library;

// The names match the TypeScript tones, so a scene can be exchanged as JSON.
enum Tone { grid, border, axis, text, muted, up, down, flat, unknown, upSoft, downSoft, flatSoft, gap, offline, revised, enter, leave, bracket, cross, label, labelText, veil }

enum Face { axis, body, strong }

enum CandleStyle { solid, hollow, partial }

typedef Measure = double Function(String text, Face face);

sealed class Op {
  const Op();
  Map<String, Object?> toJson();

  static Op fromJson(Map<String, dynamic> j) {
    List<double> data() => [for (final n in j['data'] as List) (n as num).toDouble()];
    Tone tone() => Tone.values.byName(j['tone'] as String);
    return switch (j['op']) {
      'candles' => CandlesOp(tone(), CandleStyle.values.byName(j['style'] as String), (j['width'] as num).toDouble(), data()),
      'rect' => RectOp(tone(), data()),
      'hatch' => HatchOp(tone(), data()),
      'line' => LineOp(tone(), (j['width'] as num).toDouble(), (j['dash'] as num).toDouble(), data()),
      'text' => TextOp(tone(), Face.values.byName(j['face'] as String), j['align'] as String, [
          for (final i in (j['items'] as List).cast<Map<String, dynamic>>()) Label((i['x'] as num).toDouble(), (i['y'] as num).toDouble(), i['s'] as String),
        ]),
      'clip' => ClipOp(j['rect'] == null ? null : [for (final n in j['rect'] as List) (n as num).toDouble()]),
      final other => throw FormatException('unknown operation $other'),
    };
  }
}

/// Centre x, high, body top, body bottom, low per candle.
class CandlesOp extends Op {
  const CandlesOp(this.tone, this.style, this.width, this.data);
  final Tone tone;
  final CandleStyle style;
  final double width;
  final List<double> data;
  @override
  Map<String, Object?> toJson() => {'op': 'candles', 'tone': tone.name, 'style': style.name, 'width': width, 'data': data};
}

/// x, y, width, height per rectangle.
class RectOp extends Op {
  const RectOp(this.tone, this.data);
  final Tone tone;
  final List<double> data;
  @override
  Map<String, Object?> toJson() => {'op': 'rect', 'tone': tone.name, 'data': data};
}

class HatchOp extends Op {
  const HatchOp(this.tone, this.data);
  final Tone tone;
  final List<double> data;
  @override
  Map<String, Object?> toJson() => {'op': 'hatch', 'tone': tone.name, 'data': data};
}

/// x1, y1, x2, y2 per segment.
class LineOp extends Op {
  const LineOp(this.tone, this.width, this.dash, this.data);
  final Tone tone;
  final double width, dash;
  final List<double> data;
  @override
  Map<String, Object?> toJson() => {'op': 'line', 'tone': tone.name, 'width': width, 'dash': dash, 'data': data};
}

class Label {
  const Label(this.x, this.y, this.s);
  final double x, y;
  final String s;
}

class TextOp extends Op {
  const TextOp(this.tone, this.face, this.align, this.items);
  final Tone tone;
  final Face face;
  final String align;
  final List<Label> items;
  @override
  Map<String, Object?> toJson() => {
        'op': 'text', 'tone': tone.name, 'face': face.name, 'align': align, //
        'items': [for (final i in items) {'x': i.x, 'y': i.y, 's': i.s}],
      };
}

class ClipOp extends Op {
  const ClipOp(this.rect);
  final List<double>? rect;
  @override
  Map<String, Object?> toJson() => {'op': 'clip', 'rect': rect};
}
