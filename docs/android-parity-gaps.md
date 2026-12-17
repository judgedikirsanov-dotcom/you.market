# Android-приложение you.market — пробелы до паритета с Windows-помощником (аудит 17.12.2026)

Эталон: apps/helper/helper.js (3.20.0). Проверено: все Java-файлы apps/helper-android (~4260 строк), тесты, сборка.

## Пробелы (20) — файл/строка, где нет → где эталон

| # | Пробел | Android | Эталон helper.js |
|---|---|---|---|
| 1 | Кэш конвейера (feed 20 мин / page 24 ч, cache.json) | HelperCore.java — нет целиком | 2772–2869, 2346–2351, 2399–2403 |
| 2 | Поля available и verifiedAt в state:"product" | HelperCore.java:1280–1291, 796–804 | 1956–1959; страница: app.js 1524–1534 |
| 3 | Ранняя остановка (≥6 цен от ≥3 источников) + noEarlyStop | runJob 517–556 | 1960–1970, 2443–2484 |
| 4 | Дедуп страниц товара (pageClaims) | verifyPrices 616–636 | 2016–2022 |
| 5 | history.json: /ping.history (чипы) + /ping.engines (порядок источников) + recordHistory | нет (только last-search.json) | 2563–2598, ping 3043–3044 |
| 6 | POST /log (ошибки страницы → журнал помощника) | handle 1116–1157 | 3216–3223 |
| 7 | POST /geo + geoCity (Nominatim, geo.json) | нет | 3199–3210, 3359–3382 |
| 8 | rates в /ping (курсы ЦБ раз в неделю) | ping() 821–845 | 2875–2916 |
| 9 | Кука SOCS + автоклик согласия Google | нет | 2087–2129, 2304–2305 |
| 10 | Параллельность источников (≥2 WebView) | один WebView, один поток | SRC_PARALLEL=3 |
| 11 | Повторная попытка транзитного сбоя (requeue) | нет | 2358–2375, 2418–2431 |
| 12 | Тайминги: NAV_MS 20000 (не 15000), FEED 9000/3500, PROBE 6000 (не 3000) | CrawlLoop.java:29–40 | 113, 122, 124, 1923 |
| 13 | MAX_SOURCES 28 (сейчас 16) | HelperCore.java:296 | 109 |
| 14 | VERIFY_PER_SOURCE 10 (сейчас 3) | HelperCore.java:303 | 117 |
| 15 | Слепки нераспознанной вёрстки (snapshots/, 10 шт.) | нет | 1848–1864 |
| 16 | diag в отчёте ok без товаров | resultView 790–795 | 1538–1541 |
| 17 | Planner в теме обновления реестра (рыночный текст + категория cats) | refreshRegistry 922–990 | 2680–2701 |
| 18 | Карточки ВНУТРИ приложения (сейчас — браузер по умолчанию: MainActivity.openOutside 332–341) | — | требование 4.0 |
| 19 | Журнал в файл между запусками (40 строк в памяти) | log 375–382 | 1648–1686 |
| 20 | Поле cached в отчёте ok («из кэша, N мин назад») | — (следствие п.1) | 2350–2351 |

Не пробелы (архитектурные различия): /browser*, /window/open, install.html, update — на Android осмысленно отсутствуют.

## Текущая архитектура Android
- HelperService (foreground-сервис, уведомление с «Остановить») — владеет всем: assets (UI-файлы+3 библиотеки), WebCrawler, HelperCore, ServerLoop; refreshRegistry при старте; останов по /shutdown/уведомлению/onDestroy/onTaskRemoved.
- ServerLoop: ServerSocket 127.0.0.1:8765, поток на соединение, HTTP/1.1.
- HelperCore (1277 стр.): маршруты, защита (Host/CORS/JSON/64 КБ — идентична настольной), однопоточный исполнитель. Данные: registry.json, last-search.json, prices.json, archive.json (совместимы с настольными).
- WebCrawler: ОДИН системный WebView; evaluateJavascript + SynchronousQueue (10 с); __fsNavStamp для навигаций в том же окне; onRenderProcessGone — пересоздание.
- CrawlLoop (492 стр.): чистая Java (тестируется на JVM с FakePage) — опрос выдачи, прокрутка, retry, blocked→unblock (окно человеку), probe страницы товара, humanize, targets.
- MainActivity: FrameLayout — окно обхода (парковка, невидимо, 1280×900) + WebView страницы (127.0.0.1:8765) + окно проверки (checkBox+слот+«Продолжить поиск»); checkWhy-опрос 400 мс; экран ошибки; разрешение POST_NOTIFICATIONS.
- Сборка build.js: без Gradle — aapt2+javac(ecj)+d8+zipalign+apksigner(v1+v2); versionCode=X*10000+Y*100+Z; ключ --keystore или одноразовый; assets: 10 UI-файлов + 3 библиотеки + version.json.
- Тесты: android_tests.js — 4 части (JVM TestMain 1122 строки; сверка источников/конвертов с живыми bridge-lib.js/core.js; живой ServerLoop+FakeCrawler; при SDK — сборка APK + badging/dex-маркеры). >450 проверок.

## План закрытия (порядок по зависимостям)
1) Карточки внутри (18) + политика RuStore — поведение 4.0.
2) Кэш конвейера (1, 20) + available/verifiedAt (2) — честные карточки.
3) Ранняя остановка (3) + дедуп (4) + параллельность (10) — скорость.
4) history/engines (5) + /log POST (6) + rates (8) + /geo (7) — API-паритет со страницей.
5) Тайминги/лимиты (12, 13, 14) + requeue (11) + SOCS (9) — поведение обхода.
6) planner-тема (17) + diag (16) + журнал-файл (19) + слепки (15) — мелочи.
Формат файлов (cache.json/history.json) — брать 1:1 из helper.js/Rust-ядра, чтобы данные переносились между версиями.
