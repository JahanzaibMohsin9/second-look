# Second Look for Flutter, live

The chart from `../lib` connected to the Second Look relay. No WebView and no chart package.

```
flutter run -d windows
flutter run -d chrome --dart-define=RELAY=http://localhost:8787
flutter build apk --release --target-platform android-arm64
```

`RELAY` chooses the server. Without it the app uses the public demo. Browsers only accept a
relay on the same host, so the web build is served by the relay itself at `/flutter/`.
