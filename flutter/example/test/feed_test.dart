import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:second_look/second_look.dart';
import 'package:second_look_app/feed.dart';

const minute = 60000;
final start = DateTime.now().millisecondsSinceEpoch ~/ minute * minute - 60 * minute;

/// A relay small enough to break in every way the app has to survive.
class FakeRelay {
  late final HttpServer server;
  int epoch = 1, connections = 0, histories = 0;
  final log = <Map<String, dynamic>>[];
  List<List<num?>> bars = [for (var i = 0; i < 30; i++) [start + i * minute, 100, 101, 99, 100, null]];
  WebSocket? socket;

  Future<void> open() async {
    server = await HttpServer.bind('127.0.0.1', 0);
    server.listen((r) async {
      if (r.uri.path == '/stream') {
        connections++;
        final s = socket = await WebSocketTransformer.upgrade(r);
        s.listen((raw) {
          final ask = jsonDecode(raw as String) as Map<String, dynamic>;
          if (ask['epoch'] != epoch) {
            s.add(jsonEncode({'type': 'reset'}));
          } else {
            log.where((e) => (e['seq'] as int) > (ask['seq'] as int)).forEach((e) => s.add(jsonEncode(e)));
          }
          s.add(jsonEncode({'type': 'ready', 'epoch': epoch, 'seq': log.length, 'upstream': true}));
        }, onError: (_) {});
      } else {
        histories++;
        r.response.write(jsonEncode({
          'venue': 'Test', 'precision': 2, 'cursor': {'epoch': epoch, 'seq': log.length}, //
          'bars': bars, 'more': false, 'closures': <Object>[],
        }));
        await r.response.close();
      }
    });
  }

  void quote(int time, double price) {
    log.add({'type': 'quote', 'seq': log.length + 1, 'time': time, 'price': price, 'received': time});
    socket?.add(jsonEncode(log.last));
  }

  Future<void> cut() async {
    final s = socket;
    socket = null;
    await s?.close();
  }
}

Future<void> until(bool Function() done) async {
  for (var i = 0; i < 400 && !done(); i++) {
    await Future<void>.delayed(const Duration(milliseconds: 10));
  }
  expect(done(), isTrue);
}

void main() {
  late FakeRelay fake;
  late SecondLookController chart;
  late Feed feed;
  Link? link;

  double? closeAt(int time) {
    chart.select(time);
    final c = chart.compare()?.now;
    return c == null || c.start != time ? null : chart.decimal(c.close);
  }

  setUp(() async {
    fake = FakeRelay();
    await fake.open();
    chart = SecondLookController(interval: const Duration(minutes: 1));
    final relay = Relay(Uri.parse('http://127.0.0.1:${fake.server.port}'));
    final page = await relay.history('BTC/USD');
    feed = Feed(relay, 'BTC/USD', chart, chart.setSeries(), page, (l) => link = l);
    await until(() => link == Link.live);
  });

  tearDown(() async {
    feed.stop();
    chart.dispose();
    await fake.server.close(force: true);
  });

  test('prices sent while the line was cut arrive after it returns', () async {
    final slot = start + 30 * minute;
    fake.quote(slot, 100.5);
    await until(() => closeAt(slot) == 100.5);
    await fake.cut();
    await until(() => link == Link.waiting);
    fake.quote(slot, 103);
    fake.quote(slot + minute, 104);
    await until(() => closeAt(slot + minute) == 104);
    expect(closeAt(slot), 103);
    expect(fake.histories, 1, reason: 'the event log was enough');
  });

  test('a restarted relay is repaired from history', () async {
    await fake.cut();
    fake.epoch = 2;
    fake.log.clear();
    fake.bars = [...fake.bars, [start + 30 * minute, 100, 108, 100, 107, null]];
    await until(() => closeAt(start + 30 * minute) == 107);
    await until(() => link == Link.live);
    expect(fake.histories, 2);
  });

  test('pausing stays offline, and stopping never reconnects', () async {
    feed.pause();
    expect(link, Link.paused);
    final before = fake.connections;
    await Future<void>.delayed(const Duration(milliseconds: 900));
    expect(fake.connections, before);
    feed.resume();
    await until(() => link == Link.live);
    feed.stop();
    await fake.cut();
    await Future<void>.delayed(const Duration(milliseconds: 900));
    expect(fake.connections, before + 1);
  });

  test('a feed left over from another symbol changes nothing', () async {
    chart.setSeries();
    chart.setHistory([PriceBar(start, 5, 5, 5, 5)]);
    fake.quote(start + 31 * minute, 999);
    await Future<void>.delayed(const Duration(milliseconds: 200));
    expect(closeAt(start + 31 * minute), isNull);
    expect(closeAt(start), 5);
  });
}
