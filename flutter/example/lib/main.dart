import 'dart:async';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:second_look/second_look.dart';

import 'feed.dart';

/// Where the relay lives. A web build talks to the server that delivered it.
const _relay = String.fromEnvironment('RELAY', defaultValue: 'https://jahan-charts.duckdns.org');
final _served = kIsWeb && !const bool.hasEnvironment('RELAY');

const _minute = 60000;
const _intervals = {'1m': 1, '5m': 5, '15m': 15, '1h': 60};

/// A real Binance BTC/USD candle: 12 December 2026, 21:45 UTC.
final _example = DateTime.utc(2026, 12, 12, 21, 45).millisecondsSinceEpoch;

// One instance each, because a new theme object means a repaint.
final _darkChart = SecondLookTheme.dark.withFont('Roboto'), _lightChart = SecondLookTheme.light.withFont('Roboto');

void main() => runApp(const SecondLookApp());

class SecondLookApp extends StatefulWidget {
  const SecondLookApp({super.key});
  @override
  State<SecondLookApp> createState() => _SecondLookAppState();
}

class _SecondLookAppState extends State<SecondLookApp> {
  bool _dark = true;

  @override
  Widget build(BuildContext context) {
    final chart = _dark ? _darkChart : _lightChart;
    final scheme = ColorScheme.fromSeed(seedColor: const Color(0xff35b89f), brightness: _dark ? Brightness.dark : Brightness.light)
        .copyWith(surface: chart.background, primary: _dark ? const Color(0xffe9e6df) : const Color(0xff1d1f22), onPrimary: chart.background);
    return MaterialApp(
      title: 'Second Look',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(colorScheme: scheme, fontFamily: 'Roboto', visualDensity: VisualDensity.standard),
      home: ChartPage(theme: chart, onTheme: () => setState(() => _dark = !_dark)),
    );
  }
}

class ChartPage extends StatefulWidget {
  const ChartPage({super.key, required this.theme, required this.onTheme});
  final SecondLookTheme theme;
  final VoidCallback onTheme;
  @override
  State<ChartPage> createState() => _ChartPageState();
}

class _ChartPageState extends State<ChartPage> {
  final _server = Relay(_served ? Uri.parse(Uri.base.origin) : Uri.parse(_relay));
  late final SecondLookController _chart = SecondLookController(now: () => _replayNow ?? DateTime.now().millisecondsSinceEpoch)
    ..onNeedHistory = ((before) => _feed?.loadOlder(before))
    ..onAway = _showAway;

  List<({String symbol, bool open})> _symbols = const [(symbol: 'BTC/USD', open: true)];
  String _symbol = 'BTC/USD', _interval = '15m';
  Feed? _feed;
  HistoryPage? _page;
  Link _link = Link.loading;
  int? _replayNow;
  int _request = 0, _precision = 2;
  Timer? _second, _retry;

  @override
  void initState() {
    super.initState();
    _load(_symbol);
    _server.symbols().then((list) => mounted ? setState(() => _symbols = list) : null, onError: (_) {});
    _second = Timer.periodic(const Duration(seconds: 1), (_) => setState(() {}));
  }

  @override
  void dispose() {
    _second?.cancel();
    _retry?.cancel();
    _feed?.stop();
    _chart.dispose();
    super.dispose();
  }

  // ---------------------------------------------------------------- data

  Future<void> _load(String symbol) async {
    final mine = ++_request;
    _retry?.cancel();
    _feed?.stop();
    _feed = null;
    setState(() {
      _symbol = symbol;
      _link = Link.loading;
    });
    try {
      final page = await _server.history(symbol);
      if (mine != _request || !mounted) return;
      _replayNow = null;
      final series = _chart.setSeries(precision: _precision = page.precision);
      _page = page;
      _feed = Feed(_server, symbol, _chart, series, page, (link) => mounted && mine == _request ? setState(() => _link = link) : null);
    } catch (_) {
      if (mine != _request || !mounted) return;
      setState(() => _link = Link.failed);
      _retry = Timer(const Duration(seconds: 4), () => _load(symbol));
    }
  }

  /// A recorded candle that turns from red to green when the clock moves by one minute.
  Future<void> _openExample() async {
    final mine = ++_request;
    _feed?.stop();
    _feed = null;
    setState(() => _link = Link.loading);
    try {
      final now = _example + 135 * _minute;
      final page = await _server.history('BTC/USD', before: now, limit: 600);
      if (mine != _request || !mounted) return;
      _page = null;
      _replayNow = now;
      _chart.setSeries(precision: _precision = page.precision);
      _chart.setHistory(page.bars);
      _setInterval('15m');
      _chart.select(_example);
      setState(() {
        _symbol = 'BTC/USD';
        _link = Link.paused;
      });
      await WidgetsBinding.instance.endOfFrame;
      if (mine == _request && mounted && _chart.openClock() == null) _chart.shiftClock(1);
    } catch (_) {
      if (mine == _request && mounted) setState(() => _link = Link.failed);
    }
  }

  void _setInterval(String name) {
    setState(() => _interval = name);
    _chart.interval = Duration(minutes: _intervals[name]!);
  }

  void _toggleLink() => _link == Link.paused ? _feed?.resume() : _feed?.pause();

  // ---------------------------------------------------------------- text

  String _clock(int t) {
    final d = DateTime.fromMillisecondsSinceEpoch(t, isUtc: true);
    return '${'${d.hour}'.padLeft(2, '0')}:${'${d.minute}'.padLeft(2, '0')}';
  }

  String _price(int units) {
    final [whole, ...rest] = _chart.decimal(units).toStringAsFixed(_precision).split('.');
    return [whole.replaceAllMapped(RegExp(r'\B(?=(\d{3})+$)'), (_) => ','), ...rest].join('.');
  }

  String _explain(ClockWindow original, ClockWindow shifted) {
    final opening = original.o! - shifted.o!;
    final closing = shifted.c! - original.c!;
    String signed(int value) => "${value > 0 ? '+' : value < 0 ? '−' : ''}${_price(value.abs())}";
    final context = _chart.flipContext();
    final base = 'Open effect ${signed(opening)}, close effect ${signed(closing)}.';
    if (context == null || context.checked == 0) return base;
    return '$base Same shift flipped ${context.reversed}/${context.checked} earlier pairs. '
        'Gaussian random walk ${(100 * context.randomRate).toStringAsFixed(1)}%. Descriptive only.';
  }

  String _moved(int open, int close) => open == close ? 'unchanged' : '${close > open ? 'up' : 'down'} ${_price((close - open).abs())}';
  String _count(int n, String one, String many) => '$n ${n == 1 ? one : many}';

  TextSpan _toned(String text, int direction) => TextSpan(text: text, style: TextStyle(color: widget.theme.colors[direction > 0 ? Tone.up : direction < 0 ? Tone.down : Tone.flat]));
  TextSpan _late(String text) => TextSpan(text: text, style: TextStyle(color: widget.theme.colors[Tone.revised]));

  void _showAway(AwayReport r, {required bool offline}) {
    final quiet = r.open == r.close && r.added == 0 && r.corrected == 0;
    if (!mounted || (!offline && (r.to - r.from < _minute || quiet))) return;
    final minutes = ((r.to - r.from) / _minute).round();
    final parts = [
      '${offline ? 'Connection was lost' : 'You were away'} for ${minutes <= 1 ? 'about a minute' : '$minutes minutes'}.',
      if (r.open != null && r.close != null) r.open == r.close ? 'The price is where you left it.' : 'Price is ${_moved(r.open!, r.close!)} since then.',
      if (r.added > 0) '${_count(r.added, 'new minute', 'new minutes')} filled in.',
      if (r.corrected > 0) '${_count(r.corrected, 'earlier minute was', 'earlier minutes were')} corrected.',
    ];
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(SnackBar(content: Text(parts.join(' ')), showCloseIcon: true, duration: const Duration(seconds: 12)));
  }

  (String, Tone) _status() {
    final now = DateTime.now().millisecondsSinceEpoch;
    if (_replayNow != null && _link == Link.paused) return ('Recorded 12 December 2026', Tone.muted);
    switch (_link) {
      case Link.loading:
        return ('Loading', Tone.muted);
      case Link.refused:
        return ('History only', Tone.revised);
      case Link.failed:
        return ('No connection', Tone.down);
      case Link.paused:
        return ('Disconnected. Reconnect', Tone.revised);
      case Link.waiting:
        return ('Reconnecting', Tone.revised);
      case Link.live:
        if (_page?.closures.any((c) => c.start <= now && now < c.end) ?? false) return ('Market closed', Tone.muted);
        final last = _feed?.lastQuoteAt;
        final age = last == null ? 0 : (now - last) ~/ 1000;
        return (age >= 15 ? 'Live, last price $age s ago' : 'Live from ${_page?.venue}', Tone.up);
    }
  }

  // ---------------------------------------------------------------- widgets

  Widget _button(String text, VoidCallback? run, {bool main = false, bool on = false}) {
    final colors = Theme.of(context).colorScheme;
    return TextButton(
      onPressed: run,
      style: TextButton.styleFrom(
        minimumSize: const Size(44, 40),
        padding: const EdgeInsets.symmetric(horizontal: 14),
        backgroundColor: main && run != null ? colors.primary : on ? widget.theme.colors[Tone.label] : null,
        foregroundColor: main ? colors.onPrimary : on ? widget.theme.colors[Tone.labelText] : colors.primary,
        side: main ? null : BorderSide(color: widget.theme.colors[Tone.border]!),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(6)),
        textStyle: const TextStyle(fontSize: 14, fontWeight: FontWeight.w500),
      ),
      child: Text(text),
    );
  }

  Widget _header() {
    final (text, tone) = _status();
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
      child: Wrap(spacing: 8, runSpacing: 8, crossAxisAlignment: WrapCrossAlignment.center, children: [
        DropdownButtonHideUnderline(
          child: DropdownButton<String>(
            value: _symbol,
            isDense: true,
            style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: Theme.of(context).colorScheme.primary),
            items: [for (final s in _symbols) DropdownMenuItem(value: s.symbol, child: Text(s.open ? s.symbol : '${s.symbol} (closed)'))],
            onChanged: (s) => s == null ? null : _load(s),
          ),
        ),
        for (final name in _intervals.keys) _button(name, () => _setInterval(name), on: name == _interval),
        _button('Fragile candles', () => setState(() => _chart.steadiness = !_chart.steadiness), on: _chart.steadiness),
        _button(widget.theme == _darkChart ? 'Light' : 'Dark', widget.onTheme),
        TextButton.icon(
          onPressed: _feed == null ? null : _toggleLink,
          icon: Icon(Icons.circle, size: 8, color: widget.theme.colors[tone]),
          label: Text(text, style: TextStyle(color: widget.theme.colors[Tone.muted])),
        ),
      ]),
    );
  }

  Widget _inspector() {
    final List<InlineSpan> title, detail;
    final List<Widget> actions;
    final clock = _chart.clock, c = _chart.selected;
    if (clock != null) {
      final (:reading, :current) = clock;
      final standard = reading.at(reading.standard);
      final at = TextSpan(text: 'Start at ${_clock(current.start)}: ');
      title = [
        at,
        if (current.direction != null)
          _toned(_moved(current.o!, current.c!), current.direction!)
        else
          _late(switch (current.status) {
            WindowStatus.future => 'not finished yet',
            WindowStatus.session => 'crosses a market closure',
            _ => 'cannot be read without ${current.missing.take(3).map(_clock).join(', ')}${current.missing.length > 3 ? ' and more' : ''}',
          }),
      ];
      detail = [
        if (_chart.isAsSeen && c != null) _late('As known at ${_clock(c.end)}. '),
        TextSpan(text: 'Of ${reading.n} possible starting minutes, '),
        _toned('${reading.up} ${reading.up == 1 ? 'goes' : 'go'} up', 1),
        const TextSpan(text: ', '),
        _toned('${reading.down} ${reading.down == 1 ? 'goes' : 'go'} down', -1),
        if (reading.flat > 0) TextSpan(text: ', ${reading.flat} end flat'),
        if (reading.unknown > 0) ...[const TextSpan(text: ', '), _late('${reading.unknown} cannot be read')],
        const TextSpan(text: '. '),
        if (current.k == reading.standard)
          TextSpan(text: 'This is the usual $_interval candle.')
        else if (current.direction != null && standard.direction != null)
          TextSpan(text: _explain(standard, current)),
      ];
      actions = [
        _button('Earlier', current.k >= reading.n - 1 ? null : () => _chart.shiftClock(current.k + 1)),
        _button('Later', current.k <= 0 ? null : () => _chart.shiftClock(current.k - 1)),
        _button('Done', _chart.closeClock),
      ];
    } else if (c != null) {
      final compared = _chart.compare();
      final other = c.steady == null ? 0 : c.steady!.read - c.steady!.agree;
      final recorded = compared?.status == CompareStatus.same || compared?.status == CompareStatus.changed;
      title = [TextSpan(text: '${_clock(c.start)}–${_clock(c.end)} UTC: '), _toned(_moved(c.open, c.close), c.close - c.open)];
      detail = [
        if (c.forming)
          const TextSpan(text: 'This candle is still forming. ')
        else if (c.have < c.expected)
          TextSpan(text: 'Only ${c.have} of its ${c.expected} minutes have arrived. ')
        else if (c.steady != null && c.steady!.read > 1)
          TextSpan(
              text: other > 0
                  ? '$other of the other ${c.steady!.read - 1} starting minutes give a different direction. '
                  : 'All ${c.steady!.read} starting minutes agree on the direction. '),
        ...switch (compared?.status) {
          CompareStatus.unrecorded => const [TextSpan(text: 'It closed before this chart was open, so there is no record of how it looked then.')],
          CompareStatus.same => const [TextSpan(text: 'Nothing in it has changed since it closed.')],
          CompareStatus.changed => [_late('${_count(compared!.changes.length, 'minute', 'minutes')} changed after it closed. '), TextSpan(text: _change(compared))],
          _ => const [],
        },
      ];
      actions = [
        if (c.end - c.start == _chart.interval.inMilliseconds && c.end - c.start > _minute) _button('Shift the clock', _chart.openClock, main: true),
        _button('As seen at ${_clock(c.end)}', recorded ? () => _chart.setAsSeen(!_chart.isAsSeen) : null, on: _chart.isAsSeen),
        if (_replayNow != null) _button('Back to live', () => _load(_symbol)) else _button('Deselect', () => _chart.select(null)),
      ];
    } else {
      final (:judged, :fragile) = _chart.steadiness ? _chart.visibleSteadiness() : (judged: 0, fragile: 0);
      title = [TextSpan(text: judged > 0 ? '$fragile of $judged candles on screen change colour' : 'Tap a candle to check it')];
      detail = [
        TextSpan(
            text: judged > 0
                ? 'Hollow candles point the other way, or nowhere, for at least one other starting minute. Random prices do this almost as often, so it is a limit of candles and not a signal.'
                : 'Or open a real one that turns from red to green when the clock moves by one minute.'),
      ];
      actions = [_button('Show the real example', _openExample, main: true), if (_replayNow != null) _button('Back to live', () => _load(_symbol))];
    }
    final text = Theme.of(context).textTheme;
    final words = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text.rich(TextSpan(children: title), style: text.titleMedium?.copyWith(fontWeight: FontWeight.w600)),
      const SizedBox(height: 4),
      Text.rich(TextSpan(children: detail), style: text.bodyMedium?.copyWith(color: widget.theme.colors[Tone.muted], height: 1.4)),
    ]);
    final buttons = Wrap(spacing: 8, runSpacing: 8, children: actions);
    // A fixed height, so the chart never moves when the text changes.
    return LayoutBuilder(builder: (context, box) {
      final wide = box.maxWidth > 720;
      return SizedBox(
        height: wide ? 96 : 184,
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(14),
          child: wide
              ? Row(crossAxisAlignment: CrossAxisAlignment.start, children: [Expanded(child: words), const SizedBox(width: 24), buttons])
              : Column(crossAxisAlignment: CrossAxisAlignment.start, children: [words, const SizedBox(height: 12), buttons]),
        ),
      );
    });
  }

  String _change(Comparison c) {
    final a = c.seen, b = c.now;
    if (a == null || b == null) return '';
    final parts = [
      for (final (name, was, now) in [('open', a.open, b.open), ('high', a.high, b.high), ('low', a.low, b.low), ('close', a.close, b.close)])
        if (was != now) '$name ${_price(was)} → ${_price(now)}',
    ];
    return parts.isEmpty ? 'Its open, high, low and close stayed the same.' : 'Now: ${parts.join(', ')}.';
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        body: SafeArea(
          child: Column(children: [
            ListenableBuilder(listenable: _chart, builder: (_, _) => _header()),
            Expanded(
              child: Stack(children: [
                Positioned.fill(child: SecondLookChart(controller: _chart, theme: widget.theme, label: '$_symbol price chart, $_interval candles')),
                Positioned(
                  right: 84,
                  bottom: 38,
                  child: ListenableBuilder(
                    listenable: _chart,
                    builder: (_, _) => _chart.following || _chart.clock != null ? const SizedBox() : _button('Go to latest', _chart.scrollToLatest, main: true),
                  ),
                ),
              ]),
            ),
            Divider(height: 1, color: widget.theme.colors[Tone.border]),
            ListenableBuilder(listenable: _chart, builder: (_, _) => _inspector()),
          ]),
        ),
      );
}
