// ============================================================================
// app_tests.js — сквозная проверка режима приложения (страница, которую раздал
// сам помощник с 127.0.0.1). Поднимает локальный сервер: страница из apps/web +
// поддельный API помощника (/ping с app:true, /search, /job, /cancel, /shutdown),
// запускает настоящий Chromium и проверяет страницу в нём.
//
// Проверяет:
//   1. страница сама распознаёт режим приложения: плашка «приложение» с кнопкой
//      «закрыть», селектор каналов не нужен, инструкции по настройке спрятаны;
//   2. «искать» идёт каналом помощника на тот же адрес (без вопросов о
//      локальной сети): план уходит в POST /search, отчёт из GET /job
//      собирается в карточки с via=helper;
//   3. кнопка «закрыть» отправляет POST /shutdown на тот же адрес;
//   4. сердце страницы (/ping?ui=1) дышит всё время, пока окно открыто.
//
// Пропускается без браузера; FS_APP_REQUIRE_BROWSER=1 превращает пропуск в
// провал. FS_BROWSER — путь к браузеру, FS_BROWSER_ARGS — флаги через «|».
//   node apps/web/tests/app_tests.js → «ВСЕ СКВОЗНЫЕ ПРОВЕРКИ ПРИЛОЖЕНИЯ ЗЕЛЁНЫЕ»
// ============================================================================
"use strict";
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const H = require("../../helper/helper.js");

const ROOT = path.join(__dirname, "..", "..", "..");
const WEB = path.join(__dirname, "..");
const Q = "sava a7l carbon";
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
async function until(fn, ms, step){
  const t0 = Date.now();
  while (Date.now() - t0 < ms){
    const v = await fn();
    if (v) return v;
    await sleep(step || 150);
  }
  return null;
}

// ---- поддельный помощник: страница + API на одном адресе --------------------------
const UI = ["index.html", "app.js", "bridge-lib.js", "filter-core.js", "core.js",
            "planner.js", "shuttle.js", "channels.js", "version.json"];
const seen = { search: null, shutdown: 0, uiPings: 0, pings: 0 };
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;

// отчёт «источника» — тот же формат, что присылает скрипт-мост (bridge-lib.js)
function yandexPayload(){
  const items = [1, 2, 3].map(function(i){
    return { title: Q + " — вариант " + i + ", велосипед горный Stels 27,5",
             url: "https://shop-" + i + ".example/products/sava-a7l-" + i,
             snippet: "велосипед горный " + i * 10000 + " ₽" };
  });
  return { fsBridge: 1, v: 2, src: "yandex", q: Q, ts: Date.now(), host: "yandex.ru",
           items: items, ai: null };
}

function startServer(){
  return new Promise(function(resolve){
    const server = http.createServer(function(req, res){
      const u = new URL(req.url, "http://127.0.0.1");
      const name = u.pathname.slice(1) || "index.html";
      if (process.env.FS_APP_DEBUG) console.log("  ← " + req.method + " " + req.url);
      const json = function(code, obj){
        const text = JSON.stringify(obj);
        res.writeHead(code, { "Content-Type": "application/json; charset=utf-8",
                              "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
        res.end(text);
      };
      const sendFile = function(){
        if (!UI.includes(name)) return json(404, { error: "нет такого адреса" });
        const file = name === "version.json" ? path.join(ROOT, "version.json") : path.join(WEB, name);
        const text = fs.readFileSync(file, "utf8");
        const type = /\.html$/.test(name) ? "text/html; charset=utf-8" :
                     /\.js$/.test(name) ? "text/javascript; charset=utf-8" : "application/json; charset=utf-8";
        res.writeHead(200, { "Content-Type": type, "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
        res.end(text);
      };
      if (req.method === "GET"){
        if (u.pathname === "/ping"){
          seen.pings++;
          if (u.searchParams.get("ui") === "1") seen.uiPings++;
          return json(200, { fsHelper: true, app: true, v: VERSION, port: server.address().port,
                              browser: { ok: true, name: "поддельный", version: "1.0" },
                              running: false, update: null });
        }
        if (/^\/job\/[A-Za-z0-9_-]{1,64}$/.test(u.pathname)){
          const sid = u.pathname.slice("/job/".length);
          return json(200, { sid: sid, running: false, total: 1, done: 1, failed: 0, finished: true,
                            current: "", results: [{ seq: 1, id: "yandex", state: "ok", payload: yandexPayload(),
                                                     url: "https://yandex.ru/search/?text=x", items: 3, ms: 120,
                                                     loaded: true, webdriver: false }] });
        }
        return sendFile();
      }
      if (req.method === "POST"){
        let body = "";
        req.on("data", function(d){ body += d; });
        req.on("end", function(){
          let j = null;
          try { j = JSON.parse(body); } catch (e){}
          if (u.pathname === "/search"){
            seen.search = j;
            return json(202, { sid: "app1", accepted: true, total: 1 });
          }
          if (u.pathname === "/cancel") return json(200, { cancelled: true });
          if (u.pathname === "/shutdown"){
            seen.shutdown++;
            return json(200, { stopping: true });
          }
          return json(404, { error: "нет такого адреса" });
        });
        return;
      }
      json(405, { error: "метод не поддерживается" });
    });
    server.listen(0, "127.0.0.1", function(){ resolve(server); });
  });
}

// ---- страница в Chromium ------------------------------------------------------------
async function run(){
  const server = await startServer();
  const port = server.address().port;
  const url = "http://127.0.0.1:" + port + "/";
  const browser = H.findBrowser({});
  if (!browser){
    if (process.env.FS_APP_REQUIRE_BROWSER === "1"){
      failed++;
      console.log("  ✗ нужен браузер на Chromium (FS_APP_REQUIRE_BROWSER=1)");
    } else { skipped++; console.log("  · пропущено: нет браузера на Chromium"); }
    server.close();
    return;
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-app-e2e-"));
  let b = null;
  try {
    b = await H.launchBrowser({ path: browser.path, name: browser.name, args: process.env.FS_BROWSER_ARGS
      ? String(process.env.FS_BROWSER_ARGS).split("|") : [],
      profile: path.join(dataDir, "profile"), headless: true, log: function(){} });
    const targetId = (await b.cdp.send("Target.createTarget", { url: url }, null, 15000)).targetId;
    const sessionId = (await b.cdp.send("Target.attachToTarget", { targetId: targetId, flatten: true }, null, 15000)).sessionId;
    await b.cdp.send("Page.enable", {}, sessionId);
    const evalJs = async function(expr){
      const r = await b.cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId, 15000);
      return r.result && r.result.value;
    };

    console.log("страница распознаёт режим приложения");
    const app = await until(async () => {
      const v = await evalJs("(function(){var b=document.getElementById('appbar');" +
        "return b && !b.hidden ? b.textContent : null;})()");
      return v ? String(v) : null;
    }, 10000);
    ok(!!app && app.indexOf("приложение") >= 0 && app.indexOf(VERSION) >= 0,
       "плашка «приложение» с версией " + VERSION + " показана", String(app).slice(0, 120));
    const ui = await evalJs("(function(){var li=document.getElementById('helperItem');return li?li.textContent:'';})()");
    ok(String(ui).indexOf("встроен") >= 0, "инструкции «скачать помощника» спрятаны — он встроен", String(ui).slice(0, 100));
    eq(await evalJs("(function(){var s=document.getElementById('channel');return s?!!s.disabled:null;})()"), true,
       "селектор каналов не нужен — канал всегда один");

    console.log("«искать» — каналом помощника, карточки собираются");
    await evalJs("document.getElementById('q').value=" + JSON.stringify(Q) + ";document.getElementById('goAuto').click();");
    const search = await until(() => seen.search ? seen.search : null, 10000);
    ok(!!search, "план ушёл в POST /search на тот же адрес");
    ok(!!search && search.q === Q, "в плане — запрос", JSON.stringify(search && search.q));
    ok(!!search && Array.isArray(search.sources) && search.sources.length >= 3 &&
       search.sources.every(function(s){ return /^https?:\/\//.test(s.url); }),
       "в плане — источники с адресами", JSON.stringify(search && search.sources && search.sources.map(function(s){ return s.id; })));
    // отчёты всех payload-каналов вливаются одинаково (via «relay» — вкладка/буфер);
    // про канал говорит state.channel: в приложении он всегда «helper»
    const dbg = await until(async () => {
      const v = await evalJs("(function(){try{return window.__fsDebug?window.__fsDebug():null}catch(e){return {err:String(e&&e.message||e)}}})()");
      return (v && v.pages && v.pages.length && v.channel === "helper" && v.appMode === true) ? v : null;
    }, 20000);
    if (!dbg){
      const raw = await evalJs("(function(){try{var d=window.__fsDebug();return JSON.stringify({pages:(d.pages||[]).map(function(p){return{via:p.via,n:p.n,block:p.block}}),query:d.query,serp:d.serpCount,channel:d.channel,appMode:d.appMode,last:d.lastFilter})}catch(e){return 'ОШИБКА '+e.message}})()");
      ok(false, "отчёт из GET /job принят и влит (канал — помощник, режим приложения)", String(raw).slice(0, 300));
    } else {
      ok(true, "отчёт из GET /job принят и влит (канал — помощник, режим приложения)");
      eq(dbg.pages[0].n, 3, "в отчёте помощника — 3 товара");
    }
    eq(dbg && dbg.channel, "helper", "канал сбора — помощник (режим приложения)");
    eq(dbg && dbg.appMode, true, "страница знает, что она — приложение");
    const cards = await until(async () => {
      const n = await evalJs("document.querySelectorAll('#out .card.ec').length");
      return n > 0 ? n : null;
    }, 15000);
    ok(!!cards, "карточки товаров собраны (" + cards + " шт.)");

    console.log("кнопка «закрыть» и сердце окна");
    // сердце бьётся раз в 2,5 с — дожидаемся первого удара, а не надеемся на гонку
    const beats = await until(() => seen.uiPings > 0 ? seen.uiPings : null, 10000);
    ok(!!beats, "сердце страницы дышит в /ping?ui=1 (" + (beats || 0) + " раз)");
    await evalJs("(function(){var b=document.getElementById('appExit');if(b)b.click();return 1;})()");
    const stopped = await until(() => seen.shutdown > 0 ? seen.shutdown : null, 10000);
    ok(!!stopped, "«закрыть» отправила POST /shutdown на тот же адрес");
  } finally {
    if (b) await b.close();
    server.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e){}
  }
}

(async function(){
  console.log("режим приложения: страница, которую раздал сам помощник");
  await run();
  console.log("");
  if (failed){ console.log("ПРОВАЛЕНО: " + failed); process.exit(1); }
  console.log("ВСЕ СКВОЗНЫЕ ПРОВЕРКИ ПРИЛОЖЕНИЯ ЗЕЛЁНЫЕ (" + passed + " проверок" + (skipped ? ", пропущено " + skipped : "") + ")");
})().catch(function(e){
  console.error("сквозная проверка приложения упала с ошибкой: " + (e && e.stack || e));
  process.exit(1);
});
