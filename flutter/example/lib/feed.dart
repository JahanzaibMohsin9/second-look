/// Connects one chart series to the relay: history first, then numbered live events.
/// The same protocol as `demo/_feed.ts`.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:http/http.dart' as http;
import 'package:second_look/second_look.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

enum Link { loading, live, waiting, paused, failed, refused }

typedef Cursor = ({int epoch, int seq});

class HistoryPage {
  HistoryPage(Map<String, dynamic> j)
      : sessionAligned = j['hours'] == 'us-equity',
        venue = j['venue'] as String,
        precision = j['precision'] as int,
        cursor = (epoch: j['cursor']['epoch'] as int, seq: j['cursor']['seq'] as int),
        bars = toBars(j['bars'] as List),
        more = j['more'] as bool,
        closures = [for (final c in j['closures'] as List) Closure(c['start'] as int, c['end'] as int)];
  final bool sessionAligned;
  final String venue;
  final int precision;
  final Cursor cursor;
  final List<PriceBar> bars;
  final bool more;
  final List<Closure> closures;
}

List<PriceBar> toBars(List<dynamic> rows) => [
      for (final r in rows)
        PriceBar(r[0] as int, (r[1] as num).toDouble(), (r[2] as num).toDouble(), (r[3] as num).toDouble(), (r[4] as num).toDouble(), volume: r[5] as num?),
    ];

class Relay {
  const Relay(this.base);
  final Uri base;

  Future<dynamic> _get(String path, [Map<String, String>? query]) async {
    final r = await http.get(base.replace(path: path, queryParameters: query)).timeout(const Duration(seconds: 20));
    if (r.statusCode != 200) throw http.ClientException('Request failed (${r.statusCode})');
    return jsonDecode(r.body);
  }

  Future<HistoryPage> history(String symbol, {int? before, int? limit}) async =>
      HistoryPage(await _get('/api/history', {'symbol': symbol, 'before': ?before?.toString(), 'limit': ?limit?.toString()}));

  Future<List<({String symbol, bool open})>> symbols() async =>
      [for (final s in await _get('/api/symbols') as List) (symbol: s['symbol'] as String, open: s['open'] as bool)];

  Uri get stream => base.replace(scheme: base.scheme == 'https' ? 'wss' : 'ws', path: '/stream');
}

class Feed {
  Feed(this.relay, this.symbol, this.chart, this._series, HistoryPage first, this.onState)
      : _cursor = first.cursor,
        _more = first.more {
    chart.setClosures(first.closures, sessionAligned: first.sessionAligned);
    chart.setHistory(first.bars);
    _connect();
  }

  final Relay relay;
  final String symbol;
  final SecondLookController chart;
  final Object _series;
  final void Function(Link link) onState;

  int? lastQuoteAt;
  Cursor _cursor;
  bool _more, _loadingOlder = false, _paused = false, _stopped = false;
  WebSocketChannel? _socket;
  Timer? _retry;
  int _attempt = 0;
  int? _downSince;

  static int get _now => DateTime.now().millisecondsSinceEpoch;

  /// False once the reader moved on, so a late answer never reaches the next series.
  bool get _active => !_stopped && chart.isCurrent(_series);

  Future<void> loadOlder(int before) async {
    if (!_more || _loadingOlder || !_active) return;
    _loadingOlder = true;
    try {
      final page = await relay.history(symbol, before: before);
      if (!_active) return;
      _more = page.more && page.bars.isNotEmpty;
      if (page.closures.isNotEmpty) chart.setClosures(page.closures, sessionAligned: page.sessionAligned);
      chart.patchHistory(page.bars);
    } catch (_) {
      // The reader can pan again. Nothing on screen is wrong in the meantime.
    } finally {
      _loadingOlder = false;
    }
  }

  /// Drop the connection on purpose, to show what a disconnect looks like.
  void pause() {
    _paused = true;
    _retry?.cancel();
    _drop();
    onState(Link.paused);
  }

  void resume() {
    if (!_paused) return;
    _paused = false;
    _attempt = 0;
    _connect();
  }

  void stop() {
    _stopped = true;
    _retry?.cancel();
    _socket?.sink.close();
    _socket = null;
  }

  void _drop() {
    final socket = _socket;
    _socket = null;
    _downSince ??= _now;
    socket?.sink.close();
  }

  Future<void> _connect() async {
    if (_paused || !_active) return;
    onState(Link.waiting);
    final socket = _socket = WebSocketChannel.connect(relay.stream);
    bool current() => identical(_socket, socket) && _active;
    void lost() {
      if (!current()) return;
      _drop();
      onState(Link.waiting);
      final wait = math.min(15000, 400 * math.pow(2, math.min(_attempt++, 6))) * (0.7 + math.Random().nextDouble() * 0.6);
      _retry = Timer(Duration(milliseconds: wait.round()), _connect);
    }

    socket.stream.listen((data) => current() ? _receive(jsonDecode(data as String) as Map<String, dynamic>) : null, onDone: lost, onError: (_) => lost());
    try {
      await socket.ready;
      if (current()) _ask();
    } catch (_) {
      lost();
    }
  }

  void _ask() => _socket?.sink.add(jsonEncode({'symbol': symbol, 'epoch': _cursor.epoch, 'seq': _cursor.seq}));

  void _receive(Map<String, dynamic> m) {
    void advance() => _cursor = (epoch: _cursor.epoch, seq: math.max(_cursor.seq, m['seq'] as int));
    switch (m['type']) {
      case 'quote':
        advance();
        chart.push(time: m['time'] as int, price: (m['price'] as num).toDouble(), seq: m['seq'] as int, epoch: _cursor.epoch);
        lastQuoteAt = m['received'] as int;
      case 'bars':
        advance();
        chart.patchHistory(toBars(m['bars'] as List));
      case 'reset':
        // The relay restarted or the gap is longer than its log. Repair from history instead.
        _refetch();
      case 'ready':
        _attempt = 0;
        if (m['epoch'] == _cursor.epoch) _recovered();
        onState(m['refused'] == true ? Link.refused : m['upstream'] == true ? Link.live : Link.waiting);
      case 'upstream':
        onState(m['refused'] == true ? Link.refused : m['up'] == true ? Link.live : Link.waiting);
    }
  }

  Future<void> _refetch() async {
    try {
      final page = await relay.history(symbol);
      if (!_active) return;
      _cursor = page.cursor;
      chart.patchHistory(page.bars);
      _recovered();
      _ask();
    } catch (_) {
      if (_active) _socket?.sink.close();
    }
  }

  void _recovered() {
    final since = _downSince;
    _downSince = null;
    if (since != null) chart.reportOffline(since, _now);
  }
}
