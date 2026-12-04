// ============================================================================
// sea_smoke.js — проверка собранного исполняемого файла помощника (шаг 6):
// тот же код, что в helper.js, но вшитый в Node.js Single Executable Application
// (apps/helper/build.js).
//
//   node apps/helper/tests/sea_smoke.js ПУТЬ/К/you-market-helper[.exe]
//   (без пути — apps/helper/build/fs-helper-<система>-<архитектура>/you-market-helper)
//
// Проверяет: --version (номер version.json, пустой stderr — без предупреждения
// об экспериментальной функции), --help, неизвестный ключ, HTTP API без браузера
// (/ping, /search с отказом «не найден браузер»), а если на машине есть браузер
// на Chromium и openssl — настоящий обход двух источников по поддельной сети
// fake_net.js: вшитые библиотеки страницы должны работать внутри вкладки.
// FS_HELPER_REQUIRE_BROWSER=1 превращает пропуск в провал (CI на Linux).
//   → «СБОРКА ПОМОЩНИКА ЗЕЛЁНАЯ (N проверок)»
// ============================================================================
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const http = require("http");
const { spawn, spawnSync } = require("child_process");
const H = require("../helper.js");
const B = require("../build.js");
const FN = require("./fake_net.js");
const FS = require("../../web/core.js");

const ROOT = path.join(__dirname, "..", "..", "..");
const SITE = H.SITE_ORIGIN;
const Q = "горный велосипед 27,5";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

var passed = 0, failed = 0, skipped = 0;
function ok(cond, name, extra){
  if (cond){ passed++; console.log("  ✓ " + name); }
  else { failed++; console.log("  ✗ " + name + (extra ? " — " + extra : "")); }
}
function eq(got, want, name, extra){
  const g = JSON.stringify(got), w = JSON.stringify(want);
  ok(g === w, name, "получено " + g + ", ожидалось " + w + (extra !== undefined ? "; деталь: " + extra : ""));
}
async function until(fn, ms, step){
  const t0 = Date.now();
  while (Date.now() - t0 < ms){
    const v = await fn();
    if (v) return v;
    await sleep(step || 100);
  }
  return null;
}
function req(port, method, p, o){
  o = o || {};
  return new Promise((resolve, reject) => {
    const headers = { Host: o.host || ("127.0.0.1:" + port) };
    if (o.origin) headers.Origin = o.origin;
    if (o.type) headers["Content-Type"] = o.type;
    const body = o.body == null ? null : JSON.stringify(o.body);
    if (body != null) headers["Content-Length"] = Buffer.byteLength(body);
    const r = http.request({ host: "127.0.0.1", port: port, method: method, path: p, headers: headers, agent: false }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { data += d; });
      res.on("end", () => {
        let j = null;
        try { j = JSON.parse(data); } catch (e){}
        resolve({ status: res.statusCode, json: j, text: data });
      });
    });
    r.on("error", reject);
    if (body != null) r.write(body);
    r.end();
  });
}
function freePort(){
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
const src = (id, extra) => ({ id: id, url: FS.buildEngineUrl(id, Q) + (extra || "") });
const json = (v) => JSON.stringify(v);

const exe = path.resolve(process.argv[2] || path.join(__dirname, "..", "build", "fs-helper-" + B.PLATFORM, B.EXE_NAME));
if (!fs.existsSync(exe)){
  console.error("✗ нет собранного файла " + exe + " — сначала node apps/helper/build.js");
  process.exit(2);
}
const ver = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;

// запустить собранный файл и дождаться /ping
async function startExe(args, setup, env){
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-sea-"));
  // setup: подготовить папку данных ДО старта (например, фейковую установку
  // встроенного браузера); env — окружение процесса (по умолчанию наше)
  if (setup) setup(dataDir);
  // --no-window: окно приложения в проверках не открываем
  const proc = spawn(exe, ["--port", String(port), "--no-update", "--no-window", "--data-dir", dataDir].concat(args),
                     { stdio: ["ignore", "pipe", "pipe"], env: env || process.env });
  let out = "";
  const keep = (d) => { out = (out + d.toString("utf8")).slice(-200000); };
  proc.stdout.on("data", keep);
  proc.stderr.on("data", keep);
  const exited = new Promise((resolve) => proc.once("exit", (code, sig) => resolve({ code: code, sig: sig })));
  const ping = await until(async () => {
    if (proc.exitCode !== null) return { dead: true, code: proc.exitCode };
    try { const r = await req(port, "GET", "/ping"); return r.status === 200 ? r.json : null; } catch (e){ return null; }
  }, 20000, 150);
  return { proc: proc, port: port, ping: ping, exited: exited, out: () => out, dataDir: dataDir,
           stop: async () => { try { proc.kill("SIGTERM"); } catch (e){} return exited; } };
}

(async function(){
  console.log("собранный файл: " + exe + " (" + fs.statSync(exe).size + " байт)");

  console.log("командная строка");
  (function(){
    const v = spawnSync(exe, ["--version"], { encoding: "utf8", timeout: 60000 });
    ok(v.status === 0 && v.stdout.trim() === ver, "--version печатает номер version.json (" + ver + ")", json([v.status, v.stdout, v.stderr]));
    ok(String(v.stderr).trim() === "", "--version пишет в stderr пусто — предупреждения об экспериментальной функции нет", String(v.stderr).slice(0, 200));
    const h = spawnSync(exe, ["--help"], { encoding: "utf8", timeout: 60000 });
    ok(h.status === 0 && /--port/.test(h.stdout) && /--origin/.test(h.stdout), "--help печатает подсказку", String(h.stderr).slice(0, 200));
    ok(String(h.stderr).trim() === "", "--help пишет в stderr пусто", String(h.stderr).slice(0, 200));
    const bad = spawnSync(exe, ["--no-such-flag"], { encoding: "utf8", timeout: 60000 });
    ok(bad.status === 2 && /неизвестный аргумент/.test(bad.stderr), "неизвестный ключ → код 2 и объяснение", json([bad.status, bad.stderr]));
  })();

  console.log("HTTP API без браузера");
  let h = await startExe(["--no-browser", "--quiet"]);
  try {
    ok(h.ping && h.ping.fsHelper === true, "файл слушает порт и отвечает на /ping", json(h.ping));
    eq(h.ping && [h.ping.v, h.ping.browser && h.ping.browser.ok], [ver, false], "/ping: версия " + ver + ", браузер не запускался");
    ok(h.ping && /не найден браузер/.test(h.ping.browser.error || ""), "/ping объясняет, почему нет браузера");
    // второй запуск того же файла: порт занят работающим помощником — не молчит
    // и не воюет за порт, а просит первый показать окно и тихо уходит (код 0)
    {
      const second = spawnSync(exe, ["--port", String(h.port), "--no-browser", "--quiet", "--no-window",
                                     "--data-dir", fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-sea2-"))],
                               { encoding: "utf8", timeout: 30000 });
      ok(second.status === 0, "второй запуск уходит тихо с кодом 0 (порт занят работающим)",
         json({ status: second.status, err: second.error && second.error.message, out: String(second.stdout || second.stderr || "").slice(0, 200) }));
      ok(/уже запущен/.test(String(second.stdout || "") + String(second.stderr || "")),
         "второй запуск говорит, что помощник уже работает — окно поднимает первый");
      ok(h.proc.exitCode === null, "первый экземпляр остался работать");
    }
    ok((await req(h.port, "GET", "/ping", { host: "evil.example:" + h.port })).status === 403, "чужой Host → 403");
    ok((await req(h.port, "POST", "/search", { type: "application/json", body: { sid: "x", sources: [src("yandex")] } })).status === 403, "POST /search без Origin → 403");
    const s = await req(h.port, "POST", "/search", { origin: SITE, type: "application/json",
                                                     body: { sid: "sea-nobrowser", q: Q, sources: [src("yandex"), src("mojeek")] } });
    ok(s.status === 202 && s.json.accepted === true && s.json.total === 2, "POST /search с origin сайта принят (202, 2 источника)", s.text.slice(0, 200));
    const job = await until(async () => {
      const r = await req(h.port, "GET", "/job/sea-nobrowser");
      return r.json && r.json.finished ? r.json : null;
    }, 15000, 150);
    ok(!!job && job.running === false, "поиск без браузера завершается сам", json(job));
    eq(job && job.results.map((r) => r.id), ["yandex", "mojeek"], "отчёт по каждому источнику");
    ok(!!job && job.results.every((r) => r.state === "err" && /не найден браузер/.test(r.error)), "без браузера каждый источник отказывает честно", json(job && job.results.map((r) => r.error)));
    // страница приложения — вшитая копия сайта: раздаётся с «/» тем же origin
    ok(h.ping && h.ping.app === true, "/ping объявляет режим приложения (app: true)", json(h.ping));
    const appPage = await req(h.port, "GET", "/", {});
    ok(appPage.status === 200 && /честный поиск товаров/.test(appPage.text) && /app\.js\?v=/.test(appPage.text),
       "«/» отдаёт страницу приложения (вшитую копию сайта)", appPage.text.slice(0, 120));
    const appJs = await req(h.port, "GET", "/app.js", {});
    ok(appJs.status === 200 && /РЕЖИМ ПРИЛОЖЕНИЯ/.test(appJs.text), "«/app.js» отдаёт вшитый сценарий страницы", String(appJs.text).slice(0, 80));
    const verJson = await req(h.port, "GET", "/version.json", {});
    ok(verJson.status === 200 && verJson.json && verJson.json.version === ver, "«/version.json» отдаёт вшитый номер версии", verJson.text.slice(0, 80));
    ok((await req(h.port, "GET", "/index2.html", {})).status === 404, "неизвестный файл страницы → 404");
    // страница состояния переехала на /status
    ok((await req(h.port, "GET", "/status", {})).text.indexOf("локальный помощник работает") > 0, "страница состояния на /status");
    // страница приложения — тот же origin: POST /search без предзапроса CORS проходит
    const sameOrigin = await req(h.port, "POST", "/search", { origin: "http://127.0.0.1:" + h.port, type: "application/json",
                                                              body: { sid: "sea-app-origin", q: Q, sources: [src("yandex")] } });
    ok(sameOrigin.status === 202, "POST /search со страницей приложения (тот же origin) принят", sameOrigin.text.slice(0, 200));
    ok((await req(h.port, "POST", "/shutdown", { type: "application/json", body: {} })).status === 403,
       "POST /shutdown без Origin → 403 (закрыть приложение может только своя страница)");
  } finally {
    const ex = await h.stop();
    if (process.platform !== "win32") ok(ex.code === 0, "по SIGTERM файл останавливается с кодом 0", json(ex));
  }

  console.log("«закрыть» в приложении останавливает файл");
  {
    const s = await startExe(["--no-browser", "--quiet"]);
    try {
      ok(s.ping && s.ping.fsHelper === true, "файл для проверки остановки слушает и отвечает", json(s.ping));
      const off = await req(s.port, "POST", "/shutdown", { origin: "http://127.0.0.1:" + s.port, type: "application/json", body: {} });
      ok(off.status === 200 && off.json.stopping === true, "POST /shutdown (тот же origin) отвечает {stopping: true}", off.text.slice(0, 200));
      const exOff = await until(async () => { const r = await s.exited; return r && r.code !== null ? r : null; }, 15000, 150);
      ok(!!exOff && exOff.code === 0, "после /shutdown файл останавливается сам с кодом 0", json(exOff));
    } finally {
      await s.stop();
    }
  }

  console.log("настоящий обход источников");
  const browser = H.findBrowser({});
  const openssl = FN.opensslAvailable();
  if (!browser || !openssl){
    const why = !browser ? "нет браузера на Chromium" : "нет openssl";
    if (process.env.FS_HELPER_REQUIRE_BROWSER === "1"){
      failed++;
      console.log("  ✗ нужен браузер и openssl (FS_HELPER_REQUIRE_BROWSER=1) — " + why);
    } else { skipped++; console.log("  · пропущено: " + why); }
  } else {
    const net = await FN.startFakeNet();
    const extra = [];
    if (typeof process.getuid === "function" && process.getuid() === 0) extra.push("--browser-arg", "--no-sandbox");
    // свой Chrome не ставим (авто-режима нет — качать из сети смоук не должен),
    // обход идёт выбранным вручную системным браузером
    h = await startExe(["--headless", "--pause", "0", "--browser", browser.path]
                       .concat(net.browserArgs.flatMap((a) => ["--browser-arg", a])).concat(extra));
    try {
      ok(h.ping && h.ping.browser && h.ping.browser.ok === true, "/ping: браузер найден", json(h.ping));
      // обновление реестра начинается с самого старта: ждём его начала, потом
      // ищем — так поиск прерывает обновление в известном порядке (на медленной
      // машине поиск иначе может успеть раньше)
      ok(!!(await until(async () => (h.out().indexOf("реестр магазинов: обновляю при запуске") > 0) || null, 30000, 200)),
         "журнал помощника: обновление реестра при запуске", h.out().slice(0, 300));
      // номер версии браузера проверяем после поиска: его сообщает сам браузер
      // при запуске (до запуска он известен не на каждой системе)
      const s = await req(h.port, "POST", "/search", { origin: SITE, type: "application/json",
                                                       body: { sid: "sea-search", q: Q, sources: [src("yandex", "&fsn=3"), src("google", "&fsn=2")] } });
      ok(s.status === 202, "поиск принят", s.text.slice(0, 200));
      const job = await until(async () => {
        const r = await req(h.port, "GET", "/job/sea-search");
        return r.json && r.json.finished ? r.json : null;
      }, 90000, 250);
      ok(!!job, "поиск завершён за отведённое время");
      const after = await req(h.port, "GET", "/ping");
      ok(!!(after.json && after.json.browser && /^\d+/.test(after.json.browser.version || "")), "/ping называет версию браузера", json(after.json && after.json.browser));
      ok(!!(after.json && after.json.running === false), "после поиска помощник свободен", json(after.json));
      // кликовый проход (3.11): цены со страниц товаров идут отдельными отчётами
      // (product и checked — с полем of) — источников они не добавляют
      const srcR = (job && job.results.filter((r) => !r.of)) || [];
      // отчётами product — источников они не добавляют
      eq(srcR.map((r) => r.id + ":" + r.state), ["yandex:ok", "google:ok"], "оба источника обойдены, по порядку", json(job && job.results.map((r) => r.id + ":" + (r.error || r.state))));
      eq(!!job && job.products > 0, true, "кликовый проход принёс цены со страниц товаров (" + ((job && job.products) || 0) + " шт.)");
      eq(srcR.map((r) => r.items), [3, 2], "число результатов на страницах", json(job && job.results.map((r) => r.items)));
      ok(srcR.every((r) => r.webdriver === false), "браузер для источников выглядит как обычный (navigator.webdriver = false)", json(job && job.results.map((r) => r.webdriver)));
      const yandex = job && job.results.find((r) => r.id === "yandex");
      ok(!!yandex && /^https:\/\/yandex\.ru\/search\/\?text=/.test(yandex.url), "вкладка была на настоящем адресе источника", yandex && yandex.url);
      ok(!!yandex && yandex.payload.items.length === 3 && /shop-1\.example/.test(yandex.payload.items[0].url), "отчёт собран вшитой библиотекой страницы (FSBridge.collect)", json(yandex && yandex.payload.items[0]));
      ok(h.out().indexOf("браузер для сайтов выглядит как обычный") > 0, "журнал помощника: самопроверка webdriver");
      ok(h.out().indexOf("помощник you.market " + ver) > 0, "журнал помощника начинается строкой с версией", h.out().slice(0, 300));
      const ex = await h.stop();
      if (process.platform !== "win32") ok(ex.code === 0, "после поиска файл останавливается по SIGTERM с кодом 0", json(ex));
    } finally {
      await h.stop();
      await net.close();
    }
  }

  console.log("настоящий обход своим Chrome");
  // для фейковой установки на windows нужна папка с chrome.exe (у Edge там
  // msedge.exe — junction вёл бы мимо); на linux достаточно самого бинарника
  const exeName = process.platform === "win32" ? "chrome.exe" : "google-chrome";
  const embSrc = browser
    ? (process.platform === "win32"
        ? [browser.path].concat(H.browserCandidates({}).map((c) => c.path))
            .find((p) => { try { return !!p && fs.existsSync(path.join(path.dirname(p), "chrome.exe")); } catch (e){ return false; } })
        : browser.path)
    : null;
  if (!browser || !openssl){
    const why = !browser ? "нет браузера на Chromium" : "нет openssl";
    if (process.env.FS_HELPER_REQUIRE_BROWSER === "1"){
      failed++;
      console.log("  ✗ нужен браузер и openssl (FS_HELPER_REQUIRE_BROWSER=1) — " + why);
    } else { skipped++; console.log("  · пропущено: " + why); }
  } else if (!embSrc){
    const why = "на windows нет папки с chrome.exe (браузер по умолчанию — Edge?)";
    if (process.env.FS_HELPER_REQUIRE_BROWSER === "1"){
      failed++;
      console.log("  ✗ фейковая установка своего Chrome — " + why);
    } else { skipped++; console.log("  · пропущено: " + why); }
  } else {
    const net = await FN.startFakeNet();
    const extra = [];
    if (typeof process.getuid === "function" && process.getuid() === 0) extra.push("--browser-arg", "--no-sandbox");
    // фейковая установка своего Chrome: настоящий бинарник лежит там, куда
    // распаковывается официальный дистрибутив, решение installed.json — как
    // после приёмочного запуска. Без --browser: установленный свой Chrome —
    // основной по умолчанию, без FS_BROWSER в окружении — сам, без ручного
    // выбора (ручной выбор сильнее своего Chrome)
    const embVer = "158.0.8127.88";
    const envNoFs = Object.assign({}, process.env);
    delete envNoFs.FS_BROWSER;
    h = await startExe(["--headless", "--pause", "0"]
                       .concat(net.browserArgs.flatMap((a) => ["--browser-arg", a])).concat(extra),
                       (dir) => {
                         if (process.platform === "win32"){
                           // junction на папку настоящего браузера: в ней лежит
                           // chrome.exe — как в распакованном MSI (Google/Chrome/
                           // Application); папку соединения не создаём — junction
                           // встаёт только в новое имя, иначе EEXIST
                           const appDir = path.join(dir, "browser", embVer, "Google", "Chrome", "Application");
                           fs.mkdirSync(path.dirname(appDir), { recursive: true });
                           fs.symlinkSync(path.dirname(embSrc), appDir, "junction");
                         } else {
                           const dst = path.join(dir, "browser", embVer, "opt", "google", "chrome", "google-chrome");
                           fs.mkdirSync(path.dirname(dst), { recursive: true });
                           fs.symlinkSync(embSrc, dst);
                         }
                         fs.writeFileSync(path.join(dir, "browser", "installed.json"),
                           JSON.stringify({ current: embVer, previous: "", currentAt: Date.now() }));
                       }, envNoFs);
    try {
      ok(h.ping && h.ping.browser && h.ping.browser.ok === true && h.ping.browser.name === "Chrome (свой)",
         "/ping: установленный свой Chrome — основной по умолчанию", json(h.ping && h.ping.browser));
      eq(h.ping && h.ping.browsers[0] && h.ping.browsers[0].name, "Chrome (свой)",
         "свой Chrome — первый пункт списка браузеров (системные — фолбэк)");
      const s = await req(h.port, "POST", "/search", { origin: SITE, type: "application/json",
                                                       body: { sid: "sea-embedded", q: Q, sources: [src("yandex", "&fsn=3"), src("google", "&fsn=2")] } });
      ok(s.status === 202, "поиск принят", s.text.slice(0, 200));
      const job = await until(async () => {
        const r = await req(h.port, "GET", "/job/sea-embedded");
        return r.json && r.json.finished ? r.json : null;
      }, 90000, 250);
      const srcE = (job && job.results.filter((r) => !r.of)) || [];
      eq(srcE.map((r) => r.id + ":" + r.state), ["yandex:ok", "google:ok"],
         "оба источника обойдены фоновыми вкладками сессии своего Chrome", json(job && job.results.map((r) => r.id + ":" + (r.error || r.state))));
      eq(!!job && job.products > 0, true, "и кликовый проход принёс цены (" + ((job && job.products) || 0) + " шт.)");
      ok(srcE.every((r) => r.webdriver === false),
         "свой Chrome для источников выглядит как обычный браузер (webdriver = false)", json(job && job.results.map((r) => r.webdriver)));
      ok(h.out().indexOf("Chrome (свой)") > 0, "журнал собранного файла называет сессию своего Chrome");
      const ex = await h.stop();
      if (process.platform !== "win32") ok(ex.code === 0, "со своим Chrome файл останавливается по SIGTERM с кодом 0", json(ex));
    } finally {
      await h.stop();
      await net.close();
    }
  }

  console.log("");
  if (failed){ console.log("ПРОВАЛЕНО: " + failed); process.exit(1); }
  console.log("СБОРКА ПОМОЩНИКА ЗЕЛЁНАЯ (" + passed + " проверок" + (skipped ? ", пропущено " + skipped : "") + ")");
})().catch(function(e){
  console.error("проверка сборки упала с ошибкой: " + (e && e.stack || e));
  process.exit(1);
});
