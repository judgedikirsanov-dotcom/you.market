#!/usr/bin/env node
// ============================================================================
// android_tests.js — тесты помощника для Android (apps/helper-android).
//
// Части:
//   1. чистая Java-часть компилируется (javac; если его нет — ecj из FS_ECJ_JAR)
//      и TestMain гоняет её на JVM: JSON, HTTP, проверка /search, жизнь поисков,
//      логика обхода с поддельным окном (CrawlLoop + FakePage), антибот;
//   2. таблица источников сверяется с живой bridge-lib.js страницы — Android-
//      помощник узнаёт те же адреса источников, что и страница; конверты обхода
//      (JS, который CrawlLoop выполняет в WebView) гоняются в Node vm на
//      настоящих библиотеках страницы;
//   3. настоящий ServerLoop с подделкой обхода (ServerMain) — Node говорит с ним
//      по HTTP, как страница сайта: CORS, Host, коды и тексты ошибок настольного
//      помощника, /job, отмена, замена;
//   4. при наличии Android SDK (--sdk или ANDROID_SDK_ROOT) — сборка APK
//      (apps/helper-android/build.js) и проверки: подпись, манифест, состав.
//      FS_ANDROID_REQUIRE_SDK=1 превращает пропуск в провал.
//
//   node apps/helper-android/tests/android_tests.js [--sdk ПАПКА]
// Переменные: FS_ECJ_JAR — компилятор ecj (JRE без javac), FS_ANDROID_REQUIRE_JAVA=1
//             (нет Java-компилятора → провал), FS_ANDROID_REQUIRE_SDK=1.
//   → «ВСЕ ТЕСТЫ ANDROID-ПОМОЩНИКА ЗЕЛЁНЫЕ (N проверок)»
// ============================================================================
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..", "..", "..");
const ANDROID = path.join(ROOT, "apps", "helper-android");
const SRC = path.join(ANDROID, "src", "io", "github", "judgedikirsanovdotcom", "youmarket");
const TESTS = path.join(ANDROID, "tests-java", "io", "github", "judgedikirsanovdotcom", "youmarket");
const SITE = "https://judgedikirsanov-dotcom.github.io";

// в сборку APK не входят — только чистая Java-часть и тесты
const PURE = ["Json.java", "Http.java", "Sources.java", "Registry.java", "PriceHistory.java",
              "HelperCore.java", "ServerLoop.java", "CrawlLoop.java"];
const TEST_FILES = ["FakeCrawler.java", "FakePage.java", "TestMain.java", "ServerMain.java"];

var passed = 0, failed = 0, skipped = 0;
function ok(cond, name, extra){
  if (cond){ passed++; console.log("  ✓ " + name); }
  else { failed++; console.log("  ✗ " + name + (extra ? " — " + extra : "")); }
}
function eq(got, want, name){
  const g = JSON.stringify(got), w = JSON.stringify(want);
  ok(g === w, name, "получено " + g + ", ожидалось " + w);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 1. компиляция и TestMain --------------------------------------------------------

function whichJavaCompiler(){
  const where = spawnSync("which", ["javac"], { encoding: "utf8" });
  if (!where.status && String(where.stdout || "").trim()) return { kind: "javac", bin: String(where.stdout).trim() };
  const jar = process.env.FS_ECJ_JAR || "";
  if (jar && fs.existsSync(jar)) return { kind: "ecj", bin: jar };
  return null;
}

function compile(outDir){
  const cc = whichJavaCompiler();
  if (!cc) return null;
  fs.mkdirSync(outDir, { recursive: true });
  const files = PURE.map((n) => path.join(SRC, n)).concat(TEST_FILES.map((n) => path.join(TESTS, n)));
  if (cc.kind === "javac"){
    const r = spawnSync(cc.bin, ["-encoding", "UTF-8", "-d", outDir].concat(files), { encoding: "utf8" });
    if (r.status !== 0) throw new Error("javac:\n" + (r.stderr || r.stdout || ""));
    return "javac";
  }
  const r = spawnSync("java", ["-jar", cc.bin, "-11", "-encoding", "UTF-8", "-d", outDir].concat(files), { encoding: "utf8" });
  if (r.status !== 0) throw new Error("ecj:\n" + (r.stderr || r.stdout || "").slice(-4000));
  return "ecj";
}

// TestMain печатает и конверты обхода (строка «КОНВЕРТЫ …»): их выполняет этот
// сценарий в Node vm на настоящих библиотеках страницы (каталог — свойство fs.web)
function runJava(outDir, cls){
  const r = spawnSync("java", ["-Dfs.web=" + path.join(ROOT, "apps", "web"), "-cp", outDir, cls],
    { encoding: "utf8", timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: String(r.stdout || ""), err: String(r.stderr || "") };
}

// ---- 3. HTTP к живому серверу ---------------------------------------------------------

function req(port, method, p, o){
  o = o || {};
  return new Promise((resolve, reject) => {
    const headers = { Host: o.host || ("127.0.0.1:" + port) };
    if (o.origin) headers.Origin = o.origin;
    if (o.type) headers["Content-Type"] = o.type;
    const body = o.body == null ? null : o.body;
    if (body != null) headers["Content-Length"] = Buffer.byteLength(body);
    const r = http.request({ host: "127.0.0.1", port: port, method: method, path: p, headers: headers, agent: false }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { data += d; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: data }));
    });
    r.on("error", reject);
    if (body != null) r.write(body);
    r.end();
  });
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
const src = (id, extra) => {
  const q = encodeURIComponent("велосипед");
  const url = id === "google" ? "https://www.google.com/search?q=" + q
    : id === "bing" ? "https://www.bing.com/search?q=" + q
    : "https://yandex.ru/search/?text=" + q;
  return { id: id, url: url + (extra || "") };
};

async function serverTests(classes){
  console.log("настоящий ServerLoop, подделка обхода (ServerMain)");
  const proc = spawn("java", ["-cp", classes, "io.github.judgedikirsanovdotcom.youmarket.ServerMain",
                             path.join(ROOT, "apps", "web")], { stdio: ["ignore", "pipe", "inherit"] });
  let line = "";
  const portPromise = new Promise((resolve, reject) => {
    proc.stdout.on("data", (d) => {
      line += d.toString();
      const m = /ПОРТ (\d+)/.exec(line);
      if (m) resolve(parseInt(m[1], 10));
    });
    proc.on("error", reject);
  });
  try {
    const port = await Promise.race([portPromise, sleep(20000).then(() => null)]);
    ok(port !== null, "сервер Java поднялся и назвал порт");
    if (port === null) return;

    const q = "велосипед";

    // /ping
    let r = await req(port, "GET", "/ping", { origin: SITE });
    ok(r.status === 200, "/ping — 200", r.text.slice(0, 200));
    eq(r.headers["access-control-allow-origin"], SITE, "CORS: сайт получает свой origin");
    const ping = JSON.parse(r.text);
    eq(ping.fsHelper, true, "/ping: fsHelper = true");
    eq(ping.port, port, "/ping: порт");
    ok(/^Android WebView$/.test(ping.browser && ping.browser.name || ""), "/ping: браузер — Android WebView");
    ok(typeof ping.browser.version === "string" && ping.browser.version.length > 0, "/ping: версия браузера указана");
    eq(ping.running, false, "/ping: ничего не идёт");
    // 3.12: помощник перечисляет возможности (страница не показывает то, чего он не умеет)
    eq(ping.features, ["verify", "pages", "registry", "history"], "/ping: возможности помощника");
    ok(ping.registry && ping.registry.total >= 3 && ping.registry.builtin === 3 && ping.registry.refreshing === false,
      "/ping: число магазинов в реестре", JSON.stringify(ping.registry));

    // Host и origin
    r = await req(port, "GET", "/ping", { origin: SITE, host: "evil.example:8765" });
    ok(r.status === 403, "чужой Host — 403");
    eq(JSON.parse(r.text).error, "Host должен быть 127.0.0.1 или localhost", "текст ошибки Host — как в настольном");
    r = await req(port, "GET", "/ping", { origin: "https://evil.example" });
    ok(r.status === 403 && JSON.parse(r.text).error === "origin не разрешён", "чужой origin на GET — 403 «origin не разрешён»");

    // предзапрос CORS
    r = await req(port, "OPTIONS", "/search", { origin: SITE, type: "application/json" });
    ok(r.status === 204, "OPTIONS — 204");
    eq(r.headers["access-control-allow-methods"], "GET, POST, OPTIONS", "методы предзапроса");
    eq(r.headers["access-control-allow-headers"], "Content-Type", "заголовки предзапроса");

    // тело запроса
    r = await req(port, "POST", "/search", { origin: SITE, type: "text/plain", body: "{}" });
    ok(r.status === 415, "не JSON — 415");
    eq(JSON.parse(r.text).error, "нужен Content-Type: application/json", "текст 415 — как в настольном");
    r = await req(port, "POST", "/search", { origin: SITE, type: "application/json", body: "не json" });
    ok(r.status === 400 && JSON.parse(r.text).error === "тело — не JSON", "мусор в теле — 400 «тело — не JSON»");
    r = await req(port, "POST", "/search", { origin: "https://evil.example", type: "application/json", body: "{}" });
    ok(r.status === 403, "POST с чужого origin — 403");

    // проверка источников — те же тексты, что в настольном helper_tests.js
    async function postBad(body, want, name){
      const res = await req(port, "POST", "/search", { origin: SITE, type: "application/json", body: JSON.stringify(body) });
      ok(res.status === 400 && JSON.parse(res.text).error === want, name, res.text.slice(0, 200));
    }
    await postBad({ sid: "a", q: "x", sources: [{ id: "pornhub", url: "https://example.com/" }] },
      "источник «pornhub» помощнику не известен", "неизвестный id — тот же текст");
    await postBad({ sid: "a", q: "x", sources: [{ id: "yandex", url: "https://evil.example/search?text=x" }] },
      "yandex: адрес не принадлежит этому источнику (evil.example)", "чужой хост — тот же текст");
    await postBad({ sid: "a", q: "x", sources: [{ id: "google", url: src().url }] },
      "google: адрес не принадлежит этому источнику (yandex.ru)", "Яндекс под id Google — тот же текст");

    // тело больше 64 КБ
    const big = JSON.stringify({ sid: "big", q: "x", sources: [src()] }).replace(/x/, "x" + "я".repeat(70 * 1024));
    r = await req(port, "POST", "/search", { origin: SITE, type: "application/json", body: big });
    ok(r.status === 413, "тело больше 64 КБ — 413");

    // поиск до конца: отчёт с товарами
    r = await req(port, "POST", "/search", { origin: SITE, type: "application/json",
      body: JSON.stringify({ sid: "ok1", q: q, sources: [src("yandex", "&fsn=3")] }) });
    ok(r.status === 202, "поиск принят — 202");
    eq(JSON.parse(r.text), { sid: "ok1", accepted: true, total: 1 }, "ответ 202: sid и число источников");
    const job = await until(async () => {
      const res = await req(port, "GET", "/job/ok1", { origin: SITE });
      const j = JSON.parse(res.text);
      return j.finished ? j : null;
    }, 15000);
    ok(!!job, "поиск завершён за отведённое время");
    // отчёт выдачи + проверка цен: по ссылкам выдачи открываются страницы товаров
    eq(job.results.length, 4, "один отчёт выдачи и три страницы товаров");
    eq(job.results[0].state, "ok", "отчёт успешен");
    eq(job.results[0].items, 3, "в отчёте 3 товара (fsn=3)");
    eq(job.results[0].payload.items.length, 3, "payload — вложенный JSON с товарами");
    ok(typeof job.results[0].payload.q === "string", "payload читается как объект");
    eq(job.results[0].webdriver, false, "webdriver = false — страница видит обычный браузер");
    eq(job.products, 1, "цена прочитана с одной страницы товара");
    eq(job.checked, 2, "две страницы без цены — не сбои источника");
    const priced = job.results.filter((x) => x.state === "product")[0];
    ok(priced && priced.price === 4242 && priced.currency === "RUB" && priced.of === "https://www.eldorado.ru/product/1"
      && priced.url === "https://www.eldorado.ru/product/1",
      "страница товара: цена 4242 RUB с самой страницы", JSON.stringify(priced));
    const noPrice = job.results.filter((x) => x.state === "checked");
    eq(noPrice.length, 2, "страницы без цены — state:checked");
    ok(noPrice.some((x) => x.block === "антибот" && x.title === "Товар 2") && noPrice.some((x) => x.block === "страница не загрузилась за 12 с"),
      "страница без цены — с причиной (антибот / не открылась)", JSON.stringify(noPrice));
    r = await req(port, "GET", "/job/ok1?after=" + job.results[0].seq, { origin: SITE });
    eq(JSON.parse(r.text).results.length, 3, "after=отчёта — три страницы товаров");
    r = await req(port, "GET", "/job/ok1?after=" + job.results[job.results.length - 1].seq, { origin: SITE });
    eq(JSON.parse(r.text).results.length, 0, "after=последнего — новых отчётов нет");
    // /log (3.12.2): журнал для панели страницы — строки, версия, файла нет
    r = await req(port, "GET", "/log?lines=150", { origin: SITE });
    const logj = r.status === 200 ? JSON.parse(r.text) : {};
    ok(r.status === 200 && Array.isArray(logj.lines) && logj.lines.length > 0 && logj.lines.every((l) => typeof l === "string"),
      "/log — журнал строками (записи о поиске уже есть)", r.text.slice(0, 160));
    ok(typeof logj.v === "string" && logj.v.length > 0, "/log: версия помощника строкой");
    ok(logj.file === "helper.log", "/log: журнал между запусками — helper.log");
    r = await req(port, "GET", "/job/no-such", { origin: SITE });
    ok(r.status === 404 && /не найден/.test(r.text), "чужой sid — 404 «поиск не найден»");

    // реестр магазинов, вторая страница выдачи, история цен (3.12)
    r = await req(port, "GET", "/registry", { origin: SITE });
    ok(r.status === 200, "/registry — 200", r.text.slice(0, 200));
    const reg = JSON.parse(r.text);
    ok(reg.total === 4 && reg.builtin === 3 && reg.discovered === 1, "/registry: встроенные магазины и один найденный",
      JSON.stringify({ total: reg.total, builtin: reg.builtin, discovered: reg.discovered }));
    ok(Array.isArray(reg.stores) && reg.stores.some((s) => s.host === "www.eldorado.ru" && s.search.indexOf("{q}") > 0),
      "/registry: встроенный магазин с адресом поиска", r.text.slice(0, 200));
    ok(reg.stores.some((s) => s.host === "www.svyaznoy.ru" && s.search === "https://www.svyaznoy.ru/search/?q={q}" && s.src === "search"),
      "/registry: магазин найден по форме поиска на странице товара", JSON.stringify(reg.stores.map((s) => s.host)));
    await postBad({ sid: "a", q: "x", sources: [{ id: "shop", host: "evil.example", name: "Зло", url: "https://evil.example/search?q=x" }] },
      "магазин evil.example: хост не подходит", "магазин с негодным хостом — 400");
    await postBad({ sid: "a", q: "x", sources: [{ id: "shop", host: "www.eldorado.ru", name: "Эльдорадо", url: "https://evil.example/search?q=x" }] },
      "магазин eldorado.ru: адрес не на этом хосте (evil.example)", "магазин с чужим адресом — 400");
    const qq = encodeURIComponent(q);
    r = await req(port, "POST", "/search", { origin: SITE, type: "application/json",
      body: JSON.stringify({ sid: "shop1", q: q, region: "Тула", sources: [
        { id: "shop", host: "www.eldorado.ru", name: "Эльдорадо", url: "https://www.eldorado.ru/search/?q=" + qq },
        { id: "yandex", url: "https://yandex.ru/search/?text=x&fsn=9", page2: "https://yandex.ru/search/?text=x&p=1&fsn=1" }] }) });
    eq(JSON.parse(r.text), { sid: "shop1", accepted: true, total: 2 }, "магазин и поисковик — два источника (вторая страница не в счёт)");
    const shopJob = await until(async () => {
      const res = await req(port, "GET", "/job/shop1", { origin: SITE });
      const j = JSON.parse(res.text);
      return j.finished ? j : null;
    }, 20000);
    ok(!!shopJob, "поиск с магазином и второй страницей завершён");
    const okRows = (shopJob ? shopJob.results : []).filter((x) => x.state === "ok");
    eq(okRows.length, 3, "обойдены: магазин, Яндекс (1-я страница), Яндекс (2-я страница)");
    ok(okRows.some((x) => x.host === "eldorado.ru" && x.name === "Эльдорадо" && x.page === 1),
      "отчёт магазина помечен хостом и названием", JSON.stringify(okRows));
    ok(okRows.some((x) => x.id === "yandex" && x.page === 2), "вторая страница выдачи — отдельный отчёт (page: 2)");
    r = await req(port, "GET", "/registry", { origin: SITE });
    eq(JSON.parse(r.text).region, "Тула", "/registry: регион пользователя из поиска");
    r = await req(port, "GET", "/history?url=" + encodeURIComponent("https://www.eldorado.ru/product/1"), { origin: SITE });
    ok(r.status === 200, "/history — 200", r.text.slice(0, 200));
    const hist = JSON.parse(r.text);
    eq(hist.key, "eldorado.ru/product/1", "/history: ключ товара");
    eq(hist.local.length, 1, "/history: одна цена (одна и та же цена в разных отчётах — без дублей)", JSON.stringify(hist.local));
    eq(hist.local[0] && hist.local[0].price, 4242, "/history: цена со страницы товара");
    eq(hist.local[0] && hist.local[0].cur, "RUB", "/history: валюта");
    ok(["pending", "error"].indexOf(hist.archiveState) >= 0, "/history: архив спрашивается в фоне (в тесте сети нет)", hist.archiveState);
    // негодный адрес — 200 с ошибкой в теле, как у настольного помощника
    r = await req(port, "GET", "/history?url=" + encodeURIComponent("ftp://x"), { origin: SITE });
    ok(r.status === 200 && JSON.parse(r.text).error === "адрес товара не разбирается", "/history: чужой адрес — ошибка в теле", r.text.slice(0, 200));
    r = await req(port, "GET", "/status", {});
    ok(/Магазинов в реестре/.test(r.text), "страница состояния называет число магазинов в реестре");

    // пустая выдача — ошибка источника
    await req(port, "POST", "/search", { origin: SITE, type: "application/json",
      body: JSON.stringify({ sid: "blank", q: q, sources: [src("yandex", "&fsblank=1")] }) });
    const blank = await until(async () => {
      const res = await req(port, "GET", "/job/blank", { origin: SITE });
      const j = JSON.parse(res.text);
      return j.finished ? j : null;
    }, 15000);
    eq(blank.results[0].state, "err", "источник без выдачи — отчёт с ошибкой");
    eq(blank.results[0].error, "страница без результатов", "текст ошибки обхода");

    // отмена и замена — медленный обход
    await req(port, "POST", "/search", { origin: SITE, type: "application/json",
      body: JSON.stringify({ sid: "slow", q: q, sources: [src("yandex", "&fsslow=8000"), src("google", "&fsslow=8000")] }) });
    await sleep(300);
    r = await req(port, "GET", "/ping", { origin: SITE });
    eq(JSON.parse(r.text).running, true, "пока идёт поиск, /ping это показывает");
    r = await req(port, "POST", "/cancel", { origin: SITE, type: "application/json", body: JSON.stringify({ sid: "slow" }) });
    eq(JSON.parse(r.text).cancelled, true, "отмена признана");
    const cancelled = await until(async () => {
      const res = await req(port, "GET", "/job/slow", { origin: SITE });
      const j = JSON.parse(res.text);
      return j.finished ? j : null;
    }, 15000);
    ok(!!cancelled, "после отмены поиск заканчивается, а не висит");
    ok(cancelled.results.every((x) => x.state === "err" && x.error === "отменено"),
      "все источники отменённого поиска — «отменено»", JSON.stringify(cancelled.results).slice(0, 200));

    // замена: новый поиск останавливает старый
    await req(port, "POST", "/search", { origin: SITE, type: "application/json",
      body: JSON.stringify({ sid: "old", q: q, sources: [src("yandex", "&fsslow=8000")] }) });
    await sleep(200);
    await req(port, "POST", "/search", { origin: SITE, type: "application/json",
      body: JSON.stringify({ sid: "new", q: q, sources: [src("yandex", "&fsn=1")] }) });
    const oldJob = await until(async () => {
      const res = await req(port, "GET", "/job/old", { origin: SITE });
      const j = JSON.parse(res.text);
      return j.finished ? j : null;
    }, 15000);
    ok(!!oldJob && oldJob.results.every((x) => x.error === "отменено"), "старый поиск остановлен новым");

    // страница приложения (её раздаёт сам сервер из apps/web) и страница состояния
    r = await req(port, "GET", "/", {});
    ok(r.status === 200 && /честный поиск товаров/.test(r.text), "«/» — страница приложения (те же поиск и карточки, что на сайте)", r.text.slice(0, 120));
    const appJs = await req(port, "GET", "/app.js", {});
    ok(appJs.status === 200 && /РЕЖИМ ПРИЛОЖЕНИЯ/.test(appJs.text), "«/app.js» — файл страницы приложения", String(appJs.text).slice(0, 80));
    eq((appJs.headers["content-type"] || "").indexOf("text/javascript"), 0, "файл .js отдаётся как javascript");
    ok((await req(port, "GET", "/registry.js", {})).status === 200, "«/registry.js» — реестр магазинов для страницы приложения");
    ok((await req(port, "GET", "/index2.html", {})).status === 404, "неизвестный файл страницы — 404");
    r = await req(port, "GET", "/status", {});
    ok(r.status === 200 && /you\.market — локальный помощник работает/.test(r.text), "страница состояния — на /status");
    ok(/127\.0\.0\.1:\d+/.test(r.text), "страница состояния называет адрес");
    ok(JSON.parse((await req(port, "GET", "/ping", { origin: SITE })).text).app === true,
      "/ping объявляет режим приложения (app: true)");
    // страница приложения — тот же origin: POST без предзапроса CORS
    r = await req(port, "POST", "/search", { origin: "http://127.0.0.1:" + port, type: "application/json",
                                             body: JSON.stringify({ sid: "app1", q: q, sources: [src("yandex", "&fsn=1")] }) });
    ok(r.status === 202, "POST /search со страницы приложения (тот же origin) принят", r.text.slice(0, 200));
    r = await req(port, "POST", "/shutdown", { origin: "http://127.0.0.1:" + port, type: "application/json", body: "{}" });
    ok(r.status === 200 && JSON.parse(r.text).stopping === true, "POST /shutdown (тот же origin) — {stopping: true}", r.text.slice(0, 200));
    r = await req(port, "PUT", "/", {});
    ok(r.status === 405, "чужой метод — 405");
    r = await req(port, "GET", "/nope", {});
    ok(r.status === 404 && JSON.parse(r.text).error === "нет такого адреса", "чужой адрес — 404");
  } finally {
    proc.kill("SIGKILL");
  }
}

// ---- 4. сборка APK ---------------------------------------------------------------------

function sdkDir(args){
  const at = args.indexOf("--sdk");
  if (at >= 0 && args[at + 1]) return args[at + 1];
  return process.env.ANDROID_SDK_ROOT || "";
}

async function apkTests(sdk){
  console.log("сборка APK и проверки файла");
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "fs-android-apk-"));
  try {
    // ключ подписи: переданный (--keystore/--ks-pass), из окружения или одноразовый
    const at = process.argv.indexOf("--keystore");
    let ks = at >= 0 ? process.argv[at + 1] : (process.env.FS_ANDROID_KEYSTORE || "");
    let pass = process.argv.indexOf("--ks-pass") >= 0 ? process.argv[process.argv.indexOf("--ks-pass") + 1]
      : (process.env.FS_ANDROID_KS_PASS || "");
    if (!ks || !fs.existsSync(ks)){
      ks = path.join(out, "build.keystore");
      pass = "you-market-build";
      spawnSync("keytool", ["-genkeypair", "-keystore", ks, "-alias", "youmarket", "-keyalg", "RSA", "-keysize", "2048",
        "-validity", "10950", "-storepass", pass, "-keypass", pass,
        "-dname", "CN=you.market helper build key, O=judgedikirsanov-dotcom, C=RU"]);
      ok(fs.existsSync(ks), "одноразовый ключ подписи создан");
    }
    const r = spawnSync(process.execPath, [path.join(ANDROID, "build.js"), "--sdk", sdk, "--out", out,
      "--keystore", ks, "--ks-pass", pass],
      { encoding: "utf8", timeout: 300000, cwd: ROOT });
    if (r.status !== 0) throw new Error("build.js:\n" + (r.stdout || "") + (r.stderr || ""));
    const apk = path.join(out, "fs-helper-android.apk");
    ok(fs.existsSync(apk) && fs.statSync(apk).size > 50000, "APK собрался (" + Math.round(fs.statSync(apk).size / 1024) + " КБ — без AndroidX, только системные классы)");
    const bt = path.join(sdk, "build-tools", "35.0.0");
    const verify = spawnSync(path.join(bt, "apksigner"), ["verify", "--print-certs", apk], { encoding: "utf8" });
    ok(verify.status === 0 && /Signer #1 certificate/.test(verify.stdout), "APK подписан и подпись проходит проверку");
    const badging = spawnSync(path.join(bt, "aapt2"), ["dump", "badging", apk], { encoding: "utf8" });
    const b = badging.stdout || "";
    ok(/package: name='io\.github\.judgedikirsanovdotcom\.youmarket'/.test(b), "имя пакета");
    const ver = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;
    const code = ver.split(".").reduce((a, x) => a * 100 + (+x), 0);   // X*10000 + Y*100 + Z
    ok(new RegExp("versionName='" + ver.replace(/\./g, "\\.") + "'").test(b), "versionName = " + ver);
    ok(new RegExp("versionCode='" + code + "'").test(b), "versionCode = " + code);
    // bt35 пишет minSdkVersion:'24', более старые aapt2 — sdkVersion:'24'
    ok(/(sdkVersion|minSdkVersion):'24'/.test(b) && /targetSdkVersion:'34'/.test(b), "минимальный SDK 24, целевой 34");
    for (const p of ["android.permission.INTERNET", "android.permission.FOREGROUND_SERVICE",
      "android.permission.FOREGROUND_SERVICE_DATA_SYNC", "android.permission.POST_NOTIFICATIONS"])
      ok(b.indexOf("uses-permission: name='" + p + "'") >= 0, "разрешение " + p.split(".").pop());
    ok(/launchable-activity: name='io\.github\.judgedikirsanovdotcom\.youmarket\.MainActivity'/.test(b), "окно приложения — точка входа");
    ok(/application-label:'you\.market'/.test(b), "название приложения — «you.market»");
    const list = spawnSync("unzip", ["-l", apk], { encoding: "utf8" }).stdout || "";
    for (const f of ["classes.dex", "assets/filter-core.js", "assets/core.js", "assets/bridge-lib.js",
      "assets/planner.js", "assets/registry.js", "assets/version.json", "AndroidManifest.xml", "resources.arsc"])
      ok(list.indexOf(f) >= 0, "в APK есть " + f);
    ok(/res\/mipmap[^ ]*ic_launcher\.png/.test(list), "в APK есть иконка");
    // тестовые классы не должны попадать в приложение
    const dex = spawnSync("unzip", ["-p", apk, "classes.dex"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout || "";
    ok(dex.indexOf("TestMain") < 0, "тесты не попадают в APK");
    ok(dex.indexOf("ServerMain") < 0, "сервер тестов не попадает в APK");
    ok(dex.indexOf("MainActivity") >= 0, "в classes.dex есть окно приложения");
    // 3.12: обходчик умеет проверять цены в страницах товаров и находить форму поиска магазина
    for (const marker of ["pickProductTargets", "productCollect", "detectSearchForm"])
      ok(dex.indexOf(marker) >= 0, "в classes.dex есть вызов страницы «" + marker + "»");
    ok(dex.indexOf("WebCrawler") >= 0 && dex.indexOf("PriceHistory") >= 0 && dex.indexOf("Registry") >= 0,
      "в classes.dex есть обход, история цен и реестр");
    // окно обхода в окне приложения, метка навигации, пропуск проверки и защита от всплывающих окон
    for (const marker of ["CrawlLoop", "__fsNavStamp", "stopLoading", "setSupportMultipleWindows", "parkCrawler", "crawlerView", "skipCheck"])
      ok(dex.indexOf(marker) >= 0, "в classes.dex есть «" + marker + "»");
  } finally {
    try { fs.rmSync(out, { recursive: true, force: true }); } catch (e) { }
  }
}

// ---- запуск -----------------------------------------------------------------------------

(async function main(){
  const args = process.argv.slice(2);
  // компиляция и классы — во временной папке: в экспорт ничего из сборки не попадает
  const classes = fs.mkdtempSync(path.join(os.tmpdir(), "fs-android-classes-"));
  console.log("компиляция чистой Java-части");
  let compiler = null;
  try { compiler = compile(classes); }
  catch (e){
    console.log("  ✗ компиляция не прошла:\n" + String(e.message).slice(-3000));
    process.exit(1);
  }
  if (!compiler){
    const must = process.env.FS_ANDROID_REQUIRE_JAVA === "1";
    console.log("  " + (must ? "✗" : "— ПРОПУЩЕНО") + " нет Java-компилятора (javac или FS_ECJ_JAR)");
    if (must){ process.exit(1); }
    skipped++;
  } else {
    ok(true, "компиляция: " + compiler);
    const t = runJava(classes, "io.github.judgedikirsanovdotcom.youmarket.TestMain");
    if (t.code !== 0){
      console.log("  ✗ TestMain:\n" + t.out + t.err);
      process.exit(1);
    }
    const m = /ВСЕ ТЕСТЫ ANDROID-ЧАСТИ ЗЕЛЁНЫЕ \((\d+) проверок\)/.exec(t.out);
    if (!m){ console.log("  ✗ TestMain не отчитался о успехе:\n" + t.out); process.exit(1); }
    passed += parseInt(m[1], 10);
    console.log("  ✓ TestMain на JVM: " + m[1] + " проверок");

    // таблица источников — против живой библиотеки страницы
    console.log("таблица источников против bridge-lib.js");
    const FB = require(path.join(ROOT, "apps", "web", "bridge-lib.js"));
    const FS = require(path.join(ROOT, "apps", "web", "core.js"));
    const tableLine = t.out.split("\n").filter((l) => l.indexOf("ТАБЛИЦА ") === 0).pop() || "";
    const table = JSON.parse(tableLine.slice("ТАБЛИЦА ".length));
    let hostsChecked = 0;
    for (const id of Object.keys(table)){
      for (const host of table[id]){
        ok(FB.detectSrcFromHost(host) === id, "таблица: " + host + " → " + id + " (как в bridge-lib)");
        hostsChecked++;
      }
    }
    ok(hostsChecked >= 19, "в таблице все известные хосты (" + hostsChecked + ")");
    // канонические адреса всех движков страницы должны распознаваться
    for (const def of FS.ENGINE_DEFS || []){
      const u = new URL(def.url("велосипед"));
      ok(table[def.id] && table[def.id].indexOf(u.hostname) >= 0,
        "источник страницы «" + def.id + "» (" + u.hostname + ") есть в таблице помощника");
    }
    ok(!FB.detectSrcFromHost("example.com"), "example.com — не источник");

    // конверты обхода (CrawlLoop) — в Node vm на настоящих библиотеках страницы:
    // Android выполняет те же выражения в WebView, что настольный помощник в Chrome
    console.log("конверты обхода против библиотек страницы");
    const vm = require("vm");
    const envLine = t.out.split("\n").filter((l) => l.indexOf("КОНВЕРТЫ ") === 0).pop() || "";
    let env = {};
    try { env = JSON.parse(envLine.slice("КОНВЕРТЫ ".length)); } catch (e){ env = {}; }
    const libText = ["filter-core.js", "core.js", "bridge-lib.js"]
      .map((f) => fs.readFileSync(path.join(ROOT, "apps", "web", f), "utf8"));
    ok(env.libsReal && libText.every((s) => env.libsReal.indexOf(s) >= 0),
      "конверты: библиотеки страницы — целиком, из настоящих файлов");
    ok(libText.every((s, i) => i === 0 || env.libsReal.indexOf(libText[i - 1]) < env.libsReal.indexOf(s)),
      "конверты: библиотеки в порядке страницы (filter-core → core → bridge-lib)");
    ok(/^\(function\(\)\{[\s\S]*\}\)\(\)$/.test(env.libsReal || ""),
      "конверты: библиотеки обёрнуты в свою область видимости одним выражением");
    // окно страницы, как в WebView: window, location, navigator, URL
    function page(){
      const c = vm.createContext({
        navigator: { webdriver: false }, URL: URL,
        location: { href: "https://shop.example/product/1", host: "shop.example", hostname: "shop.example", search: "" },
      });
      c.window = c;
      c.document = { querySelectorAll: () => [] };   // настоящая страница подставляется ниже
      c.scrollTo = function(x, y){ c.scrolls = (c.scrolls || []).concat([[x, y]]); };
      return c;
    }
    // WebView отвечает JSON-текстом значения — строка в строке; так же разбирает CrawlLoop
    function answer(c, js){
      const raw = vm.runInContext(js, c);
      return JSON.parse(JSON.parse(JSON.stringify(raw)));
    }
    const real = page();
    vm.runInContext(env.libsReal, real);
    ok(typeof real.FSBridge === "object" && ["collect", "buildPayload", "pickProductTargets", "productCollect", "detectSearchForm", "pageDiag"]
       .every((k) => typeof real.FSBridge[k] === "function"),
       "конверты: в окне появляются FSBridge.collect, buildPayload, pickProductTargets, productCollect, detectSearchForm, pageDiag");
    ok(typeof real.FSCore === "object" && typeof real.FSCore.detectBlock === "function"
       && typeof real.FSCore.detectEmpty === "function" && typeof real.FilterCore === "object",
       "конверты: и FSCore (detectBlock, detectEmpty) с FilterCore — как на странице");
    // страница-заглушка: экран антибота, форма поиска, JSON-LD товара
    const html = "<html><head><title>Just a moment…</title></head><body><a href=\"/x\">ссылка</a></body></html>";
    const ld = { textContent: JSON.stringify({ "@context": "https://schema.org", "@type": "Product", name: "Велосипед Stella",
      offers: { "@type": "Offer", price: 4242, priceCurrency: "RUB" } }) };
    const searchForm = { className: "", id: "",
      getAttribute: (n) => ({ role: "search", method: "get", action: "/search" })[n] || null,
      querySelectorAll: () => [{ getAttribute: (n) => ({ name: "q", type: "search" })[n] || null }] };
    real.document = {
      title: "Just a moment…",
      location: { href: "https://shop.example/product/1", hostname: "www.shop.example" },
      baseURI: "https://www.shop.example/product/1",
      documentElement: { outerHTML: html, scrollHeight: 6000 },
      body: { scrollHeight: 5000 },
      querySelector: () => null,
      querySelectorAll: (sel) => sel === "script[type=\"application/ld+json\"]" ? [ld]
        : sel === "form" ? [searchForm]
        : sel === "a[href]" ? [{ href: "/x", hostname: "shop.example", getAttribute: () => null }] : [],
    };
    const col = answer(real, env.collect);
    eq([col.ok, col.n, col.ai, col.wd, col.st, col.url, col.hl], [1, 0, false, false, -1, "https://shop.example/product/1", html.length],
       "конверт «сбор»: ok, товаров 0, адрес страницы, метка −1 (новый документ), длина html");
    ok(/^проверка «человек или робот»/.test(col.b || "") && col.e === "" && col.d
       && col.d.t === "Just a moment…" && col.d.a === 1 && col.d.h3 === 0 && col.d.st === 0,
       "конверт «сбор»: без товаров — причина антибота (core.js) и диагноз страницы (заголовок, ссылки, заголовки, статус)");
    let payload = null;
    try { payload = JSON.parse(col.p); } catch (e){ payload = null; }
    ok(payload && payload.host === "shop.example" && Array.isArray(payload.items) && payload.html === html,
       "конверт «сбор»: отчёт — строка JSON от buildPayload, как в настольном помощнике");
    const tg = answer(real, env.targets);
    eq(tg, { ok: 1, t: [{ url: "https://www.ozon.ru/product/111", title: "велосипед" },
                        { url: "https://shop.example/bike-1", title: "велосипед Stella" }] },
       "конверт «ссылки за ценами»: маркетплейс без цены — первый, по одной ссылке на магазин (pickProductTargets)");
    const prod = answer(real, env.product);
    eq(prod, { ok: 1, url: "https://shop.example/product/1", st: -1,
               p: { url: "https://shop.example/product/1", title: "Велосипед Stella", price: 4242, currency: "RUB", img: null, via: "jsonld", available: null } },
       "конверт «страница товара»: цена из JSON-LD страницы (productCollect; available — есть ли товар)");
    const mark = answer(real, env.mark);
    eq(mark, { ok: 1, why: "проверка «человек или робот» (антибот сайта) — пройдите её на странице",
               f: { url: "https://www.shop.example/search?q={q}", host: "www.shop.example" } },
       "конверт «без цены»: причина антибота и форма поиска магазина (для реестра)");
    eq([vm.runInContext(env.scroll, real), real.scrolls], ["1", [[0, 6000]]],
       "конверт «прокрутка»: в самый низ страницы");
    // кавычки, «ёлочки» и разделитель строк U+2028 в запросе — строковый литерал JS должен уцелеть
    const stub = page();
    const tricky = "велосипед «два» \"три\"\u2028х";
    let seen = null;
    stub.FSBridge = { pickProductTargets: function(items, doc, limit, q){
      seen = { items: items, limit: limit, q: q };
      return [{ url: "https://a.example/1", title: "товар" }];
    } };
    eq(answer(stub, env.targetsEsc), { ok: 1, t: [{ url: "https://a.example/1", title: "товар" }] },
       "конверт «ссылки за ценами»: ответ окну");
    eq(seen, { items: [{ title: "a\"b", url: "https://a.example/1" }], limit: 2, q: tricky },
       "конверт «ссылки за ценами»: запрос с кавычками и U+2028 доходит до страницы без искажений");
    // когда товары есть — антибот и диагноз не спрашивают; метка и ошибки — честно
    const sem = page();
    let asked = 0;
    const built = { items: [{ t: "товар", title: "товар", url: "https://a.example/1" }], ai: { text: "Короткий ответ" }, html: "<html></html>" };
    sem.FSBridge = {
      collect: function(){ asked++; return "сырой отчёт"; },
      buildPayload: () => built,
      pageDiag: () => ({ t: "Щит сервиса", a: 12, h3: 0, st: 403 }),
    };
    sem.FSCore = { detectBlock: () => "капча (антибот)", detectEmpty: () => "ничего не найдено" };
    const one = answer(sem, env.collect);
    eq([one.ok, one.n, one.ai, one.hl, one.p], [1, 1, true, 13, JSON.stringify(built)],
       "конверт «сбор»: товары и ИИ-ответ посчитаны, отчёт — строкой");
    ok(!("b" in one) && !("e" in one) && !("d" in one) && asked === 1,
       "конверт «сбор»: с товарами антибот и диагноз не спрашивают — один опрос, один сбор");
    sem.FSBridge.buildPayload = () => ({ items: [], html: "" });
    const zero = answer(sem, env.collect);
    eq([zero.ok, zero.n, zero.hl, zero.b, zero.e, zero.d], [1, 0, 0, "капча (антибот)", "ничего не найдено", { t: "Щит сервиса", a: 12, h3: 0, st: 403 }],
       "конверт «сбор»: без товаров — причина, «ничего не найдено» и диагноз в одном опросе");
    sem.__fsNavStamp = 7;
    eq(answer(sem, env.collect).st, 7, "конверт «сбор»: метка прежнего документа возвращается окну");
    sem.FSBridge.collect = () => { throw new Error("вёрстка изменилась"); };
    const broken = answer(sem, env.collect);
    eq([broken.ok, broken.error], [0, "вёрстка изменилась"], "конверт «сбор»: ошибка страницы — ответ с её текстом");
    for (const k of ["collect", "targets", "product", "mark", "scroll", "targetsEsc"])
      ok(typeof env[k] === "string" && env[k].length > 40, "конверт «" + k + "» напечатан");
  }

  if (compiler) await serverTests(classes);

  const sdk = sdkDir(args);
  if (sdk && fs.existsSync(path.join(sdk, "build-tools"))){
    await apkTests(sdk);
  } else {
    const must = process.env.FS_ANDROID_REQUIRE_SDK === "1";
    console.log("  " + (must ? "✗" : "— ПРОПУЩЕНО") + " сборка APK: не задан Android SDK (--sdk или ANDROID_SDK_ROOT)");
    if (must) process.exit(1);
    skipped++;
  }

  if (failed > 0){
    console.log("ПРОВАЛЕНО: " + failed + " (" + passed + " зелёных)");
    process.exit(1);
  }
  console.log("ВСЕ ТЕСТЫ ANDROID-ПОМОЩНИКА ЗЕЛЁНЫЕ (" + passed + " проверок" + (skipped ? ", пропущено " + skipped : "") + ")");
})().catch((e) => { console.error("✗ " + (e && e.stack || e)); process.exit(1); });
