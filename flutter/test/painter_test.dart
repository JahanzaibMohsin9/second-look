import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:second_look/painter.dart';

/// Flutter paints pictures that the TypeScript core laid out.
/// Create the reference images with: flutter test --update-goldens
void main() {
  final file = jsonDecode(File('../fixtures/scenes.json').readAsStringSync()) as Map<String, dynamic>;
  final size = Size((file['width'] as num).toDouble(), (file['height'] as num).toDouble());

  setUpAll(() async {
    // Tests have no system fonts. The SDK's own Roboto keeps the text readable.
    final root = Platform.environment['FLUTTER_ROOT'];
    final roboto = File('$root/bin/cache/artifacts/material_fonts/Roboto-Regular.ttf');
    if (roboto.existsSync()) {
      await (FontLoader('Roboto')..addFont(Future.value(ByteData.sublistView(roboto.readAsBytesSync())))).load();
    }
  });

  for (final name in ['overview', 'clock']) {
    testWidgets('paints the $name scene', (tester) async {
      tester.view.physicalSize = size * 2;
      tester.view.devicePixelRatio = 2;
      addTearDown(tester.view.reset);
      final theme = SecondLookTheme(SecondLookTheme.dark.background, SecondLookTheme.dark.colors, fontFamily: 'Roboto');
      await tester.pumpWidget(CustomPaint(size: size, painter: ScenePainter(file[name] as List, theme: theme, ratio: 2)));
      await expectLater(find.byType(CustomPaint), matchesGoldenFile('goldens/$name.png'));
    });
  }
}
