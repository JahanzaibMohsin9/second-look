import 'dart:convert';
import 'dart:io';

import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:second_look/painter.dart';
import 'package:second_look/scene.dart';
import 'package:second_look/second_look.dart';

class _Picture extends CustomPainter {
  _Picture(this.scene);
  final List<Op> scene;
  @override
  void paint(Canvas canvas, Size size) => ScenePainter(TextCache(SecondLookTheme.dark.withFont('Roboto')), ratio: 2).paint(canvas, size, scene);
  @override
  bool shouldRepaint(_Picture old) => true;
}

const minute = 60000;
final start = DateTime.utc(2026, 1, 5, 12).millisecondsSinceEpoch;

List<PriceBar> history(int count) => [
      for (var i = count; i > 0; i--) PriceBar(start - i * minute, 100 + i % 7, 109, 99, 100 + (i * 3) % 8),
    ];

void main() {
  setUpAll(() async {
    // Tests have no system fonts. The SDK's own Roboto keeps the text readable.
    final roboto = File('${Platform.environment['FLUTTER_ROOT']}/bin/cache/artifacts/material_fonts/Roboto-Regular.ttf');
    if (roboto.existsSync()) await (FontLoader('Roboto')..addFont(Future.value(ByteData.sublistView(roboto.readAsBytesSync())))).load();
  });

  // Flutter paints pictures that the TypeScript core laid out.
  // Create the reference images with: flutter test --update-goldens
  final file = jsonDecode(File('../fixtures/scenes.json').readAsStringSync()) as Map<String, dynamic>;
  final size = Size((file['width'] as num).toDouble(), (file['height'] as num).toDouble());
  for (final name in ['overview', 'clock']) {
    testWidgets('paints the $name scene', (tester) async {
      tester.view.physicalSize = size * 2;
      tester.view.devicePixelRatio = 2;
      addTearDown(tester.view.reset);
      final scene = [for (final op in (file[name] as List).cast<Map<String, dynamic>>()) Op.fromJson(op)];
      await tester.pumpWidget(CustomPaint(size: size, painter: _Picture(scene)));
      await expectLater(find.byType(CustomPaint), matchesGoldenFile('goldens/$name.png'));
    });
  }

  Future<SecondLookController> show(WidgetTester tester) async {
    final chart = SecondLookController(now: () => start);
    chart.setSeries();
    chart.setHistory(history(600));
    await tester.pumpWidget(Directionality(
      textDirection: TextDirection.ltr,
      child: MediaQuery(data: const MediaQueryData(), child: SecondLookChart(controller: chart)),
    ));
    await tester.pump();
    return chart;
  }

  testWidgets('tap selects, double tap opens the clock, drag scrolls', (tester) async {
    final chart = await show(tester);
    expect(chart.selected, isNull);
    await tester.tapAt(const Offset(400, 200));
    await tester.pump();
    expect(chart.selected, isNotNull);
    await tester.pump(const Duration(milliseconds: 60));
    await tester.tapAt(const Offset(400, 200));
    await tester.pumpAndSettle();
    expect(chart.clock, isNotNull);
    expect(chart.clock!.reading.n, 15);
    chart.shiftClock(3);
    await tester.pump();
    expect(chart.clock!.current.k, 3);
    chart.closeClock();
    await tester.pumpAndSettle();
    expect(chart.clock, isNull);
    expect(chart.following, isTrue);
    await tester.dragFrom(const Offset(300, 200), const Offset(200, 0));
    await tester.pump();
    expect(chart.following, isFalse);
    chart.dispose();
  });

  testWidgets('an idle chart requests no frames, and disposal leaves none behind', (tester) async {
    final chart = await show(tester);
    await tester.pumpAndSettle();
    expect(chart.pendingFrames, 0);
    for (var i = 0; i < 50; i++) {
      chart.push(time: start, price: 104 + i / 100, seq: i);
    }
    expect(chart.pendingFrames, 1);
    final press = await tester.startGesture(const Offset(200, 200), kind: PointerDeviceKind.touch);
    await tester.pumpWidget(const SizedBox());
    expect(chart.pendingFrames, 0);
    chart.push(time: start, price: 120, seq: 99);
    expect(chart.pendingFrames, 0);
    chart.dispose();
    chart.dispose();
    await press.up();
    // The test framework fails here if a timer or an animation is still running.
  });

  testWidgets('seconds instead of milliseconds are refused', (tester) async {
    final chart = SecondLookController()..setSeries();
    expect(() => chart.setHistory([const PriceBar(1790000000, 1, 1, 1, 1)]), throwsRangeError);
    chart.dispose();
  });
}
