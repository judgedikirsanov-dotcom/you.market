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
            "registry.js", "planner.js", "shuttle.js", "channels.js", "version.json"];
const seen = { search: null, searches: [], shutdown: 0, uiPings: 0, pings: 0, browser: null, logGets: 0, logPosts: [], window: null };
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;
// настоящая картинка 120x120 (валидный JPEG, серый) — карточка должна показать
// <img class='ec-th'>, а не плейсхолдер с буквой
const IMG_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAB4AHgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDQooorcgKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//2Q==", "base64");
let IMG_URL = "";   // адрес картинок — узнаём, когда сервер поднимется

// отчёт «источника» — тот же формат, что присылает скрипт-мост (bridge-lib.js):
// у товаров есть картинка (страница отдаёт её по /img/N.jpg) и цена
function yandexPayload(){
  const items = [1, 2, 3].map(function(i){
    return { title: Q + " — вариант " + i + ", велосипед горный Stels 27,5",
             url: "https://shop-" + i + ".example/products/sava-a7l-" + i,
             snippet: "велосипед горный " + i * 10000 + " ₽",
             img: IMG_URL + i + ".jpg",
             price: 50000 + i * 1000, currency: "RUB", priceVia: "market" };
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
                              browser: { ok: true, name: "поддельный Edge", version: "1.0" },
                              browsers: [{ name: "поддельный Edge", path: "/x/msedge" },
                                         { name: "поддельный Chrome", path: "/x/chrome" }],
                              // история поисков и статистика источников (3.11): чипы
                              // истории на странице, капченные — в конец очереди
                              history: [{ ts: Date.now(), text: "старый запрос для чипов" }],
                              engines: { yandex: { ok: 3, err: 0, block: 0 }, bing: { ok: 1, err: 2, block: 3 } },
                              running: false, update: null,
                              // курсы для пересчёта в рубли (3.19, M5)
                              rates: { base: "RUB", at: Date.now(), fresh: true, rates: { USD: 81.5, EUR: 95.2 } } });
        }
        if (u.pathname.indexOf("/img/") === 0){
          res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": IMG_JPEG.length, "Cache-Control": "no-store" });
          return res.end(IMG_JPEG);
        }
        if (u.pathname === "/log"){
          // журнал для отладки: две строки — панель в приложении их покажет
          seen.logGets++;
          return json(200, { v: VERSION, lines: ["[10:00:01] помощник запущен — версия " + VERSION,
                                                "[10:00:02] браузер для поиска: поддельный Edge"],
                            file: "/tmp/you-market-helper/helper.log" });
        }
        if (/^\/job\/[A-Za-z0-9_-]{1,64}$/.test(u.pathname)){
          const sid = u.pathname.slice("/job/".length);
          return json(200, { sid: sid, running: false, total: 1, done: 1, failed: 0, products: 1,
                            finished: true, current: "",
                            results: [
                              // антибот: событие «пройдите проверку» до отчёта (3.11)
                              { seq: 1, id: "yandex", state: "verify", error: "капча (антибот)", ms: 2100 },
                              { seq: 2, id: "yandex", state: "ok", payload: yandexPayload(),
                                url: "https://yandex.ru/search/?text=x", items: 3, ms: 120,
                                loaded: true, webdriver: false, note: "после вашей проверки" },
                              // кликовый проход: цена со СТРАНИЦЫ ТОВАРА по ссылке
                              // выдачи (не «≈ из сниппета»)
                              { seq: 3, id: "yandex", state: "product",
                                url: "https://shop-1.example/products/sava-a7l-1",
                                title: Q + " — вариант 1, велосипед горный Stels 27,5 (страница товара)",
                                price: 51990, currency: "RUB", available: true,
                                img: IMG_URL + "1.jpg", via: "jsonld", ms: 900 },
                              // долларовая цена (3.19, M5): рядом с ней страница
                              // показывает «≈ N ₽» по курсу из /ping; наличие —
                              // проверено на странице (замечание живого теста 3.18)
                              { seq: 4, id: "yandex", state: "product",
                                url: "https://shop-2.example/products/sava-a7l-2",
                                title: Q + " — вариант 2, велосипед горный Stels 27,5 (страница товара)",
                                price: 700, currency: "USD", available: true,
                                img: IMG_URL + "2.jpg", via: "jsonld", ms: 800 },
                              // снятый с продажи (3.18): в строке — «нет в наличии»
                              // вместо цены, у карточки — сводка наличия
                              { seq: 5, id: "yandex", state: "product",
                                url: "https://shop-3.example/products/sava-a7l-3",
                                title: Q + " — вариант 3, велосипед горный Stels 27,5 (страница товара)",
                                price: 52990, currency: "RUB", available: false,
                                img: IMG_URL + "3.jpg", via: "jsonld", ms: 700 }
                            ] });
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
            // все POST /search по порядку: авто-шаг лестницы (3.18) шлёт свой
            // план после первого — тест смотрит именно первый
            seen.search = j;
            seen.searches.push(j);
            return json(202, { sid: "app1", accepted: true, total: 1 });
          }
          if (u.pathname === "/cancel") return json(200, { cancelled: true });
          if (u.pathname === "/log"){
            // ошибка страницы — в общий журнал помощника
            seen.logPosts.push(String((j && j.msg) || ""));
            return json(200, { ok: true });
          }
          if (u.pathname === "/browser"){
            seen.browser = j;
            return json(200, { browser: { ok: true, name: "поддельный Chrome", version: "2.0" } });
          }
          if (u.pathname === "/window"){
            // окно во весь экран (3.19): кнопка «вкладки: скрыть» на странице
            seen.window = j || {};
            return json(200, { windowState: "fullscreen" });
          }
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
    server.listen(0, "127.0.0.1", function(){
      IMG_URL = "http://127.0.0.1:" + server.address().port + "/img/";
      resolve(server);
    });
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

    console.log("выбор браузера для поиска");
    const sel = await evalJs("(function(){var s=document.getElementById('appBrowser');" +
      "return s?JSON.stringify({n:s.options.length,first:s.options[0].textContent}):null;})()");
    ok(!!sel, "в плашке — селектор браузера из /ping.browsers", String(sel).slice(0, 120));
    const selJ = sel ? JSON.parse(sel) : null;
    eq(selJ && selJ.n, 2, "в селекторе — оба установленных браузера");
    await evalJs("(function(){var s=document.getElementById('appBrowser');" +
      "s.value='/x/chrome';s.dispatchEvent(new Event('change'));return 1;})()");
    const chosen = await until(() => seen.browser ? seen.browser : null, 10000);
    ok(!!chosen && chosen.path === "/x/chrome", "смена браузера ушла в POST /browser (тот же адрес)",
       JSON.stringify(chosen));

    console.log("«искать» — каналом помощника, карточки собираются");
    // подсказки: показать плашку с подсказками (как после ввода) и убедиться,
    // что «искать» её убирает
    await evalJs("document.getElementById('q').value='sava';" +
      "var b=document.getElementById('sugg');b.innerHTML=\"<div class='sugg-item'>sava a7l carbon</div>\";b.hidden=false;");
    eq(await evalJs("document.getElementById('sugg').hidden"), false, "подсказки показаны (ввод)");
    await evalJs("document.getElementById('q').value=" + JSON.stringify(Q) + ";document.getElementById('goAuto').click();");
    eq(await evalJs("document.getElementById('sugg').hidden"), true, "подсказки ушли с началом поиска");
    const dash = await until(async () => {
      const v = await evalJs("(function(){var d=document.getElementById('helperRun');return d&&d.classList.contains('open');})()");
      return v ? v : null;
    }, 10000);
    ok(!!dash, "лента «идёт поиск» показана под строкой поиска (канал помощника)");
    // лента живёт в потоке и не накрывает страницу: кнопка поиска по-прежнему
    // кликабельна — никакой полноэкранной преграды между пользователем и формой
    const clickOk = await evalJs("(function(){var g=document.getElementById('goAuto');var r=g.getBoundingClientRect();" +
      "var el=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return el===g?1:(el&&el.id?el.id:String(el));})()");
    eq(clickOk, 1, "во время поиска кнопка «искать» не перекрыта — клики работают");
    const search = await until(() => seen.searches.length ? seen.searches[0] : null, 10000);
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
    // кликовый проход (3.11): цена со страницы товара влитa в карточку — она
    // показывает точную цену с меткой «со страницы», а не «≈ из сниппета»
    const pagePrice = await until(async () => {
      const v = await evalJs("(function(){var s=document.querySelector(\"#out .ec-src[href*='shop-1.example']\");" +
        "return s&&/51 990/.test(s.textContent)&&/со страницы/.test(s.textContent);})()");
      return v ? v : null;
    }, 10000);
    ok(!!pagePrice, "цена со страницы товара (51 990 ₽, метка «со страницы») — у источника в карточке");
    // антибот: страница просит пройти проверку (событие verify из /job)
    const verifyAsked = await evalJs("(function(){return document.body.textContent.indexOf('пройдите проверку')>=0;})()");
    ok(verifyAsked === true, "сообщение «пройдите проверку» показано (событие антибота)");
    // история поисков (3.11): чипы под строкой поиска, клик — тот же запрос
    const hist = await until(async () => {
      const v = await evalJs("(function(){var h=document.getElementById('hist');" +
        "return h&&!h.hidden&&/старый запрос для чипов/.test(h.textContent);})()");
      return v ? v : null;
    }, 12000);
    ok(!!hist, "чип истории поисков показан под строкой поиска (клик — тот же запрос)");
    // по завершении поиска лента уходит, остаётся результат по карточкам
    const dashGone = await until(async () => {
      const v = await evalJs("(function(){var d=document.getElementById('helperRun');return d?!d.classList.contains('open'):null;})()");
      return v === true ? true : null;
    }, 10000);
    ok(!!dashGone, "лента ушла по завершении — остались карточки");
    // картинка товара: у товаров в отчёте есть img — карточка рисует <img class='ec-th'>,
    // а не плейсхолдер с буквой (запасной вариант — когда картинки нет)
    const thumb = await until(async () => {
      const v = await evalJs("(function(){var i=document.querySelector('#out .card.ec img.ec-th');" +
        "return i&&i.naturalWidth>0?i.getAttribute('src'):null;})()");
      return v ? String(v) : null;
    }, 15000);
    ok(!!thumb && /\/img\/\d\.jpg$/.test(String(thumb)), "в карточке — картинка товара <img class='ec-th'>", String(thumb));
    // карточка тянется на ширину окна приложения (auto-fit: единственная — на всю ширину)
    const geom = await evalJs("(function(){var c=document.querySelector('#out .card.ec');" +
      "if(!c) return null;var r=c.getBoundingClientRect();var m=document.querySelector('main');" +
      "var mr=m.getBoundingClientRect();return JSON.stringify({w:Math.round(r.width),mw:Math.round(mr.width)});})()");
    if (geom){
      const g = JSON.parse(geom);
      ok(g.w >= Math.min(700, g.mw - 40), "карточка адаптивной ширины (" + g.w + " из " + g.mw + " колонки)",
         "w=" + g.w + " mw=" + g.mw);
    }

    console.log("наличие, валюты и фильтры (3.19)");
    // наличие — заметное поле (живой тест 3.18: «не увидел поля наличие»):
    // проверенная на странице — метка «в наличии ✓», снятая — «нет в наличии»
    const usdRow = await until(async () => {
      const v = await evalJs("(function(){var s=document.querySelector(\"#out .ec-src[href*='shop-2.example']\");" +
        "return s?{txt:s.textContent,has:s.textContent.indexOf('в наличии')>=0}:null;})()");
      return (v && v.has && /700/.test(v.txt)) ? v : null;
    }, 10000);
    ok(!!usdRow, "строка магазина: цена $700 с меткой наличия «в наличии ✓»", String(usdRow && usdRow.txt).slice(0, 160));
    const rub = await evalJs("(function(){var s=document.querySelector(\"#out .ec-src[href*='shop-2.example']\");" +
      "return s?JSON.stringify({rub:/≈\\s*57\\s*050/.test(s.textContent)}):null;})()");
    ok(JSON.parse(rub || "null") && JSON.parse(rub).rub === true,
       "пересчёт в рубли: рядом с $700 — «≈ 57 050 ₽» по курсу из /ping (M5)", String(rub));
    const outRow = await evalJs("(function(){var s=document.querySelector(\"#out .ec-src[href*='shop-3.example']\");" +
      "return s?{out:s.textContent.indexOf('нет в наличии')>=0}:null;})()");
    ok(!!outRow && outRow.out, "снятое с продажи: в строке — «нет в наличии» (3.18)");
    const cardAvail = await evalJs("(function(){var m=document.querySelector('#out .card.ec .ec-meta');" +
      "return m?m.textContent:'';})()");
    ok(/наличие проверено/.test(String(cardAvail)), "карточка: сводка наличия в мета-строке («наличие проверено ✓»)",
       String(cardAvail).slice(0, 120));
    // фильтры и сортировка (M4): полоса над карточками, цена режет без обхода
    const hasBar = await evalJs("!!document.querySelector('.filterbar')");
    ok(hasBar === true, "полоса фильтров показана над карточками");
    await evalJs("(function(){var i=document.getElementById('vfMax');if(!i)return 0;" +
      "i.value='52500';i.dispatchEvent(new Event('input'));return 1;})()");
    const filtered = await until(async () => {
      const gone = await evalJs("!document.querySelector(\"#out .ec-src[href*='shop-2.example']\")");
      return gone ? true : null;
    }, 8000);
    ok(!!filtered, "фильтр цены «до 52 500 ₽»: долларовая строка (≈57 050 ₽) ушла без обхода");
    const kept = await evalJs("!!document.querySelector(\"#out .ec-src[href*='shop-1.example']\")");
    ok(kept === true, "фильтр цены: строка в бюджете осталась");
    const shown = await evalJs("(function(){var c=document.getElementById('vfCount');return c?c.textContent:'';})()");
    ok(/показано/.test(String(shown)), "полоса показывает счётчик среза: " + String(shown).trim());
    await evalJs("(function(){var i=document.getElementById('vfMax');if(!i)return 0;" +
      "i.value='';i.dispatchEvent(new Event('input'));return 1;})()");
    const restored = await until(async () => {
      const back = await evalJs("!!document.querySelector(\"#out .ec-src[href*='shop-2.example']\")");
      return back ? true : null;
    }, 8000);
    ok(!!restored, "сброс цены возвращает строки без нового обхода");
    // «спрятать вкладки обхода» (замечание живого теста 3.18): кнопка в плашке,
    // во весь экран у Chrome нет полосы вкладок — обход невидим
    const tabsLabel1 = await evalJs("(function(){var b=document.getElementById('appTabs');return b?b.textContent:'';})()");
    ok(/вкладки: скрыть/.test(String(tabsLabel1)), "в плашке — кнопка «вкладки: скрыть»", String(tabsLabel1));
    await evalJs("(function(){var b=document.getElementById('appTabs');if(b)b.click();return 1;})()");
    const winCalled = await until(() => seen.window !== null ? seen.window : null, 8000);
    ok(!!winCalled, "кнопка отправила POST /window (окно — во весь экран)");
    const tabsLabel2 = await until(async () => {
      const v = await evalJs("(function(){var b=document.getElementById('appTabs');return b?b.textContent:'';})()");
      return /вкладки: показать/.test(String(v)) ? v : null;
    }, 8000);
    ok(!!tabsLabel2, "после переключения кнопка честно сменилась на «вкладки: показать»", String(tabsLabel2));

    console.log("журнал для отладки: панель в потоке, кнопки, ошибки страницы");
    // кнопка «журнал» в плашке открывает панель В ПОТОКЕ (не поверх страницы):
    // «текущие работы» — сразу, полный журнал из GET /log — кнопкой; и пока
    // панель открыта — кнопка «искать» по-прежнему кликабельна (никаких преград)
    const hasBtn = await evalJs("!!document.getElementById('appLog')");
    ok(!!hasBtn, "в плашке — кнопка «журнал»");
    await evalJs("document.getElementById('appLog').click();");
    const nowBox = await until(async () => {
      const v = await evalJs("(function(){var p=document.getElementById('logPanel');" +
        "var n=document.getElementById('nowWorks');" +
        "return p && !p.hidden && p.open && n ? (n.textContent||'') : null;})()");
      return (v && v.length > 3) ? v : null;
    }, 10000);
    ok(!!nowBox, "панель «текущие работы» открылась и показывает текущий статус",
       String(nowBox).slice(0, 100));
    // полный журнал — за кликом: история не копится в основном виде (3.17)
    const logBtn = await evalJs("(function(){var l=document.getElementById('logFull');if(!l)return null;l.click();return 1;})()");
    ok(!!logBtn, "кнопка «показать весь журнал» есть");
    const panel = await until(async () => {
      const v = await evalJs("(function(){var p=document.getElementById('logLines');" +
        "return p && !p.hidden ? (p.textContent||'') : null;})()");
      return (v && v.indexOf("помощник") >= 0) ? v : null;
    }, 10000);
    ok(!!panel, "полный журнал загружается из GET /log по кнопке",
       String(panel).slice(0, 100));
    const panelBtns = await evalJs("(function(){return JSON.stringify({" +
      "full:!!document.getElementById('logFull'),copy:!!document.getElementById('logCopy'),save:!!document.getElementById('logSave')," +
      "reload:!!document.getElementById('logReload')});})()");
    eq(JSON.parse(panelBtns || "{}"), { full: true, copy: true, save: true, reload: true },
       "в панели — кнопки «весь журнал», «копировать», «скачать», «обновить»");
    const clickWhilePanel = await evalJs("(function(){var g=document.getElementById('goAuto');var r=g.getBoundingClientRect();" +
      "var el=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return el===g?1:(el&&el.id?el.id:String(el));})()");
    eq(clickWhilePanel, 1, "при открытой панели кнопка «искать» не перекрыта");
    const inFlow = await evalJs("(function(){var p=document.getElementById('logPanel');" +
      "var f=document.querySelector('.hero');if(!p||!f)return null;" +
      "return JSON.stringify({fixed:getComputedStyle(p).position==='fixed',afterHero:p.getBoundingClientRect().top>=f.getBoundingClientRect().bottom-2});})()");
    const ifJ = JSON.parse(inFlow || "null");
    ok(!!ifJ && ifJ.fixed === false && ifJ.afterHero === true,
       "панель журнала — в потоке страницы, под строкой поиска, без position:fixed", inFlow);
    // ошибка на странице уходит в общий журнал помощника (POST /log)
    await evalJs("(function(){try{window.dispatchEvent(new ErrorEvent('error',{error:new Error('тест ошибки страницы')}));}catch(e){" +
      "window.dispatchEvent(new Event('error'));}return 1;})()");
    const posted = await until(() => seen.logPosts.length > 0 ? seen.logPosts : null, 10000);
    ok(!!posted && /ошибка/.test(posted[0]) && /тест ошибки страницы/.test(posted[0]),
       "ошибка страницы ушла в журнал помощника (POST /log)", JSON.stringify(posted));
    ok(seen.logGets >= 1, "GET /log запрошен при открытии панели (" + seen.logGets + " раз)");
    await evalJs("document.getElementById('appLog').click();");
    eq(await evalJs("(function(){var p=document.getElementById('logPanel');return p?!!p.hidden:null;})()"), true,
       "повторный клик по «журнал» прячет панель");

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
