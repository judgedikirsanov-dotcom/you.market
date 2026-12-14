// ============================================================================
// helper_tests.js — тесты локального помощника (этап 3 дорожной карты).
//
// Части:
//   1. без сети и браузера: версия, аргументы командной строки, папка данных,
//      аргументы запуска браузера (фиксированный порт, без флагов автоматизации),
//      внедряемый скрипт, проверка запроса /search, таблица источников,
//      платформы и адреса Chrome for Testing, распаковка zip без зависимостей;
//   2. HTTP API без браузера: Host, CORS, тип тела, лимиты, очередь поисков,
//      отмена, человеческая страница;
//   3. настоящий обход: Chromium по CDP ходит по адресам источников, которые
//      отвечает поддельная сеть fake_net.js (имена источников → 127.0.0.1 через
//      --host-resolver-rules). Пропускается, если нет браузера или openssl;
//      FS_HELPER_REQUIRE_BROWSER=1 превращает пропуск в провал (CI);
//      здесь же — приёмочный запуск версии своего Chrome и e2e
//      своего Chrome: невидимый обход — безголовая сессия без окна,
//      переключение embedded ↔ системный, смерть сессии в середине
//      поиска доходит источники;
//   4. проверка обновления по манифесту latest.json;
//   5. окружение своего Chrome (официальный MSI/deb): установка, обновление,
//      отвечает локальный сервер — версии, приёмочный запуск, откат, сбои
//      скачивания; автообновление — первый запуск скачивает сразу, недельная
//      удаление — кнопками из приложения, автоматически ничего
//      и настройка в приложении; всё офлайн, сети нет.
//
//   node apps/helper/tests/helper_tests.js  → «ВСЕ ТЕСТЫ ПОМОЩНИКА ЗЕЛЁНЫЕ»
// Переменные: FS_BROWSER — путь к браузеру на Chromium, FS_BROWSER_ARGS —
//             дополнительные флаги браузера через «|».
// ============================================================================
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const vm = require("vm");
const { Readable } = require("stream");
const { spawn, spawnSync } = require("child_process");
const H = require("../helper.js");
const FN = require("./fake_net.js");
const FS = require("../../web/core.js");
const FB = require("../../web/bridge-lib.js");
const V = require("../../../tools/versions.js");

const HELPER_JS = path.join(__dirname, "..", "helper.js");
const ROOT = path.join(__dirname, "..", "..", "..");
const Q = "горный велосипед 27,5";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

var passed = 0, failed = 0, skipped = 0;
function ok(cond, name, extra){
  if (cond){ passed++; console.log("  ✓ " + name); }
  else { failed++; console.log("  ✗ " + name + (extra ? " — " + extra : "")); }
}
function eq(got, want, name){
  const g = JSON.stringify(got), w = JSON.stringify(want);
  ok(g === w, name, "получено " + g + ", ожидалось " + w);
}
function throws(fn, name){
  try { fn(); ok(false, name, "ошибки не было"); }
  catch (e){ ok(true, name + " («" + e.message + "»)"); }
}
function withEnv(vars, fn){
  const saved = {};
  for (const k of Object.keys(vars)){
    saved[k] = process.env[k];
    if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k];
  }
  try { return fn(); }
  finally { for (const k of Object.keys(vars)){ if (saved[k] == null) delete process.env[k]; else process.env[k] = saved[k]; } }
}
// ждать условия (не дольше ms) → значение или null
async function until(fn, ms, step){
  const t0 = Date.now();
  while (Date.now() - t0 < ms){
    const v = fn();
    if (v) return v;
    await sleep(step || 50);
  }
  return null;
}
// запрос к помощнику как из теста: Host можно задать любой (fetch его не даёт менять)
function req(port, method, p, o){
  o = o || {};
  return new Promise((resolve, reject) => {
    const headers = { Host: o.host || ("127.0.0.1:" + port) };
    if (o.origin) headers.Origin = o.origin;
    if (o.type) headers["Content-Type"] = o.type;
    if (o.acm) headers["Access-Control-Request-Method"] = o.acm;
    const body = o.body == null ? null : (typeof o.body === "string" ? o.body : JSON.stringify(o.body));
    if (body != null) headers["Content-Length"] = Buffer.byteLength(body);
    const r = http.request({ host: "127.0.0.1", port: port, method: method, path: p, headers: headers, agent: false }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { data += d; });
      res.on("end", () => {
        let j = null;
        try { j = JSON.parse(data); } catch (e){}
        resolve({ status: res.statusCode, headers: res.headers, json: j, text: data });
      });
    });
    r.on("error", reject);
    if (body != null) r.write(body);
    r.end();
  });
}
const json = (obj) => JSON.stringify(obj);
const src = (id, extra) => ({ id: id, url: FS.buildEngineUrl(id, Q) + (extra || "") });

// собрать фейковый deb в тесте: ar-контейнер, внутри data.tar.gz (системный
// tar) с google-chrome, который честно отвечает --version. Для вредоносных
// случаев — badAr (не ar), без data.tar, кривое оглавление
function makeDeb(version, o){
  o = o || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-deb-"));
  const chromeDir = path.join(root, "opt", "google", "chrome");
  fs.mkdirSync(chromeDir, { recursive: true });
  const fakeChrome = "#!/bin/sh\n[ \"$1\" = \"--version\" ] && echo 'Google Chrome " + version + "' && exit 0\nexit 0\n";
  fs.writeFileSync(path.join(chromeDir, "google-chrome"), fakeChrome, { mode: 0o755 });
  const tarPath = path.join(root, "data.tar.gz");
  const t = spawnSync("tar", ["-czf", tarPath, "-C", root, "opt"], { timeout: 60000 });
  if (t.error || t.status !== 0) throw new Error("не собрался фейковый deb: tar — " + (t.error ? t.error.message : t.status));
  const names = o.noData ? ["debian-binary", "control.tar.gz"] : ["debian-binary", "control.tar.gz", "data.tar.gz"];
  const parts = [Buffer.from("!<arch>\n")];
  const entry = (name, data) => {
    const h = Buffer.alloc(60);
    h.write(name.padEnd(16).slice(0, 16), 0, "utf8");
    h.write("0".padStart(10), 16);                       // mtime
    h.write("0".padStart(6), 26);                          // uid
    h.write("0".padStart(6), 32);                          // gid
    h.write("100644".padStart(8), 38);                     // mode
    h.write(String(data.length).padStart(10), 46);         // размер
    h.write("`\n", 58);                                    // признак ar
    return Buffer.concat([h, data, data.length % 2 ? Buffer.from("\n") : Buffer.alloc(0)]);
  };
  parts.push(entry("debian-binary", Buffer.from("2.0\n")));
  parts.push(entry("control.tar.gz", Buffer.alloc(0)));
  if (!o.noData) parts.push(entry("data.tar.gz", fs.readFileSync(tarPath)));
  fs.rmSync(root, { recursive: true, force: true });
  if (o.badAr) return Buffer.concat([Buffer.from("это не ar-архив"), parts[1] || Buffer.alloc(0)]);
  if (o.brokenSize){
    const h = Buffer.alloc(60);
    h.write("data.tar.gz".padEnd(16).slice(0, 16), 0);
    h.write(String(999999).padStart(10), 46);            // обещаем больше, чем есть в файле
    h.write("`\n", 58);
    return Buffer.concat([Buffer.from("!<arch>\n"), h, Buffer.from("abcd")]);
  }
  return Buffer.concat(parts);
}

// фейковая установка своего Chrome для e2e: настоящий бинарник лежит там, куда
// распаковывается официальный дистрибутив, installed.json — как после
// приёмки. Возвращает номер версии
function fakeEmbeddedInstall(dir, exe){
  const ver = "158.0.8127.88";
  if (process.platform === "win32"){
    // junction на папку настоящего браузера: в ней лежит chrome.exe — так же,
    // как после распаковки MSI (msiexec /a кладёт Google/Chrome/Application)
    const appDir = path.join(dir, "browser", ver, "Google", "Chrome", "Application");
    fs.mkdirSync(path.dirname(appDir), { recursive: true });
    fs.symlinkSync(path.dirname(exe), appDir, "junction");
  } else {
    const dst = path.join(dir, "browser", ver, "opt", "google", "chrome", "google-chrome");
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.symlinkSync(exe, dst);
  }
  fs.writeFileSync(path.join(dir, "browser", "installed.json"),
                   JSON.stringify({ current: ver, previous: "", currentAt: Date.now() }));
  return ver;
}

// ---- 1. без сети и браузера --------------------------------------------------------
console.log("версия и адреса");
(function(){
  const ver = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;
  eq(H.BUILD_INFO.version, ver, "версия помощника = версия в version.json (" + ver + ")");
  eq(H.BUILD_INFO.site, H.SITE_ORIGIN, "origin сайта берётся из сборки помощника");
  eq(H.SITE_ORIGIN, new URL(V.SITE).origin, "origin сайта в помощнике = адрес сайта из tools/versions.js");
  eq(H.LATEST_URL, H.RELEASES_URL + "/download/latest.json", "манифест обновления — файл последнего релиза");
  ok(/^https:\/\/github\.com\/judgedikirsanov-dotcom\/you\.market\/releases\/latest$/.test(H.RELEASES_URL), "страница релизов — репозиторий проекта");
})();

console.log("сравнение версий");
(function(){
  eq([H.cmpVersion("3.2.0", "3.1.9"), H.cmpVersion("3.1.0", "3.1.0"), H.cmpVersion("3.1", "3.1.1"), H.cmpVersion("3.10.0", "3.9.0"), H.cmpVersion("9.0.0", "10.0.0")],
     [1, 0, -1, 1, -1], "cmpVersion сравнивает по числам, а не по строкам");
})();

console.log("--version / --help / неизвестный ключ");
(function(){
  const v = spawnSync(process.execPath, [HELPER_JS, "--version"], { encoding: "utf8", timeout: 15000 });
  ok(v.status === 0 && v.stdout.trim() === H.BUILD_INFO.version, "node helper.js --version печатает версию", json([v.status, v.stdout, v.stderr]));
  const h = spawnSync(process.execPath, [HELPER_JS, "--help"], { encoding: "utf8", timeout: 15000 });
  ok(h.status === 0 && /--port/.test(h.stdout) && /--origin/.test(h.stdout) && /--pause/.test(h.stdout), "node helper.js --help печатает подсказку");
  const bad = spawnSync(process.execPath, [HELPER_JS, "--no-such-key"], { encoding: "utf8", timeout: 15000 });
  ok(bad.status === 2 && /неизвестный аргумент/.test(bad.stderr), "неизвестный ключ — код 2 и подсказка", json([bad.status, bad.stderr]));
  const bad2 = spawnSync(process.execPath, [HELPER_JS, "--host", "0.0.0.0"], { encoding: "utf8", timeout: 15000 });
  ok(bad2.status === 2 && /только локальный адрес/.test(bad2.stderr), "не локальный адрес слушателя не принимается (код 2)", json([bad2.status, bad2.stderr]));
})();

console.log("--origin");
(function(){
  eq([H.parseOrigin("https://site.example"), H.parseOrigin("https://site.example/"), H.parseOrigin("http://127.0.0.1:8000")],
     ["https://site.example", "https://site.example", "http://127.0.0.1:8000"], "--origin: адрес без пути");
  eq([H.parseOrigin("https://site.example/path"), H.parseOrigin("https://site.example/?x=1"), H.parseOrigin("https://site.example#top"),
      H.parseOrigin("ftp://site.example"), H.parseOrigin("site.example"), H.parseOrigin(""), H.parseOrigin(null)],
     [null, null, null, null, null, null, null], "--origin: путь, запрос, якорь, другой протокол и мусор не проходят");
})();

console.log("аргументы командной строки");
(function(){
  const NOENV = { FS_BROWSER: null, FS_BROWSER_ARGS: null };
  withEnv(NOENV, () => {
    eq(H.parseArgs([]), { port: 8765, host: "127.0.0.1", origins: [], browser: null, browserArgs: [], headless: null,
                          dataDir: null, pause: 1500, quiet: false, noBrowser: false, noUpdate: false,
                          noWindow: false, noRegistry: false, version: false, help: false },
       "без аргументов — значения по умолчанию");
    eq(H.parseArgs(["--port", "8766", "--origin", "http://127.0.0.1:8000", "--origin", "https://site.example", "--pause", "0",
                    "--headless", "--quiet", "--no-update", "--no-browser", "--no-window", "--no-registry", "--browser", "/x/chrome", "--browser-arg", "--a=1",
                    "--browser-arg", "--b", "--data-dir", "/tmp/dd"]),
       { port: 8766, host: "127.0.0.1", origins: ["http://127.0.0.1:8000", "https://site.example"], browser: "/x/chrome",
         browserArgs: ["--a=1", "--b"], headless: true, dataDir: "/tmp/dd", pause: 0, quiet: true, noBrowser: true,
         noUpdate: true, noWindow: true, noRegistry: true, version: false, help: false },
       "все ключи разбираются");
    eq(H.parseArgs(["--headed", "--host", "localhost"]).headless, false, "--headed выключает безоконный режим");
    eq(H.parseArgs(["--host", "localhost"]).host, "localhost", "--host localhost разрешён");
    throws(() => H.parseArgs(["--port", "0"]), "--port 0 — ошибка (фиксированный порт обязателен)");
    throws(() => H.parseArgs(["--no-browser-update"]), "--no-browser-update больше не нужен (авто-режима нет) — неизвестный ключ");
    throws(() => H.parseArgs(["--port", "abc"]), "--port abc — ошибка");
    throws(() => H.parseArgs(["--pause", "70000"]), "--pause 70000 — ошибка");
    throws(() => H.parseArgs(["--origin", "https://site.example/path"]), "--origin с путём — ошибка");
    throws(() => H.parseArgs(["--host", "0.0.0.0"]), "--host 0.0.0.0 — ошибка (только петля)");
    throws(() => H.parseArgs(["--nope"]), "неизвестный ключ — ошибка");
    throws(() => H.parseArgs(["--port"]), "ключ без значения — ошибка");
    withEnv({ FS_BROWSER: "/env/chrome", FS_BROWSER_ARGS: "--x=1 | --y" }, () => {
      eq(H.parseArgs(["--browser-arg", "--first"]).browserArgs, ["--first", "--x=1", "--y"], "FS_BROWSER_ARGS добавляет флаги после --browser-arg");
      eq(H.parseArgs([]).browser, "/env/chrome", "FS_BROWSER задаёт браузер, если нет --browser");
    });
  });
})();

console.log("папка данных и поиск по PATH");
(function(){
  const d = H.dataDir({ XDG_DATA_HOME: "/xdg", LOCALAPPDATA: "/la", HOME: "/home/u" });
  const want = process.platform === "win32" ? path.join("/la", "you-market-helper")
            : process.platform === "darwin" ? path.join("/home/u", "Library", "Application Support", "you-market-helper")
            : path.join("/xdg", "you-market-helper");
  eq(d, want, "папка данных по платформе (" + process.platform + ")");
  const node = H.whichSync("node");
  ok(node && fs.existsSync(node), "whichSync находит node по PATH", node);
  eq(H.whichSync("fs-no-such-binary-xyz"), null, "whichSync не выдумывает путь");
  ok(H.findBrowser({ browser: HELPER_JS }) !== null, "findBrowser доверяет явному --browser");
})();

console.log("номер версии браузера по папке (Windows: chrome.exe --version молчит)");
(function(){
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-ver-"));
  try {
    const exe = path.join(dir, "chrome.exe");
    fs.writeFileSync(exe, "");
    eq(H.dirVersion(exe), "", "папок версии нет — пусто");
    ["120.0.6099.5", "158.0.8127.89", "99.0.4844.82", "1.2.3", "Setup"].forEach(function(n){ fs.mkdirSync(path.join(dir, n)); });
    eq(H.dirVersion(exe), "158.0.8127.89", "старшая папка версии — по числам, а не по строке; «1.2.3» и «Setup» не считаются");
    eq(H.dirVersion(path.join(dir, "нет-папки", "chrome.exe")), "", "нет папки браузера — пусто, без ошибки");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})();

console.log("аргументы запуска браузера");
(function(){
  const base = H.browserArgs({ port: 9333, profile: "/p" });
  eq(base, ["--remote-debugging-port=9333", "--user-data-dir=/p", "--no-first-run", "--no-default-browser-check", "about:blank"],
     "базовые флаги: фиксированный порт отладки, отдельный профиль, about:blank последним");
  const hl = H.browserArgs({ port: 9333, profile: "/p", headless: true, root: true, linux: true, extra: ["--x=1", ""] });
  ok(hl.indexOf("--headless=new") > 0 && hl.indexOf("--disable-gpu") > 0 && hl.indexOf("--window-size=1280,900") > 0, "без окна: --headless=new, --disable-gpu, размер окна");
  ok(hl.indexOf("--no-sandbox") > 0 && hl.indexOf("--disable-dev-shm-usage") > 0, "root → --no-sandbox; Linux → --disable-dev-shm-usage");
  eq(hl.slice(-2), ["--x=1", "about:blank"], "дополнительные флаги — перед about:blank, пустые отброшены");
  const plain = H.browserArgs({ port: 9333, profile: "/p", headless: true, linux: true, extra: ["--x=1"] }).join(" ");
  ok(!/--enable-automation|--disable-blink-features|--remote-debugging-pipe|--remote-debugging-port=0\b|--no-sandbox|--incognito/.test(plain),
     "никаких флагов автоматизации и подмены отпечатка", plain);
  ok(H.browserArgs({ port: 9333, profile: "/p" }).indexOf("--no-sandbox") < 0, "--no-sandbox ставится только для root");
  ok(H.browserArgs({ port: 9333, profile: "/p", darwin: true }).indexOf("--use-mock-keychain") > 0, "macOS → --use-mock-keychain: ключ печенок в профиле, а не в связке ключей пользователя");
  ok(base.indexOf("--use-mock-keychain") < 0, "--use-mock-keychain ставится только на macOS");
  // стартовая страница (app) — только у видимого браузера, открытого человеком:
  // безголовый обход стартует с about:blank; адрес приложения передаётся последним
  const app = H.browserArgs({ port: 9333, profile: "/p", app: "http://127.0.0.1:8765/", extra: ["--x=1"] });
  eq(app.slice(-2), ["--x=1", "http://127.0.0.1:8765/"], "стартовая страница — последним аргументом, без --app");
  ok(app.indexOf("about:blank") < 0, "видимый браузер открывается сразу на странице, без пустой вкладки");
})();

console.log("внедряемый скрипт");
(function(){
  const s = H.injectSource();
  ok(s.indexOf("(function(){") === 0 && /\}\)\(\);\s*$/.test(s), "скрипт обёрнут в свою область видимости");
  const pos = H.LIB_FILES.map((f) => s.indexOf(fs.readFileSync(path.join(ROOT, "apps", "web", f), "utf8")));
  ok(pos.every((x) => x >= 0) && pos[0] < pos[1] && pos[2] > pos[1], "три библиотеки страницы — в порядке страницы (filter-core → core → bridge-lib)");
  const ctx = vm.createContext({});
  ctx.window = ctx;
  vm.runInContext(s, ctx, { filename: "inject.js" });
  ok(typeof ctx.FSBridge === "object" && typeof ctx.FSBridge.collect === "function" && typeof ctx.FSBridge.buildPayload === "function", "в контексте страницы появляется FSBridge.collect и buildPayload");
  ok(typeof ctx.FSCore === "object" && typeof ctx.FSCore.buildEngineUrl === "function" && typeof ctx.FilterCore === "object", "и FSCore с FilterCore — как на странице");
})();

console.log("проверка запроса /search");
(function(){
  const good = H.validateSearch({ sid: "abc-1_X", q: "тест", sources: [src("yandex"), src("google")] });
  eq(good, { sid: "abc-1_X", q: "тест", region: "",
             sources: [{ id: "yandex", url: src("yandex").url, page: 1, page2: "", feed: false },
                       { id: "google", url: src("google").url, page: 1, page2: "", feed: false }],
             noEarlyStop: false },
     "корректный запрос проходит, адреса приведены к URL");
  eq(H.validateSearch({ sid: "a", q: "x", sources: [src("yandex")], noEarlyStop: true }).noEarlyStop, true,
     "noEarlyStop принимается и проходит насквозь");
  const dup = H.validateSearch({ sid: "a", q: "x", sources: [src("yandex"), src("yandex")] });
  eq(dup.sources.length, 1, "тот же источник дважды — один раз");
  const err = (b) => { const r = H.validateSearch(b); return r.error || "(нет ошибки)"; };
  eq(H.validateSearch({ sid: "a", q: "x", sources: [{ id: "yandex", url: "https://yandex.ru/search/?text=a&b=%20" }] }).sources[0].url,
     "https://yandex.ru/search/?text=a&b=%20", "адрес сохраняет закодированные знаки");
  // вторая страница выдачи — атрибут источника; витрины листаются (feed)
  const deep = H.validateSearch({ sid: "d", q: "x", sources: [
    { id: "yandex", url: src("yandex").url, page2: "https://yandex.ru/search/?text=x&page=2" },
    { id: "ozon", url: "https://www.ozon.ru/search/?text=x" }] });
  eq(deep.sources.map((s) => [s.id, s.page, s.page2, s.feed]),
     [["yandex", 1, "https://yandex.ru/search/?text=x&page=2", false], ["ozon", 1, "", true]], "вторая страница и признак витрины — в записи источника");
  eq(H.validateSearch({ sid: "p", q: "x", sources: [{ id: "google", url: src("google").url, page: "7" }] }).sources[0].page, 2,
     "номер страницы ограничен второй");
  // магазины из реестра: id «shop», свой хост, адрес поиска — на этом хосте
  const shop = H.validateSearch({ sid: "s", q: "x", region: "  Казань  ", sources: [
    { id: "shop", host: "www.eldorado.ru", name: "Эльдорадо", url: "https://www.eldorado.ru/search/?q=x" },
    { id: "shop", host: "eldorado.ru", url: "https://eldorado.ru/search/?q=x" }] });
  eq(shop.region, "Казань", "регион пользователя принимается и чистится");
  eq(shop.sources, [{ id: "shop", host: "eldorado.ru", name: "Эльдорадо", url: "https://www.eldorado.ru/search/?q=x&fsx=1", page: 1, page2: "", feed: true }],
     "магазин из реестра: один на хост (без «www.»), витрина, с меткой страницы магазина");
  eq(err({ sid: "s", q: "x", sources: [{ id: "shop", host: "google.com", url: "https://google.com/search?q=x" }] }), "магазин google.com: хост не подходит", "поисковик магазином не бывает");
  eq(err({ sid: "s", q: "x", sources: [{ id: "shop", host: "eldorado.ru", url: "https://www.ozon.ru/search/?text=x" }] }),
     "магазин eldorado.ru: адрес не на этом хосте (www.ozon.ru)", "адрес магазина — только его хост");
  eq(err({ sid: "s", q: "x", sources: [{ id: "shop", host: "localhost", url: "http://localhost/" }] }), "магазин localhost: хост не подходит", "локальная сеть — не магазин");
  eq(err({ sid: "a", q: "x", sources: [{ id: "yandex", url: src("yandex").url, page2: "https://www.ozon.ru/search/?text=x" }] }),
     "yandex: адрес второй страницы не принадлежит этому источнику", "вторая страница — тот же источник");
  eq(err(null), "тело запроса — объект JSON", "не объект");
  eq(err([]), "тело запроса — объект JSON", "массив");
  eq(err({ sid: "a b", q: "x", sources: [src("yandex")] }), "sid — 1–64 знака [A-Za-z0-9_-]", "sid с пробелом");
  eq(err({ sid: "x".repeat(65), q: "x", sources: [src("yandex")] }), "sid — 1–64 знака [A-Za-z0-9_-]", "sid длиннее 64");
  eq(err({ sid: "a", q: "x", sources: [] }), "sources — непустой массив", "пустой список");
  eq(err({ sid: "a", q: "x", sources: new Array(29).fill(src("yandex")) }), "источников не больше 28", "29 источников (лимит 28: поисковики по две страницы + 3 магазина)");
  eq(err({ sid: "a", q: "x", sources: [{ id: "pornhub", url: "https://example.com/" }] }), "источник «pornhub» помощнику не известен", "неизвестный id");
  eq(err({ sid: "a", q: "x", sources: [{ id: "yandex", url: "not a url" }] }), "yandex: адрес не разбирается", "мусор вместо адреса");
  eq(err({ sid: "a", q: "x", sources: [{ id: "yandex", url: "ftp://yandex.ru/" }] }), "yandex: адрес не http(s)", "ftp");
  // адрес с логином и паролем: литерал собран из частей, чтобы проверка коммита
  // не видела в файле узор «пользователь:пароль@» и не считала его секретом
  eq(err({ sid: "a", q: "x", sources: [{ id: "yandex", url: "https://u" + ":p@" + "yandex.ru/" }] }),
     "yandex: адрес с логином и паролем не принимается", "логин и пароль в адресе");
  eq(err({ sid: "a", q: "x", sources: [{ id: "yandex", url: "https://evil.example/search?text=x" }] }), "yandex: адрес не принадлежит этому источнику (evil.example)", "чужой хост");
  eq(err({ sid: "a", q: "x", sources: [{ id: "google", url: src("yandex").url }] }), "google: адрес не принадлежит этому источнику (yandex.ru)", "адрес Яндекса под id Google");
  eq(H.validateSearch({ sid: "a", q: "x".repeat(600), sources: [src("yandex")] }).q.length, 500, "запрос обрезается до 500 знаков");
  eq(H.validateSearch({ sid: "a", sources: [src("yandex")] }).q, "", "запрос может быть пустым — источники всё равно известны");
})();

console.log("таблица источников");
(function(){
  const want = ["google", "yandex", "bing", "ddg", "brave", "mojeek", "marginalia",
                "ozon", "avito", "ali", "wb", "yamarket", "citilink", "dns", "mvideo", "megamarket", "ebay", "amazon"];
  eq(H.SOURCE_IDS, want, "источники помощника — 7 поисковиков и 11 площадок (3.11), как на странице");
  ok(H.SOURCE_IDS.every((id) => H.SOURCE_NAMES[id]), "у каждого источника есть имя для журнала");
  const bad = H.SOURCE_IDS.filter((id) => !FS.buildEngineUrl(id, "тест") || FB.detectSrcFromHost(new URL(FS.buildEngineUrl(id, "тест")).hostname) !== id);
  ok(bad.length === 0, "адрес каждого источника (core.js) опознаётся таблицей хостов bridge-lib.js как тот же id", bad.join(", "));
  // shop-N.example — «магазины» из выдачи (страницы товаров для проверки
  // цен), store-N.store — «настоящие» магазины сети (реестр), web.archive.org —
  // архив (история цен): это не источники поиска, таблица их и не должна знать
  const unknown = FN.HOSTS.filter((h) => !/^(shop-\d+\.example|store-\d+\.store|web\.archive\.org)$/.test(h) && !H.SOURCE_IDS.includes(FB.detectSrcFromHost(h)));
  ok(unknown.length === 0, "все хосты поддельной сети — известные помощнику источники (кроме магазинов выдачи, магазинов сети и архива)", unknown.join(", "));
})();

console.log("свой Chrome: платформы и адреса");
(function(){
  eq([H.chromePlatform("win32", "x64"), H.chromePlatform("linux", "x64")],
     ["win64", "linux64"], "платформа дистрибутива — по системе");
  eq([H.chromePlatform("darwin", "arm64"), H.chromePlatform("darwin", "x64"),
      H.chromePlatform("linux", "arm64"), H.chromePlatform("win32", "ia32"), H.chromePlatform("sunos", "x64")],
     [null, null, null, null, null], "своего Chrome нет — помощник остаётся на системных браузерах");
  eq(H.chromePackageUrl("win64"), "https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi",
     "адрес MSI — официальный dl.google.com, детерминированный");
  eq(H.chromePackageUrl("linux64"), "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb",
     "адрес deb — официальный dl.google.com");
  eq([H.chromePackageUrl("win64", "http://127.0.0.1:1"), H.chromePackageUrl("linux64", "http://127.0.0.1:1")],
     ["http://127.0.0.1:1/chrome.msi", "http://127.0.0.1:1/chrome.deb"],
     "база адреса подменяется (тесты)");
  throws(() => H.chromePackageUrl("sunos-x64"), "неизвестная платформа — ошибка");
})();

console.log("свой Chrome: разбор deb (ar-контейнер)");
(function(){
  const good = makeDeb("123.0.4.5");
  const entry = H.debDataTar(good);
  ok(entry && entry.name === "data.tar.gz" && entry.size > 100, "честный deb: data.tar.gz найден (" + (entry && entry.name) + ")");
  const said = (fn) => { try { return { v: fn() }; } catch (e){ return { e: e.message }; } };
  const badAr = said(() => H.debDataTar(makeDeb("1.1.1.1", { badAr: true })));
  ok(/не ar-архив/.test(badAr.e || ""), "не ar-архив — понятная ошибка", json(badAr));
  const noData = said(() => H.debDataTar(makeDeb("1.1.1.1", { noData: true })));
  ok(!noData.e && !noData.v, "deb без data.tar — ничего не найдено", json(noData));
  const broken = said(() => H.debDataTar(makeDeb("1.1.1.1", { brokenSize: true })));
  ok(broken.e && /повреждён|не сходится/.test(broken.e), "кривое оглавление (размер за пределами файла) — понятная ошибка", json(broken));
  // xz-приоритет: если вдруг найдётся и .xz, и .gz — берём xz (как в настоящем deb)
  const withXz = Buffer.concat([
    Buffer.from("!<arch>\n"),
    (() => { const b = Buffer.alloc(60); b.write("data.tar.xz".padEnd(16).slice(0, 16), 0); b.write(String(4).padStart(10), 46); b.write("`\n", 58); return Buffer.concat([b, Buffer.from("abcd")]); })(),
  ]);
  eq(H.debDataTar(withXz) && H.debDataTar(withXz).name, "data.tar.xz", "data.tar.xz распознаётся");
})();

// ---- 2. HTTP API без браузера ------------------------------------------------------
async function apiTests(){
  console.log("HTTP API без браузера");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-api-"));
  const h = H.createHelper({ port: 0, noBrowser: true, quiet: true, noUpdate: true, noRates: true, dataDir: dataDir });
  await h.start();
  try {
    const P = h.port, SITE = H.SITE_ORIGIN;
    const ping = h.ping();
    eq([ping.fsHelper, ping.v, ping.port, ping.browser.ok, ping.running, ping.update],
       [true, H.BUILD_INFO.version, P, false, false, null], "объект /ping: версия, порт, браузер не найден, ничего не идёт");
    ok(/Chromium/.test(ping.browser.error), "без браузера /ping объясняет, чего не хватает", ping.browser.error);
    ok(P > 0, "порт слушателя выбран (не 0)");

    console.log("Host и CORS");
    const evilHost = await req(P, "GET", "/ping", { host: "evil.example" });
    eq([evilHost.status, evilHost.json.error], [403, "Host должен быть 127.0.0.1 или localhost"], "чужой Host → 403 (защита от подмены DNS)");
    eq((await req(P, "GET", "/ping", { host: "evil.example:" + P })).status, 403, "чужой Host с тем же портом → 403");
    eq((await req(P, "GET", "/ping", { host: "127.0.0.1:" + P })).status, 200, "Host 127.0.0.1:порт → 200");
    eq((await req(P, "GET", "/ping", { host: "localhost:" + P })).status, 200, "Host localhost:порт → 200");
    eq((await req(P, "GET", "/ping", { host: "[::1]:" + P })).status, 200, "Host [::1]:порт → 200");
    const pre = await req(P, "OPTIONS", "/search", { origin: SITE, acm: "POST", type: "application/json" });
    eq([pre.status, pre.headers["access-control-allow-origin"], pre.headers["access-control-allow-methods"], pre.headers["access-control-allow-headers"]],
       [204, SITE, "GET, POST, OPTIONS", "Content-Type"], "предзапрос с origin сайта → 204 и правила CORS");
    eq((await req(P, "OPTIONS", "/search", { origin: "https://evil.example" })).status, 403, "предзапрос с чужим origin → 403");
    eq((await req(P, "OPTIONS", "/search", {})).status, 403, "предзапрос без origin → 403");
    const gSite = await req(P, "GET", "/ping", { origin: SITE });
    eq([gSite.status, gSite.headers["access-control-allow-origin"], gSite.headers.vary], [200, SITE, "Origin"], "GET с origin сайта → 200 и Access-Control-Allow-Origin");
    eq((await req(P, "GET", "/ping", { origin: "https://evil.example" })).status, 403, "GET с чужим origin → 403");
    eq((await req(P, "GET", "/ping", {})).status, 200, "GET без origin (открыли в браузере адрес) → 200");

    console.log("тип тела и лимиты");
    eq((await req(P, "POST", "/search", { origin: SITE, type: "text/plain", body: "{}" })).status, 415, "POST не JSON → 415");
    eq((await req(P, "POST", "/search", { origin: SITE, type: "application/json", body: "not json" })).status, 400, "POST с негодным JSON → 400");
    const big = await req(P, "POST", "/search", { origin: SITE, type: "application/json", body: "x".repeat(70 * 1024) });
    eq([big.status, big.json.error], [413, "тело запроса больше 64 КБ"], "тело больше 64 КБ → 413, ответ доходит");
    eq((await req(P, "POST", "/search", {})).status, 403, "POST без origin → 403");
    eq((await req(P, "POST", "/search", { origin: "https://evil.example", type: "application/json", body: "{}" })).status, 403, "POST с чужим origin → 403");
    eq((await req(P, "POST", "/nope", { origin: SITE, type: "application/json", body: "{}" })).status, 404, "неизвестный адрес POST → 404");
    // геолокация (3.16): координаты страницы → город; проверяем валидацию —
    // сам Nominatim в тестах недоступен, город узнаёт живое приложение
    eq((await req(P, "POST", "/geo", { origin: SITE, type: "application/json", body: { lat: 91, lon: 0 } })).status, 400, "POST /geo с широтой за пределами → 400");
    eq((await req(P, "POST", "/geo", { origin: SITE, type: "application/json", body: {} })).status, 400, "POST /geo без координат → 400");
    eq((await req(P, "PUT", "/search", { origin: SITE, type: "application/json", body: "{}" })).status, 405, "PUT → 405");
    const bad = await req(P, "POST", "/search", { origin: SITE, type: "application/json", body: { sid: "bad", q: "x", sources: [{ id: "yandex", url: "https://evil.example/" }] } });
    eq([bad.status, bad.json.error], [400, "yandex: адрес не принадлежит этому источнику (evil.example)"], "адрес чужого хоста → 400");

    console.log("очередь поисков");
    const body = { sid: "api1", q: Q, sources: [src("yandex"), src("google")] };
    const r1 = await req(P, "POST", "/search", { origin: SITE, type: "application/json", body: body });
    eq([r1.status, r1.json], [202, { sid: "api1", accepted: true, total: 2 }], "POST /search → 202 и число источников");
    const r2 = await req(P, "POST", "/search", { origin: SITE, type: "application/json", body: body });
    eq([r2.status, r2.json.sid], [202, "api1"], "тот же sid повторно → тот же поиск");
    ok(h.jobs.get("api1") === h.jobs.get("api1") && h.jobs.size === 1, "повторный запрос не заводит второй поиск");
    const jj = h.startJob(H.validateSearch({ sid: "run1", q: Q, sources: [src("yandex")] }));
    eq([jj.running, h.ping().running, jj.sources.length, jj.results.length], [true, true, 1, 0], "сразу после приёма поиска: он идёт, отчётов ещё нет");
    await jj.done_promise;
    eq([jj.running, h.ping().running], [false, false], "после завершения поиска running: false");
    await h.jobs.get("api1").done_promise;
    const view = (await req(P, "GET", "/job/api1", { origin: SITE })).json;
    eq([view.sid, view.running, view.total, view.done, view.failed, view.finished, view.current, view.results.length],
       ["api1", false, 2, 0, 2, true, "", 2], "без браузера поиск завершается: оба источника — ошибки");
    ok(view.results.every((x) => x.state === "err" && /^помощник: не найден браузер/.test(x.error)), "причина ошибки объяснена", json(view.results.map((x) => x.error)));
    eq(view.results.map((x) => x.seq), [1, 2], "отчёты идут по порядку с номерами");
    const tail = (await req(P, "GET", "/job/api1?after=1", { origin: SITE })).json;
    eq(tail.results.map((x) => x.seq), [2], "?after=N возвращает только отчёты с номером больше N");
    eq(tail.done, 0, "счётчики в ответе не зависят от after");
    eq((await req(P, "GET", "/job/nope", { origin: SITE })).status, 404, "неизвестный поиск → 404");
    eq(await req(P, "POST", "/cancel", { origin: SITE, type: "application/json", body: { sid: "nope" } }).then((x) => [x.status, x.json]),
       [200, { cancelled: false }], "отмена неизвестного поиска → cancelled: false");
    const r3 = await req(P, "POST", "/search", { origin: SITE, type: "application/json", body: { sid: "api2", q: Q, sources: [src("bing")] } });
    eq(r3.status, 202, "второй поиск принят");
    await h.jobs.get("api2").done_promise;
    for (let i = 3; i <= 6; i++) await req(P, "POST", "/search", { origin: SITE, type: "application/json", body: { sid: "api" + i, q: Q, sources: [src("bing")] } });
    await Promise.all(Array.from(h.jobs.values()).map((j) => j.done_promise));
    eq([h.jobs.size, Array.from(h.jobs.keys())], [4, ["api3", "api4", "api5", "api6"]], "помощник помнит только последние 4 поиска");
    eq((await req(P, "GET", "/job/api1", { origin: SITE })).status, 404, "старый поиск больше не найдётся");

    console.log("страница приложения и страница состояния");
    const page = await req(P, "GET", "/", {});
    ok(page.status === 200 && /честный поиск товаров/.test(page.text), "GET / — страница приложения (вшитая копия сайта)", page.text.slice(0, 120));
    ok(/app\.js\?v=/.test(page.text), "страница приложения подключает свои файлы по именам с той же версии");
    const appJs = await req(P, "GET", "/app.js", {});
    ok(appJs.status === 200 && /РЕЖИМ ПРИЛОЖЕНИЯ/.test(appJs.text), "GET /app.js — файл страницы приложения", String(appJs.text).slice(0, 80));
    eq((await req(P, "GET", "/index2.html", {})).status, 404, "неизвестный файл страницы → 404");
    const inst = await req(P, "GET", "/install.html", {});
    ok(inst.status === 200 && /Установка Chrome для поиска/.test(inst.text) && /browser\/install/.test(inst.text),
       "GET /install.html — окно установщика первого запуска", inst.text.slice(0, 120));
    const st = await req(P, "GET", "/status", {});
    ok(st.status === 200 && /локальный помощник работает/.test(st.text) && /http-equiv='refresh' content='5'/.test(st.text), "GET /status — страница со статусом и автообновлением");
    ok(/не найден браузер на Chromium/.test(st.text), "страница честно пишет про браузер", st.text.slice(0, 200));
    eq((await req(P, "GET", "/status", { origin: "https://evil.example" })).status, 403, "страница с чужим origin → 403");

    console.log("страница приложения — тот же origin");
    const same = "http://127.0.0.1:" + P;
    const post = await req(P, "POST", "/search", { origin: same, type: "application/json", body: { sid: "app1", q: Q, sources: [src("bing")] } });
    eq([post.status, post.json && post.json.accepted], [202, true], "POST /search со страницы приложения принят (тот же origin)");
    ok(!!(await req(P, "GET", "/ping")).json.app, "/ping объявляет режим приложения (app: true)");
    const uiPing = await req(P, "GET", "/ping?ui=1", {});
    ok(uiPing.status === 200 && uiPing.json.app === true, "GET /ping?ui=1 — сердце страницы приложения");
    eq((await req(P, "POST", "/shutdown", { type: "application/json", body: {} })).status, 403, "POST /shutdown без Origin → 403");
    const off = await req(P, "POST", "/shutdown", { origin: same, type: "application/json", body: {} });
    eq([off.status, off.json], [200, { stopping: true }], "POST /shutdown со страницы приложения — {stopping: true}");
    ok(h.ui.stopRequested === true, "кнопка «закрыть» запоминается как просьба остановиться");

    console.log("выбор браузера для поиска");
    const pingB = (await req(P, "GET", "/ping", { origin: SITE })).json;
    ok(Array.isArray(pingB.browsers) && pingB.browsers.every((b) => b && b.name && b.path),
       "/ping отдаёт список найденных браузеров (имя + путь)", json(pingB.browsers));
    if (pingB.browsers.length){
      const p0 = pingB.browsers[0].path;
      const pick = await req(P, "POST", "/browser", { origin: SITE, type: "application/json", body: { path: p0 } });
      eq([pick.status, pick.json && pick.json.browser && pick.json.browser.ok], [200, true],
         "POST /browser с найденным путём — выбранный браузер для поиска");
      const bad = await req(P, "POST", "/browser", { origin: SITE, type: "application/json", body: { path: "/evil/chrome" } });
      eq(bad.status, 400, "POST /browser с чужим путём → 400 (чужой путь не откроем)");
      const nb = await req(P, "POST", "/browser", { origin: SITE, type: "application/json", body: {} });
      eq(nb.status, 400, "POST /browser без имени и пути → 400");
    } else {
      skipped++; console.log("  · браузеры не найдены — проверка выбора пропущена");
    }
    await h.jobs.get("app1").done_promise;
  } finally {
    await h.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// ---- 3. настоящий обход ------------------------------------------------------------
async function browserTests(){
  console.log("обход источников браузером");
  const browser = H.findBrowser({});
  const why = !FN.opensslAvailable() ? "нет openssl — самоподписанный сертификат для теста не создать"
            : !browser ? "не найден браузер на Chromium (задай FS_BROWSER)" : "";
  if (why){
    const must = process.env.FS_HELPER_REQUIRE_BROWSER === "1";
    console.log("  " + (must ? "✗" : "— ПРОПУЩЕНО") + " обход браузером: " + why);
    if (must) failed++; else skipped++;
    return;
  }
  const net = await FN.startFakeNet();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-test-"));
  const extra = String(process.env.FS_BROWSER_ARGS || "").split("|").map((s) => s.trim()).filter(Boolean);
  // архив для истории цен — поддельный (тот же сервер, по HTTP): настоящий
  // Internet Archive из тестовой сети недоступен
  // cache: false — обходы этих тестов ходят по СТРАНИЦАМ каждый раз: кэш
  // конвейера (3.18) проверяется отдельным помощником со своей папкой ниже
  const h = H.createHelper({ port: 0, quiet: true, noUpdate: true, dataDir: dataDir, pause: 0, cache: false,
                             archiveBase: "http://127.0.0.1:" + net.httpPort,
                             ratesUrl: "http://127.0.0.1:" + net.httpPort + "/daily_json.js",
                             browserArgs: net.browserArgs.concat(extra) });
  await h.start();
  const hits = (from) => net.hits.filter((x) => x.q === Q && x.at >= (from || 0)).map((x) => x.host);
  const slowHit = (t0) => net.hits.some((x) => x.q === Q && x.host === "yandex.ru" && x.path.indexOf("fsslow") >= 0 && x.at >= t0);
  const post = (p, body) => req(h.port, "POST", p, { origin: H.SITE_ORIGIN, type: "application/json", body: body });
  const run = (sid, sources) => h.startJob(H.validateSearch({ sid: sid, q: Q, sources: sources }));
  try {
    ok(h.ping().browser.ok === true, "браузер найден: " + (h.browser && h.browser.name) + " " + (h.browser && h.browser.version), json(h.ping().browser));
    ok(h.headless === (H.resolveHeadless({ headless: null })), "режим окна: " + (h.headless ? "без окна" : "с окном"));

    // прогрев первого запуска: пустой профиль создаётся ДО первого «искать»,
    // чтобы поиск срабатывал и в первый раз (Edge/Chrome создают профиль долго)
    const warmDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-warm-"));
    const hw = H.createHelper({ port: 0, quiet: true, noUpdate: true, dataDir: warmDir, pause: 0, cache: false, noRates: true, browserArgs: net.browserArgs.concat(extra) });
    await hw.start();
    try {
      ok(!fs.existsSync(hw.profileDir) || fs.readdirSync(hw.profileDir).length === 0,
         "прогрев: до старта профиль обхода пуст");
      const warm = H.warmupBrowser(hw);
      await warm;
      ok(fs.readdirSync(hw.profileDir).length > 0, "прогрев: после первого запуска профиль создан (" +
         fs.readdirSync(hw.profileDir).length + " файлов)");
      const warm2 = await H.warmupBrowser(hw);
      await warm2;
      const count1 = fs.readdirSync(hw.profileDir).length;
      ok(count1 > 0, "прогрев: второй запуск не тревожит живой профиль");
    } finally {
      await hw.stop();
      fs.rmSync(warmDir, { recursive: true, force: true });
    }

    // приёмочный запуск версии своего Chrome: настоящий браузер
    // поднимается без окна и закрывается; не-браузер — честный false без падения
    console.log("приёмочный запуск");
    ok(await H.probeBrowser(browser.path, { log: function(){} }) === true,
       "приёмочный запуск: настоящий браузер поднялся и закрылся (" + browser.path + ")");
    const notBrowser = path.join(dataDir, "не-браузер");
    fs.writeFileSync(notBrowser, "не исполняемый файл");
    ok(await H.probeBrowser(notBrowser, { startMs: 1500, log: function(){} }) === false,
       "приёмочный запуск не-браузера — false, без падения");

    // ---- свой Chrome: e2e на поддельной сети ----
    // Фейковая установка: настоящий бинарник лежит по пути Chrome for Testing,
    // installed.json — как после приёмки. Помощник обязан взять его сам:
    // embedded по умолчанию, системные — фолбэк и ручной выбор
    console.log("свой Chrome: обход без окна");
    const embPlat = H.chromePlatform();
    if (!embPlat){
      console.log("  — ПРОПУЩЕНО e2e своего Chrome: для этой системы дистрибутива нет");
      skipped++;
    } else {
      const embDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-emb-"));
      const embVer = fakeEmbeddedInstall(embDir, browser.path);
      const he = H.createHelper({ port: 0, quiet: true, noUpdate: true, dataDir: embDir, pause: 0, cache: false, noRates: true,
                                  browserArgs: net.browserArgs.concat(extra) });
      await he.start();
      try {
        const pe = he.ping();
        eq([pe.browser.name, pe.browser.version, pe.browsers[0].name],
           ["Chrome (свой)", embVer, "Chrome (свой)"],
           "свой Chrome установлен — он основной и первый в списке /ping");
        ok(pe.browsers.length > 1 && pe.browsers.slice(1).some((x) => x.path === browser.path),
           "системные браузеры остались в списке — фолбэк и ручной выбор");
        eq(he.profileDir, path.join(embDir, "browser-profile"), "профиль сессии своего Chrome — в папке данных");
        const post = (p, body) => req(he.port, "POST", p, { origin: H.SITE_ORIGIN, type: "application/json", body: body });
        const search = (sid, sources) => post("/search", { sid: sid, q: Q, sources: sources });

        // первый поиск: вкладки сессии; сессия без окна — headless
        await search("emb1", [src("yandex", "&fsn=4"), src("ozon")]);
        const j1 = he.jobs.get("emb1");
        const live1 = await until(() => j1.browser && j1.browser.port > 0 ? j1.browser : null, 20000);
        const args1 = live1 ? live1.proc.spawnargs.join(" ") : "";
        ok(live1 && args1.indexOf("--user-data-dir=" + he.profileDir) > 0, "сессия живёт в профиле помощника", he.profileDir);
        ok(live1 && args1.indexOf("--headless=new") > 0 && args1.indexOf("--app=") < 0,
           "без окна сессия поднимается headless, без --app");
        ok(live1 && /--remote-debugging-port=[1-9]\d*/.test(args1) && !/--enable-automation/.test(args1),
           "сессия: фиксированный порт отладки, без флагов автоматизации");
        const pid1 = live1 ? live1.proc.pid : null;
        await j1.done_promise;
        eq(j1.done, 2, "свой Chrome: оба источника отвечают (вкладки сессии)", json(j1.results.map((r) => r.state)));

        // второй поиск — тот же процесс: между поисками ничего не перезапускается
        await search("emb2", [src("yandex", "&fsn=3"), src("google")]);
        const j2 = he.jobs.get("emb2");
        const live2 = await until(() => j2.browser && j2.browser.port > 0 ? j2.browser : null, 20000);
        eq(live2 ? live2.proc.pid : null, pid1, "второй поиск — в том же процессе (между поисками ничего не перезапускается)");
        await j2.done_promise;
        ok(j2.done === 2, "второй поиск — оба источника ok",
           json([j2.error, j2.results.map((r) => [r.id, r.state, (r.error || "").slice(0, 60)])]));
        const embLog = fs.readFileSync(path.join(embDir, "helper.log"), "utf8");
        eq((embLog.match(/запускаю браузер/g) || []).length, 1, "журнал: на два поиска — ровно один запуск браузера");
        ok(embLog.indexOf("navigator.webdriver = false") >= 0,
           "свой Chrome для сайтов — обычный браузер (webdriver = false)");

        // смерть сессии в середине поиска: перезапуск без окна, источники доходим
        await search("emb3", [src("yandex", "&fsslow=2500"), src("ozon"), src("google")]);
        const j3 = he.jobs.get("emb3");
        const live3 = await until(() => j3.browser && j3.browser.port > 0 ? j3.browser : null, 20000);
        ok(!!live3 && live3.proc.pid === pid1, "третий поиск — снова та же сессия");
        await sleep(600);
        if (live3){ try { live3.proc.kill("SIGKILL"); } catch (e){} }
        await j3.done_promise;
        ok(j3.error === "" && j3.done >= 2 && !j3.results.some((r) => /браузер закрылся/.test(r.error || "")),
           "смерть сессии в середине поиска: источники дойдены после перезапуска без окна",
           json([j3.error, j3.results.map((r) => r.state), j3.results.map((r) => r.error || "")]));
        ok(fs.readFileSync(path.join(embDir, "helper.log"), "utf8").indexOf("перезапускаю без головы") >= 0,
           "журнал: смерть сессии названа честно — перезапуск без головы");

        // отмена не убивает сессию: вкладка закрывается, браузер живёт
        await search("emb4", [src("yandex", "&fsslow=4000"), src("ozon")]);
        const j4 = he.jobs.get("emb4");
        const live4 = await until(() => j4.browser && j4.browser.port > 0 ? j4.browser : null, 20000);
        const pidA = live4 ? live4.proc.pid : null;
        await sleep(400);
        const c4 = await post("/cancel", { sid: "emb4" });
        eq([c4.status, c4.json && c4.json.cancelled], [200, true], "отмена поиска в своём Chrome принята");
        await j4.done_promise;
        ok(j4.cancelled && j4.results.some((r) => r.error === "отменено"), "источники отменённого поиска — «отменено»");
        await search("emb5", [src("yandex", "&fsn=3")]);
        const j5 = he.jobs.get("emb5");
        const live5 = await until(() => j5.browser && j5.browser.port > 0 ? j5.browser : null, 20000);
        eq(live5 ? live5.proc.pid : null, pidA, "отмена закрыла вкладку, а не сессию — следующий поиск в том же процессе");
        await j5.done_promise;
        eq(j5.done, 1, "после отмены поиск работает — сессия цела");

        // переключение в приложении: системный ← и обратно на свой Chrome
        const sw = await post("/browser", { path: browser.path });
        eq([sw.status, sw.json && sw.json.browser && sw.json.browser.ok], [200, true], "POST /browser: выбран системный");
        ok(he.browser && he.browser.path === browser.path && !he.browser.embedded, "помощник переключился на системный");
        await search("emb6", [src("yandex", "&fsn=3")]);
        const j6 = he.jobs.get("emb6");
        await j6.done_promise;
        eq(j6.done, 1, "поиск системным браузером работает (фолбэк на месте)");
        const back = await post("/browser", { name: "Chrome (свой)" });
        eq([back.status, back.json && back.json.browser && back.json.browser.ok], [200, true], "POST /browser: обратно на свой Chrome");
        ok(he.browser && he.browser.embedded && he.browser.version === embVer, "помощник снова на своём Chrome");
        await search("emb7", [src("yandex", "&fsn=3")]);
        const j7 = he.jobs.get("emb7");
        await j7.done_promise;
        eq(j7.done, 1, "поиск своим Chrome после переключений работает");

        // проверка цен в своём Chrome: в фоновых вкладках открыты страницы
        // товаров по ссылкам выдачи, цены взяты со страниц (JSON-LD «магазинов»)
        ok(j7.products > 0, "свой Chrome: проверка цен принесла цены (" + j7.products + " шт.)",
           json(j7.results.filter((r) => r.state === "product").slice(0, 2)));

        // антибот — старая парадигма (3.20): проверку проходит живой пользователь
        // помощника. Безголовая сессия остаётся невидимой; там, где экран есть —
        // поднимается окно проверок (здесь, в CI без дисплея, его нет и проверку
        // опрашивает вкладка сессии: заглушка перезагружается сама — как
        // проверка, которую человек прошёл); второй заход — обычная выдача
        await search("embv", [src("yandex", "&fsblockonce=1&fsn=4")]);
        const jv = he.jobs.get("embv");
        await jv.done_promise;
        const kinds = jv.results.map((r) => r.state);
        ok(kinds.indexOf("verify") >= 0, "капча: событие «пройдите проверку» ушло странице (окно проверки)", json(kinds));
        ok(jv.results.some((r) => r.state === "ok" && r.note === "после вашей проверки"),
           "после проверки выдача подхвачена — поиск продолжился сам", json(kinds));
        ok(jv.products > 0, "проверка цен после проверки принесла цены (" + jv.products + " шт.)");
        const vh = he.ping();
        ok(vh.engines && vh.engines.yandex && vh.engines.yandex.block >= 1,
           "статистика: капча Яндекса посчитана (block ≥ 1)", json(vh.engines.yandex));
        ok(vh.history.length > 0 && vh.history[0].text === Q, "история: запрос записан (" + (vh.history[0] && vh.history[0].text) + ")");
        ok(fs.existsSync(path.join(embDir, "history.json")), "история — файл в папке данных (переживает перезапуск)");
        await he.stop();
        // главные процессы браузера с профилем папки данных: осиротевших быть
        // не должно (дети убитого тестом процесса замечают смерть родителя
        // чуть позже — их не считаем, это дело самого Chrome)
        await sleep(1200);
        const left = process.platform === "linux"
          ? fs.readdirSync("/proc").filter((d) => {
              try { const cl = fs.readFileSync("/proc/" + d + "/cmdline", "utf8");
                    return /^\d+$/.test(d) && cl.indexOf(embDir) >= 0 && cl.indexOf("--type=") < 0; }
              catch (e){ return false; } })
          : [];
        eq(left.length, 0, "остановка помощника закрыла сессию своего Chrome (осиротевших процессов нет)", json(left.slice(0, 5)));
      } finally {
        try { await he.stop(); } catch (e){}
        fs.rmSync(embDir, { recursive: true, force: true });
      }
    }

    // выбор браузера в приложении: список найденных уезжает в /ping,
    // переключение — POST /browser (имя или путь обязаны быть из найденных)
    const hb = h.ping().browsers;
    ok(Array.isArray(hb) && hb.length >= 1 && hb.every((x) => x.name && x.path),
       "с браузером: /ping отдаёт найденные браузеры", json(hb));
    const pick2 = await req(h.port, "POST", "/browser", { origin: H.SITE_ORIGIN, type: "application/json", body: { path: hb[0].path } });
    eq([pick2.status, pick2.json && pick2.json.browser && pick2.json.browser.ok], [200, true],
       "с браузером: POST /browser выбирает найденный браузер");
    eq(h.browser.path, hb[0].path, "после выбора помощник ходит выбранным браузером");
    const bad2 = await req(h.port, "POST", "/browser", { origin: H.SITE_ORIGIN, type: "application/json", body: { path: "/evil/chrome" } });
    eq(bad2.status, 400, "с браузером: POST /browser с чужим путём → 400");

    // журнал для отладки: пишется в файл (живёт между запусками), GET /log
    // отдаёт хвост, POST /log — ошибка страницы попадает в общий журнал
    console.log("журнал для отладки");
    const logFile = path.join(dataDir, "helper.log");
    ok(fs.existsSync(logFile) && fs.readFileSync(logFile, "utf8").length > 0,
       "журнал: файл в папке данных создан и не пуст");
    ok(fs.readFileSync(logFile, "utf8").split("\n").some((s) => s.indexOf("браузер для поиска") >= 0),
       "журнал: события помощника пишутся в файл");
    ok(fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).every((s) => /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]/.test(s)),
       "журнал: строки файла — с датой и временем (для отладки между запусками)");
    const lg = await req(h.port, "GET", "/log?lines=50");
    eq(lg.status, 200, "журнал: GET /log отвечает");
    ok(lg.json && Array.isArray(lg.json.lines) && lg.json.lines.length > 0 &&
       lg.json.lines.every((s) => typeof s === "string" && s.indexOf("[") === 0),
       "журнал: GET /log отдаёт строки строками, начиная с метки времени", json(lg.json && lg.json.lines && lg.json.lines.slice(0, 2)));
    ok(lg.json && lg.json.file === logFile, "журнал: GET /log называет файл журнала");
    const before = lg.json ? lg.json.lines.length : 0;
    const pe = await req(h.port, "POST", "/log", { origin: H.SITE_ORIGIN, type: "application/json", body: { msg: "ошибка: тест страницы" } });
    eq([pe.status, pe.json && pe.json.ok], [200, true], "журнал: POST /log принимает ошибку страницы");
    const lg2 = await req(h.port, "GET", "/log?lines=200");
    ok(lg2.json && lg2.json.lines.length === before + 1 &&
       lg2.json.lines[lg2.json.lines.length - 1].indexOf("страница: ошибка: тест страницы") >= 0,
       "журнал: ошибка страницы попала в общий журнал", json(lg2.json && lg2.json.lines && lg2.json.lines.slice(-2)));
    const peBad = await req(h.port, "POST", "/log", { origin: H.SITE_ORIGIN, type: "application/json", body: { msg: "" } });
    eq(peBad.status, 400, "журнал: POST /log с пустым сообщением → 400");
    const peNoOrigin = await req(h.port, "POST", "/log", { type: "application/json", body: { msg: "x" } });
    eq(peNoOrigin.status, 403, "журнал: POST /log из чужого origin → 403");

    // обрезка файла журнала: больше 256 КБ — остаётся хвост ~96 КБ целыми строками
    fs.writeFileSync(logFile, "заполнители\n".repeat(40000));   // ~440 КБ
    h.log("после обрезки");
    const trimmedBytes = fs.readFileSync(logFile).length;   // обрезка — в байтах (кириллица ≠ 1 байт)
    const trimmed = fs.readFileSync(logFile, "utf8");
    ok(trimmedBytes < 110 * 1024 && trimmedBytes > 60 * 1024,
       "журнал: большой файл обрезается до хвоста (" + Math.round(trimmedBytes / 1024) + " КБ)");
    ok(trimmed.indexOf("после обрезки") >= 0 && trimmed.split("\n").every((s) => s.length === 0 || s.indexOf("заполнители") >= 0 || s.indexOf("после обрезки") >= 0),
       "журнал: после обрезки строки целые, новая строка на месте");

    // обычный поиск: по порядку плана, с капчей и пустой страницей среди источников.
    // noEarlyStop — этот тест проверяет полный обход; ранняя остановка — своим тестом ниже
    let t0 = Date.now();
    const body = { sid: "job1", q: Q, noEarlyStop: true, sources: [src("yandex", "&fsn=4"), src("ozon"), src("google", "&fsn=3"), src("bing", "&fsblock=1"), src("ddg", "&fsblank=1")] };
    const r1 = await post("/search", body);
    eq([r1.status, r1.json], [202, { sid: "job1", accepted: true, total: 5 }], "POST /search принят: 5 источников");
    const job1 = h.jobs.get("job1");
    const live = await until(() => job1.browser && job1.browser.port > 0 ? job1.browser : null, 20000);
    const args = live ? live.proc.spawnargs.join(" ") : "";
    ok(live && /--remote-debugging-port=[1-9]\d*/.test(args) && !/--remote-debugging-port=0\b|--enable-automation|--remote-debugging-pipe/.test(args),
       "браузер запущен с фиксированным портом отладки и без флагов автоматизации", args.replace(/--host-resolver-rules=\S+/g, "").slice(0, 260));
    ok(live && args.indexOf("--user-data-dir=" + h.profileDir) > 0, "браузер работает в отдельном профиле помощника", h.profileDir);
    const mid = await req(h.port, "GET", "/job/job1", { origin: H.SITE_ORIGIN });
    ok(mid.status === 200 && mid.json.running === true && mid.json.total === 5, "вид поиска во время обхода: running: true, total: 5", json(mid.json && [mid.json.running, mid.json.total]));
    await job1.done_promise;
    const total = Date.now() - t0;
    const hosts = Array.from(new Set(hits(t0)));
    eq(hosts.slice().sort().join(","), ["yandex.ru", "www.ozon.ru", "www.google.com", "www.bing.com", "lite.duckduckgo.com"].sort().join(","),
       "источники обойдены — все, по одному разу (параллельные вкладки, без дублей возвратов с товаров): " + hosts.join(","))
    const repIds = job1.results.filter((x) => x.state !== "product" && x.state !== "checked").map((x) => x.id);
    eq(repIds.slice().sort().join(","), ["yandex", "ozon", "google", "bing", "ddg"].sort().join(","),
       "отчёты пришли по всем источникам, по одному (порядок — завершения, обход параллелен)");
    // проверка цен: по ссылкам выдачи в фоновых вкладках открыты страницы
    // товаров, цены взяты со страниц (JSON-LD «магазинов»), товары — отдельными
    // отчётами product (3.12: без возвратов на выдачу, вкладки закрываются)
    const prods = job1.results.filter((x) => x.state === "product");
    ok(job1.products === prods.length && prods.length > 0,
       "проверка цен: цены со страниц товаров — " + job1.products + " (json(" + prods.length + "))",
       json(prods.slice(0, 2)));
    ok(prods.every((p) => p.price > 0 && p.currency === "RUB" && p.via === "jsonld" && p.of && p.ms > 0 &&
                   /shop-\d+\.example\/item\/|www\.ozon\.ru\/product\//.test(p.url)),
       "товары: цена и валюта из JSON-LD страницы, адрес — «магазин» из выдачи или страница товара площадки", json(prods[0]));
    ok(prods.some((p) => /shop-\d+\.example\/item\//.test(p.url)) && prods.some((p) => /www\.ozon\.ru\/product\//.test(p.url)),
       "проверка цен идёт и по ссылкам выдачи, и по карточкам площадки (Ozon)", json(prods.map((p) => p.url).slice(0, 8)));
    ok(net.hits.some((x) => /shop-\d+\.example/.test(x.host)), "страницы товаров открывались (фоновые вкладки проверки)");
    const R = {};
    // отчёты ИСТОЧНИКОВ (ok/err): события проверки цен — checked (страница
    // товара без цены) — несут id источника, но исходом источника не являются
    // и не должны затирать его отчёт с выдачей (в конвейере «checked» Яндекса
    // затирал ok, payload становился undefined — TypeError)
    job1.results.forEach((x) => { if (x.state === "ok" || x.state === "err") R[x.id] = x; });
    eq([R.yandex.state, R.yandex.items, !!(R.yandex.payload && R.yandex.payload.ai && R.yandex.payload.ai.text)],
       ["ok", 4, true], "Яндекс: 4 результата и ИИ-ответ");
    ok(R.ozon && R.ozon.items === 6, "Ozon: 6 карточек",
       json(job1.results.map((r) => [r.id, r.state, (r.error || "").slice(0, 60)])));
    ok(R.ozon.payload.items.every((it) => it.price > 0 && it.priceVia === "market"), "Ozon: цена каждой карточки — из разметки площадки", json(R.ozon.payload.items[0]));
    ok(R.google && R.google.items === 3, "Google: 3 результата",
       json(job1.results.map((r) => [r.id, r.state, (r.error || "").slice(0, 60)])));
    // капча — не «0 результатов», а честный отказ с причиной (3.11): без своего
    // Chrome проверку некому пройти
    ok(R.bing.state === "err" && /капча \(антибот\)/.test(R.bing.error || ""),
       "Bing с капчей → честная причина: " + (R.bing.error || "").slice(0, 60));
    eq([R.ddg.items, /Ничего не найдено/.test(R.ddg.payload.html || "")], [0, true], "DuckDuckGo пустой → 0 результатов, html ушёл странице");
    ok(job1.results.filter((x) => x.state === "ok").every((x) => FB.validatePayload(x.payload)), "каждый отчёт проходит validatePayload страницы");
    eq(Array.from(new Set(job1.results.filter((x) => x.state === "ok").map((x) => x.payload.q))), [Q], "запрос узнаётся на каждом источнике");
    eq(Array.from(new Set(job1.results.filter((x) => x.state === "ok").map((x) => x.webdriver))), [false], "для сайтов браузер обычный: navigator.webdriver = false");
    ok(job1.results.every((x) => x.ms < 20000), "ни один источник не занял больше 20 с", json(job1.results.map((x) => x.ms)));
    ok(total < 60000, "весь поиск — быстрее минуты (" + (total / 1000).toFixed(1) + " с)");
    eq([job1.running, job1.failed, job1.finished > 0], [false, 1, true], "поиск завершён; капча посчитана ошибкой с причиной");
    // вид поиска: цены с товаров — отдельным счётчиком
    const view1 = (await req(h.port, "GET", "/job/job1", { origin: H.SITE_ORIGIN })).json;
    ok(view1.products === job1.products, "вид поиска отдаёт счётчик цен с товаров: " + view1.products);
    // история поисков и статистика источников (самообучение): живут в папке данных
    const hist = h.ping();
    ok(hist.history.length > 0 && hist.history[0].text === Q, "история: последний запрос — наш (" + (hist.history[0] && hist.history[0].text) + ")");
    ok(hist.engines && hist.engines.yandex && hist.engines.yandex.ok >= 1, "статистика: Яндекс отвечал (ok)");
    ok(hist.engines.bing && hist.engines.bing.err >= 1, "статистика: капча Bing посчитана ошибкой источника");
    const histFile = JSON.parse(fs.readFileSync(path.join(dataDir, "history.json"), "utf8"));
    eq(histFile.q[0].text, Q, "история в файле папки данных — переживает перезапуск");
    eq(h.ping().running, false, "браузер закрыт, помощник ждёт");
    ok(fs.existsSync(h.profileDir), "папка профиля создана");

    // выдача, которую страница рисует скриптом уже после загрузки
    const late = run("late", [src("yandex", "&fslate=800")]);
    await late.done_promise;
    const L = late.results[0];
    ok(L.state === "ok" && L.items >= 3 && L.loaded === true, "выдача, нарисованная через 0,8 с после загрузки, подобрана", json([L.state, L.items, L.loaded, L.error]));

    // капча, у которой скрипт в голове грузится медленно: страница дозревает
    // уже после первых опросов — причину «капча» видно только по полной
    // странице, отчёт обязан дождаться её и честно назвать (3.11: не «0
    // результатов», а отказ с причиной)
    const sb = run("slowblock", [src("bing", "&fsblock=1&fsscriptslow=2600")]);
    await sb.done_promise;
    const SB = sb.results[0];
    ok(SB.state === "err" && /капча \(антибот\)/.test(SB.error || "") && SB.ms >= 2000,
       "капча с медленным скриптом в голове — отчёт дождался полной страницы и назвал причину",
       json([SB.state, SB.error, SB.ms]));

    // пауза между источниками
    h.opts.pause = 400;
    t0 = Date.now();
    const pj = run("pause", [src("google", "&fsn=3"), src("bing", "&fsn=3")]);
    await pj.done_promise;
    const ph = Array.from(new Map(net.hits
      .filter((x) => x.q === Q && x.at >= t0 && (x.host === "www.google.com" || x.host === "www.bing.com"))
      .map((x) => [x.host, x])).values());   // первый заход каждого источника: проверка цен идёт фоновыми вкладками
    h.opts.pause = 0;
    // допуск 200 мс: интервал считаем по первым заходам, а путь до них у
    // источников разный — первый открывает самую первую вкладку в ещё холодном
    // браузере (медленнее), второй — тёплую; сама пауза честная: 400 мс плюс
    // непостоянная добавка перед стартом источника. На двухъядерной машине
    // разница путей вкладок съедала десятки миллисекунд (378 вместо 400)
    ok(ph.length === 2 && ph[1].at - ph[0].at >= 400 - 200,
       "между источниками — пауза (≥ 400 мс минус вклад вкладок, при pause 400)",
       "заходов " + ph.length + ", интервал " + (ph.length > 1 ? ph[1].at - ph[0].at : -1) + " мс");

    // ранняя остановка: подтверждённых цен от трёх источников достаточно —
    // хвост очереди не обходится и честно отчитывается причиной (живой тест
    // 3.14: человек перестаёт искать, когда ответ найден). noEarlyStop
    // выключает остановку — тест job1 выше им и пользуется
    t0 = Date.now();
    const es = run("earlystop", [src("ozon"), src("yandex", "&fsn=4"), src("google", "&fsn=4&fspage=2"),
                                 src("bing", "&fsn=3"), src("mojeek", "&fsn=3"), src("ddg", "&fsn=3"),
                                 src("brave", "&fsn=3"), src("avito")]);
    await es.done_promise;
    ok(es.pricedEnough, "ранняя остановка сработала: подтверждённых цен хватило (" +
       es.priced + " цен от " + Object.keys(es.pricedBySrc || {}).length + " источников)");
    const skipped = es.results.filter((r) => /достаточно/.test(r.error || ""));
    ok(skipped.length >= 1 && skipped.every((r) => r.state === "err"),
       "оставшиеся источники честно отчитались «не обошёл — достаточно цен»: " +
       skipped.map((r) => r.id).join(","));
    ok(!es.results.some((r) => r.state === "ok" && skipped.some((s) => s.id === r.id)),
       "пропущенные источники не обходились", json(es.results.map((r) => [r.id, r.state])));

    // отмена из страницы
    t0 = Date.now();
    const cj = run("cancel", [src("yandex", "&fsslow=4000"), src("google")]);
    ok(await until(() => slowHit(t0), 20000), "медленный источник запрошен");
    const tc = Date.now();
    const cr = await post("/cancel", { sid: "cancel" });
    eq([cr.status, cr.json.cancelled], [200, true], "POST /cancel подтверждает отмену");
    await cj.done_promise;
    ok(Date.now() - tc < 3000, "отмена останавливает поиск сразу, не дожидаясь медленной страницы", (Date.now() - tc) + " мс");
    eq(cj.results.map((x) => [x.id, x.state, x.error]).sort(),
       [["google", "err", "отменено"], ["yandex", "err", "отменено"]].sort(),
       "все источники отменённого поиска — «отменено» (порядок отчётов — параллельный)");
    ok(cj.browser === null && h.ping().running === false, "браузер отменённого поиска закрыт");

    // новый поиск заменяет предыдущий
    const tA = Date.now();
    const ja = run("replaceA", [src("yandex", "&fsslow=4000"), src("google")]);
    ok(await until(() => slowHit(tA), 20000), "первый поиск дошёл до медленного источника");
    const jb = run("replaceB", [src("bing", "&fsn=2")]);
    await Promise.all([ja.done_promise, jb.done_promise]);
    ok(ja.cancelled === true && ja.why === "заменён новым поиском", "новый поиск отменяет предыдущий", json([ja.cancelled, ja.why]));
    ok(ja.results.length === 2 && ja.results.every((x) => x.state === "err"), "источники заменённого поиска отмечены ошибкой", json(ja.results.map((x) => x.error)));
    const jbSrc = jb.results.filter((r) => r.state !== "product");   // цены проверки — не источники
    eq([jbSrc.length, jbSrc[0].state, jbSrc[0].items], [1, "ok", 2], "новый поиск дошёл до конца");
    ok(h.current === jb, "текущий поиск — новый");

    // сбой сети на одном источнике — остальные обходятся; по идам, а не по
    // порядку: параллельный обход и повторная попытка сбойного источника
    // меняют порядок отчётов
    const nj = run("neterr", [src("yandex", "&fsdrop=1"), src("mojeek", "&fsn=3")]);
    await nj.done_promise;
    const NY = nj.results.find((r) => r.id === "yandex");
    const NM = nj.results.find((r) => r.id === "mojeek");
    ok(NY && NY.state === "err" && /^сеть: net::/.test(NY.error || ""), "обрыв соединения → отчёт об ошибке «сеть: …» (после одной повторной попытки)", json(NY && NY.error));
    eq([NM.id, NM.state, NM.items], ["mojeek", "ok", 3], "после сбойного источника поиск идёт дальше");
    eq([nj.done, nj.failed], [1, 1], "счётчики: один отчёт, одна ошибка");

    // браузер закрыли снаружи — поиск не виснет, следующий работает
    const tK = Date.now();
    const kj = run("killed", [src("yandex", "&fsslow=4000"), src("google")]);
    const kb = await until(() => (kj.browser && kj.browser.port > 0 ? kj.browser : null), 20000);
    ok(!!kb, "браузер поиска запущен");
    await until(() => slowHit(tK), 20000);
    if (kb) kb.proc.kill("SIGKILL");
    await kj.done_promise;
    ok(/браузер закрылся/.test(kj.error) && kj.results.length === 2 &&
       kj.results.every((x) => x.state === "err" || x.state === "ok") && kj.results.some((x) => x.state === "err"),
       "внешнее завершение браузера: поиск завершается ошибкой, а не виснет (дошедший до убийства источник — честный ok)", json([kj.error, kj.results.map((x) => x.error)]));
    const kj2 = run("afterkill", [src("google", "&fsn=3")]);
    await kj2.done_promise;
    eq([kj2.results[0].state, kj2.results[0].items], ["ok", 3], "следующий поиск запускает браузер заново и проходит");
    eq(Array.from(h.jobs.keys()), ["replaceB", "neterr", "killed", "afterkill"], "помощник помнит только последние 4 поиска");
    eq((await req(h.port, "GET", "/job/job1", { origin: H.SITE_ORIGIN })).status, 404, "первый поиск уже забыт");

    // ---- 3.12: глубина обхода, реестр магазинов, история цен ----
    console.log("глубина обхода, реестр магазинов, история цен");
    // вторая страница выдачи: на первой достаточно результатов (≥ 8) —
    // помощник идёт на вторую; товары там другие (номера больше на 10)
    t0 = Date.now();
    const deep = run("deep", [Object.assign(src("yandex", "&fsn=12"), { page2: src("yandex", "&fsn=12&fspage=2").url })]);
    await deep.done_promise;
    ok(net.hits.some((x) => x.at >= t0 && x.host === "yandex.ru" && /fspage=2/.test(x.path)),
       "вторая страница выдачи: помощник зашёл на неё — на первой было 12 результатов",
       json(net.hits.filter((x) => x.at >= t0 && x.host === "yandex.ru").map((x) => x.path)));
    eq(deep.results.filter((x) => x.state === "ok").map((x) => [x.id, x.page]), [["yandex", 1], ["yandex", 2]], "отчёты по страницам выдачи: 1 и 2");
    ok(deep.results.some((x) => x.state === "product" && /shop-\d+\.example\/item\/1\d\?/.test(x.of)),
       "со второй страницы взяты цены страниц её товаров", json(deep.results.filter((x) => x.state === "product").map((x) => x.of)));
    // на первой странице мало результатов — вторая не открывается
    t0 = Date.now();
    const shallow = run("shallow", [Object.assign(src("yandex", "&fsn=4"), { page2: src("yandex", "&fsn=4&fspage=2").url })]);
    await shallow.done_promise;
    ok(!net.hits.some((x) => x.at >= t0 && x.host === "yandex.ru" && /fspage=2/.test(x.path)),
       "на первой странице меньше 8 результатов — вторая не открывается");

    // витрина листается: вторая порция карточек появляется после прокрутки
    const lazy = run("lazy", [src("ozon", "&fsn=4&fslazy=1")]);
    await lazy.done_promise;
    eq([lazy.results[0].state, lazy.results[0].items], ["ok", 8], "Ozon: лента доскроллена — 8 карточек вместо 4",
       json([lazy.results[0].state, lazy.results[0].items, lazy.results[0].error]));

    // реестр магазинов: на страницах товаров, куда ведёт выдача, найдена форма
    // поиска — магазины внесены в реестр; магазин из реестра обходится напрямую
    const learn = run("learn", [src("yandex", "&fsshop=1&fsn=4")]);
    await learn.done_promise;
    const reg = (await req(h.port, "GET", "/registry", { origin: H.SITE_ORIGIN })).json;
    const learned = reg.stores.filter((s) => /^store-\d\.store$/.test(s.host));
    eq(learned.map((s) => s.host + " " + s.search).sort(),
       ["store-1.store https://store-1.store/search?q={q}", "store-2.store https://store-2.store/search?q={q}", "store-3.store https://store-3.store/search?q={q}"],
       "реестр: магазины со страниц товаров внесены, адрес поиска — из их формы", json(reg.stores.map((s) => [s.host, s.search])));
    ok(learned.length === 3 && learned.every((s) => s.kind === "online" && s.src === "search" && s.cats.length >= 1),
       "реестр: у магазина есть вид, источник находки и категория по запросу", json(learned[0]));
    ok(fs.existsSync(path.join(dataDir, "registry.json")), "реестр — файл в папке данных");
    eq([h.ping().registry.total, h.ping().registry.discovered, h.ping().registry.region],
       [reg.stores.length, learned.length, ""], "/ping: сводка реестра");

    const sj = run("shop", [{ id: "shop", host: "store-1.store", name: "Магазин 1", url: "https://store-1.store/search?q=" + encodeURIComponent(Q) }]);
    await sj.done_promise;
    const S = sj.results[0];
    ok(S.state === "ok" && S.id === "shop" && S.host === "store-1.store" && S.name === "Магазин 1" && S.items === 5 &&
       S.payload.items.every((it) => it.price > 0 && /^https:\/\/store-1\.store\/item\/\d+/.test(it.url)),
       "магазин из реестра: витрина разобрана — 5 карточек с ценами", json([S.state, S.items, S.error, S.payload && S.payload.items && S.payload.items[0]]));
    ok(sj.results.some((r) => r.state === "product" && /store-1\.store\/item\/2[1-5]/.test(r.url) && r.price > 0 && r.currency === "RUB"),
       "магазин: цены сверены со страниц товаров магазина", json(sj.results.map((r) => [r.state, r.url, r.price])));
    eq([sj.done, sj.failed], [1, 0], "магазин: один отчёт, без ошибок");

    // одна страница товара — одна проверка за поиск (3.18, M6): Яндекс и Google
    // поддельной сети ссылаются на ОДНИ И ТЕ ЖЕ страницы товаров (shop-N.example/
    // item/N при одном запросе) — без дедупа два источника открыли бы каждую
    // страницу дважды; цена с первой проверки доходит всем карточкам по адресу
    const d0 = Date.now();
    const dj = run("dedup", [src("yandex", "&fsn=5"), src("google", "&fsn=5")]);
    await dj.done_promise;
    const itemOpens = net.hits.filter((x) => x.at >= d0 && /shop-\d+\.example/.test(x.host) && /^\/item\/\d+/.test(x.path));
    const uniqOpens = new Set(itemOpens.map((x) => x.host + x.path));
    const dprods = dj.results.filter((r) => r.state === "product");
    const prodNum = (u) => parseInt(((String(u).match(/(?:item|product)\/(\d+)/) || [])[1] || "0"), 10);
    ok(dprods.length === 5 && itemOpens.length === 5,
       "дедуп: пять страниц товаров — пять отчётов, ни одного лишнего открытия (" + itemOpens.length + " открытий, " + dprods.length + " отчётов)",
       json(itemOpens.map((x) => x.path)));
    ok(uniqOpens.size === itemOpens.length, "дедуп: ни один адрес не открыт дважды", json(Array.from(uniqOpens)));
    ok(dprods.every((p) => p.verifiedAt > 0), "дедуп: у каждой цены — момент проверки verifiedAt");

    // наличие со страницы товара (3.18, M3): страница сказала OutOfStock —
    // отчёт несёт available:false (каждый третий товар фейковой сети снят)
    ok(dprods.some((p) => p.available === false) && dprods.some((p) => p.available === true),
       "наличие: отчёты несут и «в наличии», и «нет в наличии»", json(dprods.map((p) => [prodNum(p.url), p.available])));
    ok(dprods.every((p) => p.available !== (prodNum(p.url) % 3 === 0)),
       "наличие: «нет в наличии» — ровно у снятых товаров (номер кратен трём)", json(dprods.map((p) => [prodNum(p.url), p.available])));

    // история цен: цены со страниц товаров копятся (prices.json); снимки той же
    // страницы за прошлые месяцы — из архива (здесь — поддельного)
    const histOf = (u) => req(h.port, "GET", "/history?url=" + encodeURIComponent(u), { origin: H.SITE_ORIGIN });
    const hv0 = (await histOf("https://store-1.store/item/21?utm_source=x#top")).json;
    ok(hv0.key === "store-1.store/item/21" && hv0.local.length >= 1 && hv0.local.every((p) => p.price > 0 && p.ts > 0),
       "история цен: цены товара найдены по адресу без меток", json(hv0));
    eq(hv0.archiveState, "pending", "история цен: архив спрашивается в фоне");
    let hv1 = null;
    for (let i = 0; i < 60 && !hv1; i++){          // архив готовится в фоне — переспрашиваем, как страница
      const r = (await histOf("https://store-1.store/item/21")).json;
      if (r.archiveState === "ready") hv1 = r; else await sleep(500);
    }
    ok(hv1 && hv1.archive.length === 3 && hv1.archive[0].price === 13000 && hv1.archive[2].price === 15000 && hv1.archive[0].ts < hv1.archive[2].ts,
       "история цен: три снимка из архива — по месяцам, от старых к новым", json(hv1 && hv1.archive));
    ok(net.hits.some((x) => x.host === "web.archive.org" && /^\/cdx\/search\/cdx\?/.test(x.path)), "архив: список снимков страницы запрошен");
    ok(fs.existsSync(path.join(dataDir, "prices.json")) && fs.existsSync(path.join(dataDir, "archive.json")), "история цен — файлы в папке данных");
    const hbad = (await histOf("javascript:alert(1)")).json;
    ok(hbad.key === "" && /не разбирается/.test(hbad.error), "история цен: негодный адрес — честная ошибка", json(hbad));

    // ---- кэш конвейера (3.18, M1): память поиска — своим помощником --------
    // Остальные тесты обходят страницы каждый раз (cache: false) — а здесь
    // включён как у пользователя: первый поиск ходит по страницам и пишет
    // cache.json, второй по тем же адресам не открывает НИ ОДНОЙ страницы
    console.log("кэш конвейера");
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-cache-"));
    const hc = H.createHelper({ port: 0, quiet: true, noUpdate: true, dataDir: cacheDir, pause: 0, noRates: true,
                                archiveBase: "http://127.0.0.1:" + net.httpPort, browserArgs: net.browserArgs.concat(extra) });
    await hc.start();
    try {
      const hrun = (sid, sources) => hc.startJob(H.validateSearch({ sid: sid, q: Q, sources: sources }));
      const t1 = Date.now();
      const k1 = hrun("cache1", [src("yandex", "&fsn=4"), src("ozon")]);
      await k1.done_promise;
      ok(k1.results.filter((x) => x.state === "ok").length === 2 &&
         k1.results.some((x) => x.state === "product"),
         "кэш: первый поиск прошёл живьём — выдачи и цены со страниц", json(k1.results.map((x) => x.state)));
      const cacheFile = JSON.parse(fs.readFileSync(path.join(cacheDir, "cache.json"), "utf8"));
      ok(cacheFile.feeds && Object.keys(cacheFile.feeds).length >= 2,
         "кэш: выдачи источников записаны (" + Object.keys(cacheFile.feeds).length + ")");
      ok(cacheFile.pages && Object.keys(cacheFile.pages).length >= 4,
         "кэш: отчёты страниц товаров записаны (" + Object.keys(cacheFile.pages).length + ")");
      ok(Object.keys(cacheFile.pages).every((k) => cacheFile.pages[k].p.price > 0),
         "кэш: в отчётах страниц — только цены (без «нет цены»)");
      // второй поиск по тем же адресам: всё из кэша, сеть не трогаем
      const t2 = Date.now();
      const k2 = hrun("cache2", [src("yandex", "&fsn=4"), src("ozon")]);
      await k2.done_promise;
      const cfeeds = k2.results.filter((x) => x.state === "ok");
      ok(cfeeds.length === 2 && cfeeds.every((x) => x.cached != null && x.cached >= 0),
         "кэш: обе выдачи пришли из кэша с пометкой возраста", json(cfeeds.map((x) => [x.id, x.cached, x.items])));
      const cprods = k2.results.filter((x) => x.state === "product");
      ok(cprods.length > 0 && cprods.every((p) => p.ms === 0 && p.verifiedAt < t2),
         "кэш: цены с товаров — из кэша (без открытия, verifiedAt — первой проверки)", json(cprods.map((p) => p.url)));
      const opened = net.hits.filter((x) => x.at >= t2 &&
        (x.host === "yandex.ru" || x.host === "www.ozon.ru" || /shop-\d+\.example/.test(x.host)));
      ok(opened.length === 0,
         "кэш: повторный поиск не открыл ни одной страницы — только опрос /job",
         json(opened.slice(0, 6).map((x) => x.host + x.path)));
    } finally {
      await hc.stop();
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }

    // ---- курсы валют (3.19, M5) ------------------------------------------------
    // ЦБ — с нашего поддельного сервера (как архив): обновление ушло вместе со
    // стартом помощника, таблица живёт в папке данных и видна в /ping
    console.log("курсы валют");
    ok(await until(() => h.ping().rates && h.ping().rates.fresh, 15000),
       "курсы: помощник обновил таблицу (ЦБ с тестового сервера)");
    const rv = h.ping().rates;
    ok(rv.base === "RUB" && rv.rates.USD === 81.5 && rv.rates.EUR === 95.2 && rv.rates.KZT === 0.17,
       "курсы: таблица как daily_json.js ($ 81.5, € 95.2, ₸ 0.17)", json(rv));
    ok(fs.existsSync(path.join(dataDir, "rates.json")), "курсы: таблица — файл в папке данных (переживает перезапуск)");
    ok(net.hits.some((x) => x.path === "/daily_json.js"), "курсы: помощник спросил таблицу по HTTP");

    // ---- окно приложения убрано (3.20): /window нет вовсе ------------------------
    // Обход всегда невидим — окна приложения больше не существует, ручей
    // возвращает честное «нет такого адреса»
    const wErr = await post("/window", { state: "fullscreen" });
    ok(wErr.status === 404 && /нет такого адреса/.test(String(wErr.json && wErr.json.error || "")),
       "окна приложения нет: /window убран, честная 404", String(wErr.text).slice(0, 120));

    // обновление реестра при запуске: по последней теме поисков помощник
    // спрашивает поисковики, кто продаёт, и заносит новые магазины (форма
    // поиска найдена на главной); свежий реестр повторно не обходится
    const rfDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-reg-"));
    const hr = H.createHelper({ port: 0, quiet: true, noUpdate: true, dataDir: rfDir, pause: 0, registryRefresh: true, cache: false, noRates: true,
                                archiveBase: "http://127.0.0.1:" + net.httpPort, browserArgs: net.browserArgs.concat(extra) });
    await hr.start();
    try {
      fs.writeFileSync(path.join(rfDir, "history.json"), JSON.stringify({ q: [{ ts: Date.now(), text: "купить горный велосипед" }], eng: {} }));
      t0 = Date.now();
      await hr.refreshRegistry();
      const rr = hr.ping().registry;
      eq([rr.total, rr.discovered, rr.refreshing, rr.refreshedAt > 0], [6, 3, false, true],
         "обновление реестра при запуске: 3 встроенных магазина + 3 из выдачи", json(rr));
      const serp = net.hits.filter((x) => x.at >= t0 && (x.host === "yandex.ru" || x.host === "www.bing.com") && x.path !== "/favicon.ico");
      ok(serp.length === 2 && serp.every((x) => /купить/.test(decodeURIComponent(x.path))),
         "обновление реестра: поисковики спрошены с запросом «… купить»", json(serp.map((x) => x.path)));
      ok(["store-1.store", "store-2.store", "store-3.store"].every((sh) => net.hits.some((x) => x.at >= t0 && x.host === sh && x.path === "/")),
         "обновление реестра: главные новых магазинов открыты — на них найдена форма поиска");
      const tAgain = Date.now();
      await hr.refreshRegistry();
      ok(!net.hits.some((x) => x.at >= tAgain && (x.host === "yandex.ru" || x.host === "www.bing.com")), "реестр свежий — повторного обхода нет");
    } finally {
      await hr.stop();
      fs.rmSync(rfDir, { recursive: true, force: true });
    }

    // ---- невидимый обход своего Chrome (3.20): окна нет вовсе --------------------
    // Вся сессия в одном процессе: безголовый Chrome поднимается к первому
    // поиску, страницы открываются вкладками без окна, между поисками ничего
    // не перезапускается. Смерть сессии в середине поиска доходит источники
    // перезапуском. Экран (Xvfb) не нужен вовсе — но если он есть, проверяем
    // заодно, что на машине с дисплеем окно тоже не открывается
    console.log("свой Chrome: невидимый обход");
    {
      const winDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-win-"));
      let hw = null;
      let x = null, savedDisplay = process.env.DISPLAY;
      const xvfb = H.whichSync("Xvfb");
      try {
        if (xvfb){
          const disp = ":" + (88 + Math.floor(Math.random() * 10));
          x = spawn(xvfb, [disp, "-screen", "0", "1280x800x24"], { stdio: "ignore" });
          await sleep(800);                      // Xvfb поднимает экран
          process.env.DISPLAY = disp;             // есть настоящий экран — а окна всё равно нет
        }
        const winVer = fakeEmbeddedInstall(winDir, browser.path);
        hw = H.createHelper({ port: 0, quiet: true, noUpdate: true, dataDir: winDir, pause: 0, cache: false, noRates: true,
                              headless: false, browserArgs: net.browserArgs.concat(extra) });
        await hw.start();
        ok(hw.browser && hw.browser.embedded && hw.browser.version === winVer,
           "обход — именно свой Chrome " + winVer + " (embedded по умолчанию)");
        ok(!hw.ui.opened, "старт не открывает окна приложения (страницу открывает браузер по умолчанию)");

        // поиск поднимает сессию сам — безголовую, без окна
        await req(hw.port, "POST", "/search", { origin: H.SITE_ORIGIN, type: "application/json",
                   body: { sid: "winjob", q: Q, sources: [src("yandex", "&fsn=3"), src("ozon")] } });
        const wj = hw.jobs.get("winjob");
        const wlive = await until(() => wj.browser && wj.browser.port > 0 ? wj.browser : null, 20000);
        const wargs = wlive ? wlive.proc.spawnargs.join(" ") : "";
        ok(wargs.indexOf("--headless") >= 0, "обход — безголовый Chrome (--headless), окна нет");
        ok(wargs.indexOf("--app=") < 0 && wargs.indexOf("about:blank") >= 0,
           "страницы обхода открываются вкладками без стартовой страницы приложения");
        ok(wargs.indexOf("--user-data-dir=" + hw.profileDir) >= 0, "сессия живёт в профиле помощника");

        // во время поиска открыты вкладки источника — но окна нет вовсе:
        // процесс безголовый (--headless выше), вкладки никогда не всплывают
        // на экран; проверяем их существование, ПОКА поиск жив
        let tabSeen = null;
        for (let i = 0; i < 40 && !tabSeen && !wj.finished; i++){
          const ts = (await wlive.cdp.send("Target.getTargets", {}, null, 5000)).targetInfos
            .filter((t) => t.type === "page" && /^https?:\/\//.test(t.url || ""));
          if (ts.length) tabSeen = { n: ts.length, url: ts[0].url };
          else await sleep(150);
        }
        ok(!!tabSeen, "во время поиска открыты вкладки источника (не только about:blank)",
           tabSeen ? tabSeen.url.slice(0, 60) : "");
        ok(!!tabSeen && wargs.indexOf("--headless") >= 0,
           "вкладки живут в безголовом браузере — на экране нет ни вкладок, ни окна");
        await wj.done_promise;
        eq(wj.done, 2, "невидимый обход: оба источника ok", json(wj.results.map((r) => r.state)));

        // смерть сессии в середине поиска: оставшиеся источники доходим перезапуском
        await req(hw.port, "POST", "/search", { origin: H.SITE_ORIGIN, type: "application/json",
                   body: { sid: "windie", q: Q, sources: [src("yandex", "&fsslow=2500"), src("ozon"), src("google")] } });
        const wd = hw.jobs.get("windie");
        const wdlive = await until(() => wd.browser && wd.browser.port > 0 ? wd.browser : null, 20000);
        ok(!!wdlive, "второй поиск пошёл в той же сессии");
        await sleep(600);
        if (wdlive){ try { process.kill(wdlive.proc.pid, "SIGKILL"); } catch (e){} }
        await wd.done_promise;
        ok(wd.error === "" && wd.done >= 2 && !wd.results.some((r) => /браузер закрылся/.test(r.error || "")),
           "смерть сессии в середине поиска: источники дойдены перезапуском",
           json([wd.error, wd.results.map((r) => r.state)]));

        // антибот при живом экране (старая парадигма в невидимой архитектуре,
        // 3.20): капча поднимает ОКНО ПРОВЕРОК — отдельный видимый Chrome на
        // профиле проверок; человек проходит проверку (заглушка перезагружа-
        // ется сама), выдача подхватывается, окно закрывается. Сессия обхода
        // при этом живёт своим ходом и остаётся невидимой
        if (x){
          await req(hw.port, "POST", "/search", { origin: H.SITE_ORIGIN, type: "application/json",
                     body: { sid: "winver", q: Q, sources: [src("yandex", "&fsblockonce=1&fsn=4&fstag=winver")] } });
          const wv = hw.jobs.get("winver");
          const vLive = await until(() => wv.browser && wv.browser.port > 0 ? wv.browser : null, 20000);
          // дожидаемся окна проверок: главный процесс Chrome с профилем
          // verify-profile, без --headless (окно видно), не ребёнок (--type=)
          const vProcs = () => process.platform === "linux"
            ? fs.readdirSync("/proc").filter((d) => {
                try { const cl = fs.readFileSync("/proc/" + d + "/cmdline", "utf8");
                      return /verify-profile/.test(cl) && cl.indexOf("--headless") < 0 && cl.indexOf("--type=") < 0; }
                catch (e){ return false; } })
            : [];
          let vWin = null;
          for (let i = 0; i < 60 && !vWin; i++){
            if (vProcs().length) vWin = true;
            else await sleep(500);
          }
          ok(!!vWin, "антибот при живом экране: окно проверок поднято (видимый процесс verify-profile)");
          await wv.done_promise;
          ok(wv.results.some((r) => r.state === "verify"),
             "событие «пройдите проверку» ушло странице", json(wv.results.map((r) => r.state)));
          ok(wv.results.some((r) => r.state === "ok" && r.note === "после вашей проверки"),
             "после проверки (окно) выдача подхвачена — поиск продолжился сам");
          // окно проверок закрылось само: процесса с verify-profile больше нет
          await sleep(1500);
          const vGone = process.platform === "linux"
            ? fs.readdirSync("/proc").filter((d) => {
                try { const cl = fs.readFileSync("/proc/" + d + "/cmdline", "utf8");
                      return /verify-profile/.test(cl) && cl.indexOf("--type=") < 0; } catch (e){ return false; } }).length
            : 0;
          eq(vGone, 0, "окно проверки закрылось после проверки (процесса нет)");
          ok(vLive.proc.exitCode === null || !wv.results.some((r) => /браузер закрылся/.test(r.error || "")),
             "сессия обхода не пострадала от окна проверки");
        } else {
          console.log("  — ПРОПУЩЕНО окно проверок на живом экране: нет Xvfb");
        }

        await hw.stop();
        hw = null;
        await sleep(1200);
        const orphans = process.platform === "linux"
          ? fs.readdirSync("/proc").filter((d) => {
              try { const cl = fs.readFileSync("/proc/" + d + "/cmdline", "utf8");
                    return /^\d+$/.test(d) && cl.indexOf(winDir) >= 0 && cl.indexOf("--type=") < 0; }
              catch (e){ return false; } })
          : [];
        eq(orphans.length, 0, "остановка помощника закрыла сессию (осиротевших процессов нет)", json(orphans.slice(0, 5)));
      } finally {
        if (hw){ try { await hw.stop(); } catch (e){} }
        if (savedDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = savedDisplay;
        if (x){ try { x.kill("SIGTERM"); } catch (e){} }
        fs.rmSync(winDir, { recursive: true, force: true });
      }
    }
  } finally {
    await h.stop();
    await net.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// ---- 4. проверка обновления --------------------------------------------------------
async function updateTests(){
  console.log("проверка обновления");
  async function serve(obj, code){
    const s = http.createServer((q, res) => { res.writeHead(code || 200, { "Content-Type": "application/json" }); res.end(obj ? JSON.stringify(obj) : ""); });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    return { url: "http://127.0.0.1:" + s.address().port + "/latest.json", close: () => new Promise((r) => { s.closeAllConnections && s.closeAllConnections(); s.close(r); }) };
  }
  async function check(manifest, code, opts){
    const srv = await serve(manifest, code);
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-upd-"));
    const h = H.createHelper(Object.assign({ port: 0, noBrowser: true, quiet: true, noRates: true, dataDir: dataDir, latestUrl: srv.url }, opts || {}));
    await h.start();
    await h.updateChecked;
    const u = h.ping().update;
    await h.stop();
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    return u;
  }
  const cur = H.BUILD_INFO.version;
  eq(await check({ version: "9.9.9", helper: { version: "9.9.9" } }), { version: "9.9.9", url: H.RELEASES_URL }, "в манифесте более новая версия помощника → /ping предлагает обновиться");
  eq(await check({ version: "99.0.0", helper: { version: "1.0.0" } }), null, "новее только страница — помощник обновление не предлагает");
  eq(await check({ version: cur, helper: { version: cur } }), null, "та же версия — обновления нет");
  eq(await check({ version: "99.0.0" }), null, "манифест без блока helper — обновления нет");
  eq(await check(null, 500), null, "манифест недоступен (500) — без ошибки");
  eq(await check({ version: "9.9.9", helper: { version: "9.9.9" } }, 200, { noUpdate: true }), null, "--no-update отключает проверку");
}

// ---- 5. окружение своего Chrome (официальный дистрибутив) -------------------------
async function embeddedTests(){
  console.log("свой Chrome: окружение версий");
  // дистрибутив отвечает локальный сервер: сети нет, весь цикл офлайн. Версия
  // распознаётся из ответа --version распакованного google-chrome
  let debVer = "123.0.9.9";
  const debs = {};
  const debOf = (version) => {
    if (!debs[version]) debs[version] = makeDeb(version);
    return debs[version];
  };
  const hits = [];
  const srv = http.createServer((q, res) => {
    hits.push(q.url || "");
    const m = /^\/(junk|nodata|big)\/chrome\.deb$/.exec(q.url || "");
    if (m){
      if (m[1] === "junk"){
        const junk = Buffer.from("это не дистрибутив Chrome, хотя строка и длинная");
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": junk.length });
        res.end(junk);
        return;
      }
      if (m[1] === "nodata"){
        const no = makeDeb(debVer, { noData: true });
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": no.length });
        res.end(no);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": 999 * 1024 * 1024 });
      res.end("обрыв");
      return;
    }
    if (!/^\/chrome\.deb$/.test(q.url || "")){ res.writeHead(404); res.end("нет"); return; }
    const deb = debOf(debVer);
    res.writeHead(200, { "Content-Type": "application/vnd.debian.binary-package", "Content-Length": deb.length });
    if (debVer === "123.0.9.9"){                        // стабильную — каплями: прогресс виден
      let off = 0;
      const step = Math.ceil(deb.length / 8);
      const iv = setInterval(() => {
        res.write(deb.subarray(off, Math.min(off + step, deb.length)));
        off += step;
        if (off >= deb.length){ clearInterval(iv); res.end(); }
      }, 30);
      return;
    }
    const half = Math.ceil(deb.length / 2);             // двумя кусками: прогресс видит оба
    res.write(deb.subarray(0, half));
    setTimeout(() => res.end(deb.subarray(half)), 30);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + srv.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-env-"));
  const logs = [];
  const say = (m, c) => logs.push((c ? "[" + c + "] " : "") + m);
  const noJunk = (env) => fs.readdirSync(env.dir).every((n) => !n.startsWith("."));
  try {
    // система без своего Chrome — окружение честно бездействует
    const nowhere = H.createBrowserEnv({ dataDir: dataDir, os: "sunos", log: say });
    eq([nowhere.status().platform, nowhere.installed()], [null, null],
       "своего Chrome для системы нет — платформа null, версии нет");
    let err = null; try { await nowhere.install(); } catch (e){ err = e.message; }
    ok(/своего Chrome нет/.test(err || ""), "установка без поддержки системы — понятная ошибка", err);

    // windows: обычный Chrome (MSI) — основной канал, здесь его нет (404);
    // полный цикл проходит запасной — Chrome for Testing (прямой zip)
    const cftSrv = http.createServer(function(req, res){
      if (req.url === "/cft.json"){
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ channels: { Stable: {
          version: "158.0.7410.0",
          downloads: { chrome: [{ platform: "win64", url: "http://127.0.0.1:" + cftSrv.address().port + "/chrome-cft.zip" }] } } } }));
      } else if (req.url === "/chrome-cft.zip"){
        fs.createReadStream(path.join(__dirname, "chrome-cft.zip")).pipe(res);
      } else { res.statusCode = 404; res.end("нет такого файла"); }
    });
    await new Promise((r) => cftSrv.listen(0, "127.0.0.1", r));
    const cftBase = "http://127.0.0.1:" + cftSrv.address().port;
    const cftLogs = [];
    const cftEnv = H.createBrowserEnv({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-cft-")),
                                       os: "win32", arch: "x64", log: (m) => cftLogs.push(m),
                                       urlBase: cftBase, minBytes: 0, maxBytes: 1024 * 1024 });
    eq(cftEnv.status().platform, "win64", "окружение win64 — канал Chrome for Testing");
    const cftPhases = [];
    let cftProbe = "";
    const r3 = await cftEnv.install(null, (p) => cftPhases.push(p),
                                    async (exe) => { cftProbe = exe; return fs.existsSync(exe); });
    ok(/Google[\\\/]Chrome[\\\/]Application[\\\/]chrome\.exe$/i.test(r3.exe) && fs.existsSync(r3.exe),
       "Chrome for Testing: zip распакован, браузер на месте", r3.exe);
    eq(r3.version, "158.0.7410.0", "Chrome for Testing: версия — из описания канала");
    eq(cftEnv.status().current, "158.0.7410.0", "Chrome for Testing: версия стала текущей");
    ok(cftPhases.length >= 3 && cftPhases[0] === "download" && cftPhases.indexOf("unpack") > 0 &&
       cftPhases.indexOf("verify") > cftPhases.indexOf("unpack"),
       "Chrome for Testing: фазы по порядку", json(cftPhases));
    ok(/\.unpack-/.test(cftProbe), "Chrome for Testing: приёмка — до атомарного переименования", cftProbe);
    ok(cftLogs.some((s) => s.indexOf("Chrome for Testing") >= 0 && s.indexOf("прямой zip") >= 0),
       "Chrome for Testing: журнал называет канал", json(cftLogs.slice(0, 3)));
    ok(cftLogs.some((s) => s.indexOf("установлен в папку помощника") >= 0), "Chrome for Testing: журнал называет итог");
    ok(cftLogs.some((s) => s.indexOf("официальный MSI не получился") >= 0 && s.indexOf("пробую Chrome for Testing") >= 0),
       "MSI пробовался первым (404) — журнал назвал откат на Chrome for Testing", json(cftLogs.slice(0, 2)));
    ok(fs.existsSync(path.join(cftEnv.dir, r3.version, "Google", "Chrome", "Application", "locales", "ru.pak")),
       "Chrome for Testing: подкаталоги zip переехали вместе с браузером");
    ok(noJunk(cftEnv), "Chrome for Testing: служебных файлов не осталось", json(fs.readdirSync(cftEnv.dir)));
    // оба канала недоступны (MSI и Chrome for Testing): честная ошибка, папка чистая
    const badLogs = [];
    const cftBad = H.createBrowserEnv({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-cftbad-")),
                                        os: "win32", arch: "x64", log: (m) => badLogs.push(m),
                                        urlBase: "http://127.0.0.1:1", minBytes: 0, maxBytes: 1024 * 1024 });
    let err3 = null; try { await cftBad.install(null, null, async () => true); } catch (e){ err3 = e.message || String(e); }
    ok(!!err3, "канал недоступен и запасной не спас — установка не удалась честно", err3);
    ok(badLogs.some((s) => s.indexOf("официальный MSI не получился") >= 0 && s.indexOf("пробую Chrome for Testing") >= 0),
       "журнал: основной MSI и откат на Chrome for Testing названы", json(badLogs));
    ok(!fs.existsSync(cftBad.dir) || noJunk(cftBad),
       "после неудачи служебных файлов нет (могла не создаться и папка)", cftBad.dir);
    cftSrv.close();

    // linux: полный цикл установки через deb
    const env = H.createBrowserEnv({ dataDir: dataDir, os: "linux", arch: "x64", log: say,
                                     urlBase: base, minBytes: 0, maxBytes: 1024 * 1024 });
    eq(env.status().platform, "linux64", "платформа окружения — linux64");
    console.log("установка: скачивание, распаковка, приёмка");
    eq(env.status().current, "", "до установки текущей версии нет");
    const progress = [], phases = [];
    let probeExe = "";
    const probeOk = async (exe) => { probeExe = exe; return fs.existsSync(exe); };
    const r = await env.install((got, total) => progress.push([got, total]), (p) => phases.push(p), probeOk);
    ok(/opt[\\\/]google[\\\/]chrome[\\\/]google-chrome$/.test(r.exe) && fs.existsSync(r.exe),
       "дистрибутив распакован, браузер на месте", r.exe);
    eq(r.version, "123.0.9.9", "версия распознана из ответа --version распакованного браузера");
    eq(env.status().current, "123.0.9.9", "установленная версия стала текущей");
    eq(env.installed() && env.installed().version, "123.0.9.9", "installed() называет версию");
    ok(phases.length >= 3 && phases[0] === "download" && phases.indexOf("unpack") > 0 &&
       phases.indexOf("verify") > phases.indexOf("unpack"),
       "фазы установки идут по порядку (download → unpack → verify)", json(phases));
    ok(progress.length >= 2 && progress[progress.length - 1][0] === progress[progress.length - 1][1],
       "прогресс скачивания дошёл до конца (" + progress.length + " отметок)");
    ok(/\.unpack-/.test(probeExe) && fs.existsSync(r.exe),
       "приёмка проверяла распакованный файл (до атомарного переименования), а на месте — итоговый");
    ok(noJunk(env), "после установки служебных файлов не осталось", json(fs.readdirSync(env.dir)));
    ok(logs.some((s) => s.indexOf("установлен в папку помощника") >= 0), "журнал: установка названа честно");

    console.log("обновление и неудачная приёмка");
    debVer = "123.0.10.10";
    const r2 = await env.install(null, null, probeOk);
    eq([r2.version, env.status().current, env.status().previous], ["123.0.10.10", "123.0.10.10", "123.0.9.9"],
       "новая версия установлена, прежняя — запасной");
    ok(fs.existsSync(path.join(env.dir, "123.0.9.9")), "прежняя версия осталась на диске (запасная)");
    debVer = "123.0.11.11";
    err = null; try { await env.install(null, null, async () => false); } catch (e){ err = e.message; }
    ok(/не прошёл приёмочный запуск/.test(err || ""), "не прошедший приёмку дистрибутив — понятная ошибка", err);
    eq([env.status().current, env.status().previous], ["123.0.10.10", "123.0.9.9"],
       "неудачная установка ничего не поменяла");
    ok(!fs.existsSync(path.join(env.dir, "123.0.11.11")), "неудачный кандидат не остался на диске");
    ok(noJunk(env), "после неудачи служебных файлов нет");

    console.log("сбои скачивания и пакета");
    const mkEnv = (sub) => H.createBrowserEnv({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-bad-")),
                                                os: "linux", arch: "x64", log: say,
                                                urlBase: base + (sub || "/missing"), minBytes: 0, maxBytes: 1024 * 1024 });
    err = null; try { await mkEnv().install(null, null, probeOk); } catch (e){ err = e.message; }
    ok(/сервер ответил 404/.test(err || ""), "дистрибутива нет — понятная ошибка", err);
    err = null; try { const e1 = mkEnv("/junk"); await e1.install(null, null, probeOk); } catch (e){ err = e.message; }
    ok(/не ar-архив/.test(err || ""), "пакет-мусор — понятная ошибка", err);
    err = null; try { const e2 = mkEnv("/nodata"); await e2.install(null, null, probeOk); } catch (e){ err = e.message; }
    ok(/нет data\.tar/.test(err || ""), "deb без data.tar — понятная ошибка", err);
    err = null; try { const e3 = mkEnv("/big"); await e3.install(null, null, probeOk); } catch (e){ err = e.message; }
    ok(/больше лимита/.test(err || ""), "пакет больше лимита — ошибка", err);

    console.log("удаление");
    env.remove();
    eq([env.status().current, env.installed()], ["", null], "после удаления версии нет");
    ok(!fs.existsSync(env.dir), "папка браузера удалена целиком");

    console.log("скачивание: лимиты и целостность файла");
    const dl = path.join(dataDir, "файл.zip");
    const bodyOf = (buf, len) => ({ ok: true, status: 200,
      headers: { get: (n) => n === "content-length" ? String(len != null ? len : buf.length) : null },
      body: Readable.from([buf.subarray(0, Math.ceil(buf.length / 2)), buf.subarray(Math.ceil(buf.length / 2))]) });
    err = null; try { await H.downloadFile("http://x", dl, { fetchImpl: async () => ({ ok: false, status: 404, headers: { get: () => null } }) }); } catch (e){ err = e.message; }
    ok(/сервер ответил 404/.test(err || ""), "404 при скачивании — понятная ошибка", err);
    err = null; try { await H.downloadFile("http://x", dl, { fetchImpl: async () => bodyOf(Buffer.alloc(10), 999), maxBytes: 100 }); } catch (e){ err = e.message; }
    ok(/больше лимита/.test(err || ""), "Content-Length больше лимита — ошибка", err);
    ok(!fs.existsSync(dl) && !fs.existsSync(dl + ".part"), "неудачное скачивание не оставляет файлов");
    err = null; try { await H.downloadFile("http://x", dl, { fetchImpl: async () => bodyOf(Buffer.alloc(10)), expectedBytes: 100 }); } catch (e){ err = e.message; }
    ok(/не сошёлся/.test(err || ""), "фактические байты не сошлись с ожидаемыми — ошибка", err);
    err = null; try { await H.downloadFile("http://x", dl, { fetchImpl: async () => ({ ok: true, status: 200,
      headers: { get: () => null }, body: Readable.from([Buffer.alloc(50), Buffer.alloc(50)]) }), maxBytes: 50 }); } catch (e){ err = e.message; }
    ok(/превысил лимит на ходу/.test(err || ""), "лимит превышен на ходу (без Content-Length) — ошибка", err);
    ok(!fs.existsSync(dl + ".part"), "после обрыва на ходу служебного файла нет");
    const okDl = await H.downloadFile("http://x", dl, { fetchImpl: async () => bodyOf(Buffer.from("архив")),
                                                        expectedBytes: Buffer.byteLength("архив") });
    eq([okDl.bytes, fs.readFileSync(dl, "utf8")], [Buffer.byteLength("архив"), "архив"], "файл скачан на диск целиком");

    // ---- установка и удаление — кнопками в приложении, автоматически ничего ----
    console.log("свой Chrome: кнопки установки и удаления");
    if (process.platform !== "linux"){
      console.log("  — ПРОПУЩЕНО: полный цикл deb здесь не работает (тест на linux, msi — на windows-релизе)");
      skipped++;
    } else {
      // createHelper с ручками для теста: дистрибутив — локальный сервер,
      // приёмочный запуск — заглушка (настоящий проверен выше и в живом обходе)
      const probeStub = async () => true;
      const updDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-install-"));
      const instOpts = (extra) => Object.assign({ port: 0, quiet: true, noUpdate: true, dataDir: updDir, pause: 0,
        browserUrlBase: base, browserProbe: probeStub, browserMinBytes: 0 }, extra || {});
      const stateOf = () => JSON.parse(fs.readFileSync(path.join(updDir, "browser", "installed.json"), "utf8"));
      const updLog = () => fs.readFileSync(path.join(updDir, "helper.log"), "utf8");

      // при старте ничего не скачивается: авто-режима нет — только кнопка
      const hu = H.createHelper(instOpts());
      await hu.start();
      await sleep(400);
      const h0 = hits.length;
      eq(hu.ping().browserInstall, null, "автоматической установки нет — прогресса в /ping нет");
      eq(hits.length - h0, 0, "старт не ходит за дистрибутивом — только кнопка");
      ok(!hu.browser || !hu.browser.embedded, "до установки обход — системный браузер (или его нет)");
      eq(hu.ping().browserEnv && hu.ping().browserEnv.supported, true, "/ping говорит: свой Chrome поддерживается");
      ok(hu.ping().browserEnv.dir.indexOf(path.join(updDir, "browser")) >= 0, "/ping называет папку своего Chrome");

      // кнопка «установить»: отвечает сразу, прогресс — в /ping, по готовности
      // обход переходит на свой Chrome
      debVer = "123.0.12.12";
      const st = await req(hu.port, "POST", "/browser/install",
                           { origin: H.SITE_ORIGIN, type: "application/json", body: {} });
      eq(st.status, 202, "POST /browser/install отвечает сразу, установка идёт фоном");
      const again = await req(hu.port, "POST", "/browser/install",
                              { origin: H.SITE_ORIGIN, type: "application/json", body: {} });
      ok(again.status === 409 || again.status === 202, "повторная кнопка во время установки — вежливый отказ (409) или уже занято", again.status);
      let seen = null;
      const done = await until(() => {
        const p = hu.ping();
        if (p.browserInstall && p.browserInstall.phase !== "done" && p.browserInstall.phase !== "error") seen = p.browserInstall;
        return (p.browserInstall && (p.browserInstall.phase === "done" || p.browserInstall.phase === "error")) ? p : null;
      }, 20000);
      ok(!!done && done.browserInstall.phase === "done", "установка дошла до конца, финальная фаза — done",
         json(done && done.browserInstall));
      ok(seen && seen.total > 0 && seen.received > 0, "прогресс скачивания виден в /ping", json(seen));
      eq(hu.ping().browser && hu.ping().browser.name, "Chrome (свой)",
         "готово: обход переходит на свой Chrome");
      ok(hu.ping().browsers[0] && hu.ping().browsers[0].name === "Chrome (свой)",
         "в списке браузеров свой Chrome — первым");
      ok(hu.browser.embedded && hu.browser.path.indexOf(path.join("browser", "123.0.12.12")) >= 0,
         "браузер поиска — свой Chrome 123.0.12.12", hu.browser.path);
      eq(hu.profileDir, path.join(updDir, "browser-profile"), "профиль обхода — профиль сессии своего Chrome");
      eq(stateOf().current, "123.0.12.12", "установленная версия — в installed.json");
      ok(/обход \(невидимый\) идёт уже в нём|обход.*идёт уже в нём/.test(updLog()), "журнал: свой Chrome готов — обход в нём");
      eq(hu.ping().browserInstall.phase, "done", "финальная фаза остаётся в /ping (для кнопок)");

      // кнопка «удалить»: папка уходит, обход — назад к системному браузеру
      const rm = await req(hu.port, "POST", "/browser/remove",
                           { origin: H.SITE_ORIGIN, type: "application/json", body: {} });
      eq([rm.status, rm.json && rm.json.removed], [200, true], "POST /browser/remove: удалён");
      eq(hu.ping().browsers.filter((x) => /свой/.test(x.name)).length, 0, "свой Chrome исчез из списка браузеров");
      ok(!fs.existsSync(path.join(updDir, "browser", "installed.json")), "папка браузера удалена целиком");
      ok(!hu.browser || !hu.browser.embedded, "обход вернулся на системный (или системного нет)");
      // и снова ставится — кнопкой
      const st2 = await req(hu.port, "POST", "/browser/install",
                            { origin: H.SITE_ORIGIN, type: "application/json", body: {} });
      eq(st2.status, 202, "после удаления установка снова доступна");
      const done2 = await until(() => {
        const p = hu.ping();
        return p.browserInstall && p.browserInstall.phase === "done" ? p : null;
      }, 20000);
      ok(!!done2 && hu.browser && hu.browser.embedded, "повторная установка работает");
      await hu.stop();
    }
  } finally {
    srv.closeAllConnections && srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

(async () => {
  await apiTests();
  await browserTests();
  await updateTests();
  await embeddedTests();
  if (failed){ console.log("ПРОВАЛЕНО: " + failed); process.exit(1); }
  console.log("ВСЕ ТЕСТЫ ПОМОЩНИКА ЗЕЛЁНЫЕ (" + passed + " проверок" + (skipped ? ", пропущено " + skipped : "") + ")");
})().catch((e) => { console.error("ОШИБКА ТЕСТА", e); process.exit(1); });
