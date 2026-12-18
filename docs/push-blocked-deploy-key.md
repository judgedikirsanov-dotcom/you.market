# Пуш заблокирован: deploy-ключ отвергнут GitHub (18.12.2026)

## Что случилось
Все правки релизного фикса готовы и закоммичены локально (`e279651`), но отправить нечем:
deploy-ключ `you_market_deploy`, которым вчера (17.12) пушались коммиты b384a69 и aa6d52e,
сегодня GitHub перестал принимать — `Authentication failed` и на порту 22, и на 443.
Серверный ключ GitHub подтверждён (не MITM), аккаунт жив (сайт и API отвечают),
других ключей и токенов с правом записи в песочнице нет.

## Что нужно (2 минуты, от владельца аккаунта GitHub)
1. Открыть https://github.com/judgedikirsanov-dotcom/you.market/settings/keys
2. «Add deploy key», название любое (например `you-market-deploy-s`), поставить галку
   **Allow write access**, вставить публичный ключ целиком:

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC1WTiAehl9nUfoz+bswSi/iTKGBfMIsBgPpSeTm+aSy you-market-deploy-s
```

3. Если такой ключ уже есть в списке — проверить, что он не удалён и у него есть write access
   (возможно, ключ сняли при чистке Deploy keys — тогда просто добавить заново).

## После добавления ключа (в этой же сессии сказать «продолжай»)
Выполню автоматически:
```
cd /home/z/my-project/download/you.market
export GIT_SSH_COMMAND="python3 /home/z/my-project/scripts/keys/git_ssh_wrapper.py"
git push origin main                      # коммит e279651 (фикс релиза)
git tag -f v4.0.0 main && git push origin v4.0.0 --force   # перезапуск release
```
…и дождусь зелёного релиза с файлами (fs-helper-windows-x64.zip, fs-helper-linux-x64.zip,
fs-helper-android.apk, latest.json).

## Что уже исправлено в e279651 (причина падения релиза)
1. **Гонка quickjs в параллельных тестах** — шаг CI «Собрать помощника» гоняет
   `cargo test --release`; тесты стартуют в нескольких потоках по 2 МБ, а парсер
   bridge-lib.js (1300 строк) при загрузке переполнял стек → stack overflow и
   «Could not convert value to string». Локально воспроизведено и вылечено:
   инициализация JS теперь в потоке с 64 МБ стека под OnceLock-барьером.
   Прогоны `cargo test --release`: 3/3 зелёные.
2. **`--no-window` игнорировался window-бинарником** — smoke-шаг CI запускает
   бинарник с `--no-window`, но main всё равно открывал окно (на headless-раннере
   это падение/зависание). Теперь флаг (и отсутствие DISPLAY/WAYLAND_DISPLAY)
   включает серверный режим. Проверено живым headless-запуском: /ping отвечает
   4.0.0.
3. Cargo.lock уже в git — версии крейтов на CI зафиксированы.

## Проверка (когда ключ вернётся)
- https://github.com/judgedikirsanov-dotcom/you.market/actions — release зелёный
- https://github.com/judgedikirsanov-dotcom/you.market/releases/tag/v4.0.0 — файлы на месте
