import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:second_look/core.dart';
import 'package:second_look/model.dart';
import 'package:second_look/scene.dart';

/// Replays a session recorded from the TypeScript chart: drags, pinches, live prices, lost
/// minutes, corrections and mode changes. Every picture has to come out the same.

/// The first difference between two JSON values, or null. Numbers may differ by rounding.
String? difference(Object? expected, Object? actual, String path) {
  if (expected is num && actual is num) return (expected - actual).abs() <= 0.011 ? null : '$path: expected $expected, got $actual';
  if (expected is List && actual is List) {
    if (expected.length != actual.length) return '$path: expected ${expected.length} items, got ${actual.length}\n$expected\n$actual';
    for (var i = 0; i < expected.length; i++) {
      final d = difference(expected[i], actual[i], '$path[$i]');
      if (d != null) return d;
    }
    return null;
  }
  if (expected is Map && actual is Map) {
    for (final key in {...expected.keys, ...actual.keys}) {
      final d = difference(expected[key], actual[key], '$path.$key');
      if (d != null) return d;
    }
    return null;
  }
  return expected == actual ? null : '$path: expected $expected, got $actual';
}

void main() {
  test('a recorded session draws the same pictures as the TypeScript chart', () {
    final session = jsonDecode(File('../fixtures/session.json').readAsStringSync()) as Map<String, dynamic>;
    final frames = (session['frames'] as List).cast<Map<String, dynamic>>();
    final series = Series(60000, journalLimit: 400);
    final chart = ChartModel(intervalMs: 15 * 60000, measure: (s, face) => s.length * (face == Face.axis ? 6.0 : 7.0));
    chart.setSeries(series, 2);
    List<Bar> bars(List<dynamic> rows) => [for (final r in rows) Bar(r[0], r[1], r[2], r[3], r[4], revision: r[5])];
    double d(Object? n) => (n as num).toDouble();

    var shown = 0;
    for (final s in (session['steps'] as List).cast<List<dynamic>>()) {
      switch (s[0] as String) {
        case 'reset':
          series.reset(bars(s[1]));
          chart.dataReplaced();
        case 'merge':
          series.merge(bars(s[1]));
          chart.dataChanged();
        case 'quote':
          series.quote(Quote(s[1], s[2], s[3], s[4]));
          chart.dataChanged();
        case 'closures':
          chart.setClosures([for (final c in s[1]) Closure(c['start'], c['end'])]);
        case 'offline':
          chart.addOffline(s[1], s[2]);
        case 'resize':
          chart.resize(d(s[1]), d(s[2]));
        case 'interval':
          chart.setInterval(s[1]);
        case 'range':
          chart.showRange(s[1], s[2]);
        case 'latest':
          chart.scrollToLatest();
        case 'select':
          chart.select(s[1]);
        case 'steadiness':
          chart.showSteadiness = s[1];
        case 'asSeen':
          chart.setAsSeen(s[1]);
        case 'shift':
          chart.shiftTo(s[1]);
        case 'down':
          chart.pointerDown(s[1], d(s[2]), d(s[3]), s[4]);
        case 'move':
          chart.pointerMove(s[1], d(s[2]), d(s[3]));
        case 'up':
          chart.pointerUp(s[1], d(s[2]), d(s[3]), s[4]);
        case 'leave':
          chart.pointerLeave();
        case 'press':
          chart.longPress(s[1]);
        case 'wheel':
          chart.wheel(d(s[1]), d(s[2]), d(s[3]));
        case 'key':
          chart.key(s[1], s[2]);
        case 'draw':
          final now = s[1] as int;
          final scene = chart.frame(now, d(s[2]));
          chart.painted(now);
          final c = chart.compare();
          final r = chart.isInspecting ? chart.reading() : null;
          final away = chart.away(session['start'], now);
          final info = chart.selected();
          final steady = chart.visibleSteadiness();
          final actual = {
            'scene': [for (final op in [...scene, ...chart.overlay()]) op.toJson()],
            'selected': info == null
                ? null
                : {
                    'start': info.start, 'end': info.end, 'open': info.open, 'high': info.high, 'low': info.low, 'close': info.close, 'volume': info.volume, //
                    'have': info.have, 'expected': info.expected, 'forming': info.forming, 'final': info.isFinal, 'revised': info.revised,
                    'steady': info.steady == null ? null : {'read': info.steady!.read, 'agree': info.steady!.agree},
                  },
            'compare': c == null ? null : [c.status.name, [for (final x in c.changes) x.slot]],
            'clock': r == null ? null : [r.standard, r.up, r.down, r.flat, r.unknown],
            'away': away == null ? null : [away.added, away.corrected, away.open, away.close],
            'steady': {'judged': steady.judged, 'fragile': steady.fragile},
            'follow': chart.follow,
            'asSeen': chart.isAsSeen,
          };
          expect(difference(frames[shown], actual, 'picture $shown'), isNull);
          shown++;
        default:
          fail('unknown step ${s[0]}');
      }
    }
    expect(shown, frames.length);
  });
}
