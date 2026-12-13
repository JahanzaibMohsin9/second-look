import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:second_look/core.dart';

/// The same file the TypeScript tests read.
final fixtures = jsonDecode(File('../fixtures/core.json').readAsStringSync()) as Map<String, dynamic>;

Bar bar(List<dynamic> r) => Bar(r[0], r[1], r[2], r[3], r[4], revision: r[5]);

void main() {
  test('reversal reference excludes the current windows and provisional pairs', () {
    const m = 60000;
    final clock = TradingClock();
    final s = Series(m)..reset([for (int i = 0; i < 20; i++) Bar(i * m, 10, 11, 9, i == 8 ? 9 : 11)]);
    final candles = Candles(5 * m)..rebuild(s.data, m, clock);
    final result = compareShifts(s.data, candles.t, clock, m, 5 * m, 15 * m, 1)!;
    expect(result.checked, 1);
    expect(result.reversed, 1);
    expect(result.excluded, 1);
    expect(result.randomRate, closeTo(0.20483, 0.0001));
  });

  test('session hourly bars restart at the open and truncate at the bell', () {
    const m = 60000;
    const open = 30 * m;
    const close = open + 390 * m;
    final clock = TradingClock([Closure(0, open), Closure(close, close + 10 * m)], true);
    final s = Series(m)..reset([for (int i = 0; i < 391; i++) Bar(open + i * m, 10, 11, 9, 10)]);
    final candles = Candles(60 * m)..rebuild(s.data, m, clock);
    expect(candles.t.first, open);
    expect(candles.length, 7);
    expect(candles.list.last.full, 30);
    expect(candles.list.last.have, 30);
    expect(clock.end(candles.t.last, 60 * m), close);
    expect(clock.center(candles.t.last, 60 * m), close - 15 * m);
    expect(readClock(s.data, m, 60 * m, clock, open + 10 * m, close).standard, 10);
  });

  test('unchanged publications advance revisions and initial history respects its limit', () {
    final s = Series(60000, maxBars: 1)..reset([const Bar(0, 9, 9, 9, 9), const Bar(60000, 10, 11, 9, 10, revision: 1)]);
    expect(s.size, 1);
    expect(s.merge([const Bar(60000, 10, 11, 9, 10, revision: 3), const Bar(60000, 10, 11, 9, 9, revision: 2)]), 0);
    expect(s.data.bars.last.c, 10);
  });

  test('a forming bar cannot fill an earlier gap', () {
    final s = Series(60000)..reset([const Bar(0, 9, 9, 9, 9), const Bar(120000, 9, 9, 9, 9, isFinal: false)]);
    final clock = TradingClock();
    final candles = Candles(300000)..rebuild(s.data, 60000, clock);
    expect(candles.missing(0, 60000, clock, 150000), 1);
  });

  for (final c in (fixtures['cases'] as List).cast<Map<String, dynamic>>()) {
    test('matches the TypeScript core, feed ${c['seed']}', () {
      final interval = c['intervalMs'] as int;
      final clock = TradingClock([for (final x in c['closures']) Closure(x['start'], x['end'])]);
      final series = Series(c['stepMs'])..reset([for (final r in c['history']) bar(r)]);
      for (final e in c['events']) {
        if (e[0] == 'q') {
          series.quote(Quote(e[1], e[2], e[3], e[4]));
        } else {
          series.merge([bar((e as List).sublist(1))]);
        }
      }
      final expected = c['expect'] as Map<String, dynamic>;
      final bars = series.data.bars;
      expect({
        't': series.data.t,
        'o': [for (final b in bars) b.o],
        'h': [for (final b in bars) b.h],
        'l': [for (final b in bars) b.l],
        'c': [for (final b in bars) b.c],
        'final': [for (final b in bars) b.isFinal],
      }, expected['bars']);

      final candles = (Candles(interval)..rebuild(series.data, series.stepMs, clock)).list;
      expect({
        't': [for (final b in candles) b.t],
        'o': [for (final b in candles) b.o],
        'h': [for (final b in candles) b.h],
        'l': [for (final b in candles) b.l],
        'c': [for (final b in candles) b.c],
        'have': [for (final b in candles) b.have],
        'full': [for (final b in candles) b.full],
      }, expected['candles']);

      for (final k in expected['clocks']) {
        final r = readClock(series.data, series.stepMs, interval, clock, k['pin'], c['now']);
        expect([r.standard, r.up, r.down, r.flat, r.unknown], [k['standard'], k['up'], k['down'], k['flat'], k['unknown']]);
        expect([for (final w in r.windows) [w.start, w.status.name, w.o, w.h, w.l, w.c]], k['windows']);
      }
      expect([
        for (final b in candles)
          switch (steadiness(series.data, series.stepMs, interval, b.t)) { null => null, final s => [s.read, s.agree] }
      ], expected['steadiness']);
    });
  }

  test('price scales, ticks and labels match', () {
    for (final s in (fixtures['scales'] as List).cast<Map<String, dynamic>>()) {
      final scale = PriceScale(holdRange(null, s['low'], s['high'], 8), (s['height'] as num).toDouble());
      expect(scale.range.min, closeTo(s['min'], 1e-6));
      expect(scale.y(s['low']), closeTo(s['y'], 1e-6));
      final ticks = scale.ticks(46);
      expect(ticks, s['ticks']);
      expect([for (final t in ticks) formatPrice(t, 2)], s['labels']);
    }
  });
}
