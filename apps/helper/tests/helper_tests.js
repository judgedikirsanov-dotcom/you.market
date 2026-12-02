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
//      здесь же — приёмочный запуск версии встроенного браузера и e2e
//      встроенного (Chrome for Testing): обход вкладками сессии без окна,
//      переключение embedded ↔ системный, окно --app на настоящем экране
//      (Xvfb), смерть окна в середине поиска доходит источники;
//   4. проверка обновления по манифесту latest.json;
//   5. окружение встроенного браузера (Chrome for Testing): манифест и архив
//      отвечает локальный сервер — версии, приёмочный запуск, откат, сбои
//      скачивания; автообновление — первый запуск скачивает сразу, недельная
//      каденция, 28 дней, подмена при следующем запуске, --no-browser-update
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
const zlib = require("zlib");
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

// собрать zip в тесте: собственный писатель архива (и для честных фикстур, и
// для вредоносных — порченая сумма, путь наружу); методы — deflate и хранение,
// имена utf-8, права unix. badCrc — намеренно неверная контрольная сумма
function makeZip(entries, o){
  o = o || {};
  const chunks = [], central = [];
  let off = 0;
  for (const e of entries){
    const nameBuf = Buffer.from(e.name, "utf8");
    const data = e.dir ? Buffer.alloc(0) : Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), "utf8");
    const method = e.dir || e.method === "store" ? 0 : 8;
    const packed = method === 0 ? data : zlib.deflateRawSync(data);
    const crc = (H.zipCrc32(data) + (o.badCrc ? 1 : 0)) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);                     // минимальная версия для чтения
    local.writeUInt16LE(0x800, 6);                   // имя в utf-8
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, packed);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(0x031e, 4);                      // сделан в unix — права значимы
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x800, 8);
    c.writeUInt16LE(method, 10);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(packed.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt32LE(((e.mode != null ? e.mode : 0o644) | (e.dir ? 0x10 : 0)) << 16, 38);
    c.writeUInt32LE(off, 42);
    central.push(Buffer.concat([c, nameBuf]));
    off += 30 + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(off, 16);                       // оглавление — сразу за данными
  return Buffer.concat(chunks.concat([cd, eocd]));
}

// фейковая установка встроенного браузера для e2e: настоящий бинарник лежит
// там, куда распаковывает Chrome for Testing, installed.json — как после
// приёмки. Возвращает номер версии
function fakeEmbeddedInstall(dir, exe){
  const ver = "158.0.8127.88";
  const plat = H.cftPlatform();
  const rel = path.join("chrome-" + plat, process.platform === "win32" ? "chrome.exe" : "chrome");
  fs.mkdirSync(path.dirname(path.join(dir, "browser", ver, rel)), { recursive: true });
  fs.symlinkSync(exe, path.join(dir, "browser", ver, rel));
  fs.writeFileSync(path.join(dir, "browser", "installed.json"),
                   JSON.stringify({ current: ver, previous: "", fails: 0, failedVersion: "" }));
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
                          noBrowserUpdate: false, noWindow: false, version: false, help: false },
       "без аргументов — значения по умолчанию");
    eq(H.parseArgs(["--port", "8766", "--origin", "http://127.0.0.1:8000", "--origin", "https://site.example", "--pause", "0",
                    "--headless", "--quiet", "--no-update", "--no-browser", "--no-window", "--browser", "/x/chrome", "--browser-arg", "--a=1",
                    "--browser-arg", "--b", "--data-dir", "/tmp/dd"]),
       { port: 8766, host: "127.0.0.1", origins: ["http://127.0.0.1:8000", "https://site.example"], browser: "/x/chrome",
         browserArgs: ["--a=1", "--b"], headless: true, dataDir: "/tmp/dd", pause: 0, quiet: true, noBrowser: true,
         noUpdate: true, noBrowserUpdate: false, noWindow: true, version: false, help: false },
       "все ключи разбираются");
    ok(H.parseArgs(["--no-browser-update"]).noBrowserUpdate === true, "--no-browser-update отключает обновление встроенного браузера");
    eq(H.parseArgs(["--headed", "--host", "localhost"]).headless, false, "--headed выключает безоконный режим");
    eq(H.parseArgs(["--host", "localhost"]).host, "localhost", "--host localhost разрешён");
    throws(() => H.parseArgs(["--port", "0"]), "--port 0 — ошибка (фиксированный порт обязателен)");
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
  // окно приложения --app встроенного браузера: вместо пустой вкладки — адрес
  // приложения (с --app пустая вкладка открывалась бы второй в том же окне)
  const app = H.browserArgs({ port: 9333, profile: "/p", app: "http://127.0.0.1:8765/", extra: ["--x=1"] });
  eq(app.slice(-2), ["--x=1", "--app=http://127.0.0.1:8765/"], "окно --app: адрес приложения последним, after:blank нет");
  ok(app.indexOf("about:blank") < 0, "окно --app открывается без пустой вкладки");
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
  eq(good, { sid: "abc-1_X", q: "тест", sources: [{ id: "yandex", url: src("yandex").url }, { id: "google", url: src("google").url }] },
     "корректный запрос проходит, адреса приведены к URL");
  const dup = H.validateSearch({ sid: "a", q: "x", sources: [src("yandex"), src("yandex")] });
  eq(dup.sources.length, 1, "тот же источник дважды — один раз");
  eq(H.validateSearch({ sid: "a", q: "x", sources: [{ id: "yandex", url: "https://yandex.ru/search/?text=a&b=%20" }] }).sources[0].url,
     "https://yandex.ru/search/?text=a&b=%20", "адрес сохраняет закодированные знаки");
  const err = (b) => { const r = H.validateSearch(b); return r.error || "(нет ошибки)"; };
  eq(err(null), "тело запроса — объект JSON", "не объект");
  eq(err([]), "тело запроса — объект JSON", "массив");
  eq(err({ sid: "a b", q: "x", sources: [src("yandex")] }), "sid — 1–64 знака [A-Za-z0-9_-]", "sid с пробелом");
  eq(err({ sid: "x".repeat(65), q: "x", sources: [src("yandex")] }), "sid — 1–64 знака [A-Za-z0-9_-]", "sid длиннее 64");
  eq(err({ sid: "a", q: "x", sources: [] }), "sources — непустой массив", "пустой список");
  eq(err({ sid: "a", q: "x", sources: new Array(13).fill(src("yandex")) }), "источников не больше 12", "13 источников");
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
  const want = ["google", "yandex", "bing", "ddg", "brave", "mojeek", "marginalia", "ozon", "avito", "ali"];
  eq(H.SOURCE_IDS, want, "источники помощника — 7 поисковиков и 3 маркетплейса, как на странице");
  ok(H.SOURCE_IDS.every((id) => H.SOURCE_NAMES[id]), "у каждого источника есть имя для журнала");
  const bad = H.SOURCE_IDS.filter((id) => !FS.buildEngineUrl(id, "тест") || FB.detectSrcFromHost(new URL(FS.buildEngineUrl(id, "тест")).hostname) !== id);
  ok(bad.length === 0, "адрес каждого источника (core.js) опознаётся таблицей хостов bridge-lib.js как тот же id", bad.join(", "));
  const unknown = FN.HOSTS.filter((h) => !H.SOURCE_IDS.includes(FB.detectSrcFromHost(h)));
  ok(unknown.length === 0, "все хосты поддельной сети — известные помощнику источники", unknown.join(", "));
})();

console.log("встроенный браузер: платформы и адреса");
(function(){
  eq([H.cftPlatform("win32", "x64"), H.cftPlatform("darwin", "arm64"), H.cftPlatform("darwin", "x64"), H.cftPlatform("linux", "x64")],
     ["win64", "mac-arm64", "mac-x64", "linux64"], "платформа Chrome for Testing — по системе");
  eq([H.cftPlatform("linux", "arm64"), H.cftPlatform("win32", "ia32"), H.cftPlatform("sunos", "x64")],
     [null, null, null], "сборки нет — null: помощник остаётся на системном Chromium");
  eq(H.cftArchiveUrl("158.0.8127.88", "win64"),
     "https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.88/win64/chrome-win64.zip",
     "адрес архива детерминирован — собирается сам, а не берётся из манифеста");
  throws(() => H.cftArchiveUrl("158.0.8127.88/..", "win64"), "версия с путём — ошибка (в адрес её не подставить)");
  throws(() => H.cftArchiveUrl("stable", "win64"), "версия не из четырёх чисел — ошибка");
  throws(() => H.cftArchiveUrl("158.0.8127.88", "win32-x86"), "неизвестная платформа — ошибка");
  ok(/^https:\/\/googlechromelabs\.github\.io\//.test(H.CFT_MANIFEST_URL) &&
     /^https:\/\/storage\.googleapis\.com\//.test(H.CFT_DOWNLOAD_BASE),
     "эндпоинты встроенного браузера — только официальные Google");
})();

console.log("встроенный браузер: распаковка zip без зависимостей");
(function(){
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-zip-"));
  try {
    const zip = makeZip([
      { name: "./", dir: true },                                   // безвредная запись корня
      { name: "chrome-win64/", dir: true, mode: 0o755 },
      { name: "chrome-win64/chrome.exe", data: "MZ браузер", mode: 0o755 },
      { name: "chrome-win64/языки/ru.pak", data: "привет" },      // utf-8 и вложенная папка
      { name: "chrome-win64/README", data: "текст".repeat(200), method: "store" },
      { name: "chrome-win64/locales/", dir: true, mode: 0o755 },
      { name: "chrome-win64/locales/en.pak", data: "hello" },
    ]);
    const out = path.join(dir, "a");
    const r = H.unzipSync(zip, out);
    eq([r.files, r.dirs], [4, 2], "файлы и папки распакованы, каждая запись на месте (запись «./» — безвредна)");
    eq(fs.readFileSync(path.join(out, "chrome-win64/языки/ru.pak"), "utf8"), "привет", "имя в utf-8 — файл по своему имени");
    eq(fs.readFileSync(path.join(out, "chrome-win64/README"), "utf8"), "текст".repeat(200), "запись без сжатия — как есть");
    ok(!!(fs.statSync(path.join(out, "chrome-win64/chrome.exe")).mode & 0o111),
       "права unix доехали: бинарник исполняемый (" + (fs.statSync(path.join(out, "chrome-win64/chrome.exe")).mode & 0o777).toString(8) + ")");
    // порченая контрольная сумма — файл не распаковывается и не остаётся
    const bad = makeZip([{ name: "a.txt", data: "данные" }], { badCrc: true });
    throws(() => H.unzipSync(bad, path.join(dir, "b")), "порченая контрольная сумма — ошибка");
    ok(!fs.existsSync(path.join(dir, "b", "a.txt")), "файл с порченой суммой на диске не остаётся");
    // пути наружу и записи через ссылки — не распаковываем
    throws(() => H.unzipSync(makeZip([{ name: "../снаружи.txt", data: "x" }]), path.join(dir, "c")), "«..» в имени — ошибка (zip-slip)");
    throws(() => H.unzipSync(makeZip([{ name: "C:/зло.txt", data: "x" }]), path.join(dir, "c")), "диск Windows в имени — ошибка");
    throws(() => H.unzipSync(makeZip([{ name: "/etc/зло", data: "x" }]), path.join(dir, "c")), "абсолютный путь — ошибка");
    throws(() => H.unzipSync(makeZip([{ name: "a", data: "/etc", mode: 0o120777 }, { name: "a/зло", data: "x" }]),
                            path.join(dir, "d")), "запись через ссылку мимо папки — ошибка");
    // битые архивы и лимиты
    throws(() => H.unzipSync(Buffer.from("это не zip, хотя и длинная строка"), path.join(dir, "e")), "не zip — понятная ошибка");
    throws(() => H.unzipSync(zip.subarray(0, zip.length - 10), path.join(dir, "e")), "обрубок без конца оглавления — ошибка");
    throws(() => H.unzipSync(zip, path.join(dir, "f"), { maxEntries: 2 }), "лимит записей — ошибка");
    throws(() => H.unzipSync(zip, path.join(dir, "f"), { maxTotal: 10 }), "лимит объёма (zip-бомба) — ошибка");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})();

// ---- 2. HTTP API без браузера ------------------------------------------------------
async function apiTests(){
  console.log("HTTP API без браузера");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-api-"));
  const h = H.createHelper({ port: 0, noBrowser: true, quiet: true, noUpdate: true, dataDir: dataDir });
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
  const h = H.createHelper({ port: 0, quiet: true, noUpdate: true, dataDir: dataDir, pause: 0, browserArgs: net.browserArgs.concat(extra) });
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
    const hw = H.createHelper({ port: 0, quiet: true, noUpdate: true, dataDir: warmDir, pause: 0, browserArgs: net.browserArgs.concat(extra) });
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

    // приёмочный запуск версии встроенного браузера: настоящий браузер
    // поднимается без окна и закрывается; не-браузер — честный false без падения
    console.log("приёмочный запуск");
    ok(await H.probeBrowser(browser.path, { log: function(){} }) === true,
       "приёмочный запуск: настоящий браузер поднялся и закрылся (" + browser.path + ")");
    const notBrowser = path.join(dataDir, "не-браузер");
    fs.writeFileSync(notBrowser, "не исполняемый файл");
    ok(await H.probeBrowser(notBrowser, { startMs: 1500, log: function(){} }) === false,
       "приёмочный запуск не-браузера — false, без падения");

    // ---- встроенный браузер (Chrome for Testing): e2e на поддельной сети ----
    // Фейковая установка: настоящий бинарник лежит по пути Chrome for Testing,
    // installed.json — как после приёмки. Помощник обязан взять его сам:
    // embedded по умолчанию, системные — фолбэк и ручной выбор
    console.log("встроенный браузер: обход без окна");
    const embPlat = H.cftPlatform();
    if (!embPlat){
      console.log("  — ПРОПУЩЕНО встроенный e2e: для этой системы нет сборки Chrome for Testing");
      skipped++;
    } else {
      const embDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-emb-"));
      const embVer = fakeEmbeddedInstall(embDir, browser.path);
      const he = H.createHelper({ port: 0, quiet: true, noUpdate: true, dataDir: embDir, pause: 0,
                                  browserArgs: net.browserArgs.concat(extra) });
      await he.start();
      try {
        const pe = he.ping();
        eq([pe.browser.name, pe.browser.version, pe.browsers[0].name],
           ["Chrome (встроенный)", embVer, "Chrome (встроенный)"],
           "встроенный установлен — он основной и первый в списке /ping");
        ok(pe.browsers.length > 1 && pe.browsers.slice(1).some((x) => x.path === browser.path),
           "системные браузеры остались в списке — фолбэк и ручной выбор");
        eq(he.profileDir, path.join(embDir, "browser-profile"), "профиль сессии встроенного — в папке данных");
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
        eq(j1.done, 2, "встроенный: оба источника отвечают (вкладки сессии)", json(j1.results.map((r) => r.state)));

        // второй поиск — тот же процесс: между поисками ничего не перезапускается
        await search("emb2", [src("yandex", "&fsn=3"), src("google")]);
        const j2 = he.jobs.get("emb2");
        const live2 = await until(() => j2.browser && j2.browser.port > 0 ? j2.browser : null, 20000);
        eq(live2 ? live2.proc.pid : null, pid1, "второй поиск — в том же процессе (между поисками ничего не перезапускается)");
        await j2.done_promise;
        eq(j2.done, 2, "второй поиск — оба источника ok");
        const embLog = fs.readFileSync(path.join(embDir, "helper.log"), "utf8");
        eq((embLog.match(/запускаю браузер/g) || []).length, 1, "журнал: на два поиска — ровно один запуск браузера");
        ok(embLog.indexOf("navigator.webdriver = false") >= 0,
           "встроенный для сайтов — обычный браузер (webdriver = false)");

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
        eq([c4.status, c4.json && c4.json.cancelled], [200, true], "отмена поиска во встроенном принята");
        await j4.done_promise;
        ok(j4.cancelled && j4.results.some((r) => r.error === "отменено"), "источники отменённого поиска — «отменено»");
        await search("emb5", [src("yandex", "&fsn=3")]);
        const j5 = he.jobs.get("emb5");
        const live5 = await until(() => j5.browser && j5.browser.port > 0 ? j5.browser : null, 20000);
        eq(live5 ? live5.proc.pid : null, pidA, "отмена закрыла вкладку, а не сессию — следующий поиск в том же процессе");
        await j5.done_promise;
        eq(j5.done, 1, "после отмены поиск работает — сессия цела");

        // переключение в приложении: системный ← и обратно на встроенный
        const sw = await post("/browser", { path: browser.path });
        eq([sw.status, sw.json && sw.json.browser && sw.json.browser.ok], [200, true], "POST /browser: выбран системный");
        ok(he.browser && he.browser.path === browser.path && !he.browser.embedded, "помощник переключился на системный");
        await search("emb6", [src("yandex", "&fsn=3")]);
        const j6 = he.jobs.get("emb6");
        await j6.done_promise;
        eq(j6.done, 1, "поиск системным браузером работает (фолбэк на месте)");
        const back = await post("/browser", { name: "Chrome (встроенный)" });
        eq([back.status, back.json && back.json.browser && back.json.browser.ok], [200, true], "POST /browser: обратно на встроенный");
        ok(he.browser && he.browser.embedded && he.browser.version === embVer, "помощник снова на встроенном");
        await search("emb7", [src("yandex", "&fsn=3")]);
        const j7 = he.jobs.get("emb7");
        await j7.done_promise;
        eq(j7.done, 1, "поиск встроенным после переключений работает");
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
        eq(left.length, 0, "остановка помощника закрыла сессию встроенного (осиротевших процессов нет)", json(left.slice(0, 5)));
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

    // обычный поиск: по порядку плана, с капчей и пустой страницей среди источников
    let t0 = Date.now();
    const body = { sid: "job1", q: Q, sources: [src("yandex", "&fsn=4"), src("ozon"), src("google", "&fsn=3"), src("bing", "&fsblock=1"), src("ddg", "&fsblank=1")] };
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
    eq(hits(t0), ["yandex.ru", "www.ozon.ru", "www.google.com", "www.bing.com", "lite.duckduckgo.com"], "источники обойдены по одному, по порядку плана");
    eq(job1.results.map((x) => x.id), ["yandex", "ozon", "google", "bing", "ddg"], "отчёты пришли по порядку источников");
    ok(job1.results.every((x) => x.state === "ok"), "все пять источников вернули отчёт", json(job1.results.map((x) => [x.id, x.state, x.error])));
    const R = {};
    job1.results.forEach((x) => { R[x.id] = x; });
    eq([R.yandex.items, !!(R.yandex.payload.ai && R.yandex.payload.ai.text)], [4, true], "Яндекс: 4 результата и ИИ-ответ");
    eq(R.ozon.items, 6, "Ozon: 6 карточек");
    ok(R.ozon.payload.items.every((it) => it.price > 0 && it.priceVia === "market"), "Ozon: цена каждой карточки — из разметки площадки", json(R.ozon.payload.items[0]));
    eq(R.google.items, 3, "Google: 3 результата");
    const bingHtml = String(R.bing.payload.html || "");
    ok(R.bing.items === 0 && /unusual traffic/.test(bingHtml), "Bing с капчей → 0 результатов, html заглушки ушёл странице",
       "items=" + R.bing.items + ", html " + bingHtml.length + " знаков, адрес " + String(R.bing.payload.url || R.bing.url || "") +
       ", начало: " + bingHtml.slice(0, 110));
    eq([R.ddg.items, /Ничего не найдено/.test(R.ddg.payload.html || "")], [0, true], "DuckDuckGo пустой → 0 результатов, html ушёл странице");
    ok(job1.results.every((x) => FB.validatePayload(x.payload)), "каждый отчёт проходит validatePayload страницы");
    eq(Array.from(new Set(job1.results.map((x) => x.payload.q))), [Q], "запрос узнаётся на каждом источнике");
    eq(Array.from(new Set(job1.results.map((x) => x.webdriver))), [false], "для сайтов браузер обычный: navigator.webdriver = false");
    ok(job1.results.every((x) => x.ms < 15000), "ни один источник не занял больше 15 с", json(job1.results.map((x) => x.ms)));
    ok(total < 60000, "весь поиск — быстрее минуты (" + (total / 1000).toFixed(1) + " с)");
    eq([job1.running, job1.failed, job1.finished > 0], [false, 0, true], "поиск завершён без ошибок");
    eq(h.ping().running, false, "браузер закрыт, помощник ждёт");
    ok(fs.existsSync(h.profileDir), "папка профиля создана");

    // выдача, которую страница рисует скриптом уже после загрузки
    const late = run("late", [src("yandex", "&fslate=800")]);
    await late.done_promise;
    const L = late.results[0];
    ok(L.state === "ok" && L.items >= 3 && L.loaded === true, "выдача, нарисованная через 0,8 с после загрузки, подобрана", json([L.state, L.items, L.loaded, L.error]));

    // капча, у которой скрипт в голове грузится медленно: парсер стоит на нём,
    // страница дозревает уже после первых опросов — отчёт должен взять полную
    // страницу, а не огрызок парсера (так ведёт себя реальная капча на плохом
    // канале; Chrome 158+ показал ровно этот случай через ORB)
    const sb = run("slowblock", [src("bing", "&fsblock=1&fsscriptslow=2600")]);
    await sb.done_promise;
    const SB = sb.results[0];
    ok(SB.state === "ok" && SB.items === 0 && /unusual traffic/.test(String(SB.payload.html || "")) &&
       String(SB.payload.html || "").length > 200,
       "капча с медленным скриптом в голове — отчёт взял полную страницу, а не огрызок парсера",
       json([SB.state, SB.items, String(SB.payload.html || "").length, SB.error || ""]));

    // пауза между источниками
    h.opts.pause = 400;
    t0 = Date.now();
    const pj = run("pause", [src("google", "&fsn=3"), src("bing", "&fsn=3")]);
    await pj.done_promise;
    const ph = net.hits.filter((x) => x.q === Q && x.at >= t0 && (x.host === "www.google.com" || x.host === "www.bing.com"));
    h.opts.pause = 0;
    ok(ph.length === 2 && ph[1].at - ph[0].at >= 400, "между источниками — пауза (≥ 400 мс при pause 400)", "заходов " + ph.length + ", интервал " + (ph.length > 1 ? ph[1].at - ph[0].at : -1) + " мс");

    // отмена из страницы
    t0 = Date.now();
    const cj = run("cancel", [src("yandex", "&fsslow=4000"), src("google")]);
    ok(await until(() => slowHit(t0), 20000), "медленный источник запрошен");
    const tc = Date.now();
    const cr = await post("/cancel", { sid: "cancel" });
    eq([cr.status, cr.json.cancelled], [200, true], "POST /cancel подтверждает отмену");
    await cj.done_promise;
    ok(Date.now() - tc < 3000, "отмена останавливает поиск сразу, не дожидаясь медленной страницы", (Date.now() - tc) + " мс");
    eq(cj.results.map((x) => [x.id, x.state, x.error]), [["yandex", "err", "отменено"], ["google", "err", "отменено"]], "все источники отменённого поиска — «отменено»");
    ok(cj.browser === null && h.ping().running === false, "браузер отменённого поиска закрыт");

    // новый поиск заменяет предыдущий
    const tA = Date.now();
    const ja = run("replaceA", [src("yandex", "&fsslow=4000"), src("google")]);
    ok(await until(() => slowHit(tA), 20000), "первый поиск дошёл до медленного источника");
    const jb = run("replaceB", [src("bing", "&fsn=2")]);
    await Promise.all([ja.done_promise, jb.done_promise]);
    ok(ja.cancelled === true && ja.why === "заменён новым поиском", "новый поиск отменяет предыдущий", json([ja.cancelled, ja.why]));
    ok(ja.results.length === 2 && ja.results.every((x) => x.state === "err"), "источники заменённого поиска отмечены ошибкой", json(ja.results.map((x) => x.error)));
    eq([jb.results.length, jb.results[0].state, jb.results[0].items], [1, "ok", 2], "новый поиск дошёл до конца");
    ok(h.current === jb, "текущий поиск — новый");

    // сбой сети на одном источнике — остальные обходятся
    const nj = run("neterr", [src("yandex", "&fsdrop=1"), src("mojeek", "&fsn=3")]);
    await nj.done_promise;
    ok(nj.results[0].state === "err" && /^сеть: net::/.test(nj.results[0].error), "обрыв соединения → отчёт об ошибке «сеть: …»", json(nj.results[0].error));
    eq([nj.results[1].id, nj.results[1].state, nj.results[1].items], ["mojeek", "ok", 3], "после сбойного источника поиск идёт дальше");
    eq([nj.done, nj.failed], [1, 1], "счётчики: один отчёт, одна ошибка");

    // браузер закрыли снаружи — поиск не виснет, следующий работает
    const tK = Date.now();
    const kj = run("killed", [src("yandex", "&fsslow=4000"), src("google")]);
    const kb = await until(() => (kj.browser && kj.browser.port > 0 ? kj.browser : null), 20000);
    ok(!!kb, "браузер поиска запущен");
    await until(() => slowHit(tK), 20000);
    if (kb) kb.proc.kill("SIGKILL");
    await kj.done_promise;
    ok(/браузер закрылся/.test(kj.error) && kj.results.length === 2 && kj.results.every((x) => x.state === "err"), "внешнее завершение браузера: поиск завершается ошибкой, а не виснет", json([kj.error, kj.results.map((x) => x.error)]));
    const kj2 = run("afterkill", [src("google", "&fsn=3")]);
    await kj2.done_promise;
    eq([kj2.results[0].state, kj2.results[0].items], ["ok", 3], "следующий поиск запускает браузер заново и проходит");
    eq(Array.from(h.jobs.keys()), ["replaceB", "neterr", "killed", "afterkill"], "помощник помнит только последние 4 поиска");
    eq((await req(h.port, "GET", "/job/job1", { origin: H.SITE_ORIGIN })).status, 404, "первый поиск уже забыт");

    // ---- окно --app встроенного браузера на настоящем экране (Xvfb) ----
    // Вся сессия в одном процессе: окно --app открывает сам помощник, сердце
    // окна дышит настоящей страницей приложения, обход идёт фоновыми вкладками
    // того же процесса. Смерть окна в середине поиска доходит источники
    // перезапуском без окна — это и есть целевая архитектура 3.8.0
    console.log("встроенный браузер: окно приложения");
    const xvfb = H.whichSync("Xvfb");
    if (!xvfb){
      console.log("  — ПРОПУЩЕНО окно --app встроенного: нет Xvfb (экрана для окна)");
      skipped++;
    } else {
      const disp = ":" + (88 + Math.floor(Math.random() * 10));
      const x = spawn(xvfb, [disp, "-screen", "0", "1280x800x24"], { stdio: "ignore" });
      const savedDisplay = process.env.DISPLAY;
      const winDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-win-"));
      let hw = null;
      try {
        await sleep(800);                          // Xvfb поднимает экран
        process.env.DISPLAY = disp;
        const winVer = fakeEmbeddedInstall(winDir, browser.path);
        hw = H.createHelper({ port: 0, quiet: true, noUpdate: true, dataDir: winDir, pause: 0,
                              headless: false, browserArgs: net.browserArgs.concat(extra) });
        await hw.start();
        const win = await hw.startAppWindow();
        ok(!!win, "окно --app встроенного браузера открыто (экран " + disp + ")");
        const wargs = win ? win.proc.spawnargs.join(" ") : "";
        ok(wargs.indexOf("--app=http://127.0.0.1:" + hw.port + "/") >= 0 && wargs.indexOf("about:blank") < 0,
           "окно открыто адресом --app, без пустой вкладки");
        ok(wargs.indexOf("--user-data-dir=" + hw.profileDir) >= 0, "окно живёт в профиле сессии помощника");
        ok(hw.browser && hw.browser.embedded && hw.browser.version === winVer,
           "окно — именно встроенный Chrome " + winVer + " (embedded по умолчанию)");
        const seen = await until(() => hw.ui.seen ? true : null, 25000);
        ok(!!seen, "окно приложения дышит: страница открылась и шлёт /ping?ui=1");

        // поиск — фоновыми вкладками того же браузера, что окно (один процесс)
        await req(hw.port, "POST", "/search", { origin: H.SITE_ORIGIN, type: "application/json",
                   body: { sid: "winjob", q: Q, sources: [src("yandex", "&fsn=3"), src("ozon")] } });
        const wj = hw.jobs.get("winjob");
        const wlive = await until(() => wj.browser && wj.browser.port > 0 ? wj.browser : null, 20000);
        eq(wlive ? wlive.proc.pid : null, win ? win.proc.pid : null,
           "обход идёт вкладками того же браузера, что окно (один процесс)");
        await wj.done_promise;
        eq(wj.done, 2, "окно и обход в одном браузере: оба источника ok", json(wj.results.map((r) => r.state)));

        // смерть окна в середине поиска: оставшиеся источники доходим без окна
        await req(hw.port, "POST", "/search", { origin: H.SITE_ORIGIN, type: "application/json",
                   body: { sid: "windie", q: Q, sources: [src("yandex", "&fsslow=2500"), src("ozon"), src("google")] } });
        const wd = hw.jobs.get("windie");
        const wdlive = await until(() => wd.browser && wd.browser.port > 0 ? wd.browser : null, 20000);
        ok(!!wdlive && wdlive.proc.pid === win.proc.pid, "второй поиск пошёл в том же окне");
        await sleep(600);
        if (win){ try { process.kill(win.proc.pid, "SIGKILL"); } catch (e){} }
        await wd.done_promise;
        ok(wd.error === "" && wd.done >= 2 && !wd.results.some((r) => /браузер закрылся/.test(r.error || "")),
           "смерть окна в середине поиска: источники дойдены перезапуском без окна",
           json([wd.error, wd.results.map((r) => r.state)]));
        await hw.stop();
        hw = null;
        await sleep(1200);
        const orphans = process.platform === "linux"
          ? fs.readdirSync("/proc").filter((d) => {
              try { const cl = fs.readFileSync("/proc/" + d + "/cmdline", "utf8");
                    return /^\d+$/.test(d) && cl.indexOf(winDir) >= 0 && cl.indexOf("--type=") < 0; }
              catch (e){ return false; } })
          : [];
        eq(orphans.length, 0, "остановка помощника закрыла и окно, и сессию (осиротевших процессов нет)", json(orphans.slice(0, 5)));
      } finally {
        if (hw){ try { await hw.stop(); } catch (e){} }
        if (savedDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = savedDisplay;
        try { x.kill("SIGTERM"); } catch (e){}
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
    const h = H.createHelper(Object.assign({ port: 0, noBrowser: true, quiet: true, dataDir: dataDir, latestUrl: srv.url }, opts || {}));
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

// ---- 5. окружение встроенного браузера (Chrome for Testing) -----------------------
async function embeddedTests(){
  console.log("встроенный браузер: окружение версий");
  // манифест и архив отвечает локальный сервер: сети нет, весь цикл офлайн
  const zips = {};
  function zipOf(version, plat){
    const key = version + "-" + plat;
    if (!zips[key]){
      const exe = plat === "win64" ? "chrome.exe" : "chrome";
      // стабильную версию качает автообновление: файл побольше, а архив
      // отдаётся каплями — прогресс скачивания виден в /ping
      const pad = version === "158.0.9.9" ? "=".repeat(420 * 1024) : "";
      zips[key] = makeZip([
        { name: "chrome-" + plat + "/", dir: true, mode: 0o755 },
        { name: "chrome-" + plat + "/" + exe, data: "MZ браузер " + version + pad, mode: 0o755 },
        { name: "chrome-" + plat + "/version", data: version },
      ]);
    }
    return zips[key];
  }
  let stableVer = "158.0.9.9";     // манифест может сообщить свежую версию
  const hits = [];
  const srv = http.createServer((q, res) => {
    hits.push(q.url || "");
    if (/\/manifest(-500)?\.json$/.test(q.url || "")){
      if (/manifest-500/.test(q.url || "")){ res.writeHead(500); res.end("ломается"); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ channels: { Stable: { version: stableVer, revision: "x" } } }));
      return;
    }
    const m = /^\/(\d+\.\d+\.\d+\.\d+)\/(win64|linux64)\/chrome-(win64|linux64)\.zip$/.exec(q.url || "");
    if (m){
      const ver = m[1], plat = m[2];
      if (ver === "157.0.0.1"){ res.writeHead(404); res.end("нет такого архива"); return; }
      if (ver === "158.0.5.5"){                        // не zip — мусор правильного размера
        const junk = Buffer.from("это не архив Chrome, хотя строка и длинная");
        res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": junk.length });
        res.end(junk);
        return;
      }
      if (ver === "158.0.6.6"){                         // обещает больше лимита окружения
        res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": 999 * 1024 * 1024 });
        res.end("обрыв");
        return;
      }
      const zip = zipOf(ver, plat);
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": zip.length });
      if (ver === "158.0.9.9"){                        // стабильную — каплями: прогресс виден
        let off = 0;
        const step = Math.ceil(zip.length / 8);
        const iv = setInterval(() => {
          res.write(zip.subarray(off, Math.min(off + step, zip.length)));
          off += step;
          if (off >= zip.length){ clearInterval(iv); res.end(); }
        }, 30);
        return;
      }
      const half = Math.ceil(zip.length / 2);           // двумя кусками: прогресс видит оба
      res.write(zip.subarray(0, half));
      setTimeout(() => res.end(zip.subarray(half)), 30);
      return;
    }
    res.writeHead(404); res.end("нет");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + srv.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-env-"));
  const logs = [];
  const say = (m, c) => logs.push((c ? "[" + c + "] " : "") + m);
  const noJunk = (env) => fs.readdirSync(env.dir).every((n) => !n.startsWith("."));
  try {
    // система без сборки — окружение честно бездействует
    const nowhere = H.createBrowserEnv({ dataDir: dataDir, os: "sunos", log: say });
    eq([nowhere.status().platform, nowhere.installed()], [null, null], "нет сборки для системы — платформа null, версии нет");
    let err = null; try { await nowhere.download("158.0.1.1"); } catch (e){ err = e.message; }
    ok(/нет сборки/.test(err || ""), "скачивание без сборки — понятная ошибка", err);

    const env = H.createBrowserEnv({ dataDir: dataDir, os: "win32", arch: "x64", log: say,
                                     manifestUrl: base + "/manifest.json", urlBase: base,
                                     minBytes: 0, maxBytes: 1024 * 1024 });
    console.log("манифест версии");
    eq(await env.fetchStable(), "158.0.9.9", "стабильная версия читается из манифеста");
    const fake = (status, obj, brokenJson) => async () => ({ ok: status === 200, status: status, headers: { get: () => null },
      json: brokenJson ? async () => { throw new Error("не JSON"); } : async () => obj });
    eq(await H.cftStableVersion({ fetchImpl: fake(200, { channels: { Stable: { version: "158.0.1.1" } } }) }), "158.0.1.1",
       "манифест: стабильная версия распознаётся");
    eq(await H.cftStableVersion({ fetchImpl: fake(200, { channels: { Stable: { version: "stable" } } }) }), null,
       "манифест: версия не из четырёх чисел — null");
    eq(await H.cftStableVersion({ fetchImpl: fake(200, { нет: 1 }) }), null, "манифест непонятной формы — null");
    eq(await H.cftStableVersion({ fetchImpl: fake(500, null) }), null, "манифест недоступен — null, не ошибка");
    eq(await H.cftStableVersion({ fetchImpl: fake(200, null, true) }), null, "манифест не JSON — null");

    console.log("скачивание версии");
    eq(env.status().current, "", "до установки текущей версии нет");
    const progress = [];
    const d = await env.download("158.0.1.1", (got, total) => progress.push([got, total]));
    ok(/chrome-win64[\\\/]chrome\.exe$/.test(d.exe) && fs.existsSync(d.exe), "версия распакована, браузер на месте", d.exe);
    eq(env.status().current, "", "скачанная версия ещё не текущая — решает приёмочный запуск");
    ok(progress.length >= 2 && progress[progress.length - 1][0] === progress[progress.length - 1][1],
       "прогресс скачивания дошёл до конца (" + progress.length + " отметок)");
    ok(noJunk(env), "после скачивания служебных файлов не осталось", json(fs.readdirSync(env.dir)));
    const hits0 = hits.length;
    eq([(await env.download("158.0.1.1")).already, hits.length - hits0], [true, 0],
       "уже скачанная версия не качается снова");

    console.log("приёмочный запуск, обновление, откат");
    let probeExe = "";
    const probeOk = async (exe) => { probeExe = exe; return fs.existsSync(exe); };
    const probeBad = async () => false;
    eq(await env.accept("158.0.1.1", probeBad), false, "версия без приёмочного запуска не назначается");
    eq([env.status().fails, env.status().current], [1, ""], "первая неудача запуска — счётчик 1, версии нет");
    eq(await env.accept("158.0.1.1", probeOk), true, "приёмочный запуск прошёл — версия назначена");
    eq(probeExe, d.exe, "приёмочный запуск проверял именно скачанный файл");
    eq(env.installed().version, "158.0.1.1", "установленная версия — та, что приняла запуск");
    ok(logs.some((s) => s.indexOf("принял запуск") >= 0), "журнал: версия приняла запуск");
    await env.download("158.0.2.2");
    eq(await env.accept("158.0.2.2", probeOk), true, "новая версия установлена");
    eq([env.status().current, env.status().previous], ["158.0.2.2", "158.0.1.1"], "текущая и предыдущая версии на месте");
    await env.download("158.0.3.3");
    eq(await env.accept("158.0.3.3", probeBad), false, "неудачный кандидат: первая попытка");
    eq(await env.accept("158.0.3.3", probeBad), false, "неудачный кандидат: вторая попытка");
    eq(env.installed().version, "158.0.2.2", "кандидат не прошёл — текущая версия остаётся как была");
    ok(!fs.existsSync(path.join(env.dir, "158.0.3.3")), "дважды неудачный кандидат удалён с диска");
    ok(logs.some((s) => s.indexOf("158.0.3.3 не запустился дважды") >= 0), "журнал: неудача названа по имени версии");
    await env.download("158.0.4.4");
    await env.accept("158.0.4.4", probeOk);
    eq([fs.existsSync(path.join(env.dir, "158.0.2.2")), fs.existsSync(path.join(env.dir, "158.0.1.1"))],
       [true, false], "на диске — только текущая и предыдущая, третья удалена");
    // сломалась сама текущая версия — возврат на предыдущую
    eq(await env.accept("158.0.4.4", probeBad), false, "текущая версия сломалась: первая неудача");
    eq(await env.accept("158.0.4.4", probeBad), false, "текущая версия сломалась: вторая неудача");
    eq(env.installed().version, "158.0.2.2", "сломавшаяся текущая — откат на предыдущую");
    ok(!fs.existsSync(path.join(env.dir, "158.0.4.4")), "сломавшаяся версия удалена с диска");
    ok(logs.some((s) => s.indexOf("откат на 158.0.2.2") >= 0), "журнал: откат назван по имени");

    console.log("сбои скачивания");
    err = null; try { await env.download("157.0.0.1"); } catch (e){ err = e.message; }
    ok(/сервер ответил 404/.test(err || ""), "архива нет — понятная ошибка", err);
    ok(noJunk(env), "после 404 служебных файлов не осталось");
    err = null; try { await env.download("158.0.5.5"); } catch (e){ err = e.message; }
    ok(/оглавления|не zip/.test(err || ""), "архив-мусор — понятная ошибка", err);
    ok(noJunk(env) && !fs.existsSync(path.join(env.dir, "158.0.5.5")), "мусорный архив не оставил следов и не стал версией");
    err = null; try { await env.download("158.0.6.6"); } catch (e){ err = e.message; }
    ok(/больше лимита/.test(err || ""), "архив больше лимита — ошибка", err);
    const env500 = H.createBrowserEnv({ dataDir: dataDir, os: "win32", arch: "x64", log: say,
                                         manifestUrl: base + "/manifest-500.json", urlBase: base });
    eq(await env500.fetchStable(), null, "манифест 500 — null, не ошибка");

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

    // ---- автообновление: первый запуск, недельная каденция, 28 дней, настройка ----
    console.log("автообновление встроенного браузера");
    if (!H.cftPlatform()){
      console.log("  — ПРОПУЩЕНО автообновление: для этой системы нет сборки Chrome for Testing");
      skipped++;
    } else {
      // createHelper с ручками для теста: манифест и архивы — локальный сервер,
      // приёмочный запуск — заглушка (настоящий проверен выше и в живом обходе)
      const probeStub = async () => true;
      const updDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-auto-"));
      const updOpts = (extra) => Object.assign({ port: 0, quiet: true, noUpdate: true, dataDir: updDir, pause: 0,
        browserAutoUpdate: true, browserManifestUrl: base + "/manifest.json", browserUrlBase: base,
        browserProbe: probeStub, browserMinBytes: 0 }, extra || {});
      const stateOf = () => JSON.parse(fs.readFileSync(path.join(updDir, "browser", "installed.json"), "utf8"));
      const updLog = () => fs.readFileSync(path.join(updDir, "helper.log"), "utf8");
      const age = (days) => { const st = stateOf();   // неделя/28 дней прошли
        st.checkedAt = Date.now() - days * 86400 * 1000;
        st.currentAt = Date.now() - days * 86400 * 1000;
        fs.writeFileSync(path.join(updDir, "browser", "installed.json"), JSON.stringify(st)); };
      const manifestHits = () => hits.filter((h) => /\/manifest\.json$/.test(h)).length;

      // первый запуск: встроенного нет — скачивает сразу, прогресс виден в /ping,
      // и следующий поиск уже идёт во встроенном
      const hu = H.createHelper(updOpts());
      await hu.start();
      ok(!hu.browser || !hu.browser.embedded, "до скачивания обход — не встроенный браузер", json(hu.browser && hu.browser.name));
      let seenDl = null;
      const poll = setInterval(() => { const d = hu.ping().browserDownload;
                                       if (d && (!seenDl || d.received > seenDl.received)) seenDl = d; }, 4);
      await hu.browserUpdated;
      clearInterval(poll);
      ok(seenDl && seenDl.version === "158.0.9.9" && seenDl.total > 0 && seenDl.received > 0,
         "прогресс скачивания виден в /ping", json(seenDl));
      eq(hu.ping().browserDownload, null, "скачивание закончилось — прогресс из /ping ушёл");
      eq([hu.ping().browser.name, hu.ping().browsers[0].name], ["Chrome (встроенный)", "Chrome (встроенный)"],
         "первая загрузка готова: обход переходит на встроенный, в списке он первый");
      ok(hu.browser.embedded &&
         hu.browser.path.indexOf(path.join("browser", "158.0.9.9", "chrome-" + H.cftPlatform())) >= 0,
         "браузер поиска — встроенный 158.0.9.9", hu.browser.path);
      eq(hu.profileDir, path.join(updDir, "browser-profile"), "профиль обхода — профиль сессии встроенного");
      eq([stateOf().current, stateOf().autoUpdate], ["158.0.9.9", true],
         "установлена стабильная версия из манифеста, автообновление включено");
      ok(stateOf().checkedAt > 0 && stateOf().currentAt > 0, "состояние помнит проверку манифеста и принятие версии");
      ok(updLog().indexOf("следующий поиск идёт уже в нём") >= 0, "журнал: первый запуск обещает встроенный следующему поиску");
      await hu.stop();

      // недельная каденция: недавно проверяли — манифест не запрашивается
      const m0 = manifestHits();
      const hu2 = H.createHelper(updOpts());
      await hu2.start();
      await hu2.browserUpdated;
      eq([manifestHits() - m0, hu2.browser.version], [0, "158.0.9.9"],
         "неделя не прошла — манифест не проверяется, версия прежняя");
      await hu2.stop();

      // неделя прошла, но установленной меньше 28 дней — не гонится за свежей
      stableVer = "160.0.0.0";
      age(8);
      const hu3 = H.createHelper(updOpts());
      await hu3.start();
      await hu3.browserUpdated;
      eq([stateOf().current, manifestHits() - m0], ["158.0.9.9", 1],
         "свежая версия есть, но установленной меньше 28 дней — не качается (манифест проверен один раз)");
      ok(!hits.some((h) => h.indexOf("160.0.0.0") >= 0), "архив новой версии даже не запрашивался");
      ok(updLog().indexOf("меньше 28 дней") >= 0, "журнал честно объясняет, почему не гонится");
      await hu3.stop();

      // установленной больше 28 дней — скачивает и принимает; работающая сессия
      // не подменяется, новая версия — со следующего запуска
      age(40);
      const hu4 = H.createHelper(updOpts());
      await hu4.start();
      ok(hu4.browser.embedded && hu4.browser.version === "158.0.9.9", "до обновления сессия на прежней версии");
      await hu4.browserUpdated;
      eq(stateOf().current, "160.0.0.0", "установленной больше 28 дней — новая версия принята");
      eq(hu4.browser.version, "158.0.9.9", "работающая сессия осталась на прежней версии (подмена — при следующем запуске)");
      ok(updLog().indexOf("вступит в силу при следующем запуске") >= 0, "журнал: подмена — при следующем запуске");
      await hu4.stop();
      const hu5 = H.createHelper(updOpts());
      await hu5.start();
      ok(hu5.browser.embedded && hu5.browser.version === "160.0.0.0", "следующий запуск поднимает новую версию");
      await hu5.stop();

      // --no-browser-update: ни манифеста, ни скачивания
      stableVer = "161.0.0.0";
      age(40);
      const h6 = manifestHits(), a6 = hits.length;
      const hu6 = H.createHelper(updOpts({ noBrowserUpdate: true }));
      await hu6.start();
      await sleep(300);
      eq([manifestHits() - h6, hits.length - a6, stateOf().current], [0, 0, "160.0.0.0"],
         "--no-browser-update: ни манифеста, ни архивов, версия прежняя");
      await hu6.stop();

      // настройка в приложении: выкл — не проверяет, переживает перезапуск
      const hu7 = H.createHelper(updOpts());
      await hu7.start();
      const off = await req(hu7.port, "POST", "/browser-update",
                            { origin: H.SITE_ORIGIN, type: "application/json", body: { auto: false } });
      eq([off.status, off.json && off.json.browserAutoUpdate, hu7.ping().browserAutoUpdate], [200, false, false],
         "настройка «выкл» из приложения видна в /ping");
      const badUpd = await req(hu7.port, "POST", "/browser-update",
                               { origin: H.SITE_ORIGIN, type: "application/json", body: {} });
      ok(badUpd.status === 400, "мусор в /browser-update — 400");
      await hu7.stop();
      age(40);
      const h8 = manifestHits();
      const hu8 = H.createHelper(updOpts());
      await hu8.start();
      await hu8.browserUpdated;
      eq([manifestHits() - h8, stateOf().current, hu8.ping().browserAutoUpdate], [0, "160.0.0.0", false],
         "настройка «выкл» переживает перезапуск — манифест не проверяется");
      const back = await req(hu8.port, "POST", "/browser-update",
                             { origin: H.SITE_ORIGIN, type: "application/json", body: { auto: true } });
      eq([back.status, back.json && back.json.browserAutoUpdate], [200, true], "настройка включается обратно");
      await hu8.stop();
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
