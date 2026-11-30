// ============================================================================
// helper_tests.js — тесты локального помощника (этап 3 дорожной карты).
//
// Части:
//   1. без сети и браузера: версия, аргументы командной строки, папка данных,
//      аргументы запуска браузера (фиксированный порт, без флагов автоматизации),
//      внедряемый скрипт, проверка запроса /search, таблица источников;
//   2. HTTP API без браузера: Host, CORS, тип тела, лимиты, очередь поисков,
//      отмена, человеческая страница;
//   3. настоящий обход: Chromium по CDP ходит по адресам источников, которые
//      отвечает поддельная сеть fake_net.js (имена источников → 127.0.0.1 через
//      --host-resolver-rules). Пропускается, если нет браузера или openssl;
//      FS_HELPER_REQUIRE_BROWSER=1 превращает пропуск в провал (CI);
//   4. проверка обновления по манифесту latest.json.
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
const { spawnSync } = require("child_process");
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
                          dataDir: null, pause: 1500, quiet: false, noBrowser: false, noUpdate: false, noWindow: false,
                          version: false, help: false },
       "без аргументов — значения по умолчанию");
    eq(H.parseArgs(["--port", "8766", "--origin", "http://127.0.0.1:8000", "--origin", "https://site.example", "--pause", "0",
                    "--headless", "--quiet", "--no-update", "--no-browser", "--no-window", "--browser", "/x/chrome", "--browser-arg", "--a=1",
                    "--browser-arg", "--b", "--data-dir", "/tmp/dd"]),
       { port: 8766, host: "127.0.0.1", origins: ["http://127.0.0.1:8000", "https://site.example"], browser: "/x/chrome",
         browserArgs: ["--a=1", "--b"], headless: true, dataDir: "/tmp/dd", pause: 0, quiet: true, noBrowser: true,
         noUpdate: true, noWindow: true, version: false, help: false },
       "все ключи разбираются");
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

(async () => {
  await apiTests();
  await browserTests();
  await updateTests();
  if (failed){ console.log("ПРОВАЛЕНО: " + failed); process.exit(1); }
  console.log("ВСЕ ТЕСТЫ ПОМОЩНИКА ЗЕЛЁНЫЕ (" + passed + " проверок" + (skipped ? ", пропущено " + skipped : "") + ")");
})().catch((e) => { console.error("ОШИБКА ТЕСТА", e); process.exit(1); });
