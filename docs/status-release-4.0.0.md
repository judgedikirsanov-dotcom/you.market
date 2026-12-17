# Статус релиза 4.0.0 (17.12.2026, финал сессии)

## Сделано и запушено на GitHub (b384a69, метка v4.0.0)
- Весь код 4.0.0 в main: Rust-ядро (apps/helper-rs, окно tao+wry), Android-паритет (476 проверок зелёные), RuStore-артефакты (privacy.html, networkSecurityConfig, листинг), дизайн-варианты (docs/design), версии 4.0.0 везде, CHANGELOG, workflows (Rust-сборки в ci.yml/release.yml, privacy.html в publish-web.yml), README.
- Пуш: main и метка v4.0.0 подтверждены ls-remote (b384a692).
- Все локальные тесты зелёные: web 173+331+95, bridge 35, helper Node 216+75, Android 476, выпуск 96.

## Что ещё выполняется на GitHub Actions (запущено меткой v4.0.0)
1. ci.yml (checks) — прогон тех же тестов на раннере.
2. release.yml: checks → helper (Rust: cargo build --release --features window на windows-latest и ubuntu-latest + cargo test + смоук HTTP API) → android (APK с ключом ANDROID_KEYSTORE если задан) → release (dist/ с fs-helper-windows-x64.zip, fs-helper-linux-x64.zip, fs-helper-android.apk, latest.json → gh release create).
3. publish-web.yml — сайт обновится до 4.0.0 + privacy.html (проверить: https://judgedikirsanov-dotcom.github.io/you.market/privacy.html).

На момент конца сессии workflows ещё работали (Rust-сборка на Windows идёт 15–30 мин). Сайт ещё отдавал 3.20.0 — это ожидаемо, пока publish-web не завершился.

## Как проверить после (следующее сообщение «продолжай» или вручную)
1. https://github.com/judgedikirsanov-dotcom/you.market/actions — все ли зелёные (release, ci, publish-web).
2. https://github.com/judgedikirsanov-dotcom/you.market/releases/tag/v4.0.0 — ассеты: fs-helper-windows-x64.zip, fs-helper-linux-x64.zip, fs-helper-android.apk, latest.json, bookmarklet.js.
3. Сайт: version.json → 4.0.0; /privacy.html → 200.
4. Если какой-то workflow упал: лог по ссылке в actions; типовые места — Rust-сборка (webkit2gtk-пакеты на Linux установлены шагом; Windows собирается без них), needle версии в make_release_dist (строка «4.0.0» должна найтись в бинарнике), smoke-шаг (curl /ping). Починить и перезапустить выпуск: workflow_dispatch release.yml с tag v4.0.0 (сценарий берётся из main).

## Оставшиеся работы вне релиза (не блокируют выпуск)
- Выбор дизайн-варианта (рекомендация — база «Витрины» + тёмная тема C) — ждёт решения пользователя.
- Подача в RuStore по docs/rustore-listing.md (нужен аккаунт разработчика, скриншоты после обновления дизайна, стабильный ключ ANDROID_KEYSTORE в секретах для обновлений поверх).
- Живые прогоны окна программы (tao+wry) на реальных Windows/Linux-машинах — в песочнице собрано и проверено линковкой/smoke, но экрана нет.
