# you.market 4.0.0 — статус переархитектуры на Rust (17.12.2026)

## Запрос пользователя
1. Браузер — внутренний механизм, не демонстрируется; помощник — программа, всё внутри её окна (не в браузерах пользователя и не в нашем Chrome).
2. Архитектуру помощника переписать на Rust.
3. Изучить код и архитектуру после обновления, проверить Android-приложение на полное соответствие помощнику Windows.
4. Предложить несколько вариантов обновления дизайна приложения.
5. Релиз на GitHub.
6. Изучить требования RuStore и выполнить их.

## Что сделано (сохранено в git: коммит cc99ce6 в my-project; upstream — you.market)

### 1. Rust-ядро — `apps/helper-rs/` (собирается: cargo build --lib — 0 ошибок)
Модули (порты helper.js):
- `src/lib.rs` — Opts (ключи CLI), Log (кольцо 200 + файл helper.log, обрезка 256→96 КБ), Helper-состояние, VERSION 4.0.0 из Cargo.toml.
- `src/js.rs` — quickjs-rusty: ТЕ ЖЕ библиотеки apps/web (filter-core, core, bridge-lib, registry, planner) в одном контексте; detectBlock/detectEmpty/pickProductTargets/buildPlan/detectSrcFromHost/registryLearn. Тесты: 8/10 зелёные (2 падают при параллельном cargo test — quickjs-контекст один, тесты многопоточны; лечится `cargo test -- --test-threads=1` или переписыванием теста, НЕ докручено).
- `src/cdp.rs` — свой Chrome: browserArgs (те же флаги), launch_browser_sync (порт отладки, --no-sandbox ретраи), Cdp по tungstenite (send/once), Tab (createTarget+attach+inject, eval/navigate/close).
- `src/crawl.rs` — полный порт: Source/Report/Job/Jobs; кэш конвейера (feed 20 мин / pages 24 ч, cache.json совместим с helper.js); visit_source (тайминги 1:1: NAV 20 с, FEED 9/3.5 с, scroll, retry); unblock (антибот: автоприём согласия + окно проверок — единственный видимый момент, профиль verify-profile); run_job (SRC_PARALLEL=3 вкладок, паузы 1500+джиттер, рестарты ≤2); verify_prices (VERIFY_PER_SOURCE=10, TABS=3, дедуп pageClaims, ранняя остановка ≥6 цен от ≥3 источников, page2 при ≥8).
- `src/registry.rs` — реестр магазинов (registry.json, формат helper.js, builtin+learned, stale 7 дней).
- `src/history.rs` — история 30 запросов + engines-статистика (history.json).
- `src/prices.rs` — история цен (prices.json, дедуп 10 мин, KEEP 40/4000) + Internet Archive CDX (archive.json, TTL 7 дней, retry 12 ч).
- `src/chrome_env.rs` — установка своего Chrome: только обычный Chrome с dl.google.com (Windows — MSI через `msiexec /a` + 7z-луковица (PATH/рядом с программой) + собственный разбор MSI как Compound File Binary с cab/7z/zip-декодерами; Linux — deb, ar+xz+tar, версия из control-файла), фазы download/unpack/verify, installed.json, приёмочный запуск, remove; find_system (фолбэк). Chrome for Testing не используется (договорённость с 4.0.1).
- `src/http_api.rs` — HTTP петли: все маршруты (/ping c features+history+engines+registry+browserInstall, /search с валидацией 28 источников, /job/:sid, /cancel, /geo Nominatim+кэш, /log GET+POST, /registry, /history, /shutdown, /browser*, статика UI, /status humanPage); Host-петля, CORS сайт+same-origin, 415/413/400, те же тексты ошибок — страница apps/web работает без изменений.
- `src/window.rs` (feature "window") — окно tao+wry: страница приложения в СОБСТВЕННОМ окне; клики по карточкам перехватываются и открываются В ОКНЕ (встроенный просмотрщик с плашкой «← назад к поиску»); окно проверок (антибот) — видимый Chrome на verify-profile. Без фичи — заглушки (CI).
- `src/main.rs` — вход: ключи → Helper → HTTP → окно.

### 2. Аудит Android-паритета — ПОЛНЫЙ СПИСОК 20 ПРОБЕЛОВ (см. android-parity-gaps.md)
### 3. Требования RuStore — собраны (см. rustore-requirements.md)
### 4. Окружение сборки в песочнице — `scripts/setup-rust-env.sh` (rust 1.100 + ~/libclang + ~/webkit; переменные PATH/LIBCLANG_PATH/PKG_CONFIG_PATH/LD_LIBRARY_PATH)

## Что НЕ доделано (продолжение с коммита cc99ce6)
1. **Тесты js-моста**: 2 падают при параллельном прогоне (fix: `--test-threads=1` или thread_local-контекст в тестах). Затем: cargo test зелёный целиком, smoke-тест HTTP API против страницы apps/web (сервер запускается `--no-window --no-browser`, curl-проверки маршрутов).
2. **Сборка бинарника с окном** (`cargo build --features window`): tao+wry линкуются (проверено в /tmp/wry-test), но полный бинарник не собирался; живой прогон окна — не делался (Xvfb).
3. **Android — 20 пробелов** (кэш, available/verifiedAt, ранняя остановка, дедуп, history/engines, /log POST, /geo, rates, SOCS+автоклик, параллельность, requeue, тайминги NAV 20 c/FEED, MAX_SOURCES 28, VERIFY_PER_SOURCE 10, diag, planner-тема реестра, карточки ВНУТРИ приложения вместо браузера, журнал-файл, cached-поле) — код не тронут, план в android-parity-gaps.md.
4. **Дизайн-варианты** — не начаты (мокапы/палитры в документ).
5. **RuStore-артефакты** — не начаты (политика RU, networkSecurityConfig вместо cleartext, листинг).
6. **Релиз 4.0.0** — не начат (CHANGELOG, version.json 4.0.0, workflows: сборка Rust windows/linux, метка).

## Как продолжить
- Рабочее дерево: /home/z/my-project/download/you.market (git-коммит cc99ce6 в my-project; upstream-клон /tmp/ymclone — не обновлялся).
- Сборка: `sh /home/z/my-project/scripts/setup-rust-env.sh` ставит переменные; `cargo build --lib` в apps/helper-rs.
- Ключевое архитектурное решение (утверждено пользователем): браузер — механизм; окно — своё (tao+wry); карточки — внутри окна; антибот — окно проверок; обход невидим; Node-версия helper.js остаётся эталоном контракта HTTP API.
