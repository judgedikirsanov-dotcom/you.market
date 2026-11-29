// ============================================================================
// bg_tests.js — офлайн-тесты фонового скрипта расширения (bg.js): фальшивый
// браузер в изолированном контексте vm, настоящий Chromium не нужен. Проверяют,
// что фон открывает только адреса из списка serp_allow.js и только по просьбе
// страницы сайта, что отчёт уходит на вкладки сайта и закрывает лишь СВОЮ
// вкладку, что список «своих» переживает засыпание service worker
// (storage.session) и что без хранилища фон предупреждает и живёт по памяти.
// Сквозная проверка в настоящем браузере — ext_e2e.js.
//   node apps/ext/tests/bg_tests.js → «ВСЕ ТЕСТЫ ФОНА РАСШИРЕНИЯ ЗЕЛЁНЫЕ»
// ============================================================================
"use strict";
var fs = require("fs");
var path = require("path");
var vm = require("vm");
var A = require("../serp_allow.js");

var EXT = path.join(__dirname, "..");
var BG = fs.readFileSync(path.join(EXT, "bg.js"), "utf8");
var ALLOW = fs.readFileSync(path.join(EXT, "serp_allow.js"), "utf8");
var SITE = A.SITE_PREFIX;

var passed = 0, failed = 0;
function ok(cond, name, extra){
  if (cond){ passed++; console.log("  ✓ " + name); }
  else { failed++; console.log("  ✗ " + name + (extra ? " — " + extra : "")); }
}
function eq(got, want, name){
  var g = JSON.stringify(got), w = JSON.stringify(want);
  ok(g === w, name, "получено " + g + ", ожидалось " + w);
}

// фальшивый браузер: вкладки, хранилище сессии (переживает «засыпание» фона —
// оно и нужно для этого) и слушатели событий живого экземпляра фона
function makeBrowser(opts){
  opts = opts || {};
  var b = { tabs: new Map(), created: [], sent: [], removed: [], store: {}, warns: [], nextId: 100,
            listeners: { message: [], removed: [] } };
  function match(url, pattern){
    pattern = String(pattern);
    return pattern.slice(-1) === "*" ? url.indexOf(pattern.slice(0, -1)) === 0 : url === pattern;
  }
  function fire(kind, arg){ b.listeners[kind].slice().forEach(function(fn){ fn(arg); }); }
  var api = { tabs: {
    create: function(info){
      if (opts.createFails) return Promise.reject(new Error("Tabs cannot be edited right now"));
      var tab = { id: b.nextId++, url: info.url, active: !!info.active };
      b.tabs.set(tab.id, tab);
      b.created.push({ url: info.url, active: !!info.active });
      return Promise.resolve(tab);
    },
    query: function(q){ return Promise.resolve(Array.from(b.tabs.values()).filter(function(t){ return match(t.url, q.url); })); },
    sendMessage: function(tabId, msg){
      if (opts.noReceiver) return Promise.reject(new Error("Could not establish connection"));
      b.sent.push({ tabId: tabId, msg: msg });
      return Promise.resolve({ ok: true });
    },
    remove: function(tabId){
      if (!b.tabs.has(tabId)) return Promise.reject(new Error("No tab with id: " + tabId));
      b.tabs.delete(tabId);
      b.removed.push(tabId);
      fire("removed", tabId);
      return Promise.resolve();
    },
    onRemoved: { addListener: function(fn){ b.listeners.removed.push(fn); } }
  },
  runtime: { onMessage: { addListener: function(fn){ b.listeners.message.push(fn); } } } };
  if (!opts.noStorage) api.storage = { session: {
    get: function(key){
      var r = {};
      if (Object.prototype.hasOwnProperty.call(b.store, key)) r[key] = JSON.parse(JSON.stringify(b.store[key]));
      return Promise.resolve(r);
    },
    set: function(obj){
      Object.keys(obj).forEach(function(k){ b.store[k] = JSON.parse(JSON.stringify(obj[k])); });
      return Promise.resolve();
    }
  } };
  b.api = api;
  b.addSiteTab = function(id, url){ var t = { id: id, url: url || SITE }; b.tabs.set(id, t); return t; };
  return b;
}

// загрузить экземпляр фона: mode "chrome" — service worker с importScripts;
// "firefox" — глобальный browser, serp_allow.js уже исполнен как первый файл
// background.scripts. Предыдущий экземпляр считается остановленным: его
// подписки на события больше не действуют (как в браузере)
function loadWorker(b, mode){
  b.listeners = { message: [], removed: [] };
  var sandbox = { console: { warn: function(m){ b.warns.push(String(m)); }, log: function(){} }, URL: URL };
  sandbox[mode === "firefox" ? "browser" : "chrome"] = b.api;
  var ctx;
  if (mode !== "firefox")
    sandbox.importScripts = function(file){ vm.runInContext(fs.readFileSync(path.join(EXT, file), "utf8"), ctx, { filename: file }); };
  ctx = vm.createContext(sandbox);
  if (mode === "firefox") vm.runInContext(ALLOW, ctx, { filename: "serp_allow.js" });
  vm.runInContext(BG, ctx, { filename: "bg.js" });
}

// сообщение в фон как из content-скрипта → ответ sendResponse
function send(b, msg, sender){
  return new Promise(function(resolve, reject){
    var handler = b.listeners.message[b.listeners.message.length - 1];
    if (!handler) return reject(new Error("фон не подписан на сообщения"));
    b.lastReturn = handler(msg, sender, resolve);
  });
}
function siteSender(tabId){ return { url: SITE + "index.html", tab: { id: tabId || 7, url: SITE } }; }
function serpSender(tabId, url){ return { url: url, tab: { id: tabId, url: url } }; }
var PAYLOAD = { fsBridge: 1, v: 2, src: "yandex", q: "велосипед", ts: 1700000000000, items: [{ title: "Велосипед", url: "https://shop.example/1" }] };
var YA = "https://yandex.ru/search/?text=%D0%B2%D0%B5%D0%BB%D0%BE%D1%81%D0%B8%D0%BF%D0%B5%D0%B4&fsx=1";
var GO = "https://www.google.com/search?q=bike&fsx=1";

function allowList(){
  console.log("список адресов serp_allow.js");
  ok(A.serpAllowed("https://yandex.ru/search/?text=x"), "Яндекс: /search/?text=…");
  ok(A.serpAllowed("https://yandex.ru/search/?text=x&fsx=1"), "Яндекс: с маркером сайта fsx=1");
  ok(A.serpAllowed("https://yandex.ru/search/?text=x#top"), "Яндекс: якорь не мешает");
  ok(A.serpAllowed("https://YANDEX.RU/search/?text=x"), "Яндекс: хост в верхнем регистре приводится");
  ok(!A.serpAllowed("https://yandex.ru/search/"), "Яндекс без параметра text — нет");
  ok(!A.serpAllowed("https://yandex.ru/search/?lr=213"), "Яндекс с другим параметром — нет");
  ok(!A.serpAllowed("http://yandex.ru/search/?text=x"), "Яндекс по http — нет");
  ok(!A.serpAllowed("https://ya.ru/search/?text=x"), "ya.ru в списке нет — нет");
  ok(!A.serpAllowed("https://yandex.ru.evil.example/search/?text=x"), "похожий хост — нет");
  ok(!A.serpAllowed("https://evil.example/yandex.ru/search/?text=x"), "путь под видом хоста — нет");
  ok(A.serpAllowed("https://duckduckgo.com/?q=x"), "DuckDuckGo: корень с q");
  ok(!A.serpAllowed("https://duckduckgo.com/html?q=x"), "DuckDuckGo: /html на основном домене — нет (это html.duckduckgo.com)");
  ok(A.serpAllowed("https://html.duckduckgo.com/html/?q=x"), "html.duckduckgo.com: /html/ с q");
  ok(A.serpAllowed("https://lite.duckduckgo.com/lite?q=x"), "lite.duckduckgo.com: /lite с q");
  ok(A.serpAllowed("https://www.google.de/search?q=bike&fsx=1"), "Google.de: /search?q=");
  ok(!A.serpAllowed("https://www.google.it/search?q=bike"), "Google.it в списке нет — нет");
  ok(A.serpAllowed("https://www.bing.com/search?q=bike"), "Bing: /search?q=");
  ok(A.serpAllowed("https://search.brave.com/search?q=bike"), "Brave: /search?q=");
  ok(A.serpAllowed("https://www.mojeek.com/search?q=bike"), "Mojeek: /search?q=");
  ok(A.serpAllowed("https://marginalia-search.com/search?query=bike"), "Marginalia: /search?query=");
  ok(A.serpAllowed("https://www.ozon.ru/search/?text=bike"), "Ozon: /search/?text=");
  ok(!A.serpAllowed("https://www.ozon.ru/product/123456/"), "Ozon: карточка товара — нет");
  ok(A.serpAllowed("https://www.avito.ru/all?q=bike"), "Avito: /all?q=");
  ok(!A.serpAllowed("https://www.avito.ru/all?query=bike"), "Avito с другим параметром — нет");
  ok(A.serpAllowed("https://aliexpress.ru/wholesale?SearchText=bike"), "AliExpress: /wholesale?SearchText=");
  ok(!A.serpAllowed("https://aliexpress.ru/item/123.html"), "AliExpress: карточка товара — нет");
  ok(!A.serpAllowed("javascript:alert(1)"), "javascript: — нет");
  ok(!A.serpAllowed(""), "пустой адрес — нет");
  ok(!A.serpAllowed(null), "null — нет");
  ok(!A.serpAllowed("не адрес"), "мусор — нет");

  console.log("страница сайта");
  ok(A.siteAllowed(SITE + "index.html"), "индекс сайта");
  ok(A.siteAllowed(SITE + "index.html#fsRelay=1"), "страница-релей");
  ok(A.siteAllowed(SITE + "index.html#fsWorker=1"), "вкладка-анимация");
  ok(!A.siteAllowed("https://judgedikirsanov-dotcom.github.io/you.market.evil/"), "похожий путь — нет");
  ok(!A.siteAllowed("https://judgedikirsanov-dotcom.github.io.evil.example/you.market/"), "похожий хост — нет");
  ok(!A.siteAllowed("http://judgedikirsanov-dotcom.github.io/you.market/"), "по http — нет");
  ok(A.openAllowed(YA) && A.openAllowed(SITE) && !A.openAllowed("https://mail.example/inbox"), "openAllowed = выдача из списка ИЛИ страница сайта");
}

async function chromeMode(){
  console.log("фон: запуск в режиме Chrome (service worker + importScripts)");
  var b = makeBrowser();
  b.addSiteTab(7);
  loadWorker(b, "chrome");
  eq(b.listeners.message.length, 1, "подписан на сообщения");
  eq(b.listeners.removed.length, 1, "подписан на закрытие вкладок");
  eq(b.warns, [], "с хранилищем — без предупреждений");

  var r = await send(b, { fsExtPing: 1 }, siteSender());
  eq(b.lastReturn, true, "слушатель возвращает true — ответ придёт асинхронно");
  eq(r, { ok: true }, "ping → ok");

  r = await send(b, { fsExtOpen: { url: YA, id: "yandex" } }, siteSender());
  eq(r, { ok: true, tabId: 100, id: "yandex" }, "запрос сайта открыть выдачу → вкладка создана");
  eq(b.created, [{ url: YA, active: false }], "вкладка открыта в фоне (active: false)");
  eq(b.store.ourTabs, { 100: "yandex" }, "вкладка записана в storage.session");

  r = await send(b, { fsIsOurs: 1 }, serpSender(100, YA));
  eq(r, { ours: true }, "fsIsOurs от нашей вкладки → наша");
  r = await send(b, { fsIsOurs: 1 }, serpSender(555, "https://yandex.ru/search/?text=чужой"));
  eq(r, { ours: false }, "fsIsOurs от чужого поиска пользователя → не наша");

  r = await send(b, { fsExtOpen: { url: GO, id: "google", active: true } }, siteSender());
  eq(r.ok, true, "вторая вкладка (Google) открыта");
  eq(b.created[1].active, true, "active: true уважается");
  eq(b.store.ourTabs, { 100: "yandex", 101: "google" }, "обе вкладки в списке «своих»");

  // вторая вкладка сайта — отчёт должен уйти и ей
  b.addSiteTab(8, SITE + "index.html#fsRelay=1");
  r = await send(b, { fsSerpPayload: PAYLOAD }, serpSender(101, GO));
  ok(r === undefined || r === null, "ответ на отчёт пустой (статус не нужен)");
  eq(b.sent.map(function(s){ return s.tabId; }), [7, 8], "отчёт доставлен на все вкладки сайта");
  ok(b.sent.length === 2 && b.sent[0].msg.fsExtPayload === PAYLOAD, "отчёт уходит сообщением fsExtPayload");
  eq(b.removed, [101], "наша вкладка Google закрыта после отчёта");
  ok(b.tabs.has(100), "вкладка Яндекс ещё ждёт свой отчёт — открыта");
  eq(b.store.ourTabs, { 100: "yandex" }, "закрытая вкладка вычеркнута из списка");

  await send(b, { fsSerpPayload: PAYLOAD }, serpSender(555, "https://yandex.ru/search/?text=чужой"));
  eq(b.sent.length, 2, "отчёт с чужой вкладки никуда не ушёл");
  eq(b.removed, [101], "чужую вкладку фон не закрывал");
}

async function refusals(){
  console.log("фон: отказы");
  var b = makeBrowser();
  b.addSiteTab(7);
  loadWorker(b, "chrome");
  var bad = [
    ["https://mail.example/inbox", "произвольный сайт"],
    ["https://yandex.ru/", "главная Яндекса"],
    ["http://yandex.ru/search/?text=x", "выдача по http"],
    ["https://yandex.ru/search/", "выдача без запроса"],
    ["https://www.google.com/", "главная Google"],
    ["javascript:alert(1)", "javascript:"],
    ["", "пустой адрес"]
  ];
  for (var i = 0; i < bad.length; i++){
    var r = await send(b, { fsExtOpen: { url: bad[i][0], id: "x" } }, siteSender());
    eq(r, { ok: false, error: "адрес не из списка источников", id: "x" }, "отказ: " + bad[i][1]);
  }
  eq(b.created, [], "ни одной вкладки не открыто");
  eq(b.store, {}, "список «своих» пуст — в хранилище ничего не писалось");

  var r2 = await send(b, { fsExtOpen: { url: YA, id: "yandex" } }, { url: "https://evil.example/", tab: { id: 9, url: "https://evil.example/" } });
  eq(r2, { ok: false, error: "запрос не со страницы сайта", id: "yandex" }, "запрос не с сайта → отказ");
  r2 = await send(b, { fsExtOpen: { url: YA, id: "yandex" } }, { url: "https://judgedikirsanov-dotcom.github.io.evil.example/you.market/", tab: { id: 9, url: "x" } });
  eq(r2.ok, false, "запрос с похожего хоста → отказ");
  r2 = await send(b, { fsExtOpen: { url: YA } }, { url: SITE, tab: { id: 7, url: SITE } });
  eq(r2.ok, true, "адрес страницы сайта открывается (вкладка-анимация)");
  eq(b.created.length, 1, "открыта только страница сайта");
  eq(b.store.ourTabs, { 100: "" }, "без id источника — пустой id");

  eq(await send(b, { fsExtOpen: { url: YA } }, null), null, "сообщение без отправителя → null");
  eq(await send(b, { fsExtOpen: { url: YA } }, { url: SITE }), null, "отправитель без вкладки → null");
  eq(await send(b, { somethingElse: 1 }, siteSender()), null, "неизвестное сообщение → null");
  eq(await send(b, null, siteSender()), null, "пустое сообщение → null");

  // вкладку сайта расширение закрывать не должно даже после «отчёта»
  eq(await send(b, { fsSerpPayload: PAYLOAD }, siteSender()), null, "отчёт «со страницы сайта» не ломает фон");
  ok(b.tabs.has(7), "вкладка сайта осталась открыта");
}

async function failures(){
  console.log("фон: сбои браузера");
  var b = makeBrowser({ createFails: true });
  b.addSiteTab(7);
  loadWorker(b, "chrome");
  var r = await send(b, { fsExtOpen: { url: YA, id: "yandex" } }, siteSender());
  eq(r.ok, false, "вкладку создать не удалось → отказ");
  ok(/Tabs cannot be edited/.test(r.error), "текст ошибки браузера передан странице: " + r.error);
  eq(b.store, {}, "неоткрытая вкладка в список не попала");

  var c = makeBrowser({ noReceiver: true });
  c.addSiteTab(7);
  loadWorker(c, "chrome");
  await send(c, { fsExtOpen: { url: YA, id: "yandex" } }, siteSender());
  await send(c, { fsSerpPayload: PAYLOAD }, serpSender(100, YA));
  eq(c.removed, [100], "вкладка сайта не приняла отчёт — вкладка выдачи всё равно закрыта (не висит)");
}

async function userClosed(){
  console.log("закрытие вкладки пользователем");
  var b = makeBrowser();
  b.addSiteTab(7);
  loadWorker(b, "chrome");
  await send(b, { fsExtOpen: { url: YA, id: "yandex" } }, siteSender());
  await b.api.tabs.remove(100);   // закрыл пользователь — событие onRemoved
  await new Promise(function(r){ setTimeout(r, 20); });
  eq(b.store.ourTabs, {}, "закрытая вкладка вычеркнута из storage.session");
  await send(b, { fsSerpPayload: PAYLOAD }, serpSender(100, YA));
  eq(b.sent.length, 0, "поздний отчёт закрытой вкладки никуда не уходит");
}

async function restart(){
  console.log("засыпание service worker: список «своих» восстанавливается из storage.session");
  var b = makeBrowser();
  b.addSiteTab(7);
  loadWorker(b, "chrome");
  await send(b, { fsExtOpen: { url: YA, id: "yandex" } }, siteSender());
  await send(b, { fsExtOpen: { url: GO, id: "google" } }, siteSender());
  // service worker остановлен (30 с без событий) и поднят заново сообщением
  // вкладки: новый экземпляр скрипта, то же хранилище браузера
  loadWorker(b, "chrome");
  eq(b.listeners.message.length, 1, "новый экземпляр подписан на сообщения");
  var r = await send(b, { fsIsOurs: 1 }, serpSender(101, GO));
  eq(r, { ours: true }, "вкладка, открытая до засыпания, узнана");
  r = await send(b, { fsIsOurs: 1 }, serpSender(555, GO));
  eq(r, { ours: false }, "чужая вкладка и после перезапуска не наша");
  await send(b, { fsSerpPayload: PAYLOAD }, serpSender(101, GO));
  eq(b.sent.map(function(s){ return s.tabId; }), [7], "отчёт доставлен на страницу сайта");
  eq(b.removed, [101], "вкладка Google закрыта уже новым экземпляром фона");
  eq(b.store.ourTabs, { 100: "yandex" }, "в списке осталась только вкладка Яндекс");
  // повторное засыпание: последняя вкладка тоже доедет
  loadWorker(b, "chrome");
  r = await send(b, { fsIsOurs: 1 }, serpSender(100, YA));
  eq(r, { ours: true }, "вкладка Яндекс узнана после второго перезапуска");
}

async function memoryOnly(){
  console.log("без хранилища (нет разрешения storage): предупреждение и работа по памяти");
  var b = makeBrowser({ noStorage: true });
  b.addSiteTab(7);
  loadWorker(b, "chrome");
  eq(b.warns.length, 1, "фон предупреждает один раз");
  ok(/разрешение storage/.test(b.warns[0]), "в предупреждении сказано, чего не хватает: " + b.warns[0]);
  var r = await send(b, { fsExtOpen: { url: YA, id: "yandex" } }, siteSender());
  eq(r.ok, true, "вкладка открывается");
  r = await send(b, { fsIsOurs: 1 }, serpSender(100, YA));
  eq(r, { ours: true }, "пока фон не спал — вкладка узнана");
  await send(b, { fsSerpPayload: PAYLOAD }, serpSender(100, YA));
  eq(b.removed, [100], "отчёт доставлен, вкладка закрыта");
  eq(b.store, {}, "в хранилище ничего не писалось (его нет)");
  loadWorker(b, "chrome");
  r = await send(b, { fsExtOpen: { url: GO, id: "google" } }, siteSender());
  eq(r.ok, true, "после перезапуска вкладка снова открывается");
  r = await send(b, { fsIsOurs: 1 }, serpSender(101, GO));
  eq(r, { ours: true }, "новая вкладка узнана и без хранилища");
}

async function firefoxMode(){
  console.log("режим Firefox (browser + background.scripts)");
  var b = makeBrowser();
  b.addSiteTab(7);
  loadWorker(b, "firefox");
  eq(b.warns, [], "без предупреждений");
  var r = await send(b, { fsExtOpen: { url: YA, id: "yandex" } }, siteSender());
  eq(r, { ok: true, tabId: 100, id: "yandex" }, "вкладка открыта через browser.tabs");
  r = await send(b, { fsExtOpen: { url: "https://mail.example/" } }, siteSender());
  eq(r.ok, false, "адрес не из списка → отказ и в Firefox");
  await send(b, { fsSerpPayload: PAYLOAD }, serpSender(100, YA));
  eq(b.removed, [100], "отчёт доставлен, вкладка закрыта");
}

(async function(){
  allowList();
  await chromeMode();
  await refusals();
  await failures();
  await userClosed();
  await restart();
  await memoryOnly();
  await firefoxMode();
  console.log("");
  if (failed){ console.log("ПРОВАЛЕНО: " + failed); process.exit(1); }
  console.log("ВСЕ ТЕСТЫ ФОНА РАСШИРЕНИЯ ЗЕЛЁНЫЕ (" + passed + " проверок)");
})();
