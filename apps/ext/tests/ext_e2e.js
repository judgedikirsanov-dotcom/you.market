// ============================================================================
// ext_e2e.js — сквозная проверка расширения-моста (apps/ext) в настоящем
// Chromium. Расширение грузится распакованным через CDP (Extensions.loadUnpacked),
// сайт отдаётся поддельной сетью fake_net.js под его настоящим адресом —
// контент-скрипт расширения работает только на этом хосте.
//
// Проверяет:
//   1. Chromium принимает манифест: недействительный шаблон matches (звёздочка
//      внутри хоста — «https://www.google.*/search*») не грузит расширение
//      целиком, и тогда молча не работает весь канал расширения;
//   2. поиск со страницы: канал «расширение», вкладки источников открывает фон,
//      каждая отчитывается сама и закрывается, карточки собраны — без кликов,
//      закладки и пользовательского скрипта;
//   3. чужая вкладка выдачи (открытая вручную) не читается и не закрывается;
//   4. service worker переживает перезапуск: отчёт медленной выдачи, открытой
//      до перезапуска, доходит до страницы, вкладка закрывается.
//
// Пропускается без браузера или openssl; FS_EXT_REQUIRE_BROWSER=1 превращает
// пропуск в провал. Переменные: FS_BROWSER — путь к браузеру на Chromium,
// FS_BROWSER_ARGS — дополнительные флаги через «|» (в контейнере: --no-sandbox).
//   node apps/ext/tests/ext_e2e.js → «ВСЕ СКВОЗНЫЕ ПРОВЕРКИ РАСШИРЕНИЯ ЗЕЛЁНЫЕ»
// ============================================================================
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const H = require("../../helper/helper.js");
const FN = require("../../helper/tests/fake_net.js");
const A = require("../serp_allow.js");

const ROOT = path.join(__dirname, "..", "..", "..");
const EXT = path.join(ROOT, "apps", "ext");
const SITE = A.SITE_PREFIX;                 // https://judgedikirsanov-dotcom.github.io/you.market/
const Q = "горный велосипед 27,5";
const SLOW_MS = 5000;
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
// ждать условия (не дольше ms; шаг — тоже для асинхронных предикатов) → значение или null
async function until(fn, ms, step){
  const t0 = Date.now();
  while (Date.now() - t0 < ms){
    const v = await fn();
    if (v) return v;
    await sleep(step || 150);
  }
  return null;
}
const json = (v) => JSON.stringify(v).slice(0, 260);

// ---- CDP по каналу pipe (fd 3 — команды браузеру, fd 4 — ответы и события) -----
// pipe, а не порт: Extensions.loadUnpacked работает только с
// --remote-debugging-pipe и --enable-unsafe-extension-debugging
class Pipe {
  constructor(proc){
    this.proc = proc; this.nextId = 0; this.waiters = new Map(); this.handlers = [];
    this.buf = ""; this.stderr = "";
    proc.stdio[4].on("data", (d) => this._recv(d.toString("utf8")));
    proc.stdio[2].on("data", (d) => { this.stderr = (this.stderr + d.toString("utf8")).slice(-6000); });
  }
  _recv(text){
    this.buf += text;
    let i;
    while ((i = this.buf.indexOf("\0")) >= 0){
      const raw = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
      let m;
      try { m = JSON.parse(raw); } catch(e){ continue; }
      if (m.id !== undefined){
        const w = this.waiters.get(m.id);
        if (!w) continue;
        this.waiters.delete(m.id); clearTimeout(w.timer);
        if (m.error) w.reject(new Error(w.method + ": " + (m.error.message || JSON.stringify(m.error))));
        else w.resolve(m.result || {});
      } else this.handlers.forEach((h) => h(m));
    }
  }
  send(method, params, sessionId, ms){
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const limit = ms || 30000;
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(method + ": браузер не ответил за " + Math.round(limit / 1000) + " с"));
      }, limit);
      this.waiters.set(id, { resolve: (r) => { clearTimeout(timer); resolve(r); },
                             reject: (e) => { clearTimeout(timer); reject(e); }, method: method });
      this.proc.stdio[3].write(JSON.stringify({ id: id, method: method, params: params || {}, sessionId: sessionId }) + "\0");
    });
  }
  on(fn){ this.handlers.push(fn); }
}

// вкладка с включённым Runtime; eval возвращает значение выражения
async function openPage(cdp, url){
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: targetId, flatten: true });
  await cdp.send("Runtime.enable", {}, sessionId);
  await cdp.send("Page.navigate", { url: url }, sessionId);
  return {
    targetId: targetId, sessionId: sessionId,
    eval: async function(expression){
      const r = await cdp.send("Runtime.evaluate", { expression: expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (r.exceptionDetails) throw new Error("ошибка в странице: " + JSON.stringify(r.exceptionDetails).slice(0, 300));
      return r.result.value;
    }
  };
}
// открытые вкладки, кроме about:blank
async function pages(cdp){
  return (await cdp.send("Target.getTargets")).targetInfos.filter((t) => t.type === "page" && t.url !== "about:blank");
}

// при сбое поиска: состояние страницы, конец журнала, запросы поддельной сети,
// stderr браузера — чтобы было видно, на чём застряло
async function diagnose(page, net, cdp){
  try {
    const d = await page.eval("(function(){ var d = window.__fsDebug(); return { channel: d.channel, channelWhy: d.channelWhy, " +
      "extMode: d.extMode, searching: d.searching, finalized: d.finalized, serpCount: d.serpCount, queue: d.queue, autos: d.autos, " +
      "pages: d.pages.map(function(p){ return [p.id, p.via, p.n, p.block]; }) }; })()");
    console.log("  состояние: " + JSON.stringify(d));
    const log = await page.eval("Array.prototype.map.call(document.querySelectorAll('#log .logline'), function(l){ return l.textContent; }).slice(-25).join('\\n')");
    console.log("  журнал:\\n" + log);
  } catch(e){ console.log("  диагностика страницы не удалась: " + e.message); }
  console.log("  запросы сети: " + JSON.stringify(net.hits.map((x) => [x.host, x.path.slice(0, 90), x.q])));
  try { console.log("  вкладки: " + JSON.stringify((await pages(cdp)).map((t) => t.url.slice(0, 100)))); } catch(e){}
  const lines = cdp.stderr.split(/\r?\n/).filter((l) => /extension|manifest|service worker|uncaught|error/i.test(l)).slice(0, 12);
  if (lines.length) console.log("  stderr браузера:\\n" + lines.join("\n"));
}

// папка сайта — временная копия apps/web (файлы верхнего уровня) и version.json:
// страница ровно та, что публикует сценарий
function copySite(){
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-ext-site-"));
  fs.readdirSync(path.join(ROOT, "apps", "web")).forEach((f) => {
    const from = path.join(ROOT, "apps", "web", f);
    if (fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(dir, f));
  });
  fs.copyFileSync(path.join(ROOT, "version.json"), path.join(dir, "version.json"));
  return dir;
}

async function run(){
  const browser = H.findBrowser({});
  const why = !FN.opensslAvailable() ? "нет openssl — самоподписанный сертификат для теста не создать"
            : !browser ? "не найден браузер на Chromium (задай FS_BROWSER)" : "";
  if (why){
    const must = process.env.FS_EXT_REQUIRE_BROWSER === "1";
    console.log("  " + (must ? "✗" : "— ПРОПУЩЕНО") + " сквозная проверка: " + why);
    if (must) failed++; else skipped++;
    return;
  }
  const siteDir = copySite();
  // магазины Shopify — тоже в поддельную сеть: их запросы падают сразу, и итог
  // не ждёт настоящей сети (иначе он «висит» открытым несколько секунд)
  const shopHosts = require("../../web/core.js").SHOPS.map((s) => s.domain);
  const net = await FN.startFakeNet({ hosts: [FN.SITE_HOST].concat(shopHosts), siteDir: siteDir });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fs-ext-profile-"));
  const extra = String(process.env.FS_BROWSER_ARGS || "").split("|").map((s) => s.trim()).filter(Boolean);
  if (typeof process.getuid === "function" && process.getuid() === 0) extra.push("--no-sandbox");   // root (контейнер): песочница браузера не работает
  const proc = spawn(browser.path, ["--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
    "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-dev-shm-usage",
    "--disable-popup-blocking"].concat(net.browserArgs, extra, ["about:blank"]),
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  const cdp = new Pipe(proc);
  const sw = [];   // состояния service worker расширения: { status, at }
  cdp.on((m) => {
    if (m.method !== "ServiceWorker.workerVersionUpdated") return;
    (m.params.versions || []).forEach((v) => sw.push({ url: v.scriptURL, status: v.runningStatus, at: Date.now() }));
  });
  try {
    const ver = await cdp.send("Browser.getVersion");
    ok(/Chrome\//.test(ver.product), "браузер: " + ver.product);

    // 1. манифест
    console.log("манифест");
    let ext = null, loadErr = "";
    try { ext = await cdp.send("Extensions.loadUnpacked", { path: EXT }); }
    catch(e){ loadErr = e.message; }
    ok(!!ext && /^[a-p]{32}$/.test(ext.id), "Chromium принимает манифест расширения (loadUnpacked)", loadErr);
    if (!ext) throw new Error("расширение не загрузилось: " + loadErr);
    const swUrl = "chrome-extension://" + ext.id + "/bg.js";

    // 2. поиск со страницы
    console.log("поиск через расширение");
    const page = await openPage(cdp, SITE);
    const ready = await until(() => page.eval("!!(window.__fsDebug && window.__fsDebug().extMode)").catch(() => false), 15000);
    ok(ready === true, "content-скрипт сайта объявил расширение странице (extMode)");
    const t0 = Date.now();
    await page.eval("(function(){ document.getElementById('q').value = " + JSON.stringify(Q) +
                    "; document.getElementById('goAuto').click(); return true; })()");
    // итог «устойчив»: finalized держится 3 с без смены шага лестницы — иначе
    // можно поймать миг между итогом прохода и автоматическим шагом ослабления
    // (с расширением лестница идёт сама, без кнопки)
    var stableSince = 0, stableStep = -1;
    const done = await until(async () => {
      const d = await page.eval("(function(){ var d = window.__fsDebug(); return d.finalized ? d : null; })()").catch(() => null);
      if (!d){ stableSince = 0; stableStep = -1; return null; }
      if (stableSince && d.ladderStep === stableStep) return Date.now() - stableSince >= 3000 ? d : null;
      stableSince = Date.now(); stableStep = d.ladderStep;
      return null;
    }, 60000, 250);
    ok(!!done, "поиск завершён без кликов — итог собран (" + ((Date.now() - t0) / 1000).toFixed(1) + " с)");
    if (!done) await diagnose(page, net, cdp);
    const before = done ? done.pages.length : -1;
    if (done){
      eq(done.channel, "extension", "канал сбора — расширение");
      ok(/расширение/.test(done.channelWhy), "причина канала: «" + done.channelWhy + "»");
      ok(done.userjs === "", "пользовательский скрипт не установлен — расширение само");
      ok(done.serpCount >= 2, "отчитались минимум два поисковика: " + done.serpCount);
      const cards = await page.eval("document.querySelectorAll('#out .card.ec').length");
      ok(cards > 0, "карточки на странице: " + cards);
      const hosts = (done.plan ? Object.keys(done.plan.urls) : []).map((id) => new URL(done.plan.urls[id]).hostname);
      // магазины Shopify страница читает напрямую (CORS) — это не вкладки поиска;
      // favicon вкладок браузер просит сам — это не адреса выдач
      const serpHits = net.hits.filter((x) => x.at >= t0 && x.host !== FN.SITE_HOST && shopHosts.indexOf(x.host) < 0 && !/\/favicon\.ico$/.test(x.path));
      const hitHosts = Array.from(new Set(serpHits.map((x) => x.host)));
      eq(hitHosts.slice().sort(), hosts.slice().sort(), "открыты вкладки ровно источников плана");
      ok(serpHits.length > 0 && serpHits.every((x) => /[?&]fsx=1(&|$)/.test(x.path)), "адреса вкладок — с маркером сайта fsx=1", json(serpHits.filter((x) => !/[?&]fsx=1(&|$)/.test(x.path)).map((x) => x.host + x.path)));
      ok(done.pages.every((p) => p.via === "relay" && p.block === null), "отчёты пришли путём скрипта-моста (items, без html)", json(done.pages.map((p) => [p.id, p.via, p.n])));
      const left = await pages(cdp);
      eq(left.map((t) => t.url), [await page.eval("location.href")], "все вкладки источников расширение закрыло — осталась страница сайта", json(left.map((t) => t.url)));
    }
    const siteHits = net.hits.filter((x) => x.host === FN.SITE_HOST).map((x) => x.path);
    ok(siteHits.indexOf("/you.market/") >= 0 && siteHits.indexOf("/you.market/app.js") >= 0, "сайт отдан под своим адресом", json(siteHits));

    // 3. чужая вкладка выдачи
    console.log("чужая вкладка");
    const foreign = await openPage(cdp, "https://yandex.ru/search/?text=" + encodeURIComponent("чужой запрос"));
    await sleep(4500);
    const urls = (await pages(cdp)).map((t) => t.url);
    ok(urls.some((u) => u.indexOf("text=%D1%87%D1%83%D0%B6%D0%BE%D0%B9") > 0), "вкладка ручного поиска осталась открытой", json(urls));
    const after = await page.eval("window.__fsDebug().pages.length");
    eq(after, before, "её выдача на страницу не попала");
    await cdp.send("Target.closeTarget", { targetId: foreign.targetId });

    // 4. перезапуск service worker, пока вкладка выдачи ещё грузится
    console.log("перезапуск service worker");
    await cdp.send("ServiceWorker.enable", {}, page.sessionId);
    await until(() => sw.some((v) => v.url === swUrl), 5000);
    const slow = "https://www.google.com/search?q=" + encodeURIComponent(Q) + "&fsslow=" + SLOW_MS + "&fsx=1";
    const acks = () => page.eval("Array.prototype.filter.call(document.querySelectorAll('#log .logline'), function(l){ return /открыта и помечена/.test(l.textContent); }).length");
    const acksBefore = await acks();
    await page.eval("window.postMessage({ fsExtOpen: { url: " + JSON.stringify(slow) + ", id: 'google' } }, location.origin); true");
    const appeared = await until(async () => (await pages(cdp)).some((t) => t.url.indexOf("fsslow=" + SLOW_MS) > 0), 10000);
    ok(appeared, "расширение открыло вкладку медленной выдачи");
    // ждём подтверждения открытия (фоновый скрипт успел записать вкладку в
    // storage.session) и только потом «убиваем» его — как браузер, который
    // останавливает service worker лишь после 30 с простоя
    ok((await until(() => acks().then((n) => n > acksBefore ? n : null), 10000)) !== null, "страница получила подтверждение открытия");
    const tStop = Date.now();
    let stopErr = "";
    try { await cdp.send("ServiceWorker.stopAllWorkers", {}, page.sessionId, 10000); } catch(e){ stopErr = e.message; }
    const stopped = await until(() => sw.some((v) => v.url === swUrl && v.status === "stopped" && v.at >= tStop), 8000);
    ok(!!stopped, "service worker остановлен, пока выдача грузится", stopErr);
    const gone = await until(async () => !(await pages(cdp)).some((t) => t.url.indexOf("fsslow=" + SLOW_MS) > 0), 25000);
    ok(!!gone, "вкладка, открытая до перезапуска, отчиталась и закрылась — список «своих» восстановлен из storage.session");
    if (!gone){
      const left = (await pages(cdp)).filter((t) => t.url.indexOf("fsslow=" + SLOW_MS) > 0)[0];
      if (left){
        const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: left.targetId, flatten: true });
        const r = await cdp.send("Runtime.evaluate", { expression: "document.documentElement.dataset.fsExtSerp || '(нет флага — фон не узнал вкладку)'", returnByValue: true }, sessionId);
        console.log("  медленная вкладка ещё открыта, флаг: " + (r.result || {}).value);
      }
      const worker = (await cdp.send("Target.getTargets")).targetInfos.find((t) => t.type === "service_worker" && t.url === swUrl);
      if (worker){
        const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: worker.targetId, flatten: true });
        const r = await cdp.send("Runtime.evaluate", { expression: "chrome.storage.session.get(null).then(function(v){ return JSON.stringify(v); })", returnByValue: true, awaitPromise: true }, sessionId);
        console.log("  storage.session после перезапуска: " + ((r.result || {}).value || JSON.stringify(r.exceptionDetails || {}).slice(0, 200)));
      } else console.log("  цель service worker не найдена");
      console.log("  конец журнала:\n" + (await page.eval("Array.prototype.map.call(document.querySelectorAll('#log .logline'), function(l){ return l.textContent; }).slice(-8).join('\\n')")));
    }
    ok(sw.some((v) => v.url === swUrl && v.status === "running" && v.at >= tStop), "service worker перезапустился по сообщению вкладки", json(sw.filter((v) => v.url === swUrl).map((v) => v.status)));
    if (failed) console.log("stderr браузера:\n" + cdp.stderr.split(/\r?\n/).filter((l) => /extension|manifest|service worker|uncaught/i.test(l)).slice(0, 12).join("\n"));
  } finally {
    try { await cdp.send("Browser.close", {}, undefined, 5000); } catch(e){}
    await sleep(300);
    try { proc.kill("SIGKILL"); } catch(e){}
    await net.close();
    [siteDir, profile].forEach((d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch(e){} });
  }
}

(async () => {
  try { await run(); }
  catch(e){ failed++; console.log("  ✗ СБОЙ ПРОВЕРКИ — " + (e && e.message)); }
  if (failed){ console.log("ПРОВАЛЕНО: " + failed); process.exit(1); }
  console.log("ВСЕ СКВОЗНЫЕ ПРОВЕРКИ РАСШИРЕНИЯ ЗЕЛЁНЫЕ (" + passed + " проверок" + (skipped ? ", пропущено " + skipped : "") + ")");
})();
