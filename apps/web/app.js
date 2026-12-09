// ============================================================================
// app.js — логика одностраничника «честный поиск товаров» (клиентская v6).
//
// ФИЛОСОФИЯ: мы не конкуренты поисковикам — мы их продвинутые пользователи.
// Всё выполняется ОТ ЛИЦА ПОЛЬЗОВАТЕЛЯ: его браузер, его IP, его куки, его
// вкладки. Никаких прокси-серверов и публичных CORS-релеев — выдача с чужих
// IP капчилась бы как спамботная, а здесь антибот видит живого человека.
//
// Конвейер после «искать» (без iframe):
//   ① планировщик выбирает 3–4 источника под намерение; страница выбирает
//     канал сбора — лучший из доступных прямо сейчас: локальный помощник,
//     расширение-мост, «Шаттл» (одна вкладка с очередью источников, shuttle.js)
//     или запасной режим окон (каскад «друг под другом» и последним окно-анимация
//     #fsWorker с живым прогрессом) — и открывает источники;
//   ② в каждой вкладке выдача разбирается прямо на месте — букмарклетом
//     (один клик по закладке «📨 в фильтр товаров», работает в любом браузере),
//     пользовательским скриптом (Violentmonkey — сам, ноль кликов) или
//     расширением-мостом (оно само открывает вкладки выдач, они отчитываются
//     и закрываются); парсеры вынимают результаты И ИИ-ответы поисковика
//     (AI Overview / Нейро / Copilot / Brave AI);
//   ③ данные летят на наш сайт через «страницу-релей»: вкладка навигируется
//     на наш сайт с данными в адресе (#fsRelay), релей передаёт их агрегатору
//     по BroadcastChannel (тот же origin) и решает, что делать со вкладкой:
//     вкладку «Шаттла» ведёт к следующему источнику очереди (копия очереди
//     живёт в sessionStorage самой вкладки), прочую — закрывает; если браузер
//     не даёт закрыть — честно показывает «Ctrl+W». Расширение-мост передаёт
//     отчёты напрямую: content-скрипт сайта кладёт их странице постмесседжем
//     того же происхождения — без вкладок-релеев;
//   ④ сайт принимает, пересобирает карточки с источниками, считает медиану.
//
// Каналы сбора (шаг 8) — пользователь их не настраивает, страница берёт лучший
// из доступных и показывает выбор в строке статуса:
//   helper     локальный помощник (этап 3): программа на 127.0.0.1 сама обходит
//              источники в своём браузере — кликов нет;
//   extension  расширение-мост: открывает фоновые вкладки выдач, каждая
//              отчитывается сама и закрывается — кликов нет;
//   shuttle    «Шаттл» (этап 2): одна вкладка идёт по очереди источников,
//              на каждой выдаче — закладка «📨 в фильтр товаров»; релей ведёт
//              вкладку к следующему источнику, после последнего закрывает её;
//   windows    каскад окон (описан выше в ①).
//
// Резервные каналы приёма: Ctrl+V (HTML или JSON), файл, кнопка «забрать из
// буфера» (permission clipboard-read). Магазины Shopify и подсказки Google —
// напрямую с твоего IP (у них CORS открыт — прокси не нужен).
// ============================================================================
"use strict";
(function(){
var FC = window.FilterCore, FS = window.FSCore, FB = window.FSBridge, FP = window.FSPlanner;
var FR = window.FSRegistry || null;   // реестр магазинов (3.12)
var Sh = window.FSShuttle || null, Ch = window.FSChannels || null;
var $ = function(id){ return document.getElementById(id); };

var SERP_IDS = ["google", "yandex", "bing", "ddg", "mojeek", "brave", "marginalia"];
// маркетплейсы: прямые страницы поиска — вёрстку не разбираем (3.11), цены
// с карточек товаров берёт кликовый проход помощника (JSON-LD/OG на месте)
var MARKET_IDS = ["ozon", "avito", "ali", "wb", "yamarket", "citilink", "dns", "mvideo", "megamarket", "ebay", "amazon"];
// этап 1: источники для поиска выбирает планировщик по намерению (3–4 окна
// вместо десяти); TAB_ENGINES остались запасом — кнопки «ещё источники» в панели
var TAB_ENGINES = ["google", "yandex", "bing", "ddg", "brave", "mojeek",
                   "ozon", "avito", "ali", "wb", "yamarket", "citilink", "dns", "mvideo",
                   "megamarket", "ebay", "amazon", "marginalia"];
var EXTRA_ENGINES = [];

// ---- состояние -----------------------------------------------------------------
// Единственное место, где задаётся начальное состояние: им пользуется и первый
// запуск, и «сброс» (resetAll). Прежде второй список был выписан руками и
// отставал от первого — после сброса терялся, например, флаг расширения, и до
// перезагрузки вкладки источников открывались окнами вместо расширения.
// keep — поля, описывающие браузер, а не поиск: они переживают сброс
function freshState(keep){
  keep = keep || {};
  return {
    query: "", translated: null,
    plan: null,           // план запроса (planner.js): намерение, сущности, тексты, лестница
    ladderStep: 0,        // текущий шаг лестницы ослабления (0 — строгий запрос)
    stepOffered: null,    // шаг, предложенный кнопкой «смягчить запрос» (режим окон)
    passForced: false,    // итог собран кнопкой «готово» до отчётов всех источников
    lastFilter: null,     // последний итог: { main, similar, hidden, step }
    note: "",             // заметка для пользователя в строке статуса
    pages: [],            // источники: {id, name, query, items, via, block, isProductPage, html}
    pageOffers: [],       // цены со страниц товаров: проверка цен помощником (3.11–3.12)
    pageOffersBy: {},     // их же по источникам: сколько цен принёс каждый (для ленты)
    pageChecked: {},      // адреса страниц, открытых помощником, где цены в разметке не нашлось
    checkedOffers: [],    // те же ссылки списком: показываем свёрнутым блоком «без цены» (3.16)
    verifyNotes: 0,       // сколько раз просили пройти антибот-проверку
    stores: {},           // магазины реестра текущего поиска: «shop:<хост>» → {host, name, url, kind}
    registry: null,       // реестр магазинов: из помощника (/registry), без него — встроенный список
    registryAt: "",       // отметка реестра, по которому построен план (изменился — план перестроится)
    region: keep.region || "",     // город пользователя: для магазинов рядом и уточнения запроса
    corrected: "",        // поправка запроса от поисковика («показаны результаты для …»)
    variants: [],         // варианты моделей из подсказок поисковика — дополнительный проход
    followups: [],        // очереди помощника после основного поиска: поправка, варианты, отзывы
    followQueued: false,  // дополнительные проходы после основного поиска уже поставлены в очередь
    reviewQueued: false,  // проходы за отзывами уже поставлены
    histCache: {},        // история цен по ключу страницы: {view, at} — перерисовка не спрашивает помощника заново
    reviews: {},          // отзывы: ключ товара → [{title, url, kind}]
    histSig: "",
    aiAnswers: [],        // ИИ-ответы поисковиков: {src, text, guess, ts, key}
    shopReports: [], shopOffers: [], shopsPromise: null,
    offers: [], usedFallback: false, looseMatch: false,
    searching: false,
    finalized: false,
    queue: [],            // источники текущего поиска (из плана)
    pastedIds: [],        // id источников, чья выдача уже принята
    openedIds: [],        // какие движки уже открывали вкладкой (не дёргать дважды)
    tabsOpened: false,    // вкладки уже открывали в этом поиске
    seenPayloads: {},      // принятые отчёты «источник|ts» — тот же отчёт не вливаем дважды
    dedupTs: {},          // дедуп «источник + запрос»: скрипт и расширение могут отчитаться об одном окне
    channel: "",          // канал сбора текущего поиска: helper | extension | shuttle | windows
    channelWhy: "",       // почему выбран канал (журнал)
    helperReady: false,   // локальный помощник ответил (этап 3)
    helperInfo: null,     // его ответ /ping: браузер, версия, обновление
    helper: null,         // текущий поиск помощником: { sid, after, total, fails, timer, current }
    shuttle: null,        // вкладка-шаттл текущего поиска: { sid, done, link? }
    autos: {},            // id источника -> {state: wait|ok|err, n, msg, blocked}
    extMode: !!keep.extMode,            // расширение-мост подключено: вкладки открывает оно (tabs.create)
    userjs: keep.userjs || "",          // версия скрипта-моста, если он установлен (маячок fsUserjs)
    staleVersion: keep.staleVersion || "",   // на сайте опубликована другая версия, чем эта вкладка
    appMode: !!keep.appMode,            // страницу раздал сам помощник (режим приложения): поиск — с этого устройства
    appInfo: keep.appInfo || null       // ответ /ping помощника в режиме приложения: версия, браузер
  };
}
var state = freshState();
// окна поиска, открытые страницей: на «готово» главная страница пробует закрыть
// их сама (закроются те, где флаг «открыто скриптом» не порван COOP-переходом);
// в режиме расширения здесь заглушки — вкладку держит расширение
var popupRefs = {}, workerRef = null;

// ---- утилиты -----------------------------------------------------------------
// текст в HTML — и в тексте узла, и внутри одинарных атрибутов (href='…',
// title='…', data-q='…'), поэтому экранируются и кавычки: ссылка из выдачи с
// «'» в адресе иначе разрывала разметку карточки
var ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function esc(s){
  return String(s == null ? "" : s).replace(/[&<>"']/g, function(c){ return ESC_MAP[c]; });
}
// адрес для href: только http(s). Ссылки приходят из чужих данных (выдача,
// вставка, JSON) — исполняемой схемы в атрибуте быть не должно
function safeUrl(u){
  u = String(u || "").trim();
  return /^https?:\/\/[^\s\/?#]+/i.test(u) ? u : "#";
}
function fmtPrice(p, cur){
  if (!p) return "—";
  // код валюты — только три буквы: его присылает источник, а вывод уходит в разметку
  var code = /^[A-Za-z]{3}$/.test(cur || "") ? String(cur).toUpperCase() : "";
  var sym = cur === "USD" ? "$" : cur === "EUR" ? "€" : cur === "RUB" ? " ₽" : (code ? " " + code : "");
  return (cur === "RUB" ? String(p).replace(/\B(?=(\d{3})+(?!\d))/g, " ") : p) + sym;
}
function normQ(q){ return String(q || "").toLowerCase().replace(/\s+/g, " ").trim(); }
function now(){ return new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
// строка журнала — HTML: статические куски разметки callers пишут сами, всё
// пришедшее извне (запрос, тексты выдач, тексты ошибок) — через esc()
function addLog(msg, cls){
  var box = $("log");
  var d = document.createElement("div");
  d.className = "logline " + (cls || "");
  d.innerHTML = "<span class='t'>" + now() + "</span> " + msg;
  box.appendChild(d);
  box.hidden = false;
  box.scrollTop = box.scrollHeight;
}
// имя источника по id — из таблицы ENGINE_DEFS, словарь строится один раз;
// магазин из реестра («shop:<хост>») зовётся именем из реестра
var ENGINE_NAMES = {};
(FS.ENGINE_DEFS || []).forEach(function(e){ ENGINE_NAMES[e.id] = e.name; });
function engineName(id){
  var s = state.stores && state.stores[id];
  if (s) return s.name || s.host;
  return ENGINE_NAMES[id] || id || "?";
}

// ---- приём данных со вкладок (букмарклет / пользовательский скрипт) -----------
// Два слушателя postMessage — с разными правилами доверия.
//
// 1. Сообщения того же происхождения — их шлёт content-скрипт расширения с
//    нашей же страницы (fsExtReady: расширение есть; fsExtOpened: ответ фона на
//    запрос открыть вкладку) и скрипт-мост (fsUserjs: его версия).
// 2. Отчёты fsBridge (v2) — их шлёт ВКЛАДКА ВЫДАЧИ (другой origin): букмарклет,
//    пользовательский скрипт или content-скрипт расширения. Такая вкладка
//    годится только если её открыла эта страница — см. trustedSource.
function extReady(){
  if (state.extMode) return;
  state.extMode = true;
  addLog("расширение-мост подключено: вкладки выдачи откроет оно — только свои, обычные поиски не трогает");
  var ind = $("bridgeInd");
  if (ind){
    ind.hidden = false;
    ind.textContent = "🔌 расширение-мост подключено: после «искать» оно само откроет вкладки выдач в фоне — они отчитаются и закроются, без кликов";
  }
  renderStatus();
}
// отказ по этим причинам — не поломка: расширение старее страницы и этого
// источника не знает (или запрос прислал не сайт). Расширение остаётся, вкладку
// открываем сами; любой другой отказ — дальше без расширения, иначе каждый
// источник будет молча теряться
var EXT_REFUSAL = /^(адрес не из списка|запрос не со страницы)/;
function extOpened(r){
  r = r || {};
  if (r.ok !== false){
    addLog("расширение: вкладка №" + esc(String(r.tabId || "?")) + " открыта и помечена как наша");
    return;
  }
  var err = String(r.error || "ошибка");
  addLog("расширение не открыло вкладку (" + esc(err) + ")", "warn");
  if (!EXT_REFUSAL.test(err)){
    state.extMode = false;
    var ind = $("bridgeInd");
    if (ind) ind.hidden = true;
    renderStatus();
    courier("расширение-мост не открыло вкладку — дальше открываю окна сам. Разреши всплывающие окна для этого сайта или переустанови расширение");
    // остальные источники этого поиска расширение уже не откроет — честно
    // показываем их кнопками вместо вечного «жду»
    state.queue.forEach(function(id){
      if (state.autos[id] && state.autos[id].state === "wait" && !sourceArrived(id))
        state.autos[id] = { state: "err", msg: "расширение не открыло", blocked: true };
    });
  }
  // источник этого запроса ещё не пришёл — пробуем обычным окном; не вышло
  // (нет жеста пользователя — браузер чаще всего блокирует) — кнопка в чипах
  var id = String(r.id || "");
  if (id && state.queue.indexOf(id) >= 0 && !sourceArrived(id)){
    if (!openSearchWindow(id, state.openedIds.length, true))
      state.autos[id] = { state: "err", msg: "окно заблокировано", blocked: true };
    renderChips();
    renderStatus();
  }
}
window.addEventListener("message", function(ev){
  if (ev.origin !== location.origin) return;
  var m = ev.data;
  if (!m || typeof m !== "object") return;
  // скрипт-мост установлен: на странице сайта он объявляет свою версию —
  // значит, выдачи отчитаются сами и закладка не нужна
  if (m.fsUserjs){
    var uv = String(m.fsUserjs).slice(0, 20);
    if (state.userjs !== uv){
      state.userjs = uv;
      addLog("скрипт-мост установлен (v" + esc(uv) + ") — вкладки отчитываются сами, закладка не нужна");
      renderStatus();
    }
    return;
  }
  if (m.fsExtReady){ extReady(); return; }
  if (m.fsExtOpened){ extOpened(m.fsExtOpened); return; }
});

// отчёт fsBridge (v2) принимается только от окна, которое открыла эта страница:
// каскад поиска или «Шаттл» (popupRefs), окно-анимация, ссылка-запаска «Шаттла»
// (мы её opener), вкладка расширения (тоже opener) — или из нашего
// происхождения (content-скрипт сайта). Произвольная вкладка, открытая самим
// пользователем, страницей не открывалась — её сообщения не читаем
function trustedSource(ev){
  if (ev.origin === location.origin) return true;
  var src = ev.source;
  if (!src || src === window) return false;
  if (src === workerRef || (state.shuttle && state.shuttle.ref === src)) return true;
  for (var id in popupRefs) if (popupRefs[id] === src) return true;
  try { return src.opener === window; } catch(e){ return false; }
}
window.addEventListener("message", function(ev){
  var m = ev.data;
  if (!m || typeof m !== "object" || m.fsBridge !== 1) return;
  if (!trustedSource(ev)){
    addLog("отчёт от незнакомого окна (" + esc(ev.origin || "?") + ") — игнорирую", "warn");
    return;
  }
  if (!FB.validatePayload(m)){
    addLog("мост: payload не распознан (v" + esc(m.v) + ", src=" + esc(m.src) + ")", "warn");
    return;
  }
  acceptBridgePayload(m, ev.origin || "?");
});

function acceptBridgePayload(p, origin, page, meta){
  var src = (SERP_IDS.concat(MARKET_IDS)).indexOf(p.src) >= 0 ? p.src : (p.src === "shop" ? "shop" : null);
  if (!src) return;
  var pg = page || p.page || 1;
  var sk = src === "shop" ? String(p.host || "") + "|" : "";   // у магазинов ключ — ещё и хост
  // тот же отчёт не вливаем дважды. Ключ — источник И метка времени: вкладки
  // расширения открываются одновременно, и их отчёты получают одну и ту же
  // миллисекунду — по одной ts такие отчёты считались дублями и терялись
  var pk = src + "|" + sk + p.ts;
  if (state.seenPayloads[pk]) return;
  state.seenPayloads[pk] = 1;
  var seenKeys = Object.keys(state.seenPayloads);
  if (seenKeys.length > 60) seenKeys.slice(0, 30).forEach(function(k){ delete state.seenPayloads[k]; });
  // дедуп по источнику+запросу+странице: скрипт-мост и расширение могут
  // отчитаться об одном окне одновременно (ts у них разные — по ts дубль не
  // ловится); вторая страница выдачи — другой отчёт, не дубль первой
  var dk = src + "|" + sk + (normQ(p.q || "") || "-") + "|" + pg;
  if (state.dedupTs[dk] && Date.now() - state.dedupTs[dk] < 15000){
    addLog("дубль отчёта от " + esc(engineName(src)) + " — пропущен (уже влит)");
    return;
  }
  state.dedupTs[dk] = Date.now();
  if (!state.query && p.q){
    state.query = String(p.q).trim();
    if (state.query){ $("q").value = state.query; ensureQuery(false); }
  }
  // вкладка отчитывается запросом КАК ОН ВВЕДЁН в поисковик: оригинал, перевод
  // или любой текст из плана (строгий запрос, шаг лестницы, рыночный текст),
  // а также текстом поправки или варианта модели (дополнительные проходы)
  var qOk = !state.query || !p.q ||
            normQ(p.q) === normQ(state.query) ||
            (state.translated && normQ(p.q) === normQ(state.translated.query)) ||
            (state.plan && FP && FP.isKnownQuery(state.plan, p.q)) ||
            (meta && meta.q && normQ(p.q) === normQ(meta.q)) ||
            (meta && meta.aux);   // дополнительный проход страница запросила сама — отчёт его
  if (!qOk){
    addLog("вкладка " + esc(engineName(src)) + " пришла с другим запросом («" +
      esc(String(p.q).slice(0, 40)) + "») — игнорирую", "warn");
    return;
  }
  // поправка запроса и похожие запросы (варианты моделей) — от поисковика
  takeSuggest(p, src);
  addLog("принято от " + esc(src === "shop" ? (p.host || "магазин") : engineName(src)) + " (origin " + esc(origin) + ")" +
         (pg > 1 ? ", страница " + pg : "") + (meta && meta.variant ? ", вариант «" + esc(meta.variant) + "»" : ""));
  if (p.htmlCut)
    addLog(engineName(src) + ": страница обрезана при передаче (" + String(p.html || "").length +
      " из " + p.htmlCut + " знаков — лимит адреса браузера): результатов могло стать меньше; " +
      "скрипт-мост разбирает площадки на месте и передаёт всё целиком", "warn");
  if (state.shuttle) state.shuttle.link = "";   // шаттл пошёл — ссылка-запаска больше не нужна
  var had = false;
  if (src === "shop"){
    // магазин из реестра: карточки витрины с ценами и ссылками на страницы товаров
    had = absorbShop(p, meta);
  } else if (Array.isArray(p.items) && p.items.length){
    absorbItems(src, p.items, "вкладка", pg, meta);
    had = true;
  } else if (p.html){
    var page0 = addPage(String(p.html), "relay", src);
    page0.page = pg;
    if (meta && meta.variant) page0.variant = meta.variant;
    if (meta && meta.aux) page0.aux = true;
    onSourceArrived(page0);
    had = true;
  } else {
    addLog(engineName(src) + ": вкладка отчиталась, но результатов не распознала — вёрстка изменилась?", "warn");
  }
  if (p.ai && p.ai.text && !(meta && meta.aux)){
    pushAiAnswer(p.ai.src || src, String(p.ai.text), !!p.ai.guess);
    had = true;
  }
  if (had) maybeFinishOnArrival();
}

// поправка запроса («показаны результаты для …») и похожие запросы поисковика:
// из них страница берёт варианты моделей, когда пользователь мог ошибиться в
// модели или ввёл только бренд («iphone»). Поправка — одна на поиск, варианты
// отбирает queueFollowups (только с брендом из запроса, не тот же запрос)
function takeSuggest(p, src){
  var s = p && p.suggest;
  if (!s) return;
  var cur = normQ(state.query);
  if (s.corrected && !state.corrected && normQ(s.corrected) !== cur){
    state.corrected = String(s.corrected).replace(/\s+/g, " ").trim().slice(0, 120);
    addLog(engineName(src) + ": поисковик поправил запрос — «" + esc(state.corrected) + "»");
    renderStatus();
  }
  (s.related || []).forEach(function(t){
    t = String(t || "").replace(/\s+/g, " ").trim();
    var low = normQ(t);
    if (!t || t.length > 80 || low === cur || low === normQ(state.corrected)) return;
    if (state.variants.indexOf(t) >= 0) return;
    state.variants.push(t);
  });
}

// витрина магазина из реестра: отчёт «shop» → страница с id «shop» и хостом
// магазина; источник поиска помечается «shop:<хост>» — как в очереди
function absorbShop(p, meta){
  var host = (FR && FR.normHost(p.host)) || FS.hostOf(p.items[0] && p.items[0].url) || "";
  if (!host || (FR && !FR.isShopHost(host))) return false;
  var key = "shop:" + host;
  var st = state.stores[key] || (meta && meta.store) || null;
  var name = (st && st.name) || host;
  var pg = { id: "shop", host: host, name: name, query: state.query, items: p.items,
             via: "relay", block: null, isProductPage: false, html: "", page: 1 };
  state.pages.push(pg);
  markPayloadSeen();
  if (stageEls[2] && !state.finalized) stage(2, "active");
  detLine(2, "✓ " + esc(name) + ": " + p.items.length + " карточек магазина");
  addLog(esc(name) + ": " + p.items.length + " карточек витрины — влито в конвейер");
  updatePasteHint();
  window.__fsDebug = makeDebugHook();
  onSourceArrived(pg);
  return true;
}

// ---- вкладка-почтальон: универсальный транспорт выдачи ------------------------
// Букмарклет навигирует вкладку выдачи на наш сайт с данными в адресе
// (#fsRelay=…). Эта копия страницы: расшифровывает payload, передаёт его
// агрегатору в другой вкладке через BroadcastChannel (тот же origin — COOP
// не мешает) и закрывается, если была открыта скриптом. COOP Google/Яндекса/
// Bing рвёт window.opener, но навигации и BroadcastChannel он не запрещает.
var RELAY_PAUSE_MS = 900;   // пауза на релее «Шаттла» перед следующим источником
var relayLost = false;     // вкладка шла с маркером шаттла, а очередь не получила
var relayLoaded = false;   // эта загрузка страницы — адрес-релей (данные в #fsRelay=…)
var relayChannel = ("BroadcastChannel" in window) ? new BroadcastChannel("fs-relay") : null;
if (relayChannel){
  relayChannel.onmessage = function(ev){
    var p = ev.data;
    if (!p || typeof p !== "object") return;
    if (p.fsShuttleDone){ shuttleDone(p.fsShuttleDone); return; }
    if (p.fsShuttleLost){ shuttleLost(); return; }
    if (p.fsBridge !== 1 || !FB.validatePayload(p)) return;
    addLog("релей: вкладка-почтальон передала выдачу " + esc(engineName(p.src)));
    acceptBridgePayload(p, "BroadcastChannel");
  };
}
// шаттл прошёл всю очередь (сообщение от релея в его вкладке)
function shuttleDone(msg){
  if (!state.shuttle || (msg && msg.sid && msg.sid !== state.shuttle.sid)){
    addLog("шаттл другого поиска прошёл очередь — не мешаю текущему поиску");
    return;
  }
  state.shuttle.done = true;
  addLog("шаттл: очередь источников пройдена — вкладка закрывается сама");
  renderStatus();
  if (state.searching && passSettled()) finishSearch();
}
// вкладка шаттла не получила копию очереди (хранилище вкладки недоступно):
// оставшиеся источники честно становятся кнопками «вкладкой»
function shuttleLost(){
  if (!state.shuttle || state.shuttle.done || state.shuttle.lost) return;
  state.shuttle.lost = true;
  addLog("шаттл: вкладка не получила очередь — остальные источники открой кнопками в панели", "warn");
  state.queue.forEach(function(id){
    if (!settled(id)) state.autos[id] = { state: "err", msg: "шаттл потерял очередь", blocked: true };
  });
  renderChips();
  renderStatus();
  // поиск не завершаем сами: оставшиеся источники стали кнопками, и строка
  // статуса говорит, что делать. Итог соберётся кнопкой «собрать итог» или по
  // первому отчёту из вкладки, которую пользователь открыл вручную
}
function handleRelayHash(){
  var m = /(?:^|&)[?]?fsRelay=([A-Za-z0-9_-]+)/.exec(location.hash.slice(1));
  if (!m) return;
  relayLoaded = true;   // адрес обработчик вычистит ниже — факт загрузки-релея помним здесь
  var payload = null, srcName = "?";
  try {
    payload = JSON.parse(FS.b64ToUtf8(m[1]));   // base64url без заполнения
    srcName = engineName(payload && payload.src);
  } catch(e){
    addLog("релей: не удалось расшифровать данные — " +
      esc(String(e && e.stack || e).split("\n").slice(0, 2).join(" | ").slice(0, 180)), "bad");
    return;
  }
  if (!payload || !FB.validatePayload(payload)){
    addLog("релей: payload не распознан", "warn");
    return;
  }
  // 1) главное: отдать агрегатору в другой вкладке (BroadcastChannel, тот же origin)
  var delivered = false;
  try {
    if (relayChannel){ relayChannel.postMessage(payload); delivered = true; }
  } catch(e){
    addLog("релей: BroadcastChannel не прошёл — " + esc(String(e && e.message || e).slice(0, 80)), "warn");
  }
  // 1а) «Шаттл»: эта вкладка идёт по очереди источников — отметить источник и
  // вести вкладку к следующему (или закрыть после последнего)
  if (shuttleTransit(payload, /(?:^|&)fsh=1(?:&|$)/.test(location.hash.slice(1)))) return;
  // 2) показать здесь же (file:// без агрегатора) — сбой не влияет на передачу
  try {
    if (!state.searching && !state.finalized){
      addLog("релей: принята выдача " + esc(srcName) + " (вкладка-почтальон)");
      if (!state.query && payload.q){
        state.query = String(payload.q).trim();
        if (state.query){ $("q").value = state.query; ensureQuery(false); }
      }
      if (Array.isArray(payload.items) && payload.items.length){
        if (payload.src === "shop") absorbShop(payload, null);
        else absorbItems(payload.src, payload.items, "вкладка");
      }
      else if (payload.html)
        ingest(String(payload.html), "relay");
      if (payload.ai && payload.ai.text)
        pushAiAnswer(payload.ai.src || payload.src, String(payload.ai.text), !!payload.ai.guess);
    } else {
      acceptBridgePayload(payload, "релей #hash");
    }
  } catch(e){
    addLog("релей: локальный показ не удался (данные уже переданы) — " +
      esc(String(e && e.stack || e).split("\n").slice(0, 2).join(" | ").slice(0, 180)), "warn");
  }
  // чистим адрес, чтобы сброс/обновление не вливали отчёт повторно (есть и дедуп по ts)
  try { history.replaceState(null, "", location.pathname + location.search); } catch(e){}
  // закрываем окно ВСЕГДА, а не только при history.length > 1: после location.replace
  // у него одна запись истории, а по правилам браузеров окно можно закрыть, если
  // оно открыто скриптом ИЛИ история состоит из одной записи. Прежнее условие как
  // раз пропускало этот случай — окна-почтальоны и оставались открытыми.
  setTimeout(function(){ try { window.close(); } catch(e){} }, 250);
  setTimeout(function(){
    try { window.close(); } catch(e){}
    if (window.closed) return;
    // браузер всё же не дал (флаг «открыто скриптом» потерялся при COOP-переходе) —
    // честная подсказка вместо тихого зомби-окна
    document.title = "✓ передано — окно можно закрыть (Ctrl+W)";
    var msg = delivered ?
      "✓ выдача <b>" + esc(srcName) + "</b> передана на вкладку агрегатора" : "выдача показана здесь";
    if (relayLost && delivered)
      msg = "✓ выдача <b>" + esc(srcName) + "</b> передана, но очередь «Шаттла» не дошла до этой вкладки" +
        "<div class='rd-sub'>остальные источники открой кнопками на вкладке агрегатора</div>";
    if (document.documentElement.classList.contains("relay-mode")){
      // экран релея: главная страница скрыта (relay-mode) — текст показываем там
      relayDash(msg + "<div class='rd-sub'>вкладку можно закрыть — <b>Ctrl+W</b></div>");
    } else {
      courier(msg + ". Закрой это окно — <b>Ctrl+W</b> (браузер не позволяет странице закрыть саму себя после перехода с поисковика)");
    }
  }, 800);
}
handleRelayHash();
window.addEventListener("hashchange", handleRelayHash);

// ---- релей-транзит «Шаттла» (этап 2) -------------------------------------------
// Вкладка-шаттл после закладки попадает сюда. Очередь лежит в sessionStorage
// этой вкладки (копия открывателя — она остаётся для нашего происхождения при
// любых переходах на чужие). Отмечаем источник пройденным и ведём вкладку к
// следующему; после последнего — «готово» и закрытие. Очередь в хранилище и есть
// признак шаттла: адрес источника сайт мог переписать, а копия — нет.
// Возвращает true, только если это шаттл с очередью; вкладка без очереди
// (открыта вручную) — обычный релей, как раньше.
function relayBar(pr){
  var pct = pr.total ? Math.round(100 * pr.done / pr.total) : 0;
  return "<div class='rd-bar' role='progressbar' aria-valuemin='0' aria-valuemax='" + pr.total +
         "' aria-valuenow='" + pr.done + "'><i style='width:" + pct + "%'></i></div>";
}
function relayDash(html){
  var box = $("relayDash");
  if (box){ box.innerHTML = html; box.hidden = false; }
}
function closeRelayTab(){
  try { window.close(); } catch(e){}
  return window.closed;
}
function shuttleTransit(payload, flagged){
  var sh = Sh ? Sh.load() : null;
  // источник отчёта в терминах очереди: магазин из реестра — «shop:<хост>»
  var pid = (payload.src === "shop" && FR) ? "shop:" + FR.normHost(payload.host) : payload.src;
  // копия очереди могла остаться в хранилистве вкладки, открытой со страницы
  // позже (запасная ссылка, кнопки источников): шаттл — только если отчёт
  // пришёл от источника из этой очереди, иначе вкладка — обычный релей
  var foreign = !!(sh && !sh.entries.some(function(e){ return e.id === pid; }));
  if (foreign){
    addLog("релей: очередь в хранилище от другого поиска (в ней нет источника «" +
      esc(engineName(pid)) + "») — вкладка идёт обычным путём", "warn");
  }
  if (!sh || foreign){
    // вкладку открыли как шаттл, а копию очереди она не получила: агрегатор
    // узнает об этом и отдаст остальные источники кнопками. Чужую очередь
    // (foreign) потерей не считаем — она не от этого поиска
    if (flagged && !foreign){
      addLog("релей: флаг шаттла есть, очереди в хранилище нет — сообщаю агрегатору", "warn");
      relayLost = true;
      try { if (relayChannel) relayChannel.postMessage({ fsShuttleLost: 1 }); } catch(e){}
    }
    return false;
  }
  var srcName = engineName(pid);
  Sh.markDone(sh, pid);
  Sh.save(sh);
  var pr = Sh.progress(sh);
  var next = Sh.nextEntry(sh, pid);
  // адрес чистим всегда: обновление вкладки не должно вливать отчёт повторно
  try { history.replaceState(null, "", location.pathname + location.search); } catch(e){}
  if (next){
    addLog("шаттл: " + esc(srcName) + " передан (" + pr.done + " из " + pr.total + ") → " + esc(engineName(next.id)));
    relayDash("✓ <b>" + esc(srcName) + "</b> передан — " + pr.done + " из " + pr.total +
      "<div class='rd-sub'>следующий источник: <b>" + esc(engineName(next.id)) + "</b></div>" + relayBar(pr));
    setTimeout(function(){ location.replace(next.url); }, RELAY_PAUSE_MS);
    return true;
  }
  // последний источник: говорим агрегатору, что очередь пройдена, и закрываемся
  try { if (relayChannel) relayChannel.postMessage({ fsShuttleDone: { sid: sh.sid } }); } catch(e){}
  Sh.clear();
  addLog("шаттл: " + esc(srcName) + " передан — очередь пройдена (" + pr.done + " из " + pr.total + ")");
  document.title = "✓ готово — вкладку можно закрыть";
  relayDash("✓ все источники переданы (" + pr.done + " из " + pr.total + ")" +
    "<div class='rd-sub'>итог — на вкладке «честный поиск товаров»; эта вкладка закроется сама</div>" + relayBar(pr));
  setTimeout(closeRelayTab, 300);
  setTimeout(function(){
    if (closeRelayTab()) return;
    // браузер не дал (вкладку открыли вручную) — честная подсказка
    relayDash("✓ все источники переданы (" + pr.done + " из " + pr.total + ")" +
      "<div class='rd-sub'>итог — на вкладке «честный поиск товаров». Вкладку можно закрыть — <b>Ctrl+W</b></div>" + relayBar(pr));
  }, 1600);
  return true;
}

// ИИ-ответ поисковика — отдельная сводка в технической панели, в карточки
// товаров не попадает
function pushAiAnswer(src, text, guess){
  var key = src + "|" + normQ(text).slice(0, 80);
  for (var i = 0; i < state.aiAnswers.length; i++)
    if (state.aiAnswers[i].key === key) return;
  state.aiAnswers.push({ src: src, text: text, guess: guess, ts: Date.now(), key: key });
  addLog("🤖 ИИ-ответ " + esc(engineName(src)) + " принят" + (guess ? " (эвристика)" : ""));
  renderAiCards();
}
function renderAiCards(){
  var box = $("aiBox");
  if (!box) return;
  box.innerHTML = state.aiAnswers.slice().reverse().map(function(a){
    return "<div class='ai-card'>" +
      "<div class='shop'>🤖 ИИ-ответ · " + esc(engineName(a.src)) + (a.guess ? " (найден эвристикой)" : "") + "</div>" +
      "<div class='aitext'>" + esc(String(a.text || "").slice(0, 1200)) + "</div>" +
      "<div class='meta'>сводка поисковика с твоей вкладки, а не предложение товара — в медиану рынка не входит</div></div>";
  }).join("");
  box.hidden = !state.aiAnswers.length;
  updatePanelSummary();
}
// счётчики в заголовке технической панели: что там лежит, не открывая её
function updatePanelSummary(){
  var s = $("techSum");
  if (!s) return;
  var parts = [];
  if (state.staleVersion) parts.push("вышла версия " + state.staleVersion + " — обновите страницу");
  if (state.aiAnswers.length) parts.push("ИИ-ответы: " + state.aiAnswers.length);
  if (state.lastFilter && state.lastFilter.hidden.length) parts.push("скрыто с причинами: " + state.lastFilter.hidden.length);
  s.textContent = parts.length ? "· " + parts.join(" · ") : "";
}

// ---- стадии ①-⑥ --------------------------------------------------------------
var STAGES = [
  { n: 1, key: "query",   label: "запрос и перевод" },
  { n: 2, key: "paste",   label: "поисковики (твои окна)" },
  { n: 3, key: "compare", label: "сравнение выдач" },
  { n: 4, key: "product", label: "карточки товаров" },
  { n: 5, key: "shops",   label: "магазины напрямую (твой IP)" },
  { n: 6, key: "result",  label: "фильтр и итог" }
];
var stageEls = {};
function buildStages(){
  var prog = $("prog");
  prog.innerHTML = ""; stageEls = {};
  STAGES.forEach(function(s){
    var d = document.createElement("div");
    d.className = "stage";
    d.innerHTML = "<div class='num'>" + s.n + "</div><div class='lbl'>" + esc(s.label) + "</div><div class='det'></div>";
    prog.appendChild(d);
    stageEls[s.n] = { row: d, det: d.querySelector(".det") };
  });
  prog.hidden = false;
}
function stage(n, cls){
  var e = stageEls[n]; if (!e) return;
  e.row.classList.remove("active", "done", "skip", "error");
  if (cls) e.row.classList.add(cls);
}
function det(n, html){
  var e = stageEls[n]; if (e) e.det.innerHTML = html;
}
function detLine(n, html){
  var e = stageEls[n]; if (!e) return;
  var d = document.createElement("div");
  d.className = "evline"; d.innerHTML = html;
  e.det.appendChild(d);
  // принцип «текущих работ»: старое не копим — последние три строки,
  // текущее состояние видно без листания (живой тест 3.16)
  while (e.det.children.length > 3) e.det.removeChild(e.det.firstChild);
}

// ---- чипы источников ----------------------------------------------------------
// статус источников текущего поиска (очередь из плана); остальные поисковики и
// площадки — запасные кнопки в той же технической панели
function renderChips(){
  var box = $("chips");
  var html = "";
  state.queue.forEach(function(id){
    if (state.pastedIds.indexOf(id) >= 0){
      html += "<span class='chip ok'>" + esc(engineName(id)) + " ✓</span>";
      return;
    }
    var a = state.autos[id];
    if (a && a.state === "wait"){
      var via = state.channel === "extension" ? " — расширение ждёт выдачу…" :
                (state.channel === "shuttle" ? " — шаттл ждёт закладку…" :
                 state.channel === "helper" ? " — помощник зайдёт…" : " — жду окно…");
      html += "<span class='chip wait'>" + esc(engineName(id) + via) + "</span>";
      return;
    }
    if (a && a.state === "ok"){
      html += "<span class='chip ok'>" + esc(engineName(id) + ": " + a.n) + "</span>";
      return;
    }
    // err или ещё не начинали: кнопка «вкладкой» (с расширением вкладку откроет оно)
    var why = a && a.msg ? String(a.msg).slice(0, 24) : "открыть окно";
    html += "<button type='button' class='chip btn' data-engine='" + id +
            "' title='" + esc(why + " — окно с твоим запросом; там жми закладку «📨 в фильтр»") + "'>" +
            esc(engineName(id) + " — вкладкой") + "</button>";
  });
  // площадки вне очереди — кнопки (открываем по желанию — оттуда приходят цены)
  MARKET_IDS.forEach(function(id){
    if (state.queue.indexOf(id) >= 0) return;
    var got = state.pastedIds.indexOf(id) >= 0;
    var cls = "chip btn" + (got ? " ok" : "");
    var lbl = engineName(id) + (got ? " ✓" : " — цены");
    html += "<button type='button' class='" + cls + "' data-engine='" + id + "'>" + esc(lbl) + "</button>";
  });
  // прочие поисковики — запасные источники
  TAB_ENGINES.forEach(function(id){
    if (state.queue.indexOf(id) >= 0 || MARKET_IDS.indexOf(id) >= 0) return;
    html += "<button type='button' class='chip btn dim' data-engine='" + id + "' title='запасной источник — тем же запросом'>" +
            esc(engineName(id) + " — ещё") + "</button>";
  });
  box.innerHTML = html;
  box.hidden = false;
  Array.prototype.forEach.call(box.querySelectorAll("button[data-engine]"), function(b){
    b.addEventListener("click", function(){ openEngineTab(b.getAttribute("data-engine")); });
  });
}

// ---- строка статуса: единственный видимый служебный текст ----------------------
// всё остальное (журнал, стадии, чипы, причины скрытия) — в технической панели
function renderStatus(){
  var c = $("courier");
  if (!c) return;
  renderNowWorks();   // «текущие работы» — живой вид, обновляется вместе со статусом
  var lf = state.lastFilter;
  var parts = [];
  if (state.searching){
    var got = state.queue.filter(sourceArrived).length;
    parts.push("ищу <b>" + esc(state.query) + "</b>: пришло " + got + " из " + state.queue.length +
      " источников" + (state.plan && state.plan.layoutFixed ? " (раскладка исправлена: «" + esc(state.plan.layoutFixed) + "»)" : ""));
    if (state.channel === "shuttle") parts.push(shuttleLine());
    if (state.channel === "helper") parts.push(helperLine());
    // авто-шаг лестницы виден в строке статуса и отменяем одной кнопкой
    // прямо отсюда (3.18): «искал мягче — вот что нашлось» не должен быть
    // сюрпризом, который нельзя остановить
    if (state.autoStepped && state.plan && state.plan.ladder && state.plan.ladder.ru[state.ladderStep]){
      parts.push("мало карточек — искал мягче сам: «" + esc(state.plan.ladder.ru[state.ladderStep].q) +
        "» — <button type='button' class='sbtn ghost' data-act='stopstep'>остановить</button>");
    }
  } else if (lf){
    parts.push("основных карточек: <b>" + lf.main.length + "</b> · похожих: " + lf.similar.length +
      " · скрыто с причинами: " + lf.hidden.length);
  }
  if (state.note) parts.push(state.note);
  if (state.stepOffered != null && state.plan){
    var st = state.plan.ladder.ru[state.stepOffered];
    parts.push("основных предложений с ценой меньше трёх — смягчить запрос: <button type='button' class='sbtn' data-act='step'>" +
      "шаг " + (state.stepOffered + 1) + " из " + state.plan.ladder.ru.length + " — «" + esc(st ? st.name : "") + "»</button>");
  }
  // поправка запроса от поисковика: с помощником по ней он ищет сам, без него — кнопка
  if (state.corrected){
    if (state.channel === "helper")
      parts.push("поисковик поправил запрос: <b>«" + esc(state.corrected) + "»</b> — помощник ищет и по ней");
    else
      parts.push("поисковик поправил запрос: <b>«" + esc(state.corrected) + "»</b> — <button type='button' class='sbtn' data-act='corrected'>искать с поправкой</button>");
  }
  if (followJob) parts.push("дополнительно: " + esc(followJob.job.label) +
    (followJob.job.purpose === "reviews" ? " на «" + esc(followJob.job.q.replace(/^отзывы\s+/, "")) + "»" : " — «" + esc(followJob.job.q) + "»"));
  // единственная видимая подсказка для новичка: как передать выдачу (один раз,
  // пока в этом браузере не пришла ни одна выдача и нет расширения-моста —
  // с ним передавать нечего, вкладки отчитываются сами); в приложении
  // настраивать нечего — помощник уже работает
  if (!state.extMode && !state.appMode && !payloadSeen())
    parts.push("первый раз здесь: <button type='button' class='sbtn ghost' data-act='setup'>как передать выдачу — 1 минута</button>");
  c.innerHTML = parts.map(function(p){ return "<span>" + p + "</span>"; }).join(" ");
  c.hidden = !parts.length;
}
var PAYLOAD_SEEN_KEY = "fsPayloadSeen";
function payloadSeen(){
  try { return !!localStorage.getItem(PAYLOAD_SEEN_KEY); } catch(e){ return false; }
}
function markPayloadSeen(){
  try { localStorage.setItem(PAYLOAD_SEEN_KEY, "1"); } catch(e){}
}
// открыть техническую панель на разделе настройки
function openSetup(){
  var t = $("tech"), bo = $("bridgeOff");
  if (t) t.open = true;
  if (bo) bo.hidden = false;
  if (bo && bo.scrollIntoView) bo.scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---- курьер-подсказка ----------------------------------------------------------
// заметка в строке статуса (что сделать пользователю); пустая строка убирает её
function courier(html){
  state.note = html || "";
  renderStatus();
}

// ---- ① запрос: план (намерение, сущности, тексты, лестница) и запасной перевод --
function ensureQuery(auto){
  if (!state.query) state.query = ($("q").value || "").trim();
  if (!state.query && auto) return false;
  if (state.query){
    // план строится один раз на строку запроса; лестница — с первого шага.
    // Магазины реестра (3.12) — в плане: реестр меняется — план перестроится
    if (FP && (!state.plan || state.plan.raw !== state.query)){
      state.plan = FP.buildPlan(state.query, { registry: state.registry, country: state.country });
      state.ladderStep = 0; state.stepOffered = null;
    }
    var tr = FC.translateQuery(state.query);
    state.translated = tr;
    stage(1, "done");
    det(1, "«" + esc(state.query) + "»" +
      (state.plan && state.plan.layoutFixed ? " → раскладка: <b>" + esc(state.plan.layoutFixed) + "</b>" : "") +
      (tr.translated ? " → запасной перевод: <b>" + esc(tr.query) + "</b>" : ""));
    renderPlan();
  }
  return !!state.query;
}

// журнал плана в технической панели: что именно поедет в каждый источник
function renderPlan(){
  var box = $("planBox");
  if (!box || !FP) return;
  var p = state.plan;
  if (!p){ box.innerHTML = ""; box.hidden = true; return; }
  var cur = Math.min(state.ladderStep, p.ladder.ru.length - 1);
  var html = FP.describePlan(p).map(function(r){
    return "<div class='pl'><span class='k'>" + esc(r[0]) + "</span><span class='v'>" + esc(r[1]) + "</span></div>";
  }).join("");
  html += "<div class='pl'><span class='k'>текущий шаг</span><span class='v'>" + (cur + 1) + " из " + p.ladder.ru.length +
    " — " + esc(p.ladder.ru[cur] ? p.ladder.ru[cur].name : "") + "</span></div>";
  if (p.shoppingUrl)
    html += "<div class='pl'><span class='k'>Google Shopping, фильтр цены</span><span class='v'><a href='" + esc(p.shoppingUrl) +
      "' target='_blank' rel='noopener noreferrer'>проверить вручную (этап 0)</a> — сама страница адрес не открывает</span></div>";
  box.innerHTML = html;
  box.hidden = false;
  renderDialectLinks();
}

// ссылки проверки диалектов (этап 0): адреса второй волны по текущему плану.
// Параметры P6/P8/P11 в адреса поиска страница не встраивает — их эффект
// измеряется вручную; отметки — только в localStorage этого браузера
function renderDialectLinks(){
  var box = $("dialect");
  if (!box) return;
  var p = state.plan;
  var en = p ? p.queries.en : "", ru = p ? p.queries.ru : "";
  var pad = function(n){ return (n < 10 ? "0" : "") + n; };
  var ymd = function(d){ return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()); };
  var nowD = new Date();
  var yearAgo = new Date(nowD.getFullYear() - 1, nowD.getMonth(), nowD.getDate());
  var lit = ru.split(/\s+/).filter(function(w){ return w && w.charAt(0) !== "-"; })
    .map(function(w){ return "!" + w; }).join(" ");
  var G = "https://www.google.com/search?q=" + encodeURIComponent(en);
  var Y = "https://yandex.ru/search/?text=" + encodeURIComponent(ru);
  var urls = {
    p6g: en ? G + "&hl=ru&gl=RU" : "",
    p6y: ru ? Y + "&lr=213" : "",
    p8g: en ? G + "&tbs=qdr:y" : "",
    p8y: ru ? Y + "&date:" + ymd(yearAgo) + ".." + ymd(nowD) : "",
    p11g: en ? G + "&nfpr=1&tbs=li:1" : "",
    p11y: lit ? "https://yandex.ru/search/?text=" + encodeURIComponent(lit) : ""
  };
  Array.prototype.forEach.call(box.querySelectorAll("[data-dialect-link]"), function(a){
    var u = urls[a.getAttribute("data-dialect-link")];
    if (u){
      a.href = u; a.title = u;
      a.classList.remove("dim");
    } else {
      a.removeAttribute("href"); a.title = "сначала введи запрос";
      a.classList.add("dim");
    }
  });
}

// ---- этап 0: контрольные запросы и проверка диалектов ---------------------------
// тридцать запросов с готовым планом; клик подставляет запрос и запускает поиск
function renderControl(){
  var box = $("ctl");
  if (!box || !FP) return;
  box.innerHTML = FP.CONTROL_QUERIES.map(function(c, i){
    var p = FP.buildPlan(c.q);
    return "<div class='ctl'><span class='n'>" + (i + 1) + "</span>" +
      "<button type='button' class='lnk' data-q='" + esc(c.q) + "' title='подставить и искать'>" + esc(c.q) + "</button>" +
      "<span class='v'>" + esc(p.intentRu) + " · " + esc(p.sources.map(engineName).join(", ")) +
      " · Яндекс: «" + esc(p.queries.ru) + "»</span></div>";
  }).join("");
}
// отметки «сработало / не сработало» по параметрам второй волны — только в
// localStorage этого браузера; никуда не отправляются
var DIALECT_KEY = "fsDialect";
function dialectMarks(){
  try { return JSON.parse(localStorage.getItem(DIALECT_KEY) || "{}") || {}; } catch(e){ return {}; }
}
function markDialect(id, ok){
  var m = dialectMarks();
  m[id] = { ok: !!ok, at: new Date().toISOString() };
  try { localStorage.setItem(DIALECT_KEY, JSON.stringify(m)); } catch(e){}
  renderDialectMarks();
}
function renderDialectMarks(){
  var box = $("dialect");
  if (!box) return;
  var m = dialectMarks();
  Array.prototype.forEach.call(box.querySelectorAll("[data-dialect]"), function(row){
    var st = row.querySelector(".st");
    if (!st) return;
    var v = m[row.getAttribute("data-dialect")];
    st.textContent = v ? (v.ok ? "✓ сработало" : "✗ не сработало") : "не проверено";
    st.className = "st " + (v ? (v.ok ? "ok" : "bad") : "");
  });
}
function appVersion(){
  var m = document.querySelector('meta[name="you-market-version"]');
  return m ? m.getAttribute("content") : "";
}
// отчёт этапа 0: план, карточки трёх вердиктов с причинами и метрики таблицы 5.
// Скачивается файлом на диск пользователя — телеметрии нет
function buildReport(){
  var p = state.plan;
  var lf = state.lastFilter || { main: [], similar: [], hidden: [], step: 0 };
  var pack = function(list){
    return list.map(function(g){
      return { title: g.title, url: g.url, verdict: g.verdict || "hidden", reason: g.reason || "",
               why: g.why || [], score: g.score, max: g.max, price: g.price || null, currency: g.currency || null };
    });
  };
  var main = pack(lf.main), similar = pack(lf.similar), hidden = pack(lf.hidden);
  var e = p && p.entities;
  var buying = !!(p && (p.intent === "buy" || p.intent === "used"));
  var bmDefined = !!(e && e.brand && e.model);
  var bmOk = bmDefined ? lf.main.filter(function(g){ return brandModelIn(e, g.title); }).length : null;
  var noise = buying ? lf.main.filter(function(g){ return FP.INFO_RE.test(g.title); }).length : null;
  var metrics = {
    "основных карточек": main.length,
    "похожих": similar.length,
    "скрыто с причинами": hidden.length,
    "основных с брендом и моделью, %": bmDefined ? Math.round(100 * bmOk / Math.max(main.length, 1)) : null,
    "информационного шума среди основных, %": buying ? Math.round(100 * noise / Math.max(main.length, 1)) : null,
    "запросов со словами бюджета в тексте запроса": p ? (/до |тысяч|тыс\b/.test(p.queries.ru + " " + p.queries.en) ? 1 : 0) : null,
    "источников на поиск": p ? p.sources.length : null
  };
  var report = {
    service: "you.market", version: appVersion(), generatedAt: new Date().toISOString(),
    stage: "этап 0 — диагностический прогон", query: state.query, ladderStep: state.ladderStep,
    plan: p ? { intent: p.intentRu, layoutFixed: p.layoutFixed, queries: p.queries, sources: p.sources,
                ladder: p.ladder, budget: e.budget, shoppingUrl: p.shoppingUrl } : null,
    metrics: metrics, metricTargets: { "основных с брендом и моделью, %": "≥ 90",
      "информационного шума среди основных, %": "≤ 10",
      "запросов со словами бюджета в тексте запроса": "0", "источников на поиск": "3–4" },
    cards: { main: main, similar: similar, hidden: hidden },
    pages: state.pages.map(function(pg){ return { source: pg.name, query: pg.query, items: pg.items.length, via: pg.via, block: pg.block }; }),
    dialectMarks: dialectMarks(),
    control: FP ? FP.CONTROL_QUERIES.map(function(c){
      var cp = FP.buildPlan(c.q);
      return { kind: c.kind, q: c.q, intent: cp.intentRu, sources: cp.sources, queries: cp.queries,
               ladderRu: cp.ladder.ru.map(function(s){ return s.q; }) };
    }) : []
  };
  download("you-market-report-" + new Date().toISOString().slice(0, 10) + ".json",
           JSON.stringify(report, null, 2), "application/json");
  addLog("отчёт этапа 0 выгружен: основных " + main.length + ", похожих " + similar.length + ", скрытых " + hidden.length);
}

// ---- ② источники: вкладки / вставка / файл / буфер / релей --------------------
// суффикс канала в имени источника, когда страница разобрана из отчёта вкладки
function viaLabel(via){ return via === "relay" ? " (вкладка/буфер)" : ""; }
function addPage(html, via, forcedId){
  var src = FS.detectSource(html);
  if (forcedId){
    src = { id: forcedId, name: engineName(forcedId) + viaLabel(via), query: state.query };
  }
  var items = [];
  var block = FS.detectBlock(html);
  var isProductPage = false;

  if (!forcedId && src.id === "unknown"){
    var card = FS.productHtmlToOffer("", html, []);
    if (card.title && (card.price || card.notProductPage === undefined)){
      isProductPage = !card.notProductPage;
    }
  }
  // forcedId — html пришёл отчётом вкладки (вставка и файл приходят без него):
  // источник известен заранее и разбирается его парсером
  if (src.id !== "unknown") items = FS.parseBySource(forcedId || src.id, html);

  var page = {
    name: src.name, id: src.id, query: src.query, items: items,
    via: via, block: block, isProductPage: isProductPage, html: html
  };
  state.pages.push(page);
  window.__fsDebug = makeDebugHook();   // отладочный хук: window.__fsDebug().pages / .ai

  if (!forcedId && src.query && !state.query){
    state.query = src.query;
    $("q").value = src.query;
    addLog("запрос подхвачен из вставки: «" + esc(src.query) + "» (" + esc(src.name) + ")");
  }

  if (stageEls[2] && !state.finalized) stage(2, "active");
  if (block){
    detLine(2, "<span class='bad'>✗ " + esc(src.name) + ": " + esc(block) + "</span>");
    addLog(esc(src.name) + ": страница-заглушка (" + esc(block) + ")", "bad");
  } else if (isProductPage){
    detLine(2, "• карточка товара — пойдёт в стадию ④");
    addLog("вставлена карточка товара");
  } else if (items.length){
    detLine(2, "✓ " + esc(src.name) + ": " + items.length + " результатов");
    addLog(esc(src.name) + ": распознано " + items.length + " результатов");
  } else {
    detLine(2, "<span class='warn'>• " + esc(src.name) + ": результаты не распознаны — вёрстка могла измениться</span>");
    addLog(esc(src.name) + ": 0 результатов (вёрстка не распознана)", "warn");
  }
  updatePasteHint();
  return page;
}

// готовые результаты (от букмарклета/скрипта): влить в конвейер
// отладочный хук для обоих путей приёма (вставка страницы и payload-релей):
// window.__fsDebug().pages — страницы с первыми items (цена/происхождение цены)
function makeDebugHook(){
  return function(){
    return { pages: state.pages.map(function(p){
      return { id: p.id, via: p.via, n: p.items.length, block: p.block,
               items: p.items.slice(0, 3).map(function(it){
                 return { t: String(it.title || "").slice(0, 40), price: it.price != null ? it.price : null,
                          via: it.priceVia || null, st: it.sourceType || null }; }),
               head: String(p.html || "").slice(0, 400), html: String(p.html || "") };
    }), ai: state.aiAnswers,
      searching: state.searching, finalized: state.finalized,
      serpCount: serpCount(), queue: state.queue.slice(),
      query: state.query, translated: state.translated && state.translated.query,
      plan: state.plan ? { intent: state.plan.intent, queries: state.plan.queries, sources: state.plan.sources,
                           ladderStep: state.ladderStep, urls: state.plan.urls } : null,
      ladderStep: state.ladderStep, stepOffered: state.stepOffered,
      lastFilter: state.lastFilter ? { main: state.lastFilter.main.length, similar: state.lastFilter.similar.length,
                                       hidden: state.lastFilter.hidden.length } : null,
      channel: state.channel, channelWhy: state.channelWhy, userjs: state.userjs, extMode: state.extMode,
      appMode: state.appMode, appVersion: state.appInfo ? (state.appInfo.v || "") : "",
      shuttle: state.shuttle ? { done: !!state.shuttle.done, lost: !!state.shuttle.lost, link: state.shuttle.link || "" } : null,
      helperReady: state.helperReady,
      helperBrowser: state.helperInfo && state.helperInfo.browser ? (state.helperInfo.browser.name || "") + (state.helperInfo.browser.version ? " " + state.helperInfo.browser.version : "") : "",
      helper: state.helper ? { sid: state.helper.sid, after: state.helper.after, total: state.helper.total, current: state.helper.current } : null,
      autos: JSON.parse(JSON.stringify(state.autos)) };
  };
}

function absorbItems(src, items, label, page, meta){
  if (!stageEls[1]) buildStages();
  // страховка цены: старые букмарклеты/скрипты-мосты шлют payload без цены —
  // вынимаем из заголовка/сниппета сами (та же логика, что в bridge-lib v8),
  // помечая «≈ из выдачи»; новые скрипты шлют цену готовой и эта ветка молчит
  items.forEach(function(it){
    if (it.price != null) return;
    var p = FS.priceFromText(it.title, it.snippet);
    if (p){ it.price = p.price; it.currency = p.currency; it.priceVia = "snippet"; }
  });
  var pg = page || 1;
  var pageEl = { id: src, name: engineName(src) + " (" + label + ")", query: state.query,
                 items: items, via: "relay", block: null, isProductPage: false, html: "",
                 page: pg, variant: (meta && meta.variant) || "" };
  state.pages.push(pageEl);
  markPayloadSeen();   // выдача дошла — подсказка «как передать выдачу» больше не нужна
  if (stageEls[2] && !state.finalized) stage(2, "active");
  // вторая страница выдачи — ещё N результатов того же источника
  pageEl.aux = !!(meta && meta.aux);   // дополнительный проход (поправка, вариант): счётчик источника не меняет
  detLine(2, "✓ " + esc(pageEl.name) + (pg > 1 ? ", страница " + pg : "") + ": " + items.length + " результатов");
  addLog(esc(pageEl.name) + ": " + items.length + " результатов — влито в конвейер");
  updatePasteHint();
  window.__fsDebug = makeDebugHook();
  onSourceArrived(pageEl);
  return pageEl;
}

// payload скрипт-моста из текста (буфер/Ctrl+V/файл)
function absorbFromText(t, label){
  if (!t) return false;
  var s = String(t).trim();
  if (s[0] !== "{") return false;
  try {
    var j = JSON.parse(s);
    if (!j || j.fsBridge !== 1 || !FB.validatePayload(j)) return false;
    acceptBridgePayload(j, "буфер/" + label);
    return true;
  } catch(e){ return false; }
}

function handlePasteEvent(e){
  var dt = e && e.clipboardData;
  if (!dt) return;
  var txt = dt.getData("text/plain");
  if (txt && /^\s*\{/.test(txt) && txt.indexOf("fsBridge") >= 0){
    if (absorbFromText(txt, "Ctrl+V")) e.preventDefault();
    return;
  }
  var html = dt.getData("text/html");
  if (html && /<a\s|<html|<!doctype/i.test(html)){
    e.preventDefault();
    ingest(html, "paste");
    return;
  }
  if (txt && /<(a|html|body|meta|script|link)\b/i.test(txt) && txt.length > 500){
    e.preventDefault();
    ingest(txt, "paste");
  }
}
function handleFiles(files){
  Array.prototype.slice.call(files).forEach(function(f){
    if (f.size > 30 * 1024 * 1024){ addLog("файл " + esc(f.name) + " больше 30 МБ — пропущен", "warn"); return; }
    var r = new FileReader();
    r.onload = function(){ var t = String(r.result); if (!absorbFromText(t, "файл")) ingest(t, "file"); };
    r.onerror = function(){ addLog("не прочитался файл " + esc(f.name), "bad"); };
    r.readAsText(f, "utf-8");
  });
}
function ingest(html, via){
  if (!stageEls[1]) buildStages();
  ensureQuery(true);
  var page = addPage(html, via);
  onSourceArrived(page);
}

// кнопка «забрать из буфера» — настоящий permission-запрос браузера
function grabClipboard(){
  if (!navigator.clipboard || !navigator.clipboard.readText){
    courier("этот браузер не умеет читать буфер напрямую — просто нажми <kbd>Ctrl+V</kbd> на странице (выдача от букмарклета вставится сама)");
    return;
  }
  addLog("запрашиваю доступ к буферу обмена…");
  navigator.clipboard.readText().then(function(t){
    if (absorbFromText(t, "кнопка буфера")){
      courier("забрал выдачу из буфера — конвейер пересобран");
      addLog("буфер: выдача принята");
    } else {
      courier("в буфере нет выдачи от букмарклета. Открой вкладку выдачи → жми закладку «📨 в фильтр» → вернись сюда");
      addLog("буфер: полезной выдачи нет", "warn");
    }
  }).catch(function(e){
    courier("браузер не дал читать буфер (" + esc(String(e && e.name || "ошибка")) + "). Разреши доступ для этого сайта — или просто вставь <kbd>Ctrl+V</kbd>");
    addLog("буфер: доступ запрещён — " + esc(String(e && e.message || e).slice(0, 60)), "warn");
  });
}

// новое данное → пересобрать конвейер
// ключ источника в очереди: у магазина из реестра — «shop:<хост>»
function sourceKey(page){
  return page.id === "shop" ? "shop:" + ((FR && FR.normHost(page.host)) || String(page.host || "")) : page.id;
}
function onSourceArrived(page){
  var known = (SERP_IDS.concat(MARKET_IDS)).indexOf(page.id) >= 0 || page.id === "shop";
  var key = sourceKey(page);
  // дополнительный проход (поправка запроса, вариант модели) счётчики и отметки
  // источника не меняет: они относятся к основному поиску
  if (page.id && known && !page.aux){
    var prev = state.autos[key];
    var later = (page.page || 1) > 1 && prev && prev.state === "ok";   // вторая страница выдачи
    if (page.block && !page.items.length && !later){
      // страница-заглушка: не «✓», а честная кнопка «вкладкой» с причиной
      state.autos[key] = { state: "err", msg: page.block, blocked: true };
      var i = state.pastedIds.indexOf(page.id);
      if (i >= 0) state.pastedIds.splice(i, 1);
    } else if (page.items.length){
      // источник отчитался распознанными результатами. Для площадки это
      // единственная отметка (её страница в pastedIds не попадает — она не
      // влияет на лестницу запросов); поисковик — ещё и в pastedIds.
      // Результаты второй страницы выдачи прибавляются к первой
      state.autos[key] = { state: "ok", n: (later ? prev.n : 0) + page.items.length };
      if (SERP_IDS.indexOf(page.id) >= 0 && state.pastedIds.indexOf(page.id) < 0)
        state.pastedIds.push(page.id);
    } else if (prev && prev.state === "wait"){
      // страница дошла, но результатов не распознано: не «жду» навсегда, а
      // честная кнопка «вкладкой» с причиной
      state.autos[key] = { state: "err", msg: "результаты не распознаны", blocked: true };
      addLog(esc(engineName(key)) + ": страница дошла, результатов не распознано — можно открыть вкладкой", "warn");
    }
  }
  renderChips();
  renderStatus();
  if (state.searching){
    // две выдачи — итог собирается; все источники прохода отчитались — тоже
    if (serpCount() >= 2 || passSettled()) finishSearch();
  } else if (state.finalized){
    rerunFinal();   // поздний источник (Ozon с ценами, ещё одна вкладка) — пересобрать
  }
}

function serpCount(){
  var seen = {};
  state.pages.forEach(function(p){ if (SERP_IDS.indexOf(p.id) >= 0 && p.items.length) seen[p.id] = 1; });
  return Object.keys(seen).length;
}
// источник текущего поиска отчитался: поисковик — его страница в pastedIds,
// площадка — autos[id] = ok
function sourceArrived(id){
  return state.pastedIds.indexOf(id) >= 0 ||
         !!(state.autos[id] && state.autos[id].state === "ok");
}
// все источники текущего прохода либо прислали выдачу, либо честно отказались
function passSettled(){
  return !state.queue.length || state.queue.every(settled);
}
// поисковики плана (площадки от лестницы не зависят — им всегда рыночный текст)
function planSerpSources(){
  return state.plan ? state.plan.sources.filter(function(id){ return SERP_IDS.indexOf(id) >= 0; }) : [];
}
function maybeFinishOnArrival(){
  var sc = serpCount();
  addLog("конвейер: источников=" + sc + ", searching=" + state.searching +
    ", страниц=" + state.pages.length);
  if (state.searching && sc >= 2) finishSearch();
}

// ---- выбор канала и «Шаттл» (шаг 8, этап 2) -------------------------------------
// «Шаттл» возможен, когда очередь можно положить в sessionStorage вкладки
// (копия уходит новой вкладке при открытии) и вкладку можно открыть скриптом.
// На file:// хранилище страницы не того происхождения, что у сайта релея, — там окна.
function shuttlePossible(){
  if (!Sh || !Ch || location.protocol === "file:") return false;
  return typeof window.open === "function" && Sh.storageOk();
}
// этап 3: проверка помощника на 127.0.0.1 (только по «искать», не при загрузке
// страницы — иначе браузер спросит про локальную сеть у всех). Отвечавший, но
// без браузера помощник не годится. why: "ok" | "timeout" (молчит — возможно,
// браузер ждёт ответа на вопрос о локальной сети) | "error" (нет связи или
// браузер запретил) | "off"
function probeHelper(cb, ms){
  // режим приложения: страницу раздал сам помощник (тот же origin) — он жив,
  // пока отвечает эта страница; проба не нужна (и вопроса о локальной сети нет)
  if (state.appMode){ cb(true, "ok", state.appInfo); return; }
  if (!Ch || !Ch.HELPER.enabled){ cb(false, "off", null); return; }
  var done = false;
  var end = function(ok, why, j){ if (done) return; done = true; cb(ok, why, j || null); };
  try {
    var ctl = new AbortController();
    setTimeout(function(){ try { ctl.abort(); } catch(e){} end(false, "timeout"); }, ms || Ch.HELPER.probeMs);
    fetch(Ch.HELPER.base + "/ping", { mode: "cors", cache: "no-store", signal: ctl.signal })
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(j){
        var ok = !!(j && j.fsHelper && !(j.browser && j.browser.ok === false));
        end(ok, ok ? "ok" : "error", j);
      }, function(){ end(false, "error", null); });
  } catch(e){ end(false, "error", null); }
}
function chooseChannel(){
  if (!Ch){   // модуль каналов не загрузился — расширение, если оно есть, иначе окна
    state.channel = state.extMode ? "extension" : "windows";
    state.channelWhy = "модуль каналов не загрузился";
    return state.channel;
  }
  if (state.appMode){   // приложение: релей и расширение живут на сайте — здесь только помощник
    state.channel = "helper";
    state.channelWhy = "страница работает внутри приложения";
    return state.channel;
  }
  var r = Ch.pick({
    helperEnabled: Ch.HELPER.enabled, helperReady: state.helperReady,
    extensionReady: state.extMode,
    shuttlePossible: shuttlePossible(),
    pref: Ch.pref()
  });
  state.channel = r.channel; state.channelWhy = r.why;
  return r.channel;
}
// запасной канал, когда основной не состоялся (помощник не принял план или
// пропал среди поиска): расширение, если оно подключено, — иначе «Шаттл», иначе окна
function fallbackChannel(){
  if (state.extMode) return "extension";
  return shuttlePossible() ? "shuttle" : "windows";
}

// открыть вкладку-шаттл с очередью ids (без аргумента — вся очередь поиска).
// Возвращает "opened" (вкладка открыта), "link" (браузер не дал открыть вкладку
// из кода — в строке статуса будет ссылка) или false (очередь недоступна).
// Ссылку на вкладку держим только для «лучшего усилия» при сбросе: при COOP на
// сайте источника открыватель видит вкладку уже «закрытой» — закрывается она сама.
var SHUTTLE_COPY_MS = 2000;    // через столько снимаем свою копию очереди, чтобы её не получили другие вкладки
function startShuttle(ids){
  ids = (ids && ids.length) ? ids.slice() : state.queue.slice();
  var entries = [];
  ids.forEach(function(id){
    var u = engineUrl(id);
    if (u) entries.push({ id: id, url: u + (u.indexOf("?") >= 0 ? "&" : "?") + "fsx=1" });
  });
  var sh = Sh.pack({ sid: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
                     q: state.query, entries: entries, at: Date.now() });
  if (!sh || !Sh.save(sh)) return false;
  var first = sh.entries[0].id, w = null;
  try { w = window.open(sh.entries[0].url, "_blank"); } catch(e){}
  state.shuttle = { sid: sh.sid, done: false, lost: false, ref: w || null };
  ids.forEach(function(id){ state.autos[id] = { state: "wait" }; });
  if (!w){
    // блокер не дал открыть вкладку из кода: обычная ссылка с rel="opener" тоже
    // передаёт вкладке копию sessionStorage — пусть пользователь нажмёт её сам
    state.shuttle.link = sh.entries[0].url;
    addLog("шаттл: браузер не открыл вкладку сам — предложил ссылку (" + engineName(first) + ")", "warn");
    return "link";
  }
  // копия уже ушла вкладке при открытии; свою убираем, чтобы её не получили
  // другие вкладки, открытые страницей позже (чипы, окно поиска)
  setTimeout(function(){ if (state.shuttle && state.shuttle.sid === sh.sid) Sh.clear(); }, SHUTTLE_COPY_MS);
  addLog("шаттл: открыл вкладку с очередью " + sh.entries.map(function(e){ return engineName(e.id); }).join(" → "));
  return "opened";
}
// остановить шаттл текущего поиска (сброс, новый поиск): закрыть вкладку, если
// браузер ещё даёт, и убрать свою копию очереди
function stopShuttle(){
  var s = state.shuttle;
  state.shuttle = null;
  if (Sh) Sh.clear();
  if (s && s.ref){ try { if (!s.ref.closed) s.ref.close(); } catch(e){} }
}
// строка статуса для «Шаттла»: что делать и какие источники остались
function shuttleLine(){
  var s = state.shuttle;
  var left = state.queue.filter(function(id){ return !settled(id); });
  if (s && s.lost) return "«Шаттл» потерял очередь — остальные источники открой кнопками в «технических деталях»";
  if (s && s.done) return "«Шаттл» прошёл все источники";
  var html = "«Шаттл» (одна вкладка):";
  if (s && s.link && left.length){
    html = "«Шаттл»: браузер не открыл вкладку сам — <a class='slink' href=\"" + esc(s.link) +
           "\" target=\"_blank\" rel=\"opener\">открой её ссылкой</a>; затем";
  }
  if (left.length){
    html += state.userjs ? " выдачи уйдут сами — осталось: "
                         : " на каждой выдаче жми закладку <b>«📨 в фильтр товаров»</b> — осталось: ";
    html += esc(left.map(engineName).join(", "));
  }
  return html;
}

// ---- локальный помощник (этап 3): страница отдаёт план и принимает отчёты ------
// Помощник на 127.0.0.1 сам обходит источники в отдельном профиле браузера и
// присылает по одному отчёты того же вида, что скрипт-мост (acceptBridgePayload).
// Страница: POST /search с планом → опрос GET /job/<sid>?after=N → когда поиск
// у помощника закончен — итог. Если помощник не принял план или пропал,
// оставшиеся источники идут «Шаттлом» или окнами (helperLost).
var HELPER_POLL_MS = 700;      // пауза между опросами
var HELPER_HTTP_MS = 8000;     // предельное время одного запроса к помощнику
var HELPER_FAILS = 3;          // столько сбоев опроса подряд — помощник пропал
function helperJson(method, p, body){
  return new Promise(function(resolve, reject){
    var ctl = null;
    try { ctl = new AbortController(); } catch(e){}
    var timer = setTimeout(function(){
      if (ctl){ try { ctl.abort(); } catch(e){} }
      reject(new Error("помощник не отвечает"));
    }, HELPER_HTTP_MS);
    var opts = { method: method, mode: "cors", cache: "no-store" };
    if (ctl) opts.signal = ctl.signal;
    // JSON — «непростой» запрос: браузер сначала спросит помощника (OPTIONS),
    // а тот отвечает только своему origin; GET — простой, без лишнего запроса
    if (body !== undefined){ opts.headers = { "Content-Type": "application/json" }; opts.body = JSON.stringify(body); }
    fetch(Ch.HELPER.base + p, opts).then(function(r){
      return r.json().catch(function(){ return null; }).then(function(j){
        if (!r.ok || !j) throw new Error((j && j.error) || ("HTTP " + r.status));
        return j;
      });
    }, function(){ throw new Error("помощник недоступен"); })
      .then(function(j){ clearTimeout(timer); resolve(j); }, function(e){ clearTimeout(timer); reject(e); });
  });
}
// ---- лента «идёт поиск» (#helperRun) для канала помощника -----------------------
// Под строкой поиска: тонкая полоса и ШАГИ СЛЕВА — что помощник делает сейчас.
// Шаги строятся один раз за поиск, дальше меняются только классы и текст — без
// пересборки innerHTML, поэтому ничего не мигает и не дёргается; панель
// раскрывается и складывается плавно (grid-template-rows), живёт в потоке —
// карточки, кнопки и селекторы доступны всё время поиска
var HR_SUBSTEPS = ["открываю страницу поиска…", "жду загрузку выдачи…", "собираю товары и цены…"];
var hrActive = null;   // лента текущего поиска (для тика подшагов и финала)
function helperRunPercent(){
  var total = state.queue.length || 1;
  var done = state.queue.filter(function(id){ return settled(id); }).length;
  return (done >= total) ? 100 : Math.max(6, Math.round(done / total * 100));
}
// состояние шага: wait | now | done | err
function helperStepState(id, current){
  if (settled(id)) return sourceArrived(id) ? "done" : "err";
  return (id === current) ? "now" : "wait";
}
function helperDashShow(h){
  var d = $("helperRun"), ol = $("hrSteps");
  if (!d || !ol || !h) return;
  if (hrActive && hrActive.stepTick){ clearInterval(hrActive.stepTick); hrActive.stepTick = null; }
  hrActive = h;
  ol.textContent = "";
  h.steps = {}; h.stepSinceId = ""; h.stepSince = 0;
  state.queue.forEach(function(id){
    var li = document.createElement("li");
    li.className = "hr-step";
    var dot = document.createElement("span"); dot.className = "hr-dot";
    var name = document.createElement("span"); name.className = "hr-name"; name.textContent = engineName(id);
    var note = document.createElement("span"); note.className = "hr-note";
    li.appendChild(dot); li.appendChild(name); li.appendChild(note);
    ol.appendChild(li);
    h.steps[id] = { li: li, dot: dot, note: note, state: "", noteText: "" };
  });
  h.stepTick = setInterval(function(){ helperDashUpdate(h, h.current || ""); }, 1200);
  helperDashUpdate(h, "");
  d.classList.add("open");
}
// один шаг: классы и текст меняются только при изменении — плавно, без пересборки
function helperDashSetStep(s, st, noteText){
  if (s.state !== st){
    s.state = st;
    s.li.className = "hr-step " + st;
    s.dot.textContent = (st === "done") ? "✓" : (st === "err") ? "✕" : (st === "now") ? "⋯" : "○";
  }
  if (noteText && s.noteText !== noteText){ s.noteText = noteText; s.note.textContent = noteText; }
}
function helperDashUpdate(h, current){
  if (!h || !h.steps) return;
  state.queue.forEach(function(id){
    var s = h.steps[id];
    if (!s) return;
    var st = helperStepState(id, current);
    var text;
    if (st === "now"){
      // описание шага растёт со временем: открыл страницу → ждёт загрузку → собирает
      if (h.stepSinceId !== id){ h.stepSinceId = id; h.stepSince = Date.now(); }
      var t = Date.now() - h.stepSince;
      text = HR_SUBSTEPS[(t < 3000) ? 0 : (t < 9000) ? 1 : 2];
    } else if (st === "err"){
      text = String((state.autos[id] || {}).msg || "источник не ответил").slice(0, 90);
    } else if (st === "done"){
      var n = (state.pageOffersBy && state.pageOffersBy[id]) || 0;
      text = n ? "готово · цен со страниц: " + n : "готово";
    } else {
      text = "в очереди";
    }
    helperDashSetStep(s, st, text);
  });
  var fill = $("hrFill");
  if (fill) fill.style.width = helperRunPercent() + "%";
  var stEl = $("hrState");
  if (stEl) stEl.textContent = current ? "" : "помощник обходит источники по одному, с паузами…";
}
function helperDashDone(){
  var d = $("helperRun");
  if (!d || !d.classList.contains("open")) return;
  if (hrActive && hrActive.stepTick){ clearInterval(hrActive.stepTick); hrActive.stepTick = null; }
  if (hrActive && hrActive.steps){
    state.queue.forEach(function(id){
      var s = hrActive.steps[id];
      if (!s) return;
      var st = settled(id) ? (sourceArrived(id) ? "done" : "err") : "err";
      helperDashSetStep(s, st, (st === "done") ? "готово" :
        String((state.autos[id] || {}).msg || "помощник не дошёл").slice(0, 90));
    });
  }
  var fill = $("hrFill");
  if (fill) fill.style.width = "100%";
  var st = $("hrState");
  if (st) st.textContent = "готово — собираю карточки…";
  setTimeout(hideHelperDash, 1100);
}
function hideHelperDash(){
  var d = $("helperRun");
  if (!d) return;
  if (hrActive && hrActive.stepTick){ clearInterval(hrActive.stepTick); hrActive.stepTick = null; }
  hrActive = null;
  d.classList.remove("open");     // панель плавно складывается
  // полосу в ноль без анимации — когда панель уже сложилась, чтобы не «ездила»
  setTimeout(function(){
    var fill = $("hrFill");
    if (!fill) return;
    fill.style.transition = "none";
    fill.style.width = "0%";
    requestAnimationFrame(function(){ if (fill) fill.style.transition = ""; });
  }, 400);
}
// источник текущего поиска отчитался или честно отказался
function settled(id){
  return sourceArrived(id) || !!(state.autos[id] && state.autos[id].state === "err");
}
// отдать помощнику источники (без аргумента — вся очередь). true — план отправлен,
// дальше идёт опрос; false — обходить нечего
function startHelper(ids){
  ids = (ids && ids.length) ? ids.slice() : state.queue.slice();
  var sources = [];
  // вторая страница выдачи — только у поисковиков (на площадках помощник вместо
  // неё прокручивает ленту) и только у помощника, который это умеет
  var deep = !!(state.plan && state.plan.pages > 1 && helperHas("pages"));
  ids.forEach(function(id){
    var st = state.stores[id];
    if (st){ sources.push({ id: "shop", host: st.host, name: st.name, url: st.url }); return; }
    var u = engineUrl(id);
    if (!u) return;
    var s = { id: id, url: u };
    if (deep && SERP_IDS.indexOf(id) >= 0){
      var u2 = FS.enginePageUrl(id, u, 2);
      if (u2 && u2 !== u) s.page2 = u2;
    }
    sources.push(s);
  });
  if (!sources.length || !Ch) return false;
  var h = state.helper = { sid: "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
                           after: 0, total: sources.length, fails: 0, timer: null, current: "" };
  ids.forEach(function(id){ state.autos[id] = { state: "wait" }; });
  addLog("помощник: отдаю план — " + ids.map(engineName).join(" → ") + (state.region ? " (регион: " + state.region + ")" : ""));
  helperJson("POST", "/search", { sid: h.sid, q: state.query, region: state.region, sources: sources }).then(function(j){
    if (state.helper !== h) return;                  // поиск уже сброшен или заменён
    h.total = (j && j.total) || sources.length;
    helperDashShow(h);                             // лента «идёт поиск» до итога
    helperPoll(h);
  }, function(e){ helperLost(h, e, true); });
  return true;
}
function helperPoll(h){
  if (state.helper !== h) return;
  helperJson("GET", "/job/" + h.sid + "?after=" + h.after).then(function(j){
    if (state.helper !== h) return;
    h.fails = 0;
    h.current = j.current || "";
    (j.results || []).forEach(function(r){
      if (r.seq > h.after) h.after = r.seq;
      helperResult(r);
    });
    if (j.finished || !j.running){ helperDone(h, j); return; }
    helperDashUpdate(h, h.current);
    renderChips();
    renderStatus();
    h.timer = setTimeout(function(){ helperPoll(h); }, HELPER_POLL_MS);
  }, function(e){ helperLost(h, e, false); });
}
// один отчёт помощника: отчёт страницы вливается как от скрипта-моста, ошибка
// источника — честная кнопка «вкладкой» с причиной
function helperResult(r){
  var id = String(r.id || "");
  if ((SERP_IDS.concat(MARKET_IDS)).indexOf(id) < 0 && id !== "shop") return;
  // магазин из реестра: его источник в очереди — «shop:<хост>»
  var key = id === "shop" ? "shop:" + ((FR && FR.normHost(r.host || (r.payload && r.payload.host))) || String(r.host || "")) : id;
  var name = engineName(key);
  // проверка цены: цена со СТРАНИЦЫ ТОВАРА по ссылке выдачи — точная, не «≈»
  if (r.state === "product"){
    if (r.price != null && r.price > 0 && r.url){
      var age = r.verifiedAt ? Math.round((Date.now() - r.verifiedAt) / 60000) : 0;
      var ageRu = age >= 60 ? Math.round(age / 60) + " ч" : age + " мин";
      state.pageOffers.push({ url: r.url, of: r.of || "", title: r.title || "", price: r.price,
                              currency: r.currency || null, img: r.img || null, via: r.via || "",
                              available: r.available !== false, verifiedAt: r.verifiedAt || Date.now() });
      state.pageOffersBy[key] = (state.pageOffersBy[key] || 0) + 1;
      if (!state.tFirstPrice) state.tFirstPrice = Date.now() - (state.searchStartedAt || Date.now());
      addLog("проверка цены → " + esc(String(r.title || r.url).slice(0, 60)) + ": " +
             fmtPrice(r.price, r.currency) + " со страницы товара" +
             (r.available === false ? " — НЕТ В НАЛИЧИИ" : "") +
             (age >= 3 ? " (проверено " + ageRu + " назад)" : ""));
      detLine(4, "✓ " + esc(String(r.title || r.url).slice(0, 60)) + " — " +
        fmtPrice(r.price, r.currency) + " (со страницы товара" +
        (age >= 3 ? ", " + ageRu + " назад" : "") + ")");
      stage(4, "done");
      if (state.finalized) rerunFinal();
    }
    return;
  }
  // страница открыта, но цены в разметке нет: остаётся цена из выдачи (≈), а
  // ссылка — в свёрнутый блок «без цены»: пользователь может раскрыть и
  // перейти сам (живой тест 3.15: ссылки без цены пропадали совсем)
  if (r.state === "checked"){
    if (FB) state.pageChecked[FB.urlKey(r.of || r.url, true)] = 1;
    var chUrl = r.url || r.of || "";
    if (chUrl && !state.checkedOffers.some(function(x){ return x.url === chUrl; }))
      state.checkedOffers.push({ url: chUrl, title: r.title || "", src: name,
                                 block: String(r.block || "").slice(0, 120) });
    detLine(4, "· " + esc(String(r.title || r.url).slice(0, 60)) + " — на странице цена в разметке не нашлась" +
      (r.block ? " (" + esc(String(r.block).slice(0, 40)) + ")" : ""));
    if (state.finalized) rerunFinal();
    return;
  }
  // антибот: помощник открыл вкладку и просит человека пройти проверку —
  // после неё поиск продолжится сам, вкладку закрывать не надо
  if (r.state === "verify"){ verifyNote(r, name); return; }
  if (r.state === "ok" && r.payload && r.payload.fsBridge === 1){
    addLog("помощник → " + esc(name) + ": " + (r.items != null ? r.items : "—") + " результатов" +
           (r.cached != null ? " из кэша (" + r.cached + " мин назад)" : " за " + ((r.ms || 0) / 1000).toFixed(1) + " с"));
    acceptBridgePayload(r.payload, "helper", r.page, { store: state.stores[key] });
    if (!settled(key)) state.autos[key] = { state: "err", msg: "отчёт помощника не принят", blocked: true };
  } else {
    var why = String(r.error || "источник не обработан").slice(0, 120);
    addLog("помощник → " + esc(name) + ": не вышло — " + esc(why), "warn");
    state.autos[key] = { state: "err", msg: why, blocked: true };
  }
}
// помощник завершил поиск: всё, до чего он не дошёл, — честные кнопки
function helperDone(h, j){
  if (state.helper !== h) return;
  state.helper = null;
  var left = [];
  state.queue.forEach(function(id){
    if (settled(id)) return;
    left.push(id);
    state.autos[id] = { state: "err", msg: "помощник не обработал", blocked: true };
  });
  addLog("помощник: поиск завершён — отчётов " + ((j && j.done) || 0) + ", ошибок " + ((j && j.failed) || 0) +
         " из " + h.total + (left.length ? "; без отчёта: " + left.map(engineName).join(", ") : ""));
  helperDashDone();     // анимация доигрывает «готово» и уходит — остаются карточки
  renderChips();
  renderStatus();
  // основной поиск позади — дополнительные проходы: поправка, варианты, отзывы
  if (state.channel === "helper") queueFollowups();
  if (state.searching && passSettled()) finishSearch();
}
// помощник не принял план (final) или пропал среди поиска (сбои опроса подряд,
// поиск забыт после перезапуска): оставшиеся источники — «Шаттлом» или окнами
function helperLost(h, e, final){
  if (state.helper !== h) return;
  if (!final && ++h.fails < HELPER_FAILS){
    h.timer = setTimeout(function(){ helperPoll(h); }, HELPER_POLL_MS);
    return;
  }
  state.helper = null;
  hideHelperDash();     // помощник больше не идёт — анимацию прячем, дальше честные кнопки
  var msg = (e && e.message) || "ошибка";
  var left = state.queue.filter(function(id){ return !settled(id); });
  if (state.appMode){
    // в приложении запасных каналов нет: релей и расширение живут на сайте,
    // не в этом origin — источники честно закрываются кнопками, итог — из того, что есть
    left.forEach(function(id){ state.autos[id] = { state: "err", msg: "приложение недоступно — перезапустите его", blocked: true }; });
    addLog("приложение: " + esc(msg) + " — перезапустите приложение и нажмите «искать» ещё раз", "warn");
    renderChips();
    renderStatus();
    if (state.searching) finishSearch();
    return;
  }
  addLog("помощник: " + esc(msg) + (left.length ? " — оставшиеся источники ищу запасным каналом: " + left.map(engineName).join(", ") : ""), "warn");
  if (!state.searching || !left.length){
    renderChips();
    renderStatus();
    if (state.searching) finishSearch();
    return;
  }
  state.channel = fallbackChannel();
  state.channelWhy = "помощник пропал — запасной канал";
  renderChannel();
  if (state.channel === "shuttle" && startShuttle(left) !== false){
    state.tabsOpened = true;
    courier("помощник не закончил — остальные источники идут одной вкладкой «Шаттла»");
  } else {
    if (state.channel === "shuttle"){ state.channel = "windows"; renderChannel(); }
    var opened = openSources(left, false);
    courier(state.channel === "extension"
      ? "помощник не закончил — остальные источники расширение откроет вкладками, они отчитаются сами"
      : "помощник не закончил — остальные источники открыл окнами" +
        (opened ? "" : " (браузер заблокировал окна — кнопки в «технических деталях»)"));
  }
  var bo = $("bridgeOff");
  if (bo && state.channel !== "extension") bo.hidden = false;
  renderChips();
  renderStatus();
}
// остановить помощника текущего поиска (сброс, новый поиск): попросить его
// отменить поиск и закрыть браузер; ответ не ждём
function stopHelper(){
  var h = state.helper;
  state.helper = null;
  stopFollowups();      // дополнительные проходы — тоже
  hideHelperDash();     // лента «идёт поиск» больше не нужна
  if (!h) return;
  if (h.timer) clearTimeout(h.timer);
  try { helperJson("POST", "/cancel", { sid: h.sid }).catch(function(){}); } catch(e){}
}
// строка статуса для помощника: он сам идёт по источникам, пользователю —
// ничего не делать
function helperLine(){
  var h = state.helper;
  var left = state.queue.filter(function(id){ return !settled(id); });
  if (!h) return left.length ? "помощник больше не идёт — осталось: " + esc(left.map(engineName).join(", ")) +
                              " (кнопки в «технических деталях»)" : "помощник обошёл все источники";
  return "помощник сам обходит источники" + (h.current ? " (сейчас — " + esc(engineName(h.current)) + ")" : "") +
         (left.length ? " — осталось: " + esc(left.map(engineName).join(", ")) : " — осталось договориться") +
         "; ничего нажимать не нужно";
}

// ---- 3.12: возможности помощника, реестр магазинов, дополнительные проходы ------
// помощник перечисляет в /ping, что умеет (features); страница спрашивает
// только то, что есть у работающего прямо сейчас помощника (в т. ч. старого)
function helperHas(feature){
  var info = state.helperInfo || state.appInfo || null;
  var f = info && info.features;
  return !!(Array.isArray(f) && f.indexOf(feature) >= 0);
}
// реестр магазинов: у помощника — /registry (встроенные и найденные им
// магазины), без него — встроенный список registry.js
function loadRegistry(cb){
  if (!FR){ cb(); return; }
  if (!helperHas("registry") || !Ch){
    if (!state.registry) state.registry = FR.empty();
    cb(); return;
  }
  helperJson("GET", "/registry").then(function(j){
    var stores = j && Array.isArray(j.stores) ? j.stores : null;
    if (!stores){ cb(); return; }
    var reg = FR.empty();
    reg.stores = FR.merge(FR.BUILTIN, stores);
    reg.updatedAt = +j.updatedAt || 0; reg.refreshedAt = +j.refreshedAt || 0; reg.region = String(j.region || "");
    var sig = "h" + reg.updatedAt + ":" + reg.stores.length;
    var changed = sig !== state.registryAt;
    state.registry = reg; state.registryAt = sig;
    if (changed && state.plan && FP && state.query){
      // магазины для прямого обхода выбирает планировщик — план перестроен
      state.plan = FP.buildPlan(state.query, { registry: reg, country: state.country });
      renderPlan();
    }
    var sm = FR.summary(reg);
    addLog("реестр магазинов: " + sm.total + " (встроенных " + sm.builtin + ", нашёл помощник — " + sm.discovered + ")" +
           (reg.region ? ", регион: " + reg.region : ""));
    cb();
  }, function(){ if (!state.registry) state.registry = FR.empty(); cb(); });
}
// магазины реестра — в очередь поиска источниками «shop:<хост>» (адрес поиска
// магазина — с рыночным текстом запроса). Расширение-мост работает только на
// поисковиках и площадках из своего списка — для него магазинов в очереди нет
function addRegistryStores(){
  var q = state.plan ? state.plan.queries.market : state.query;
  ((state.plan && state.plan.stores) || []).forEach(function(s){
    var host = FR ? FR.normHost(s.host) : String(s.host || "").toLowerCase();
    var url = (FR && FR.searchUrl(s, q)) || "";
    var key = "shop:" + host;
    if (!host || !url || state.stores[key]) return;
    state.stores[key] = { host: host, name: s.name || host, url: url, kind: s.kind || "online" };
    state.queue.push(key);
    state.autos[key] = state.autos[key] || { state: "wait" };
  });
}
function verifyNote(r, name){
  state.verifyNotes++;
  addLog(name + ": " + esc(String(r.error || "антибот").slice(0, 120)) +
         " — вкладка открыта, пройдите проверку; поиск продолжится сам", "warn");
  courier("поисковик просит подтверждение, что вы человек: <b>пройдите проверку в открытой вкладке</b> — поиск продолжится сам");
}

// ---- дополнительные проходы помощника после основного поиска -------------------
// Помощник обходит один поиск за раз, поэтому поправка запроса, варианты моделей
// из подсказок поисковика и отзывы идут по очереди — когда основной поиск закончен
var followJob = null;   // текущий дополнительный проход: { sid, after, fails, timer, job, onDone }
function stopFollowups(){
  var f = followJob;
  followJob = null;
  if (!f) return;
  if (f.timer) clearTimeout(f.timer);
  try { helperJson("POST", "/cancel", { sid: f.sid }).catch(function(){}); } catch(e){}
}
function queueFollowups(){
  if (state.followQueued) return;
  var ids = planSerpSources().slice(0, 2);
  if (!ids.length){ queueReviews(); return; }
  state.followQueued = true;
  // поправка поисковика («показаны результаты для …»): пользователь мог
  // опечататься — по исправленному запросу ищем отдельным проходом
  if (state.corrected)
    state.followups.push({ label: "поправка поисковика", q: state.corrected, ids: ids,
                           mark: "поправка поисковика: «" + state.corrected + "»" });
  pickVariants().forEach(function(v){
    state.followups.push({ label: "вариант модели", q: v, ids: ids, mark: "вариант из подсказок поисковика: «" + v + "»" });
  });
  addLog(state.followups.length
    ? "дополнительно: " + state.followups.map(function(j){ return j.label + " — «" + j.q + "»"; }).join("; ")
    : "дополнительно: поисковик не предложил ни поправки, ни других моделей");
  nextFollowup();
}
// варианты моделей из подсказок поисковика: та же марка в другой записи или
// другая модель (пользователь мог ошибиться в модели). Берём не больше двух и
// только такие, где все слова — марка, поколение, ступень или объём памяти:
// «iphone 15 pro max» подходит, «iphone case» (аксессуар) — нет
function pickVariants(){
  var out = [], p = state.plan;
  if (!p || !FP || !p.entities.brand) return out;
  var qline = FP.modelLine(p, p.normalized);
  state.variants.forEach(function(v){
    if (out.length >= 2) return;
    var n = normQ(v);
    if (!n || n === normQ(p.normalized) || n === normQ(state.corrected)) return;
    var ml = FP.modelLine(p, v);
    if (!ml.key || ml.key === qline.key) return;
    var rest = FC.normText(v).replace(FC.normText(ml.label), "").trim();
    var plain = rest.split(/\s+/).filter(Boolean).every(function(w){ return /^(\d{1,3}(gb|tb|гб|тб)?|gb|tb)$/i.test(w); });
    if (!plain) return;
    if (out.some(function(x){ return FP.modelLine(p, x).key === ml.key; })) return;   // одна линия — один проход
    out.push(v);
  });
  return out;
}
function nextFollowup(){
  var j = state.followups.shift();
  if (!j){ queueReviews(); return; }
  helperJob(j, nextFollowup);
}
function helperJob(j, onDone){
  var sources = [];
  (j.ids || []).forEach(function(id){ var u = FS.buildEngineUrl(id, j.q); if (u) sources.push({ id: id, url: u }); });
  if (!Ch || !sources.length || !(state.helperReady || state.appMode)){ onDone(); return; }
  var f = { sid: "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), after: 0, fails: 0,
            timer: null, job: j, onDone: onDone };
  followJob = f;
  renderStatus();
  helperJson("POST", "/search", { sid: f.sid, q: j.q, region: state.region, sources: sources }).then(function(){
    if (followJob !== f) return;
    followPoll(f);
  }, function(e){
    addLog("дополнительно («" + esc(j.q) + "»): помощник не принял — " + esc(String(e && e.message || e).slice(0, 80)), "warn");
    followEnd(f);
  });
}
function followPoll(f){
  if (followJob !== f) return;
  helperJson("GET", "/job/" + f.sid + "?after=" + f.after).then(function(v){
    if (followJob !== f) return;
    f.fails = 0;
    ((v && v.results) || []).forEach(function(r){ if (r.seq > f.after) f.after = r.seq; followResult(r, f.job); });
    if (!v || v.finished || !v.running){ followEnd(f); return; }
    f.timer = setTimeout(function(){ followPoll(f); }, HELPER_POLL_MS);
  }, function(){
    if (followJob !== f) return;
    if (++f.fails < HELPER_FAILS){ f.timer = setTimeout(function(){ followPoll(f); }, HELPER_POLL_MS); return; }
    followEnd(f);
  });
}
function followEnd(f){
  if (followJob !== f) return;
  followJob = null;
  renderStatus();
  if (f.onDone) f.onDone();
}
function followResult(r, j){
  if (r.state === "verify"){ verifyNote(r, "поисковик"); return; }
  if (j.purpose === "reviews"){
    if (r.state === "ok" && r.payload && Array.isArray(r.payload.items)) collectReviews(r.payload.items, j.product);
    return;
  }
  if (r.state === "product"){
    if (r.price != null && r.price > 0 && r.url)
      state.pageOffers.push({ url: r.url, of: r.of || "", title: r.title || "", price: r.price,
                              currency: r.currency || null, img: r.img || null, via: r.via || "" });
    return;
  }
  if (r.state === "ok" && r.payload && r.payload.fsBridge === 1)
    acceptBridgePayload(r.payload, "helper", r.page, { q: j.q, variant: j.mark, aux: true });
}
// отзывы: «отзывы + товар» в поисковиках для первых товаров итога; вперёд —
// форумы, затем маркетплейсы и сайты отзывов
function queueReviews(){
  var ids = planSerpSources().slice(0, 2), lf = state.lastFilter;
  if (!ids.length || !lf || state.reviewQueued) return;
  state.reviewQueued = true;
  var cards = (lf.main || []).filter(function(g){
    return (g.srcs || []).some(function(o){ return o.price > 0; });
  }).slice(0, 3);
  if (!cards.length) return;
  addLog("отзывы: ищу для " + FS.plural(cards.length, "товара", "товаров", "товаров") + " — " + cards.map(function(g){ return esc(g.name); }).join(", "));
  cards.forEach(function(g){
    state.followups.push({ label: "отзывы", q: "отзывы " + g.name, ids: ids, purpose: "reviews", product: g.key });
  });
  if (!followJob) nextFollowup();
}
var MARKET_HOST_RE = /(^|\.)(ozon\.ru|wildberries\.ru|market\.yandex\.[a-z.]+|citilink\.ru|dns-shop\.ru|mvideo\.ru|megamarket\.ru|aliexpress\.[a-z.]+|avito\.ru|ebay\.[a-z.]+|amazon\.[a-z.]+|kaspi\.kz|eldorado\.ru|regard\.ru|onlinetrade\.ru|holodilnik\.ru|21vek\.by|shop\.by|vteste\.ru)$/i;
var FORUM_RE = /(forum|\/threads?\/|\/community\/|^community\.|board\.|4pda\.to|drive2\.ru|drom\.ru\/forum|answers\.|otvet\.|\/otvety|qna\.|hashcode|stackoverflow|quora\.com|reddit\.com)/i;
var REVIEW_RE = /(otzyvy|otzovy|отзыв|irecommend\.ru|otzovik\.com|\/reviews?\/|\/review\/|reviews?\.|\/feedback|\/ratings?\/|\/rating|top-\d|reyting|obzor)/i;
function reviewKind(it){
  var u = String((it && it.url) || ""), host = "", path = "";
  try { var x = new URL(u); host = x.hostname.toLowerCase(); path = x.pathname.toLowerCase(); } catch(e){}
  if (FORUM_RE.test(host + " " + path)) return { kind: "forum", kindRu: "форум", w: 4 };
  if (MARKET_HOST_RE.test(host)) return { kind: "market", kindRu: "магазин", w: 3 };
  if (REVIEW_RE.test(host + " " + path + " " + String((it && it.title) || ""))) return { kind: "review", kindRu: "отзывы", w: 2 };
  return { kind: "other", kindRu: "обзор", w: 1 };
}
function collectReviews(items, key){
  if (!key) return;
  var list = state.reviews[key] || (state.reviews[key] = []), seen = {};
  list.forEach(function(x){ seen[x.url] = 1; });
  items.forEach(function(it){
    var u = safeUrl((it && it.url) || "");
    if (!u || seen[u]) return;
    seen[u] = 1;
    var k = reviewKind(it);
    list.push({ title: String((it && it.title) || "").slice(0, 120), url: u, kind: k.kind, kindRu: k.kindRu, w: k.w });
  });
  list.sort(function(a, b){ return b.w - a.w; });
  state.reviews[key] = list.slice(0, 5);
  addLog("отзывы: " + state.reviews[key].length + " ссылок — " +
    state.reviews[key].map(function(x){ return x.kindRu; }).join(", "));
  if (state.finalized) rerunFinal();
}

// ---- проверенные цены: цена со страницы товара заменяет цену выдачи -------------
// Помощник открывает страницы товаров по ссылкам выдачи и витрин и берёт цену
// со самой страницы (JSON-LD/OG). Найденная цена ставится в ту карточку, на
// которую ведёт ссылка: в карточке — та цена, что на странице за ней. Несовпавшая
// (после переадресации адрес изменился) остаётся отдельной карточкой
function mergeVerified(offers){
  if (!FB || !state.pageOffers.length) return;
  var strict = {}, loose = {};
  offers.forEach(function(o, i){
    if (!o.url) return;
    var k = FB.urlKey(o.url), l = FB.urlKey(o.url, true);
    if (k && strict[k] === undefined) strict[k] = i;
    if (l && loose[l] === undefined) loose[l] = i;
  });
  var looseCount = {};
  offers.forEach(function(o){ if (o.url){ var l = FB.urlKey(o.url, true); looseCount[l] = (looseCount[l] || 0) + 1; } });
  state.pageOffers.forEach(function(po){
    if (!(po.price > 0) || !po.url) return;
    var hit = -1;
    [po.url, po.of].forEach(function(u){
      if (!u || hit >= 0) return;
      var k = FB.urlKey(u);
      if (k && strict[k] !== undefined) hit = strict[k];
    });
    if (hit < 0){
      // параметры адреса могли измениться (переадресация, метки): по адресу без
      // параметров — только если такая страница в итоге одна
      [po.url, po.of].forEach(function(u){
        if (!u || hit >= 0) return;
        var l = FB.urlKey(u, true);
        if (l && loose[l] !== undefined && looseCount[l] === 1) hit = loose[l];
      });
    }
    if (hit < 0) return;
    var o = offers[hit];
    o.price = po.price; o.currency = po.currency || o.currency;
    o.priceVia = "page"; o.verified = true;
    o.url = po.url;   // карточка ведёт на страницу, с которой взята цена
    // наличие со страницы товара — самая свежая правда о карточке (3.18);
    // возраст проверки честно показываем, если цена из кэша (M1)
    if (po.available === false) o.available = false;
    else if (po.available === true) o.available = true;
    if (po.verifiedAt && Date.now() - po.verifiedAt > 10 * 60 * 1000){
      var mins = Math.round((Date.now() - po.verifiedAt) / 60000);
      o.flags = (o.flags || []).concat(["цена проверена " +
        (mins >= 60 ? Math.round(mins / 60) + " ч" : mins + " мин") + " назад"]);
    }
    if (po.title && po.title.length > (o.title || "").length) o.title = po.title;
    if (po.img && !o.image) o.image = po.img;
    po.merged = true;
  });
  // страницы, где цены в разметке не нашлось: цена выдачи остаётся неподтверждённой
  offers.forEach(function(o){
    if (o.verified || !(o.price > 0) || !o.url) return;
    if (state.pageChecked[FB.urlKey(o.url, true)])
      o.flags = (o.flags || []).concat(["на странице товара цена в разметке не нашлась — показана цена из выдачи (≈)"]);
  });
}

// ---- динамика цены: карточка под основной (история цен помощника + архив страницы)
var HIST_POLL_MS = 3000, HIST_TRIES = 40, HIST_CARDS = 12;
var histTimers = {};
function stopHistory(){
  Object.keys(histTimers).forEach(function(k){ clearTimeout(histTimers[k]); delete histTimers[k]; });
}
function histPoints(v){
  var out = [];
  [["archive", true], ["local", false]].forEach(function(pair){
    ((v && v[pair[0]]) || []).forEach(function(p){
      out.push({ ts: +p.ts || 0, price: +p.price || 0, cur: p.cur || p.currency || "", arch: pair[1] });
    });
  });
  return out.filter(function(p){ return p.ts > 0 && p.price > 0; }).sort(function(a, b){ return a.ts - b.ts; });
}
function histSvg(pts){
  var W = 320, H = 104, L = 8, R = 8, T = 20, B = 20;
  var t0 = pts[0].ts, span = Math.max(1, pts[pts.length - 1].ts - t0);
  var lo = Infinity, hi = -Infinity;
  pts.forEach(function(p){ if (p.price < lo) lo = p.price; if (p.price > hi) hi = p.price; });
  var range = Math.max(1, hi - lo);
  var X = function(t){ return L + (t - t0) / span * (W - L - R); };
  var Y = function(p){ return T + (hi - p) / range * (H - T - B); };
  var f1 = function(n){ return n.toFixed(1); };
  var line = pts.map(function(p){ return f1(X(p.ts)) + "," + f1(Y(p.price)); }).join(" ");
  var dots = pts.map(function(p){
    return "<circle cx='" + f1(X(p.ts)) + "' cy='" + f1(Y(p.price)) + "' r='2.6'" + (p.arch ? " class='a'" : "") + "/>";
  }).join("");
  var d = function(ts){ var x = new Date(ts); return ("0" + (x.getMonth() + 1)).slice(-2) + "." + x.getFullYear(); };
  var a = pts[0], b = pts[pts.length - 1];
  return "<svg viewBox='0 0 " + W + " " + H + "' role='img' aria-label='график изменения цены'>" +
    "<polyline points='" + line + "'/>" + dots +
    "<text x='" + L + "' y='13'>" + esc(fmtPrice(a.price, a.cur)) + "</text>" +
    "<text x='" + (W - R) + "' y='13' text-anchor='end'>" + esc(fmtPrice(b.price, b.cur)) + "</text>" +
    "<text x='" + L + "' y='" + (H - 5) + "'>" + d(a.ts) + "</text>" +
    "<text x='" + (W - R) + "' y='" + (H - 5) + "' text-anchor='end'>" + d(b.ts) + "</text></svg>";
}
function paintHist(box, v, key){
  var pts = histPoints(v), host = FS.hostOf(v.url) || "";
  var head = "<div class='ec-hist-t'>динамика цены" + (host ? " · " + esc(host) : "") +
    (v.archiveState === "pending" ? " — уточняю архив страницы…" : "") +
    (v.archiveState === "error" ? " · архив страницы недоступен" : "") + "</div>";
  var body;
  if (pts.length){
    var a = pts[0], b = pts[pts.length - 1];
    var delta = pts.length > 1 ? Math.round((b.price - a.price) / a.price * 100) : 0;
    body = histSvg(pts) +
      (pts.length > 1 ? "<div class='ec-hist-d'>за период " + esc(fmtPrice(a.price, a.cur)) + " → " + esc(fmtPrice(b.price, b.cur)) +
        " (" + (delta > 0 ? "+" : "") + delta + " %)" +
        (v.archive && v.archive.length ? " · точки архива — пустые, ваши поиски — закрашенные" : "") + "</div>" : "");
  } else {
    body = "<div class='ec-hist-d'>истории цены пока нет — она накапливается по вашим поискам</div>";
  }
  box.innerHTML = head + body;
  state.histCache[key] = { view: v, at: Date.now() };
}
function loadHist(box, url, key, n){
  helperJson("GET", "/history?url=" + encodeURIComponent(url)).then(function(v){
    if (!v || !box.parentNode) return;
    paintHist(box, v, key);
    if (v.archiveState === "pending" && n < HIST_TRIES){
      clearTimeout(histTimers[key]);
      histTimers[key] = setTimeout(function(){ delete histTimers[key]; loadHist(box, url, key, n + 1); }, HIST_POLL_MS);
    }
  }, function(){
    if (n < 2) setTimeout(function(){ loadHist(box, url, key, n + 1); }, HIST_POLL_MS);
    else box.parentNode && box.parentNode.removeChild(box);
  });
}
function histBlock(card, g){
  var o = g.srcs.filter(function(x){ return x.price > 0; }).sort(function(a, b){
    return (a.priceVia === "page" ? 0 : 1) - (b.priceVia === "page" ? 0 : 1) || a.price - b.price;
  })[0];
  if (!o || !o.url) return;
  var box = document.createElement("div");
  box.className = "ec-hist";
  card.appendChild(box);
  var key = FB.urlKey(o.url, true), cached = state.histCache[key];
  if (cached && Date.now() - cached.at < 60000){ paintHist(box, cached.view, key); return; }
  box.innerHTML = "<div class='ec-hist-t'>динамика цены</div><div class='ec-hist-d'>спрашиваю историю цен…</div>";
  loadHist(box, o.url, key, 0);
}

// ---- окна поиска: открыть / принять / закрыть ---------------------------------
// Popup-окна без панели вкладок, каскадом «друг под другом»; последним
// открывается окно-анимация (#fsWorker) — оно перекрывает всю стопку.
// текст запроса для источника — из плана: Яндексу строгий русский запрос
// текущего шага лестницы, остальным поисковикам — английский, площадкам —
// короткий «рыночный» текст. Без плана (старый путь) — как раньше
function engineQuery(id){
  if (state.plan && FP) return FP.engineQuery(state.plan, id, state.ladderStep);
  var useOriginal = (id === "yandex" || id === "ozon" || id === "avito" || id === "ali");
  return useOriginal ? state.query :
         ((state.translated && state.translated.query) || state.query);
}
function engineUrl(id){
  var st = state.stores[id];   // магазин из реестра: его собственный адрес поиска
  if (st) return st.url || ((FR && FR.searchUrl(st, state.plan ? state.plan.queries.market : state.query)) || "");
  var u;
  if (state.plan && FP) u = FP.engineUrl(state.plan, id, state.ladderStep);
  else u = FS.buildEngineUrl(id, engineQuery(id));
  // Авито: с городом пользователя поиск по городу, а не по всей России —
  // объявления рядом, ссылки карточек открываются без региональных сюрпризов
  if (id === "avito" && u && state.region && FS.avitoCityUrl)
    u = FS.avitoCityUrl(state.region, engineQuery(id)) || u;
  return u;
}
function cascadeFeatures(i, w, h){
  var aw = (screen && screen.availWidth) || 1280, ah = (screen && screen.availHeight) || 800;
  w = Math.min(w || 1080, aw - 120); h = Math.min(h || 780, ah - 120);
  var L = Math.max(0, Math.min(24 + i * 46, aw - w - 8));
  var T = Math.max(0, Math.min(24 + i * 46, ah - h - 8));
  return "popup=yes,width=" + Math.round(w) + ",height=" + Math.round(h) +
         ",left=" + Math.round(L) + ",top=" + Math.round(T);
}
// открыть источник вкладкой/окном. С подключённым расширением (и без noExt —
// «окна» выбраны в панели, либо расширение только что отказало) вкладку
// открывает оно: tabs.create в фоне, помечает как «нашу» — отчёт придёт сам,
// вкладку оно же закроет; подтверждение придёт fsExtOpened. Иначе — каскад окон.
// Возврат: окно (в режиме расширения — заглушка: вкладку держит расширение)
// или null, если браузер заблокировал окно
function openSearchWindow(id, i, noExt){
  var url = engineUrl(id);
  if (!url) return null;
  // маркер «нашего» окна: скрипт-мост v2.3 авто-отчитывается только на выдачах
  // с этим параметром (или с нашим referrer) — обычные поиски пользователя из
  // адресной строки он больше не перехватывает (менеджеры юзерскриптов сами не
  // отличают окно сайта от ручного поиска, поэтому различение — в URL)
  url += (url.indexOf("?") >= 0 ? "&" : "?") + "fsx=1";
  var w = null;
  if (state.extMode && !noExt){
    try {
      window.postMessage({ fsExtOpen: { url: url, id: id } }, location.origin);
      w = { ext: true, closed: false, postMessage: function(){}, close: function(){} };
    } catch(e){ w = null; }
  }
  if (!w){
    w = window.open(url, "_blank", cascadeFeatures(i));
    if (!w) w = window.open(url, "_blank");   // каскад не удался (блокер) — обычная вкладка
    if (!w){
      addLog("браузер заблокировал окно " + esc(engineName(id)) + " — открой его кнопкой в чипах", "warn");
      return null;
    }
  }
  popupRefs[id] = w;
  if (state.openedIds.indexOf(id) < 0) state.openedIds.push(id);
  state.autos[id] = { state: "wait" };
  return w;
}
// открыть источники вкладками (без «Шаттла» и помощника) — openSearchWindow
// каждому; не открывшиеся получают честную кнопку в чипах. → сколько открыто
function openSources(ids, noExt){
  var opened = 0;
  ids.forEach(function(id, i){
    if (openSearchWindow(id, state.openedIds.length + i, noExt)) opened++;
    else if (!settled(id)) state.autos[id] = { state: "err", msg: "окно заблокировано", blocked: true };
  });
  if (opened) state.tabsOpened = true;
  return opened;
}
function openWorkerWindow(q){
  var base = location.href.split("#")[0].split("?")[0];
  var url = base + "?q=" + encodeURIComponent(q) + "#fsWorker";
  var aw = (screen && screen.availWidth) || 1280, ah = (screen && screen.availHeight) || 800;
  var f = "popup=yes,width=780,height=640,left=" + Math.round(Math.max(0, (aw - 780) / 2)) +
          ",top=" + Math.round(Math.max(0, (ah - 640) / 2));
  workerRef = window.open(url, "_blank", f);
  return !!workerRef;
}
function closeOurWindows(){
  Object.keys(popupRefs).forEach(function(id){
    try { if (popupRefs[id] && !popupRefs[id].closed) popupRefs[id].close(); } catch(e){}
  });
  try { if (workerRef && !workerRef.closed) workerRef.close(); } catch(e){}
}
function openEngineTab(id){
  // ручной канал: вкладка по кнопке в чипах; с расширением закладка не нужна
  var w = openSearchWindow(id, state.openedIds.length, state.channel === "windows");
  if (w && w.ext){
    courier("открыл <b>" + esc(engineName(id)) + "</b> вкладкой расширения — выдача придёт сама, вкладка закроется" +
      (state.finalized ? "; итог пересоберётся сам" : ""));
    addLog("открыл вкладку " + esc(engineName(id)) + " по кнопке — расширением");
  } else if (w){
    courier("открыл <b>" + esc(engineName(id)) + "</b>: один клик по закладке «📨 в фильтр товаров» — окно само передаст результат и закроется" +
      (state.finalized ? "; итог пересоберётся сам" : ""));
    addLog("открыл окно " + esc(engineName(id)) + " по кнопке");
  } else {
    courier("браузер не дал открыть окно — разреши всплывающие окна для этого сайта (значок в адресной строке) и нажми кнопку снова");
  }
  renderChips();
  renderStatus();
}

// ---- ③ сравнение выдач -------------------------------------------------------
function runCompare(){
  var serpPages = state.pages.filter(function(p){
    return p.items.length && ((SERP_IDS.concat(MARKET_IDS)).indexOf(p.id) >= 0 || p.id === "shop"); });
  var hits = [];
  serpPages.forEach(function(p){
    var isMarket = MARKET_IDS.indexOf(p.id) >= 0, isShop = p.id === "shop";
    p.items.forEach(function(it){
      // происхождение цены: парсер площадки → market, витрина магазина → shop,
      // из текста выдачи → snippet, из payload скрипта-моста → it.priceVia;
      // иначе честный null
      var via = it.priceVia || (it.price != null ? (isMarket ? "market" : isShop ? "shop" : "snippet") : null);
      hits.push({ engine: isShop ? "shop:" + p.host : p.id, engineName: p.name, title: it.title, url: it.url,
                  snippet: it.snippet || "", price: it.price != null ? it.price : null,
                  currency: it.currency || null, priceVia: via,
                  img: it.img || it.image || null,
                  sourceType: (isMarket || (isShop && it.price != null)) ? "market" : "serp",
                  variant: p.variant || "" });
    });
  });
  // слова для сверки названий — из плана (без «купить» и минус-слов), иначе перевод
  var q = state.plan ? (state.plan.queries.market + " " + state.plan.queries.marketEn) :
          ((state.translated && state.translated.query) || state.query || "");
  var cmp = FS.compareHits(hits, q);
  stage(3, "done");
  det(3, "ссылок " + cmp.stats.links + " · уникальных товаров " + cmp.stats.uniqueTargets +
    " · подтверждено несколькими источниками: " + cmp.stats.confirmed);
  return cmp;
}

// ---- ④ карточки товаров (вставленные страницы + кликовый проход) ------------
function runProductPages(){
  var cards = [];
  state.pages.forEach(function(p){
    if (p.id !== "unknown") return;
    var m = /<link[^>]*rel=["']canonical["'][^>]*href="([^"]+)"/i.exec(p.html) ||
            /<link[^>]*href="([^"]+)"[^>]*rel=["']canonical["']/i.exec(p.html);
    var url = m ? m[1] : "";
    var card = FS.productHtmlToOffer(url, p.html, []);
    if (card.title && (card.price > 0)){
      card.flags.push("вставлена вручную со страницы товара");
      cards.push(card);
      detLine(4, "✓ " + esc(card.title.slice(0, 60)) + " — " + fmtPrice(card.price, card.currency));
    } else if (card.title){
      detLine(4, "<span class='warn'>• страница без цены (не карточка товара?) — " + esc(card.title.slice(0, 50)) + "</span>");
    }
  });
  // кликовый проход (3.11): цены, взятые помощником со страниц товаров по
  // ссылкам выдачи («как человек»: клик → страница → цена из JSON-LD/OG).
  // Точная цена с настоящей страницы магазина — не «≈ из сниппета»
  var seenProductUrls = {};
  cards.forEach(function(c){ if (c.url) seenProductUrls[c.url] = 1; });
  state.pageOffers.forEach(function(po){
    // цена, уже влитая в карточку выдачи или витрины, отдельной карточкой не дублируется
    if (!po || po.merged || !(po.price > 0) || !po.url || seenProductUrls[po.url]) return;
    var card = FS.productReportToOffer(po, ["клик по ссылке выдачи"]);
    if (card){ card.__po = po; cards.push(card); }   // __po: слияние ниже решит, дубль это или самостоятельная карточка
  });
  if (cards.length) stage(4, "done");
  else if (state.pageOffers.length){
    stage(4, "skip");
    det(4, "цены со страниц товаров не подошли к запросу — фильтр честно скрыл их с причиной");
  }
  else { stage(4, "skip"); det(4, "нет вставленных карточек — стадия необязательна"); }
  return cards;
}

// ---- ⑤ Shopify-канал (твой IP) ------------------------------------------------
function runShops(){
  // англоязычные магазины — структурированным английским текстом из плана
  var q = (state.plan && state.plan.queries.marketEn) ||
          (state.translated && state.translated.query) || state.query || "";
  var terms = FC.significantTerms(q);
  var chosen = FS.orderShops(terms).filter(function(s){
    return (s.cats || []).some(function(c){ return terms.indexOf(c) >= 0; });
  });
  if (!chosen.length){
    stage(5, "skip");
    det(5, "в каталоге нет магазинов этой категории (есть: велосипеды, клавиатуры) — стадия пропущена");
    return Promise.resolve([]);
  }
  stage(5, "active");
  det(5, "спрашиваю " + FS.plural(chosen.length, "магазин", "магазина", "магазинов") + " напрямую — запросы идут с твоего IP (CORS открыт)");
  var reports = [];
  var seq = Promise.resolve();
  chosen.forEach(function(shop){
    seq = seq.then(function(){
      return FS.shopifyChannel(shop, q).then(function(rep){
        reports.push(rep);
        state.shopReports = reports;
        if (rep.error) detLine(5, "<span class='bad'>✗ " + esc(shop.name) + ": " + esc(rep.error) + "</span>");
        else detLine(5, "✓ " + esc(shop.name) + ": " + rep.offers.length + " карточек");
      });
    });
  });
  return seq.then(function(){
    stage(5, reports.some(function(r){ return !r.error; }) ? "done" : "error");
    var offers = [];
    reports.forEach(function(r){ offers.push.apply(offers, r.offers); });
    return offers;
  });
}

// ---- ⑥ фильтр и итог ----------------------------------------------------------
function runFilter(cmp, productCards, shopOffers){
  var offers = [];
  offers.push.apply(offers, shopOffers);

  var marketOffers = [], fallback = [];
  if (cmp) cmp.candidates.forEach(function(c){
    if (c.sourceType === "market" && c.price){
      var mo = FS.marketCardToOffer(c, c.engines[0], c.currency || "RUB");
      if (c.priceVia === "shop"){
        // витрина магазина из реестра: цена с его страницы поиска, имя — из реестра
        var st = state.stores[c.engines[0]];
        mo.priceVia = "shop";
        mo.shop = mo.shopName = (st && st.name) || String(c.engines[0]).replace(/^shop:/, "");
      }
      marketOffers.push(mo);
    } else if (c.price && c.priceVia === "snippet"){
      // цена вынута из текста выдачи — полноценное предложение с ценой (≈),
      // а не фолбэк: ec-строка получит источник с ценой из выдачи
      var so = FS.serpCandidateToOffer(c);
      so.variant = c.variant || "";
      marketOffers.push(so);
    } else {
      var fo = FS.serpCandidateToOffer(c);
      fo.variant = c.variant || "";
      fallback.push(c);
      // при «свободном» плане эти же кандидаты добавит этап 1 ниже — второй раз не нужно
      if (!(state.plan && FP)) marketOffers.push(fo);
    }
  });
  // этап 1: веб-ссылка без цены — тоже кандидат. Планировщик снимает за это
  // балл, а не вычёркивает молча: страница товара на сайте бренда без цены
  // полезнее скрытой, а обзор, запчасть и чужая модель получают причину в
  // списке скрытых (прежде такие ссылки молча ждали очереди в резерве)
  if (state.plan && FP) fallback.forEach(function(c){ marketOffers.push(FS.serpCandidateToOffer(c)); });
  offers.push.apply(offers, marketOffers);
  // слияние проверенных цен — ДО вставных карточек (3.19): цена со страницы
  // вливается по адресу в предложение выдачи или витрины, а не в саму себя.
  // Прежний порядок вливал её в собственную вставную карточку (она шла в списке
  // первой) — и один магазин светился двумя строками: «со страницы» и прежней
  // ценой витрины (заметил живой тест 3.18 на карточке с наличием)
  mergeVerified(offers);
  // отчёты страниц, не слившиеся ни в одно предложение (адрес изменился после
  // переадресации, товара в выдаче нет) — самостоятельными карточками
  offers.push.apply(offers, (productCards || []).filter(function(c){ return !c.__po || !c.__po.merged; }));

  // v15: прогонов несколько — берём первый, оставивший хотя бы одно предложение
  // с ценой. Карточки площадок/магазинов/вставленных страниц — доверенные
  // (площадка сама искала по нашему запросу): пропуск слова в названии не прячет
  // их, а лишь помечает флагом. Строгая проверка слов остаётся для веб-сниппетов
  // (google/яндекс/youtube). Именно строгая проверка прятала карточки Ozon/Ali
  // с ценами: в запросе «велосипед sava al pro» слово «велосипед» жёсткое, а в
  // названии магазина «Sava AL Pro 27.5» его нет — в итог попадали одни ролики
  // YouTube с дословным названием («карточки только с youtube»).
  var TRUSTED = function(o){ return o.platform !== "web" || o.verified === true; };
  var f = { hidden: [], medians: {}, median: 0, stats: { total: offers.length, kept: 0, hidden: 0 } };
  var resultOffers = [];

  if (state.plan && FP){
    // этап 1: одна взвешенная оценка (planner.js) вместо четырёх прогонов по
    // словам. Базовая годность — правила filter-core (ссылка, наличие, подделки);
    // дальше три вердикта: основная / похожая / скрыта с причиной
    var shown = [];
    offers.forEach(function(o){
      var why = baseInvalid(o);
      if (why){ f.hidden.push({ offer: o, reason: why }); return; }
      var flags = baseFlags(o);
      if (flags.length) o.flags = (o.flags || []).concat(flags);
      o.trusted = TRUSTED(o);
      var r = FP.scoreOffer(state.plan, o);
      o.verdict = r.verdict; o.reason = r.reason; o.why = r.why; o.score = r.score; o.max = r.max;
      if (r.verdict === "hidden") f.hidden.push({ offer: o, reason: r.reason });
      else shown.push(o);
    });
    // цена против рынка — отдельно по валютам и только среди карточек с ценой
    var priced = shown.filter(function(o){ return o.price > 0; });
    var pf = FC.applyPriceFilter(priced);
    f.hidden = f.hidden.concat(pf.hiddenByPrice);
    f.medians = pf.medians; f.median = pf.median;
    resultOffers = shown.filter(function(o){ return o.price > 0 ? pf.kept.indexOf(o) >= 0 : true; });
    state.looseMatch = false;
  } else {
    // без плана — прежний путь: строгий прогон filter-core, затем мягче
    var qOrig = state.query || (state.translated && state.translated.query) || "";
    var qTr = (state.translated && state.translated.query) || "";
    var passes = [
      { q: qOrig, mode: "all" },
      { q: qOrig, mode: "any" },
      { q: qTr, mode: "all" },
      { q: qTr, mode: "any" }
    ].filter(function(p){ return p.q; });
    var fl = null, chosenIdx = -1;
    for (var pi = 0; pi < passes.length; pi++){
      var cand = FC.filterOffers(offers, passes[pi].q, { termMode: passes[pi].mode, trustedFn: TRUSTED });
      if (!fl) fl = cand;
      if (cand.kept.some(function(o){ return o.price > 0; })){ chosenIdx = pi; fl = cand; break; }
    }
    if (!fl && offers.length) fl = FC.filterOffers(offers, qOrig, { termMode: "any", trustedFn: TRUSTED });
    if (fl){
      f = { hidden: fl.hidden, medians: fl.medians, median: fl.median, stats: fl.stats };
      resultOffers = fl.kept;
    }
    state.looseMatch = chosenIdx > 0;
  }

  if (!resultOffers.length && fallback.length){
    // последний резерв: ссылки без цены, не противоречащие строгим словам запроса
    resultOffers = fallback.filter(function(c){
      return !((c.missingTerms || []).filter(FC.isStrictToken).length);
    }).slice(0, 8).map(function(c){
      return FS.serpCandidateToOffer(c);
    });
    state.usedFallback = true;
  } else state.usedFallback = false;
  f.stats.kept = resultOffers.length;
  f.stats.hidden = f.hidden.length;

  stage(6, "done");
  det(6, "проверено карточек " + f.stats.total + " · прошло " + f.stats.kept + " · скрыто с причинами " + f.stats.hidden +
    (state.usedFallback ? " · непроверенных ссылок (фолбэк): " + resultOffers.length : ""));

  renderResults(resultOffers, f);
}

// базовая годность карточки до оценки релевантности — те же правила, что в
// FC.checkOffer, но без требования цены (веб-ссылка без цены получает −1 балл,
// а не исчезает) и без правила аксессуара (оно в планировщике и не действует
// для запросов про сам аксессуар)
function baseInvalid(o){
  if (!o.title || !o.url) return "неполная карточка: нет ссылки";
  // «нет в наличии» — не причина скрывать (3.18): карточка остаётся без
  // цены, после доступных, с пометкой — см. offerRow и mergeVerified
  var tags = (o.tags || []).join(" ");
  for (var i = 0; i < FC.JUNK.length; i++)
    if (FC.JUNK[i].re.test(o.title) || FC.JUNK[i].re.test(tags)) return FC.JUNK[i].reason;
  return "";
}
function baseFlags(o){
  var flags = [];
  if (FC.REFLAG.test(o.title) || FC.REFLAG.test((o.tags || []).join(" ")))
    flags.push("восстановленный/б-у — обычно дешевле, проверьте состояние");
  if (String(o.title).split(/\s+/).length > 12)
    flags.push("SEO-название (рекламная простыня) — сверили содержимое с запросом, оно совпадает");
  return flags;
}

// ---- рендер итогов -------------------------------------------------------------
// адрес картинки товара из выдачи: только http(s) — иначе плейсхолдер
function imgUrl(u){
  u = String(u || "").trim();
  return /^https?:\/\/[^\s"'<>]+/i.test(u) ? u : "";
}

// в названии есть и бренд, и модель из плана (модель — слитно, через дефис или
// с пробелом: «al pro», «AL-Pro», «ALPRO»)
function brandModelIn(e, title){
  if (!e || !e.brand || !e.model || !title) return false;
  var t = FC.normText(title);
  var only = function(s){ return String(s || "").toLowerCase().replace(/[^a-zа-яё0-9]/g, ""); };
  return (" " + t + " ").indexOf(" " + e.brand + " ") >= 0 &&
         only(t).indexOf(only(e.model)) >= 0;
}

// ---- пересчёт в рубли (3.19, M5) и фильтры просмотра (M4) --------------------
// Курсы приходит с /ping (помощник обновляет раз в неделю, ЦБ РФ); до первых
// данных — вшитая таблица, пересчёт помечается «оценкой». Фильтры просмотра —
// срез УЖЕ собранных предложений без нового обхода (дорожная карта M4): их
// состояние живёт в state.viewFilter и сбрасывается новым поиском
function curRates(){ return (state.rates && state.rates.rates) || null; }
function isRubCur(o){
  var c = String((o && o.currency) || "RUB").trim().toUpperCase();
  return !c || c === "RUB" || c === "РУБ";
}
function rubOf(o){
  if (!(o && o.price > 0)) return null;
  return isRubCur(o) ? o.price : FS.rubApprox(o.price, o.currency, curRates());
}
function rubNote(){
  return (state.rates && state.rates.fresh) ?
    "пересчёт по курсу ЦБ РФ (обновляется раз в неделю)" :
    "пересчёт по вшитой таблице курсов (оценка — курс обновится при подключении)";
}
function viewFilterActive(vf){
  return !!(vf && ((vf.min !== "" && vf.min != null && isFinite(+vf.min)) ||
                   (vf.max !== "" && vf.max != null && isFinite(+vf.max)) ||
                   vf.verified || vf.noUsed || vf.sort !== "rel" ||
                   (vf.off && Object.keys(vf.off).length)));
}
// ключ источника предложения — тот же, по которому строки сгруппированы в карточке
function offerShopKey(o){
  return (o.platform !== "web") ? (o.shopName || FS.hostOf(o.url) || "ссылка") : (FS.hostOf(o.url) || "ссылка");
}
function isUsedOffer(o){
  if (FC.REFLAG.test(o.title || "")) return true;
  return (o.flags || []).some(function(fl){ return /восстановленный|б\/у|б-у/i.test(fl); });
}
// срез карточек фильтрами просмотра: предложения вне диапазона, исключённые
// площадки, непроверенные и б/у уходят из КАРТОЧКИ (карточка без предложений
// скрывается целиком); исходные группы не трогаем — лестница и панель «мало
// карточек» считают по полному итогу, фильтр — дело просмотра
function applyViewFilters(cards, vf){
  var out = cards.map(function(g){
    if (!g) return null;
    var srcs = g.srcs.filter(function(o){
      var p = (o.price > 0 && o.available !== false) ? rubOf(o) : null;
      if (isFinite(+vf.min) && +vf.min > 0 && (p == null || p < +vf.min)) return false;
      if (isFinite(+vf.max) && +vf.max > 0 && (p == null || p > +vf.max)) return false;
      if (vf.verified && !o.verified) return false;
      if (vf.noUsed && isUsedOffer(o)) return false;
      if (vf.off && vf.off[offerShopKey(o)]) return false;
      return true;
    });
    if (!srcs.length) return null;
    return (srcs.length === g.srcs.length) ? g : Object.assign({}, g, { srcs: srcs });
  }).filter(Boolean);
  var bestRub = function(g){
    var m = Infinity;
    g.srcs.forEach(function(o){ var p = (o.price > 0 && o.available !== false) ? rubOf(o) : null; if (p != null && p < m) m = p; });
    return m === Infinity ? null : m;
  };
  if (vf.sort === "cheap" || vf.sort === "expensive"){
    var priced = [], free = [];
    out.forEach(function(g){ (bestRub(g) != null ? priced : free).push(g); });
    priced.sort(function(a, b){ return vf.sort === "cheap" ? bestRub(a) - bestRub(b) : bestRub(b) - bestRub(a); });
    out = priced.concat(free);
  } else if (vf.sort === "verified"){
    out = out.slice().sort(function(a, b){
      var va = a.srcs.some(function(x){ return x.verified; }) ? 1 : 0;
      var vb = b.srcs.some(function(x){ return x.verified; }) ? 1 : 0;
      if (va !== vb) return vb - va;
      return (b.ratio || 0) - (a.ratio || 0);
    });
  }
  return out;
}

// полоса фильтров и сортировки (3.19, M4): над карточками; изменения считаются
// по уже собранным предложениям — без нового обхода, как смена запроса
var vfTimer = null;
function renderFilterBar(shown, total){
  var bar = document.createElement("div");
  bar.className = "filterbar";
  var vf = state.viewFilter || (state.viewFilter = { min: "", max: "", verified: false, noUsed: false, sort: "rel", off: {} });
  // площадки для чипов: популярные по числу предложений текущего итога
  var counts = {};
  (state.lastRender ? state.lastRender.offers : []).forEach(function(o){
    var k = offerShopKey(o);
    counts[k] = (counts[k] || 0) + 1;
  });
  var top = Object.keys(counts).sort(function(a, b){ return counts[b] - counts[a]; }).slice(0, 6);
  bar.innerHTML =
    "<span class='b'>фильтры:</span>" +
    "<label class='fl'>цена от <input type='number' min='0' step='100' id='vfMin' placeholder='0' value='" + esc(vf.min) + "'></label>" +
    "<label class='fl'>до <input type='number' min='0' step='100' id='vfMax' placeholder='∞' value='" + esc(vf.max) + "'> ₽" +
      "<span class='dim' id='vfRubNote' title='" + rubNote() + "'>валютные — с пересчётом</span></label>" +
    "<label class='fl'><input type='checkbox' id='vfVerified'" + (vf.verified ? " checked" : "") + "> только проверенные цены</label>" +
    "<label class='fl'><input type='checkbox' id='vfNoUsed'" + (vf.noUsed ? " checked" : "") + "> без б/у</label>" +
    "<label class='fl'>сортировка <select id='vfSort'>" +
      "<option value='rel'" + (vf.sort === "rel" ? " selected" : "") + ">по релевантности</option>" +
      "<option value='cheap'" + (vf.sort === "cheap" ? " selected" : "") + ">дешевле</option>" +
      "<option value='expensive'" + (vf.sort === "expensive" ? " selected" : "") + ">дороже</option>" +
      "<option value='verified'" + (vf.sort === "verified" ? " selected" : "") + ">проверенные сначала</option>" +
    "</select></label>" +
    (top.length > 1
      ? "<span class='fl'><span class='b'>площадки:</span> " + top.map(function(k){
          return "<button type='button' class='sbtn" + ((vf.off && vf.off[k]) ? " ghost" : "") +
            "' data-shop='" + esc(k) + "' title='скрыть/вернуть предложения площадки'>" + esc(k) + "</button>";
        }).join(" ") + "</span>"
      : "") +
    "<span class='dim' id='vfCount'>показано " + shown + " из " + total + " карточек</span>";
  // ввод не перерисовывает сразу: набор цифр не должен мигать карточками.
  // Поля ищем внутри bar: в документ он попадает ПОСЛЕ возврата отсюда
  var reapply = function(){
    clearTimeout(vfTimer);
    vfTimer = setTimeout(function(){
      if (!state.lastRender) return;
      renderResults(state.lastRender.offers, state.lastRender.f);
    }, 250);
  };
  var num = function(id){ var el = bar.querySelector("#" + id); return el ? String(el.value).replace(/[^\d]/g, "").slice(0, 9) : ""; };
  var minEl = bar.querySelector("#vfMin"), maxEl = bar.querySelector("#vfMax");
  if (minEl) minEl.addEventListener("input", function(){ vf.min = num("vfMin"); reapply(); });
  if (maxEl) maxEl.addEventListener("input", function(){ vf.max = num("vfMax"); reapply(); });
  var vEl = bar.querySelector("#vfVerified");
  if (vEl) vEl.addEventListener("change", function(){ vf.verified = vEl.checked; reapply(); });
  var uEl = bar.querySelector("#vfNoUsed");
  if (uEl) uEl.addEventListener("change", function(){ vf.noUsed = uEl.checked; reapply(); });
  var sEl = bar.querySelector("#vfSort");
  if (sEl) sEl.addEventListener("change", function(){ vf.sort = sEl.value; reapply(); });
  bar.querySelectorAll("button[data-shop]").forEach(function(b){
    b.addEventListener("click", function(){
      var k = b.getAttribute("data-shop");
      vf.off = vf.off || {};
      if (vf.off[k]) delete vf.off[k]; else vf.off[k] = 1;
      reapply();
    });
  });
  return bar;
}

function renderResults(offers, f){
  var out = $("out");
  out.innerHTML = "";
  var histShown = 0;   // карточек динамики цены за одну перерисовку — не больше HIST_CARDS
  var statsEl = $("stats");
  statsEl.innerHTML = "";
  var hid = $("hid");
  if (hid) hid.innerHTML = "";
  state.lastRender = { offers: offers, f: f };   // фильтры просмотра (M4) перерисовывают итог без обхода

  if (!offers.length){
    // пусто: считаем, по каким причинам фильтр всё спрятал, и говорим это прямо
    var reasons = {};
    (f.hidden || []).forEach(function(h){ reasons[h.reason] = (reasons[h.reason] || 0) + 1; });
    var why = Object.keys(reasons).sort(function(a, b){ return reasons[b] - reasons[a]; }).slice(0, 5).map(function(r){
      return reasons[r] > 1 ? r + " — " + reasons[r] : r;
    }).join("; ");
    out.innerHTML = "<div class='fatal'>ничего не нашлось" +
      (why ? ". Почему: " + esc(why) : ". Открой источники кнопками в разделе «технические детали» и нажми там закладку «📨 в фильтр»") +
      (state.stepOffered != null ? ". В строке статуса — кнопка смягчить запрос" : "") + "</div>";
    renderHidden(f.hidden || []);
    state.lastFilter = { main: [], similar: [], hidden: packHidden(f.hidden || []), step: state.ladderStep };
    renderStatus();
    updatePanelSummary();
    return;
  }

  // ecatalog-стиль: один товар — одна строка. Слева название (самое полное из
  // источников), справа — список источников с ценами; один и тот же товар из
  // разных выдач и магазинов склеивается в одну строку по значимым словам.
  var groups = {}, order = [];
  // ключ склейки: для запроса «бренд + модель» — сама модель (все магазины и
  // модификации одной модели в одной карточке: «SAVA A7L Carbon 27.5» и
  // «Велосипед SAVA A7L 700C» раньше расползались на две строки); иначе —
  // значимые слова названия минус слова запроса («велосипед детский»): разные
  // товары не склеиваются, а разные магазины одного товара склеиваются
  var pe = state.plan ? state.plan.entities : null, drop = [];
  var qline = (pe && pe.brand && FP) ? FP.modelLine(state.plan, state.plan.normalized) : null;
  if (pe){
    if (pe.brand) drop.push(pe.brand);
    if (pe.model) drop = drop.concat(pe.model.split(" "));
    if (pe.category) drop.push(pe.category);
    if (pe.categoryRu) drop.push(pe.categoryRu);
    pe.modifiers.forEach(function(m){ if (m.ru) drop.push(m.ru); if (m.en) drop.push(m.en); });
    drop = drop.map(function(w){ return FC.normText(w); }).filter(Boolean);
  }
  function productKey(o){
    var t = FC.normText(o.title);
    // линия модели (3.12): марка + поколение + ступени — «iPhone 15 Pro»,
    // «iPhone 15» и «iPhone 16e» — разные карточки, а память, цвет и размер
    // колеса одной модели карточку не меняют
    var ml = (pe && pe.brand && FP) ? FP.modelLine(state.plan, o.title) : null;
    if (ml && ml.key) return ml.key;
    if (pe && brandModelIn(pe, t)) return "bm:" + pe.brand + " " + pe.model;
    var toks = FC.significantTerms(t);
    var rest = toks.filter(function(x){
      return !drop.some(function(d){
        if (x === d || (d.length >= 4 && x.indexOf(d) === 0)) return true;
        var n = Math.min(x.length, d.length) - 2;   // «детские» / «детский»
        return n >= 4 && x.slice(0, n) === d.slice(0, n);
      });
    });
    return (rest.length ? rest.slice(0, 3).join(" ") : "") || toks.slice(0, 3).join(" ") ||
           String(o.title || "").toLowerCase().slice(0, 80);
  }
  offers.forEach(function(o){
    var key = productKey(o);
    if (!groups[key]){ groups[key] = { title: o.title, flags: [], srcs: [], key: key, variants: [] }; order.push(groups[key]); }
    var g = groups[key];
    if (o.variant && g.variants.indexOf(o.variant) < 0) g.variants.push(o.variant);
    if ((o.title || "").length > g.title.length) g.title = o.title;
    if (!g.img && (o.image || o.img)) g.img = o.image || o.img;   // v14: картинка товара из выдачи
    g.srcs.push(o);
    (o.flags || []).forEach(function(fl){ if (g.flags.indexOf(fl) < 0) g.flags.push(fl); });
  });
  // вердикт кластера — лучшее из его предложений (planner.js): основная или
  // похожая. Впереди основные, внутри — по доле набранных баллов, при равенстве
  // — с ценой, с бо́льшим числом источников, дешевле
  var hasPrice = function(g){ return g.srcs.some(function(x){ return x.price; }); };
  var minPrice = function(g){ return Math.min.apply(null, g.srcs.map(function(x){ return x.price || Infinity; })); };
  order.forEach(function(g){
    var best = g.srcs[0];
    g.srcs.forEach(function(o){ if (o.max && (!best.max || o.score / o.max > best.score / best.max)) best = o; });
    g.best = best; g.verdict = best.verdict || "similar"; g.reason = best.reason || "";
    g.why = best.why || []; g.score = best.score || 0; g.max = best.max || 1;
    g.ratio = g.score / g.max;
    g.url = best.url; g.price = best.price || null; g.currency = best.currency || null;
    // линия модели карточки и её отличие от модели запроса: другая модель
    // показывается с пометкой (пользователь мог ошибиться в модели)
    g.line = (pe && pe.brand && FP) ? FP.modelLine(state.plan, g.title) : null;
    g.other = !!(qline && qline.gen && g.line && g.line.key &&
                 (g.line.gen !== qline.gen || g.line.tiers !== qline.tiers));
    g.name = (g.line && g.line.label) || String(g.title || "").slice(0, 60);
  });
  var verifiedG = function(g){ return g.srcs.some(function(x){ return x.verified; }); };
  order.sort(function(a, b){
    var va = a.verdict === "main" ? 2 : 1, vb = b.verdict === "main" ? 2 : 1;
    if (va !== vb) return vb - va;
    if (b.ratio !== a.ratio) return b.ratio - a.ratio;
    if (verifiedG(b) !== verifiedG(a)) return verifiedG(b) ? 1 : -1;   // проверенные цены — вперёд
    var ha = hasPrice(a) ? 1 : 0, hb = hasPrice(b) ? 1 : 0;
    if (hb !== ha) return hb - ha;
    if (b.srcs.length !== a.srcs.length) return b.srcs.length - a.srcs.length;
    return minPrice(a) - minPrice(b);
  });
  // основные — только с ценой самой площадки: подтверждена на странице товара
  // («со страницы ✓») или показана площадкой в своей выдаче. Карточки без цены
  // (и с «≈ из выдачи») в основные не идут: цель — товар с ценой как на
  // странице, на которую карточка ссылается (живой тест 3.14)
  var priced = function(g){ return g.srcs.some(function(x){ return x.price > 0 && x.priceVia !== "snippet"; }); };
  var mainCards = order.filter(function(g){ return g.verdict === "main" && priced(g); });
  var restCards = order.filter(function(g){ return g.verdict !== "main" || !priced(g); });

  // ---- фильтры и сортировка просмотра (3.19, M4) ------------------------------
  // Срез уже собранных предложений: обхода нет, считается на клиенте — этим
  // фильтры заменяют главный нынешний способ сузить выдачу, смену запроса с
  // новым полным обходом. Полный итог остаётся в mainCards: лестница и панель
  // «мало карточек» смотрят на него, а не на выбранный пользователем срез
  var vf = state.viewFilter || {};
  var vfOn = viewFilterActive(vf);
  var vMain = vfOn ? applyViewFilters(mainCards, vf) : mainCards;
  var vRest = vfOn ? applyViewFilters(restCards, vf) : restCards;
  if (mainCards.length || restCards.length)
    out.appendChild(renderFilterBar(vMain.length + vRest.length, mainCards.length + restCards.length));

  var medLine = document.createElement("div");
  medLine.className = "stats";
  var meds = Object.keys(f.medians || {}).map(function(cur){
    return "<span class='b ok'>медиана " + cur + ": " + fmtPrice(f.medians[cur], cur) + "</span>";
  });
  // единая медиана в рублях (3.19, M5): когда есть цены в разных валютах,
  // сравнивать их можно только приведёнными — иначе медиана «устное упражнение»
  var rubPrices = offers.map(function(o){ return (o.price > 0 && o.available !== false) ? rubOf(o) : null; })
    .filter(function(x){ return x != null; }).sort(function(a, b){ return a - b; });
  var hasForeign = offers.some(function(o){ return o.price > 0 && !isRubCur(o); });
  if (rubPrices.length && (hasForeign || (f.medians && Object.keys(f.medians).length > 1)))
    meds.push("<span class='b ok' title='" + rubNote() + "'>медиана ₽ (с пересчётом): " +
              fmtPrice(rubPrices[Math.floor((rubPrices.length - 1) / 2)], "RUB") + "</span>");
  medLine.innerHTML = meds.join(" ") +
    "<span class='b'>товаров: " + order.length + "</span>" +
    "<span class='b'>предложений: " + offers.length + "</span>" +
    "<span class='b'>с ценой: " + mainCards.length + "</span>" +
    "<span class='b'>остальных: " + restCards.length + "</span>" +
    "<span class='b'>скрыто: " + (f.hidden || []).length + "</span>" +
    (state.usedFallback ? "<span class='b warn'>непроверенные ссылки (фолбэк)</span>" : "");
  statsEl.appendChild(medLine);

  function ecCardEl(g){
    var c = document.createElement("div");
    c.className = "card ec " + (g.verdict === "main" ? "main" : "similar");
    // почему карточка здесь: набранные баллы — у основной, причина — у похожей
    c.title = g.verdict === "main" ? ("почему основная: " + (g.why.join(", ") || "совпадение с запросом")) :
                                     ("похожая: " + (g.reason || "неполное совпадение с запросом"));
    // предложения сгруппированы по источникам: источник с несколькими
    // предложениями — одна строка с медианной ценой, полный список со ссылками
    // раскрывается кликом (живой тест 3.16: длинные списки одинаковых
    // магазинов не читались). Медиана, а не среднее: одна ошибка в цене
    // не уводит строку (среднее — уводит)
    function offerRow(o){
      var approx = o.priceVia === "snippet" ? "≈" : "";
      var tag = o.priceVia === "page" ? "<span class='ec-tag ok' title='цена проверена помощником на самой странице товара'>со страницы ✓</span>" :
                o.priceVia === "market" ? "<span class='ec-tag' title='цена с витрины площадки — на странице товара может отличаться'>маркетплейс</span>" :
                o.priceVia === "shop" ? "<span class='ec-tag' title='цена с витрины магазина — на странице товара может отличаться'>витрина магазина</span>" :
                o.priceVia === "snippet" ? "<span class='ec-tag dim' title='цена из текста выдачи поисковика — на странице товара не проверена'>≈ из выдачи</span>" : "";
      // наличие — заметное поле (живой тест 3.18: его не было видно): цена,
      // проверенная на странице, несёт и наличие — пишем его рядом с ценой;
      // «нет в наличии» — вместо цены: снятый товар остаётся виден, последняя
      // известная цена в подсказке, но не выглядит покупаемым
      var availTag = "";
      if (o.available === false)
        availTag = "<span class='ec-tag warn' title='товар снят с продажи — на момент проверки страницы его не было в наличии'>нет в наличии</span>";
      else if (o.available === true && o.priceVia === "page")
        availTag = "<span class='ec-tag ok' title='наличие проверено на самой странице товара'>в наличии ✓</span>";
      var who = o.platform !== "web" ? (engineName(o.shopName) || FS.hostOf(o.url)) : (FS.hostOf(o.url) || "ссылка");
      var priceHtml = o.available === false
        ? "<span class='ec-price dim' title='снято с продажи; последняя известная цена: " +
          esc(fmtPrice(o.price, o.currency)) + "'>—</span>"
        : (o.price ? "<span class='ec-price price'>" + approx + " " + esc(fmtPrice(o.price, o.currency)) + "</span>"
                   : "<span class='ec-price price dim'>—</span>");
      // «≈ N ₽» рядом с долларовой/евро ценой (3.19, M5): сравнивать цены
      // можно без устного пересчёта в голове; курс — оценка, потому «≈»
      var rub = (o.price > 0 && o.available !== false && !isRubCur(o)) ? FS.rubApprox(o.price, o.currency, curRates()) : null;
      var rubHtml = rub ? " <span class='ec-approx' title='" + rubNote() + "'>≈ " + esc(fmtPrice(rub, "RUB")) + "</span>" : "";
      return "<a class='ec-src' href='" + esc(safeUrl(o.url)) + "' target='_blank' rel='noopener noreferrer' title='" +
        esc(String(o.title || "").slice(0, 140)) + "'>" +
        "<span class='ec-shop'>" + esc(who) + "</span>" +
        priceHtml + rubHtml + tag + availTag + "</a>";
    }
    var srcGroups = {};
    g.srcs.slice().sort(function(a, b){
      var va = a.verified ? 1 : 0, vb = b.verified ? 1 : 0;
      if (va !== vb) return vb - va;
      // сначала доступные (3.18): снятые с продажи — в конце, до них те,
      // что можно купить прямо сейчас
      var na = a.available === false ? 1 : 0, nb = b.available === false ? 1 : 0;
      if (na !== nb) return na - nb;
      return (a.price || Infinity) - (b.price || Infinity);
    }).forEach(function(o){
      var k = o.platform !== "web" ? (o.shopName || FS.hostOf(o.url) || "ссылка") : (FS.hostOf(o.url) || "ссылка");
      (srcGroups[k] = srcGroups[k] || []).push(o);
    });
    var srcs = Object.keys(srcGroups).map(function(k){
      var list = srcGroups[k];
      if (list.length === 1) return offerRow(list[0]);
      // медиана — по доступным предложениям (3.18): если все сняты, группа
      // честно пишет «нет в наличии», а не цену, по которой купить нельзя
      var prices = list.map(function(o){ return (o.price > 0 && o.available !== false) ? o.price : null; })
        .filter(function(p){ return p != null; }).sort(function(a, b){ return a - b; });
      var med = prices.length ? prices[Math.floor((prices.length - 1) / 2)] : null;
      var allOut = list.every(function(o){ return o.available === false; });
      var anyVerified = list.some(function(o){ return o.verified; });
      // медиана в чужой валюте — с пересчётом в рубли рядом (3.19, M5)
      var medCur = (list[0] && list[0].currency) || "RUB";
      var medRub = (med && !isRubCur({ currency: medCur })) ? FS.rubApprox(med, medCur, curRates()) : null;
      return "<details class='ec-grp'><summary title='все предложения источника — клик раскрывает список со ссылками'>" +
        "<span class='ec-shop'>" + esc(k) + "</span>" +
        (allOut ? "<span class='ec-price dim'>нет в наличии</span>"
                : (med ? "<span class='ec-price'>" + esc(fmtPrice(med, medCur)) + "</span>" +
                         (medRub ? " <span class='ec-approx' title='" + rubNote() + "'>≈ " + esc(fmtPrice(medRub, "RUB")) + "</span>" : "")
                        : "<span class='ec-price dim'>—</span>")) +
        "<span class='ec-tag'>" + list.length + " предл. · медиана</span>" +
        (anyVerified ? "<span class='ec-tag ok' title='среди предложений есть цена, проверенная на самой странице товара'>✓</span>" : "") +
        "</summary>" + list.map(offerRow).join("") + "</details>";
    }).join("");
    var verified = g.srcs.some(function(x){ return x.verified; });
    // картинка товара (из выдачи), если не загрузилась — плейсхолдер с буквой
    var img = imgUrl(g.img);
    var th = img
      ? "<img class='ec-th' src='" + esc(img) + "' alt='' loading='lazy' referrerpolicy='no-referrer'>"
      : "<div class='ec-th ph'>" + esc((g.title || "?").charAt(0).toUpperCase()) + "</div>";
    var whyLine = g.verdict !== "main"
      ? "<div class='why'>" + esc(g.reason || "похожая: неполное совпадение с запросом") + "</div>" : "";
    var hasPriced = g.srcs.some(function(x){ return x.price > 0; });
    // наличие карточки — сводкой в мета-строке (живой тест 3.18: поле наличия
    // не было видно): все сняты — честная пометка; проверено на странице — ✓
    var gAllOut = g.srcs.length > 0 && g.srcs.every(function(x){ return x.available === false; });
    var gAvailOk = g.srcs.some(function(x){ return x.available === true && x.priceVia === "page"; });
    var availMeta = gAllOut ? " · <span class='warn'>нет в наличии</span>" :
                    (gAvailOk ? " · <span class='ok'>наличие проверено ✓</span>" : "");
    var modelLineHtml = (g.line && g.line.label)
      ? "<div class='ec-model'>модель: <b>" + esc(g.line.label) + "</b>" +
        (g.other ? " <span class='warn'>— другая модель, в запросе «" + esc(qline.label) + "»</span>" : "") + "</div>" : "";
    var extra = g.variants.map(function(v){ return "<span class='b warn'>" + esc(v) + "</span>"; });
    var rev = state.reviews[g.key] || [];
    var revHtml = rev.length ? rev.map(function(x){
      return "<a class='ec-rev' href='" + esc(safeUrl(x.url)) + "' target='_blank' rel='noopener noreferrer' title='" +
        esc(String(x.title || "").slice(0, 120)) + "'><b>" + esc(x.kindRu) + "</b> " + esc(String(x.title || "").slice(0, 60)) + "</a>";
    }).join("") : "<a class='ec-rev' href='" + esc(safeUrl(FS.buildEngineUrl("yandex", "отзывы " + g.name))) +
      "' target='_blank' rel='noopener noreferrer'>отзывы — искать в Яндексе</a>";
    c.innerHTML =
      th +
      "<div class='ec-name'>" +
        "<a class='t' href='" + esc(safeUrl(g.url)) + "' target='_blank' rel='noopener noreferrer'>" + esc(g.title) + "</a>" +
        modelLineHtml +
        whyLine +
        "<div class='ec-meta'>" + (verified ? "проверенная карточка товара · " : (hasPriced ? "цены не проверены на страницах товаров · " : "")) +
          "источников: " + g.srcs.length +
          (state.usedFallback ? " · фолбэк" : "") + availMeta + "</div>" +
        ((g.flags.length || extra.length) ? "<div class='badges'>" + extra.concat(g.flags.slice(0, 3)).map(function(x){
          return "<span class='b" + (/дороже рынка|сверь|не проверено/i.test(x) ? " warn" : "") + "'>" + esc(x) + "</span>";
        }).join("") + "</div>" : "") +
      "</div><div class='ec-srcs'>" + srcs + "</div>" +
      "<div class='ec-revs'><span class='ec-revs-t'>отзывы</span>" + revHtml + "</div>";
    var im = c.querySelector("img.ec-th");
    if (im) im.addEventListener("error", function(){
      var ph = document.createElement("div");
      ph.className = "ec-th ph";
      ph.textContent = (g.title || "?").charAt(0).toUpperCase();
      im.replaceWith(ph);
    });
    // динамика цены — отдельной карточкой под основной (помощник с историей цен)
    if (histShown < HIST_CARDS && Ch && helperHas("history") && hasPriced){
      histShown++;
      try { histBlock(c, g); } catch(e){}
    }
    return c;
  }
  vMain.forEach(function(g){ out.appendChild(ecCardEl(g)); });
  if (!vMain.length && vRest.length){
    var empty = document.createElement("div");
    empty.className = "fatal";
    empty.innerHTML = "под фильтры не подошло ни одной карточки с ценой" +
      (vfOn ? " — ослабь фильтры над карточками" : " — карточки без цены собраны ниже") +
      "<div style='margin-top:6px;font-size:12.5px;color:var(--ink3)'>цена в основных карточках — подтверждённая: со страницы товара или витрины площадки</div>";
    out.appendChild(empty);
  }
  if (vRest.length){
    var noPriceN = vRest.filter(function(g){ return g.verdict === "main"; }).length;
    var d = document.createElement("details");
    d.className = "restbox";
    d.innerHTML = "<summary>похожие на запрос: " + (vRest.length - noPriceN) +
      (noPriceN ? " · без цены: " + noPriceN : "") + " (свёрнуто)</summary>";
    vRest.forEach(function(g){ d.appendChild(ecCardEl(g)); });
    out.appendChild(d);
  }

  // ссылки без подтверждённой цены — свёрнутым блоком: помощник их открыл,
  // цена в разметке не нашлась, но перейти можно и вручную (живой тест 3.15:
  // такие ссылки раньше пропадали совсем)
  if (state.checkedOffers.length){
    var co = document.createElement("details");
    co.className = "restbox checkedbox";
    co.innerHTML = "<summary>ссылки без цены: " + state.checkedOffers.length +
      " — открыты, цена на странице не нашлась (показать)</summary>" +
      state.checkedOffers.map(function(x){
        var why = /навигация|^сеть/.test(x.block) ? " · ссылка не открылась" :
                 /капча|антибот/.test(x.block) ? " · антибот на странице" : "";
        return "<div class='chlink'><a href='" + esc(safeUrl(x.url)) + "' target='_blank' rel='noopener noreferrer'>" +
          esc(String(x.title || x.url).slice(0, 90)) + "</a><span class='dim'>" + esc(x.src) + why + "</span></div>";
      }).join("");
    out.appendChild(co);
  }

  // мало карточек с ценой — предложить, как собрать больше (живой тест 3.15):
  // шаги лестницы ослабления и ручные заходы, похожие товары уже показаны выше.
  // Срез фильтрами просмотра — не повод смягчать запрос: считаем по полному итогу
  if (!vfOn && mainCards.length < 3){
    var p2 = state.plan;
    var stepsLeft = p2 && p2.ladder && p2.ladder.ru ? p2.ladder.ru.slice(state.ladderStep + 1) : [];
    var stepBtns = stepsLeft.map(function(st, i){
      return "<button type='button' class='sbtn' data-act='step' data-step='" + (state.ladderStep + 1 + i) +
        "' title='" + esc(st.q) + "'>«" + esc(st.name) + "»</button>";
    }).join(" ");
    var manual = ["yandex", "google", "ozon"].map(function(id){
      var q2 = id === "ozon" && p2 ? p2.queries.market : state.query;
      return "<a class='sbtn ghost' href='" + esc(FS.buildEngineUrl(id, q2)) + "' target='_blank' rel='noopener noreferrer'>" +
        esc(engineName(id)) + " — самому</a>";
    }).join(" ");
    var few = document.createElement("div");
    few.className = "fewbox";
    // пометка авто-шага (3.18): человек видит, что запрос смягчили за него, и
    // каким текстом искали, — результат ниже не выглядит «ответом не на спрос»
    var softNote = "";
    if (state.autoStepped && state.ladderStep > 0 && p2 && p2.ladder && p2.ladder.ru[state.ladderStep])
      softNote = "<div class='few-t dim'>искал мягче — шаг " + (state.ladderStep + 1) + ", «" +
        esc(p2.ladder.ru[state.ladderStep].q) + "» — вот что нашлось</div>";
    few.innerHTML = softNote + "<div class='few-t'>карточек с ценой: " + mainCards.length +
      " — мало, как собрать больше:</div><div class='few-acts'>" +
      (stepBtns ? "<span class='b'>запрос шире:</span> " + stepBtns + " " : "") +
      "<span class='b'>искать самому:</span> " + manual + "</div>";
    out.appendChild(few);
  }

  renderHidden(f.hidden || []);
  state.lastFilter = { main: mainCards, similar: restCards, hidden: packHidden(f.hidden || []), step: state.ladderStep };
  renderStatus();
  updatePanelSummary();
}

// скрытые карточки с причина́ми — списком в технической панели и в отчёте этапа 0
function packHidden(list){
  return (list || []).map(function(h){
    var o = h.offer || h;
    return { title: o.title || "", url: o.url || "", reason: h.reason || o.reason || "",
             why: o.why || [], score: o.score, max: o.max, price: o.price || null, currency: o.currency || null };
  });
}
function renderHidden(list){
  var hb = $("hidbox");
  if (!hb) return;
  if (!list.length){ hb.hidden = true; return; }
  hb.hidden = false;
  $("hidsum").textContent = "скрыто: " + list.length + " (с причина́ми)";
  $("hid").innerHTML = list.map(function(h){
    var o = h.offer || h;
    return "<div class='hid'><div class='r'>✗ " + esc(h.reason || o.reason || "") + "</div>" +
      "<a href='" + esc(safeUrl(o.url)) + "' target='_blank' rel='noopener noreferrer'>" +
      esc(String(o.title || "").slice(0, 90)) + "</a></div>";
  }).join("");
}

// ============================================================================
// ПОТОК ПОИСКА: «искать» → страница выбирает канал (помощник, расширение,
// «Шаттл» или окна) и открывает источники → выдачи приходят сами (помощник,
// расширение, скрипт-мост) или одним кликом по закладке «📨 в фильтр» →
// две выдачи → итог с медианой собирается здесь сам.
// ============================================================================

// самообучение (3.11): перестановка источников по статистике помощника —
// кто отвечал (ok) идёт раньше, кто капчил и падал — в конец. Порядок плана
// остаётся внутри групп: Яндекс первым из отвечавших и последним из капченных
function reorderQueue(queue){
  var eng = (state.appInfo && state.appInfo.engines) || {};
  function stats(id){
    var e = eng[id];
    if (!e || typeof e !== "object") return { known: false, s: 0 };
    var n = (e.ok || 0) + (e.err || 0) + (e.block || 0);
    if (!n) return { known: false, s: 0 };
    // успеваемость с штрафом за капчу: капча дороже ошибки (ждёт человека)
    return { known: true, s: ((e.ok || 0) * 2 - (e.err || 0) - (e.block || 0) * 3) / n };
  }
  return queue.slice().sort(function(a, b){
    var sa = stats(a), sb = stats(b);
    if (!sa.known && !sb.known) return 0;
    if (!sa.known) return -1;            // о новом источнике ничего не знаем — на месте
    if (!sb.known) return 1;
    return sb.s - sa.s;
  });
}

// история поисков (живёт в папке данных помощника, приходит в /ping):
// чипы под строкой поиска — клик запускает тот же запрос заново
function renderHistory(){
  var box = $("hist");
  if (!box) return;
  var h = (state.appInfo && state.appInfo.history) || [];
  var cur = normQ(state.query);
  var seen = {};
  var items = h.filter(function(x){
    if (!x || !x.text || seen[x.text]) return false;
    seen[x.text] = 1;
    return normQ(x.text) !== cur;
  }).slice(0, 6);
  // перерисовка только по изменению — сердце страницы дёргает /ping каждые пару секунд
  var sig = JSON.stringify(items);
  if (sig === state.histSig){ box.hidden = !items.length; return; }
  state.histSig = sig;
  if (!items.length){ box.hidden = true; box.innerHTML = ""; return; }
  box.hidden = false;
  box.innerHTML = "<span class='histlbl'>недавние:</span> " + items.map(function(x){
    return "<button type='button' class='histchip' data-q='" + esc(x.text) + "'>" + esc(x.text) + "</button>";
  }).join(" ");
}
function initHistory(){
  var box = $("hist");
  if (!box) return;
  box.addEventListener("click", function(ev){
    var b = ev.target && ev.target.closest ? ev.target.closest(".histchip") : null;
    if (!b) return;
    $("q").value = b.getAttribute("data-q") || "";
    startSearch();
  });
}

function startSearch(){
  var q = ($("q").value || "").trim();
  if (!q){
    addLog("введи запрос — например, «sava a7l carbon road bike» или «детский велосипед»", "warn");
    $("q").focus();
    return;
  }
  // в режиме приложения поиск идёт только из собственного Chrome помощника.
  // Его ещё нет — не гоняем заведомо пустой поиск, а показываем кнопку установки
  var ai = state.appInfo;
  if (state.appMode && ai && ai.browserEnv && ai.browserEnv.supported &&
      !(ai.browsers && ai.browsers.length)){
    var bi = ai.browserInstall || null;
    var installing = !!(bi && bi.phase && bi.phase !== "done" && bi.phase !== "error");
    addLog(installing ? "свой Chrome устанавливается — поиск заработает сразу после установки" :
                        "поиск пойдёт сразу после установки собственного Chrome — кнопка выше", "warn");
    var icard = $("appInstall");
    if (icard && icard.scrollIntoView) icard.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  // подсказки больше не нужны: поиск пошёл — плашка уходит, чтобы не мешать анимации
  clearTimeout(suggestTimer);
  var sg = $("sugg");
  if (sg) sg.hidden = true;
  // переиспользование сбора при уточнении (3.19, M7): сущности нового запроса
  // пересекаются со старым («sava al 7 pro» → «sava a7l») — товары те же,
  // страницы уже собраны: отчёты выдач и проверенные цены переносим, обходим
  // только новое. Смена товара — всё с нуля, как раньше; старые предложения
  // план нового запроса оценивает заново — нерелевантные он скроет сам
  var carry = (FP && state.query && FP.isRefinement(state.query, q)) ? {
    pages: state.pages.slice(), pastedIds: state.pastedIds.slice(),
    pageOffers: state.pageOffers.slice(), pageOffersBy: Object.assign({}, state.pageOffersBy),
    pageChecked: Object.assign({}, state.pageChecked), checkedOffers: state.checkedOffers.slice(),
    aiAnswers: state.aiAnswers.slice(), reviews: Object.assign({}, state.reviews)
  } : null;
  state.pages = []; state.pastedIds = []; state.openedIds = []; state.autos = {};
  state.pageOffers = []; state.pageOffersBy = {}; state.verifyNotes = 0;   // проверка цен — заново
  state.pageChecked = {}; state.stores = {}; state.corrected = ""; state.variants = [];
  state.checkedOffers = [];
  state.followups = []; state.followQueued = false; state.reviewQueued = false;
  state.reviews = {}; state.histCache = {};
  state.region = ($("region") ? $("region").value : "").trim().slice(0, 80);   // город: магазины рядом и уточнение запроса
  try { localStorage.setItem("fsRegion", state.region); } catch(e){}
  state.dedupTs = {};   // дедуп отчётов — на новый поиск с чистого листа
  state.aiAnswers = [];
  state.shopReports = []; state.shopOffers = []; state.usedFallback = false;
  state.query = q; state.finalized = false; state.searching = true;
  state.tabsOpened = false; state.passForced = false; state.stepOffered = null;
  state.autoStepped = false;    // авто-шаг лестницы — один на запуск поиска (3.18)
  state.tFirstPrice = 0;        // метрика времени до первой проверенной цены (3.18)
  state.searchStartedAt = Date.now();
  state.viewFilter = { min: "", max: "", verified: false, noUsed: false, sort: "rel", off: {} };   // фильтры просмотра — заново (M4)
  state.lastFilter = null; state.note = "";
  if (carry){
    state.pages = carry.pages; state.pastedIds = carry.pastedIds;
    state.pageOffers = carry.pageOffers; state.pageOffersBy = carry.pageOffersBy;
    state.pageChecked = carry.pageChecked; state.checkedOffers = carry.checkedOffers;
    state.aiAnswers = carry.aiAnswers; state.reviews = carry.reviews;
    addLog("уточнение запроса: переношу сбор прошлого поиска — отчётов " + carry.pages.length +
           ", проверенных цен " + carry.pageOffers.length + ", ИИ-ответов " + carry.aiAnswers.length +
           " (план нового запроса оценит их заново)");
    courier("уточнение — проверенные цены прошлого поиска доезжают сами, обход идёт по новому тексту");
  }
  stopShuttle();        // шаттл прежнего поиска больше не нужен
  stopHelper();         // помощник прежнего поиска — тоже (он закроет браузер)
  state.helperReady = false;
  state.helperInfo = null;

  buildStages();
  ensureQuery(false);
  // этап 1: источники — из плана (3–4 по намерению); без плана — прежний список.
  // Самообучение (3.11): статистика из истории помощника двигает источники,
  // которые lately капчат или падают, в конец очереди — сначала те, что отвечали
  state.queue = state.plan ? state.plan.sources.slice() : TAB_ENGINES.concat(EXTRA_ENGINES);
  state.queue = reorderQueue(state.queue);
  $("out").innerHTML = ""; $("hidbox").hidden = true; $("stats").innerHTML = "";
  renderAiCards();

  stage(2, "active");
  state.queue.forEach(function(id){ if (!state.autos[id]) state.autos[id] = { state: "wait" }; });
  renderChips();

  // магазины — напрямую с твоего IP (CORS открыт, прокси не нужен)
  state.shopsPromise = runShops().then(function(offers){
    state.shopOffers = offers;
    if (state.finalized) rerunFinal();
    return offers;
  }, function(){ return []; });

  // канал страница выбирает сама (шаг 8) и показывает его в строке статуса
  probeHelper(function(helperOk, why, info){
    loadRegistry(function(){ afterProbe(helperOk, why, info); });   // магазини реестра — в план до выбора канала
  });
}

function afterProbe(helperOk, why, info){
    var q = state.query;
    state.helperReady = helperOk;
    state.helperInfo = info;
    if (Ch && Ch.HELPER.enabled && !helperOk && why !== "off"){
      if (info && info.browser && info.browser.ok === false)
        addLog("помощник работает, но " + esc(info.browser.error || "без браузера") + " — ищу другим каналом", "warn");
      else if (why === "timeout")
        addLog("помощник на " + Ch.HELPER.base + " не ответил за секунду. " + Ch.LOCAL_NET_HINT, "warn");
      else
        addLog("локальный помощник не запущен (" + Ch.HELPER.base + ") — канал без него");
      if (why === "timeout")
        // браузер мог показать вопрос о локальной сети и ждать ответа: смотрим
        // ещё раз, дольше — ответит, и следующий поиск пройдёт через помощника
        probeHelper(function(ok2, why2, info2){
          if (!ok2) return;
          state.helperReady = true;
          state.helperInfo = info2;
          addLog("помощник ответил — следующий поиск пройдёт через него, без кликов");
        }, Ch.HELPER.slowProbeMs);
    }
    var channel = chooseChannel();
    if (channel !== "extension") addRegistryStores();   // магазины реестра — в очередь поиска
    if (channel === "helper" && !startHelper()){
      channel = state.channel = fallbackChannel();
      state.channelWhy = "помощник не принял план — запасной канал";
    }
    addLog("канал сбора: " + (Ch ? Ch.label(channel) : channel) + " — " + state.channelWhy);
    renderChannel();
    var intent = state.plan ? state.plan.intentRu : "без плана";

    if (channel === "helper"){
      // этап 3: помощник сам обходит источники в отдельном профиле браузера —
      // окна и закладка не нужны; отчёты принимает helperResult
      addLog("ищу «" + esc(q) + "» (" + esc(intent) + "): канал — локальный помощник, " +
             state.queue.length + " источников по одному");
      courier("помощник сам обходит источники — ничего нажимать не нужно, окна не открываются");
    } else if (channel === "extension"){
      // расширение: каждую выдачу открывает фон (tabs.create, в фоне) и помечает
      // как «нашу» — она отчитывается сама и закрывается. Окна и окно-анимация
      // не нужны: прогресс виден в чипах и строке статуса
      var openedE = openSources(state.queue, false);
      if (!openedE){
        courier("расширение не открыло ни одной вкладки — открой источники кнопками в «технических деталях» или переустанови расширение");
      } else {
        courier("расширение открывает <b>" + openedE + "</b> из " + state.queue.length + " источников: " +
          esc(state.queue.map(engineName).join(", ")) + " — выдачи придут сами и вкладки закроются, ничего нажимать не нужно");
      }
      addLog("ищу «" + esc(q) + "» (" + esc(intent) + "): канал — расширение-мост, открыто " +
        openedE + " из " + state.queue.length + " источников");
    } else if (channel === "shuttle" && startShuttle() !== false){
      // «Шаттл»: одна вкладка идёт по очереди источников (подсказка — в строке статуса)
      state.tabsOpened = true;
      addLog("ищу «" + esc(q) + "» (" + esc(intent) + "): канал «Шаттл», закладка нужна на каждой выдаче");
      var boS = $("bridgeOff");
      if (boS) boS.hidden = false;
    } else {
      state.channel = "windows";
      // окна источников из плана каскадом (друг под другом), последним —
      // окно-анимация: оно перекрывает всю стопку и показывает живой прогресс
      var opened = openSources(state.queue, true);
      var workerOk = opened > 0 && openWorkerWindow(q);
      if (!opened){
        courier("браузер заблокировал окна поиска — разреши всплывающие окна для этого сайта (значок в адресной строке) и нажми «искать» ещё раз, либо открой источники кнопками в «технических деталях»");
        addLog("окна заблокированы браузером", "warn");
      } else {
        var failed = state.queue.filter(function(id){ var a = state.autos[id]; return !!(a && a.state === "err"); }).map(engineName);
        courier("открыл <b>" + opened + "</b> окон: " + esc(state.queue.map(engineName).join(", ")) +
          ". Со скриптом окна отчитываются сами и закрываются; без него — один клик по закладке «📨 в фильтр» в каждом" +
          (failed.length ? ". Не открылись: " + esc(failed.join(", ")) + " — кнопки в «технических деталях»" : ""));
        addLog("ищу «" + esc(q) + "» (" + esc(intent) + "): открыл " + opened +
          " окон: " + esc(state.queue.map(engineName).join(", ")) + (workerOk ? " + окно поиска" : "") +
          (failed.length ? "; не открылись: " + esc(failed.join(", ")) : ""));
      }
      var bo = $("bridgeOff");
      if (bo) bo.hidden = false;
    }
    renderChips();
    renderStatus();
}

function finishSearch(){
  if (state.finalized){ rerunFinal(); return; }
  state.finalized = true;
  state.searching = false;
  stage(2, "done");
  var srcs = serpCount();
  // окну-анимации — сигнал «готово» (оно само доиграет анимацию и закроется);
  // окна поисковиков, которые ещё открыты, пробуем закрыть от имени открывшей
  // страницы; свою вкладку выдвигаем на передний план
  try { if (relayChannel) relayChannel.postMessage({ fsWorkerDone: 1, srcs: srcs, query: state.query }); } catch(e){}
  closeOurWindows();
  // копия очереди в ЭТОЙ вкладке (оставалась для запасной ссылки) больше не
  // нужна: иначе её получили бы окна, открытые позже по кнопкам источников
  if (Sh) Sh.clear();
  try { window.focus(); } catch(e){}
  var late = (state.channel === "shuttle" && state.shuttle && !state.shuttle.done) ?
    "шаттл ещё идёт по источникам — закладка на следующей выдаче довезёт остальное, итог пересчитается сам" :
    (state.channel === "helper" && state.helper) ?
    "помощник ещё идёт по источникам — остальное довезёт сам, итог пересчитается сам" :
    (state.channel === "extension" && !passSettled()) ?
    "вкладки расширения ещё идут — довезут остальное сами, итог пересчитается сам" :
    "поздние окна пересчитают его сами";
  courier("итог собран из " + FS.plural(srcs, "поисковика", "поисковиков", "поисковиков") + "; " + late + ". Цены с площадок — кнопки в «технических деталях»");
  addLog("итог собран: " + FS.plural(srcs, "источник", "источника", "источников") + ", ИИ-ответов: " + state.aiAnswers.length);
  // метрика «время до первой проверенной цены» (3.18): главный ориентир
  // дорожной карты; таймер считает с «искать» до первой цены со страницы товара
  if (state.tFirstPrice)
    addLog("время до первой проверенной цены: " + (state.tFirstPrice / 1000).toFixed(1) +
      " с (поиск целиком — " + ((Date.now() - (state.searchStartedAt || Date.now())) / 1000).toFixed(1) + " с)");
  renderChips();
  rerunFinal();
}

function rerunFinal(){
  var cmp = runCompare();
  var productCards = runProductPages();
  renderAiCards();
  var build = function(){
    try { runFilter(cmp, productCards, state.shopOffers); }
    catch(e){
      det(6, "<span class='bad'>сборка итога не удалась: " +
        esc(String(e && e.stack || e).split("\n").slice(0, 3).join(" | ").slice(0, 220)) + "</span>");
      addLog("ошибка сборки итога: " + esc(String(e && e.message || e).slice(0, 120)), "bad");
      stage(6, "error");
    }
    maybeStepDown();
  };
  if (state.shopsPromise) state.shopsPromise.then(build, build);
  else build();
}

// ---- лестница ослабления (P14) -------------------------------------------------
// Шаг вниз — только когда все источники текущего прохода отчитались (или итог
// собран кнопкой «готово») и основных карточек меньше трёх. Когда поиск идёт
// расширением, шаг переспрашивается сам (вкладки откроет оно); иначе — кнопка
// в строке статуса: браузер не даёт открыть вкладку «Шаттла» или окно без клика
function maybeStepDown(){
  var p = state.plan, lf = state.lastFilter;
  if (!p || !FP || !lf || !state.finalized) return;
  var last = Math.min(p.ladder.ru.length, p.ladder.en.length) - 1;
  if (state.ladderStep >= last || state.stepOffered != null) return;
  // «мало основных» — по предложениям с ценой, а не по карточкам: для запроса
  // «бренд + модель» одна карточка с пятью магазинами — норма, а не повод
  // смягчать запрос (по карточкам она считалась одной и лестница срабатывала).
  // Снятые с продажи не считаются (3.18): купить их нельзя
  var mainPriced = 0;
  lf.main.forEach(function(g){ (g.srcs || []).forEach(function(o){ if (o.price > 0 && o.available !== false) mainPriced++; }); });
  if (mainPriced >= 3) return;
  if (!state.passForced && !passSettled()) return;
  var next = state.ladderStep + 1;
  var line = "шаг " + (next + 1) + " из " + (last + 1) + " — " + p.ladder.ru[next].name + ": «" + p.ladder.ru[next].q + "»";
  var whyFew = "основных предложений с ценой меньше трёх (" + mainPriced + ")";
  // авто-шаг (3.18): при скудном итоге следующий шаг лестницы проходится сам —
  // расширение открывает вкладки шага, помощник обходит источники сам. Один
  // авто-шаг на поиск: дальше — снова кнопки, смягчать бесконечно без
  // человека нечестно. «Шаттл» и окна сами шаг не пройдут: без клика вкладку
  // открыть нельзя
  var auto = !state.autoStepped && planSerpSources().length > 0 &&
    ((state.channel === "extension" && state.extMode) ||
     (state.channel === "helper" && state.helperReady));
  if (auto) state.autoStepped = true;
  state.stepOffered = next;
  addLog(whyFew + (auto ? " — мало карточек, искал мягче сам: " : " — предлагаю лестницу ослабления, ") + esc(line), "warn");
  detLine(6, "<span class='warn'>• " + (auto ? "искал мягче — " + whyFew + ": " : "лестница ослабления (" + whyFew + "): ") +
    esc(line) + (auto ? " — вот что нашлось; остановить — кнопка «стоп»" : " — кнопка в строке статуса") + "</span>");
  if (auto) openLadderStep(true);
  else renderStatus();
}
// шаг лестницы: auto — расширение открывает вкладки шага само; без auto — по
// кнопке в строке статуса (помощник обойдёт шаг сам, «Шаттл» — новой вкладкой,
// иначе — окна)
function openLadderStep(auto){
  var p = state.plan;
  if (!p || state.stepOffered == null) return;
  state.ladderStep = state.stepOffered; state.stepOffered = null; state.passForced = false;
  var st = p.ladder.ru[state.ladderStep];
  var line = "шаг " + (state.ladderStep + 1) + " из " + p.ladder.ru.length + " — " + st.name + ": «" + st.q + "»";
  if (auto){
    // новый проход: отчёты прежнего прохода не считаются — итог пересоберётся,
    // когда все источники шага отчитаются или откажутся
    state.pastedIds = [];
    state.finalized = false; state.searching = true;
    stage(2, "active");
  }
  addLog("лестница ослабления, " + esc(line));
  detLine(6, "• лестница ослабления: " + esc(line));
  renderPlan();
  var serp = planSerpSources();
  if (state.channel === "helper" && state.helperReady && serp.length && startHelper(serp)){
    // помощник: шаг лестницы он обходит сам, отчёты придут как в начале поиска
    addLog("лестница ослабления: помощник обходит шаг сам — " + esc(serp.map(engineName).join(" → ")));
    renderChips();
    renderStatus();
    return;
  }
  if (!auto && state.channel === "shuttle" && serp.length && startShuttle(serp)){
    // «Шаттл»: новая вкладка с очередью шага, остальное — как в начале поиска
    addLog("лестница ослабления: шаттл шага — " + esc(serp.map(engineName).join(" → ")));
    renderChips();
    renderStatus();
    return;
  }
  var opened = openSources(serp, !auto && state.channel === "windows");
  var failed = serp.filter(function(id){ var a = state.autos[id]; return !!(a && a.state === "err"); }).map(engineName);
  courier("смягчил запрос (" + esc(st.name) + "): " +
    (opened ? "открыл " + opened + " окон — " : "окна не открылись — ") +
    esc(serp.map(engineName).join(", ")) + (failed.length ? "; не открылись: " + esc(failed.join(", ")) : ""));
  renderChips();
  renderStatus();
}

// ---- ручной режим (без «искать»): вставил → нажал «разобрать» ------------------
function runAll(){
  if (!stageEls[1]) buildStages();
  state.offers = [];
  if (!ensureQuery(true)){
    det(1, "<span class='bad'>введи запрос или вставь страницу — запрос подхватится сам из заголовка</span>");
    stage(1, "error");
    return;
  }
  if (!state.pages.length){
    stage(2, "error");
    det(2, "<span class='bad'>нет источников: нажми «искать» — вкладки откроются сами, или вставь страницу/JSON вручную</span>");
    return;
  }
  $("out").innerHTML = "";
  $("hidbox").hidden = true;
  state.finalized = true; state.searching = false; state.note = "";
  addLog("разбираю вручную: " + FS.plural(state.pages.length, "страница", "страницы", "страниц") + ", запрос «" + esc(state.query) + "»");
  rerunFinal();
}

// ---- экспорт --------------------------------------------------------------------
function exportJson(){
  var cards = Array.prototype.map.call($("out").querySelectorAll(".card:not(.ai-card)"), function(c){
    return { title: c.querySelector("a.t").textContent, url: c.querySelector("a.t").href };
  });
  if (!cards.length){ addLog("нечего экспортировать — итог ещё не собран", "warn"); return; }
  var data = {
    query: state.query, translated: state.translated,
    exportedAt: new Date().toISOString(),
    aiAnswers: state.aiAnswers.map(function(a){ return { source: engineName(a.src), text: a.text.slice(0, 500) }; }),
    pages: state.pages.map(function(p){ return { source: p.name, query: p.query, items: p.items.length, block: p.block, via: p.via }; }),
    offers: cards
  };
  download("filter-search-result.json", JSON.stringify(data, null, 2), "application/json");
  addLog("выгружен JSON (" + cards.length + " карточек)");
}
function exportCsv(){
  var cards = Array.prototype.map.call($("out").querySelectorAll(".card:not(.ai-card)"), function(c){
    var price = c.querySelector(".price");
    return { title: c.querySelector("a.t").textContent, url: c.querySelector("a.t").href,
             price: price ? price.textContent.trim() : "" };
  });
  if (!cards.length){ addLog("нечего экспортировать — итог ещё не собран", "warn"); return; }
  var rows = [["название", "цена", "ссылка"]].concat(cards.map(function(c){
    return [c.title, c.price, c.url];
  }));
  var csv = "\uFEFF" + rows.map(function(r){
    return r.map(function(x){ return '"' + String(x).replace(/"/g, '""') + '"'; }).join(";");
  }).join("\r\n");
  download("filter-search-result.csv", csv, "text/csv");
  addLog("выгружен CSV (" + cards.length + " карточек)");
}
function download(name, content, mime){
  var b = new Blob([content], { type: mime + ";charset=utf-8" });
  var a = document.createElement("a");
  a.href = URL.createObjectURL(b);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(function(){ URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

// ---- сброс ------------------------------------------------------------------------
// поиск — с чистого листа; браузер — как был: расширение и скрипт-мост остаются
// подключёнными, отметка об устаревшей вкладке тоже
function resetAll(){
  try { if (workerRef && !workerRef.closed) workerRef.close(); } catch(e){}
  workerRef = null;
  popupRefs = {};
  stopShuttle();
  stopHelper();
  state = freshState({ extMode: state.extMode, userjs: state.userjs, staleVersion: state.staleVersion,
                       appMode: state.appMode, appInfo: state.appInfo, region: state.region });
  stopHistory();
  $("q").value = "";
  $("prog").innerHTML = ""; $("prog").hidden = true;
  stageEls = {};
  $("out").innerHTML = "";
  $("hidbox").hidden = true;
  $("stats").innerHTML = "";
  $("log").hidden = true; $("log").innerHTML = "";
  $("chips").hidden = true; $("chips").innerHTML = "";
  ["planBox", "aiBox"].forEach(function(id){ var b = $(id); if (b){ b.innerHTML = ""; b.hidden = true; } });
  var tech = $("tech"); if (tech) tech.open = false;
  var bo = $("bridgeOff");
  if (bo && !state.extMode) bo.hidden = false;
  renderChannel();
  courier("");
  updatePasteHint();
}

// ---- подсказки Google (JSONP, твой IP) ---------------------------------------------
var suggestTimer = null;
function runSuggest(){
  var q = ($("q").value || "").trim();
  if (q.length < 3){ $("sugg").hidden = true; return; }
  FS.googleSuggest(q).then(function(list){
    var box = $("sugg");
    if (!list || !list.length){ box.hidden = true; return; }
    box.innerHTML = "";
    list.slice(0, 8).forEach(function(s){
      var d = document.createElement("div");
      d.className = "sugg-item"; d.textContent = s;
      d.addEventListener("click", function(){
        $("q").value = s; box.hidden = true;
        state.query = s; ensureQuery(false);
      });
      box.appendChild(d);
    });
    box.hidden = false;
  });
}

// ============================================================================
// РЕЖИМ ПРИЛОЖЕНИЯ (you.market как автономная программа)
// Страницу раздал сам помощник — с адреса 127.0.0.1, тем же origin, что и его
// HTTP API. Тогда: поиск всегда идёт через помощника (запасные каналы — релей,
// расширение — живут на сайте, не в этом origin), никаких скачиваний и настройки
// не нужно, а вверху — плашка «приложение» с кнопкой «закрыть» (помощник
// останавливается). Сердцебиение /ping?ui=1 каждые пару секунд говорит
// помощнику, что окно приложения открыто: закрыл окно — остановился и помощник.
// ============================================================================
var APP_HB_MS = 2500;      // сердце приложения: как часто дышим в помощника
function appModePossible(){
  // страницу раздал помощник только с петли; https-сайт сюда не попадает
  if (location.protocol !== "http:") return false;
  var h = location.hostname;
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}
// геолокация при запуске приложения (живой тест 3.15: пользователь просил —
// приложение и есть браузер, разрешение спросить несложно). Страница просит
// разрешение один раз (Chrome помнит выбор для адреса), координаты помощник
// превращает в город и заполняет поле «регион»: магазины рядом и Авито по
// городу. Отказ или ошибка ничего не меняют — город можно вписать и руками
var geoAsked = false;
function askGeoCity(){
  if (geoAsked || state.region || !navigator.geolocation) return;
  geoAsked = true;
  navigator.geolocation.getCurrentPosition(function(pos){
    helperJson("POST", "/geo", { lat: pos.coords.latitude, lon: pos.coords.longitude }).then(function(j){
      if (!j || !j.city) return;
      state.region = String(j.city).slice(0, 80);
      state.country = String(j.country || "").toUpperCase().slice(0, 2);
      if (state.country) try { localStorage.setItem("fsCountry", state.country); } catch(e){}
      var f = $("region");
      if (f) f.value = state.region;
      try { localStorage.setItem("fsRegion", state.region); } catch(e){}
      addLog("геолокация: город — " + esc(state.region) +
             " (магазины рядом и выдача Авито по городу; город меняется в поле «регион»)" +
             (state.country ? "; страна — " + esc(state.country) + " (подсказки площадок в Google — по ней)" : ""));;
      renderStatus();
    }, function(){});
  }, function(){}, { timeout: 15000, maximumAge: 600000 });
}

function initAppMode(){
  if (!appModePossible()) return;
  fetch("/ping", { cache: "no-store" })
    .then(function(r){ return r.ok ? r.json() : null; }, function(){ return null; })
    .then(function(j){
      if (!j || !j.fsHelper || !j.app) return;   // обычный локальный сервер — не помощник
      state.appMode = true;
      state.appInfo = j;
      if (j.rates) state.rates = j.rates;   // курсы для пересчёта в рубли (M5)
      if (Ch) Ch.HELPER.base = "";               // тот же origin: /search, /job, /cancel — относительные
      try { window.history.replaceState(null, "", "/"); } catch(e){}   // без «index.html» в адресе
      renderAppBar();
      appHeartbeat();
      renderBrowserUI();
      askGeoCity();
      logPanelInit();        // журнал для отладки: панель и кнопки
      logPageErrors();       // ошибки страницы — в журнал помощника
      // в приложении настраивать нечего: помощник встроен, скачиваний нет;
      // селектор каналов тоже не нужен — канал всегда помощник
      var li = $("helperItem");
      if (li) li.innerHTML = "<b>локальный помощник</b> — встроен: это приложение и есть помощник, скачивать и настраивать ничего не нужно. " +
        "Поиск идёт с этого устройства; сайт остаётся запасным путём — " +
        "<a href='https://judgedikirsanov-dotcom.github.io/you.market/' target='_blank' rel='noopener noreferrer'>открыть сайт you.market</a>.";
      var sel = $("channel");
      if (sel){ sel.value = "auto"; sel.disabled = true; sel.title = "в приложении канал всегда один — локальный помощник"; }
      addLog("автономный режим: страница работает от локального помощника" +
             (j.v ? " v" + j.v : "") + " — поиск идёт с этого устройства, окна и вкладки не нужны");
      renderStatus();
    });
}
// ---- журнал помощника для отладки -------------------------------------------------
// Панель В ПОТОКЕ страницы (после строки поиска, ничего не перекрывает): последние
// строки из GET /log — файл помощника живёт между запусками. Кнопки — скопировать
// и скачать, чтобы журнал можно было приложить к сообщению об ошибке
var logState = { lines: [], file: "", posted: 0 };
function logPanelLoad(cb){
  helperJson("GET", "/log?lines=150").then(function(j){
    if (j && j.lines){
      logState.lines = j.lines;
      logState.file = j.file || "";
      logPanelRender();
      if (cb) cb(true);
    } else if (cb) cb(false);
  }, function(){ if (cb) cb(false); });
}
function logPanelRender(){
  var pre = $("logLines");
  if (pre) pre.textContent = logState.lines.length ? logState.lines.join("\n") : "журнал пуст";
}
function logPanelOpen(){
  var d = $("logPanel");
  if (!d) return;
  d.hidden = false;
  d.open = true;
  renderNowWorks();
  try { d.scrollIntoView({ behavior: "smooth", block: "nearest" }); } catch(e){}   // окно приложения бывает низким
}
function logPanelToggle(){
  var d = $("logPanel");
  if (!d) return;
  if (d.hidden) logPanelOpen();
  else d.hidden = true;   // панель в потоке — спрятать и вернуть страницу как была
}
// «текущие работы» — живой вид панели: только то, что происходит прямо
// сейчас; история не копится (живой тест 3.16: статус поиска был общим
// списком строк и не читался). Полный журнал — кнопкой, для отладки
function renderNowWorks(){
  var box = $("nowWorks");
  if (!box) return;
  var h = state.helper, rows = [];
  var now = function(t, cls){ rows.push("<div class='nw" + (cls ? " " + cls : "") + "'>" + t + "</div>"); };
  if (state.searching){
    if (h && h.current) now("→ " + esc(engineName(h.current)) + " — обхожу", "act");
    var waiting = state.queue.filter(function(id){ return !settled(id) && (!h || id !== h.current); });
    if (waiting.length) now("ждут: " + esc(waiting.map(engineName).join(", ")));
    state.queue.forEach(function(id){
      var a = state.autos[id] || {};
      if (a.state === "err")
        now(esc(engineName(id)) + ": не вышло — " + esc(String(a.msg || "").slice(0, 90)), "bad");
    });
    if (state.pageOffers.length || state.checkedOffers.length)
      now("проверка цен: " + state.pageOffers.length + " подтвеждённых · " +
          state.checkedOffers.length + " без цены (ссылки — под карточками)", "act");
    if (!rows.length) now("готовлю план поиска…");
  } else {
    var lf = state.lastFilter;
    now(lf ? ("поиск закончен: карточек с ценой " + lf.main.length + " · похожих " + lf.similar.length +
              " — полный журнал кнопкой ниже")
          : "здесь появятся работы во время поиска; полный журнал — кнопкой ниже");
  }
  box.innerHTML = rows.join("");
}
function logPanelInit(){
  var t = $("logReload");
  if (t) t.addEventListener("click", function(){ logPanelLoad(); });
  var f = $("logFull");
  if (f) f.addEventListener("click", function(){
    var pre = $("logLines");
    if (!pre) return;
    if (pre.hidden){ logPanelLoad(); pre.hidden = false; f.textContent = "скрыть журнал"; }
    else { pre.hidden = true; f.textContent = "показать весь журнал"; }
  });
  var c = $("logCopy");
  if (c) c.addEventListener("click", function(){
    var text = (logState.lines || []).join("\n");
    if (!text){ addLog("журнал пуст — нечего копировать", "warn"); return; }
    logCopyText(text, c);
  });
  var s = $("logSave");
  if (s) s.addEventListener("click", function(){
    var text = (logState.lines || []).join("\n");
    if (!text){ addLog("журнал пуст — нечего скачивать", "warn"); return; }
    try {
      var a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
      a.download = "you-market-helper" + (state.appInfo && state.appInfo.v ? "-" + state.appInfo.v : "") + ".txt";
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(function(){ try { URL.revokeObjectURL(a.href); } catch(e){} }, 2000);
      addLog("журнал скачан файлом — приложи его к сообщению");
    } catch (e){ addLog("не удалось скачать журнал", "warn"); }
  });
}
function logCopyText(text, btn){
  var back = function(ok){
    if (btn){ btn.textContent = ok ? "скопировано" : "не вышло";
              setTimeout(function(){ btn.textContent = "копировать"; }, 1600); }
    addLog(ok ? "журнал скопирован — вставь в сообщение" : "журнал не скопировался — скачай файлом", ok ? "" : "warn");
  };
  try {
    if (navigator.clipboard && navigator.clipboard.writeText)
      navigator.clipboard.writeText(text).then(function(){ back(true); }, function(){ back(logLegacyCopy(text)); });
    else back(logLegacyCopy(text));
  } catch (e){ back(logLegacyCopy(text)); }
}
function logLegacyCopy(text){
  try {
    var ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    var ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch (e){ return false; }
}
// ошибки страницы — в общий журнал помощника: так в одном журнале видны обе
// стороны, и «поиск не работает» видно со стороны страницы тоже
function logPageErrors(){
  var post = function(msg){
    if (logState.posted >= 12) return;   // поток ошибок журнал не заливает
    logState.posted++;
    try { helperJson("POST", "/log", { msg: String(msg).slice(0, 500) }); } catch(e){}
  };
  window.addEventListener("error", function(ev){
    var e = ev && ev.error;
    post("ошибка: " + (e && e.message ? e.message : (ev && ev.message) || "неизвестная") +
         (e && e.stack ? " · " + (String(e.stack).split("\n")[1] || "").trim() : ""));
  });
  window.addEventListener("unhandledrejection", function(ev){
    var e = ev && ev.reason;
    post("промис: " + (e && (e.message || String(e)) || "отклонён без причины"));
  });
}
function renderAppBar(){
  var bar = $("appbar");
  if (!bar) return;
  var j = state.appInfo || {};
  var b = j.browser || {};
  var line = "приложение <b>you.market</b>" + (j.v ? " · v" + esc(j.v) : "") +
             " · всё на этом устройстве";
  // обход: свой Chrome — основной и единственный (системные браузеры — фолбэк
  // до установки); список для выбора не показываем: работаем только через него
  var list = (j.browsers || []).filter(function(x){ return x && x.name && x.path; });
  var sel = "";
  if (list.length && list[0].embedded){
    var ev = list[0].version ? " " + list[0].version : "";
    sel = "<span class='appcur' title='поиск идёт в собственном Chrome в папке помощника'>обход: Chrome" + esc(String(ev)) + " (свой)</span>";
  } else if (list.length > 1){
    sel = "<select class='appsel' id='appBrowser' title='браузер, которым приложение обходит источники поиска'>" +
      list.map(function(x){
        var cur = b && b.ok && (x.path === appBrowserPath || (!appBrowserPath && b.name === x.name));
        return "<option value='" + esc(x.path) + "'" + (cur ? " selected" : "") + ">" + esc(x.name) + "</option>";
      }).join("") + "</select>";
  } else if (list.length === 1){
    // браузер один — выбирать нечего, но видно каким: пустая плашка выглядит пропавшей
    sel = "<span class='appcur' title='браузер, которым приложение обходит источники поиска — единственный найденный'>" +
          "обход: " + esc(list[0].name) + "</span>";
  }
  bar.innerHTML = "<span>" + line + "</span>" +
    "<span class='appdl' id='appDl' hidden></span>" + sel +
    "<button type='button' class='appj' id='appTabs' title='окно приложения — во весь экран: у Chrome исчезает полоса вкладок, и фоновые вкладки обхода не видны вовсе; повторный клик — обычное окно'>" +
      (state.winFull ? "вкладки: показать" : "вкладки: скрыть") + "</button>" +
    "<button type='button' class='appj' id='appLog' title='журнал помощника — для отладки: скопировать или скачать'>журнал</button>" +
    "<button type='button' class='appx' id='appExit'>закрыть</button>";
  bar.hidden = false;
  var tabsBtn = $("appTabs");
  if (tabsBtn) tabsBtn.addEventListener("click", function(){
    // «спрятать вкладки обхода» (живой тест 3.18): невидимых вкладок в видимом
    // окне у Chrome нет, но во весь экран нет и полосы вкладок — обход невидим.
    // Состояние спрашивает и переключает сам помощник: и Esc/F11 не рассинхронят
    helperJson("POST", "/window", {}).then(function(j){
      if (!j || !j.windowState) return;
      state.winFull = j.windowState === "fullscreen";
      renderAppBar();
      addLog(state.winFull ? "окно — во весь экран: полоса вкладок скрыта, обход не виден (обратно — кнопка или F11/Esc)" :
                             "окно приложения — обычное: вкладки обхода видны в полосе");
    }, function(e){ addLog("переключить окно не удалось: " + esc(String(e && e.message || e)), "warn"); });
  });
  var ex = $("appExit");
  if (ex) ex.addEventListener("click", appShutdown);
  var jb = $("appLog");
  if (jb) jb.addEventListener("click", logPanelToggle);
  var bs = $("appBrowser");
  if (bs) bs.addEventListener("change", function(){
    var p = bs.value;
    if (!p) return;
    appBrowserPath = p;
    try {
      fetch("/browser", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: p }) })
        .then(function(r){ return r.ok ? r.json() : null; })
        .then(function(j2){
          if (j2 && j2.browser)
            addLog("браузер для поиска: " + esc(j2.browser.name) + (j2.browser.version ? " " + esc(j2.browser.version) : ""));
          else addLog("не удалось переключить браузер для поиска", "warn");
        }, function(){ addLog("не удалось переключить браузер для поиска", "warn"); });
    } catch(e){}
  });
}
var appBrowserPath = "";   // выбранный в приложении браузер (путь; '' — как в помощнике)

// ---- свой Chrome: окно установки первого запуска и карточка в настройках ------------
// Состояние — из /ping: browserEnv (поддержка и папка), browserInstall (ход
// установки), browsers[0].embedded (установлен и основной). Обновление и
// удаление — только кнопками, автоматически ничего не скачивается
function browserInstallText(d){
  if (!d) return "";
  if (d.phase === "download")
    return "качаю Chrome" + (d.percent != null ? ": " + d.percent + " %" : "") +
           " (" + Math.round((d.received || 0) / 1048576) + " из " + Math.round((d.total || 0) / 1048576) + " МБ)";
  if (d.phase === "unpack") return "распаковываю дистрибутив…";
  if (d.phase === "verify") return "проверяю приёмочным запуском…";
  if (d.phase === "error") return "не получилось: " + (d.error || "ошибка");
  if (d.phase === "done") return "готово";
  return "";
}
function browserInstallStart(){
  try {
    fetch("/browser/install", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
      .then(function(r){ return r.ok ? r.json() : null; }, function(){ return null; })
      .then(function(j2){
        if (j2 && j2.installing) addLog("устанавливаю свой Chrome — прогресс покажется здесь");
        else if (j2 && j2.error) addLog("установка: " + esc(String(j2.error)), "warn");
      });
    renderBrowserUI();
  } catch(e){}
}
// перерисовать карточки можно и сразу после действий — не ждём сердца
function pingApp(){
  fetch("/ping?ui=1", { cache: "no-store" }).then(function(r){
    return r.ok ? r.json() : null;
  }, function(){ return null; }).then(function(j){
    if (j && j.fsHelper){
      state.appInfo = j;
      renderAppBar();
      renderBrowserUI();
      renderHistory();     // подсказки из истории поисков (самообучение)
    }
  });
}
function renderBrowserUI(j2){
  var j = j2 || state.appInfo || {};
  var d = j.browserInstall || null;
  var installed = !!(j.browsers && j.browsers[0] && j.browsers[0].embedded);
  var supported = !!(j.browserEnv && j.browserEnv.supported);
  var busy = !!(d && d.phase && d.phase !== "done" && d.phase !== "error");
  // перерисовка только по изменению состояния — кнопки не дёргаются под курсором
  var sig = [state.appMode ? 1 : 0, supported ? 1 : 0, installed ? 1 : 0, busy ? 1 : 0,
             d && d.phase, d && d.percent, installed ? j.browsers[0].version : ""].join("|");
  if (sig === state.browserSig) return;
  state.browserSig = sig;
  // окно установки первого запуска: обход идёт только в собственном Chrome
  // помощника — без него поиска нет, поэтому предложение стоит всегда,
  // какие браузеры ни стояли бы у пользователя в системе
  if (installed && !state.browserWasInstalled){
    state.browserWasInstalled = true;
    addLog("свой Chrome готов — приложение открылось в его окне; эту вкладку можно закрыть");
  }
  var card = $("appInstall");
  if (card){
    var need = state.appMode && supported && !installed;
    card.hidden = !need;
    var btn = $("appInstallBtn");
    var note = $("appInstallNote");
    if (need && btn){
      btn.disabled = busy;
      btn.textContent = busy ? "устанавливаю…" : "установить Chrome";
      if (btn.getAttribute("data-bound") !== "1"){
        btn.setAttribute("data-bound", "1");
        btn.addEventListener("click", function(){ if (!btn.disabled) browserInstallStart(); });
      }
      // ошибка установки видна в этом же окне, а не только в журнале
      if (note){
        note.hidden = !(busy || (d && d.phase === "error"));
        if (!note.hidden) note.textContent = browserInstallText(d);
      }
    }
  }
  // карточка в настройках
  var sec = $("browserSec");
  if (!sec) return;
  var box = $("browserCard");
  if (!state.appMode || !supported){
    sec.hidden = true;
    return;
  }
  sec.hidden = false;
  var now = $("browserNow");
  if (now) now.textContent = installed ? "свой Chrome" : "не установлен";
  var html = "";
  if (installed){
    var v = j.browsers[0].version ? " " + j.browsers[0].version : "";
    html = "<span class='k'>свой Chrome" + esc(String(v)) + " — в папке помощника, системные браузеры не трогаются</span>" +
           "<button type='button' class='brow-btn' id='browUpd'" + (busy ? " disabled" : "") + ">обновить</button>" +
           "<button type='button' class='brow-btn danger' id='browDel'" + (busy ? " disabled" : "") + ">удалить</button>";
  } else {
    html = "<span class='k'>поиск идёт только в собственном Chrome — поставьте его в папку приложения, и поиск заработает сразу</span>" +
           "<button type='button' class='brow-btn' id='browUpd'" + (busy ? " disabled" : "") + ">установить Chrome</button>";
  }
  if (busy) html += "<span class='k'>" + esc(browserInstallText(d)) + "</span>";
  else if (d && d.phase === "error")
    html += "<span class='k' style='color:#8a3b3b'>" + esc(String(d.error || "ошибка установки")) + "</span>";
  box.innerHTML = html;
  var up = $("browUpd");
  if (up) up.addEventListener("click", function(){ if (!up.disabled) browserInstallStart(); });
  var del = $("browDel");
  if (del) del.addEventListener("click", function(){
    if (del.disabled) return;
    if (!window.confirm("Удалить свой Chrome из папки помощника? Поиск вернётся к системному браузеру.")) return;
    del.disabled = true; del.textContent = "удаляю…";
    try {
      fetch("/browser/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
        .then(function(r){ return r.ok ? r.json() : null; }, function(){ return null; })
        .then(function(j3){
          if (j3 && j3.removed)
            addLog("свой Chrome удалён — обход вернулся на " + (j3.browser ? j3.browser.name : "системные браузеры"));
          else addLog("не удалось удалить свой Chrome", "warn");
          state.browserSig = "";
          pingApp();
        });
    } catch(e){}
  });
}
function appShutdown(){
  var ex = $("appExit");
  if (ex){ ex.disabled = true; ex.textContent = "останавливаю…"; }
  try {
    fetch("/shutdown", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
      .catch(function(){});
  } catch(e){}
  var bar = $("appbar");
  if (bar) bar.firstChild && (bar.firstChild.innerHTML = "приложение остановлено — это окно можно закрыть");
  try { window.close(); } catch(e){}   // обычно не закрывается (окно открыл браузер, не страница) — потому и говорим словами
}
// сердце: пока окно открыто, помощник жив; заодно подхватываем извещение об обновлении
function appHeartbeat(){
  setInterval(function(){
    fetch("/ping?ui=1", { cache: "no-store" }).then(function(r){
      return r.ok ? r.json() : null;
    }, function(){ return null; }).then(function(j){
      if (!j) return;
      if (j.rates) state.rates = j.rates;   // курсы (M5): помощник обновляет раз в неделю
      if (j.update && j.update.version && (!state.appInfo || !state.appInfo.update)){
        state.appInfo = j;
        addLog("вышла версия приложения " + esc(j.update.version) + " — скачать: " +
               esc(j.update.url || "страница выпусков"), "warn");
      }
      renderHistory();     // история поисков: чипы под строкой (самообучение)
      // свой Chrome: ход установки — строкой в плашке и в карточке настроек;
      // закончилось — короткая отметка в журнал. Ничего автоматического:
      // скачивание запускает только кнопка
      var dl = $("appDl");
      if (dl){
        var d = j.browserInstall;
        if (d && d.phase && d.phase !== "done" && d.phase !== "error"){
          dl.hidden = false;
          dl.textContent = browserInstallText(d);
        } else {
          if (!dl.hidden && state.dlPhase && state.dlPhase !== "done"){
            addLog(d && d.phase === "error"
                   ? "установка своего Chrome не удалась (" + esc(String(d.error || "ошибка")) + ")"
                   : "свой Chrome готов — поиск идёт в нём");
          }
          state.dlPhase = "";
          dl.hidden = true;
        }
        if (d && d.phase) state.dlPhase = d.phase;
      }
      // состояние карточек браузера — по свежему /ping
      renderBrowserUI(j);
    });
  }, APP_HB_MS);
}

// ---- события -----------------------------------------------------------------------
document.addEventListener("paste", handlePasteEvent);
document.addEventListener("dragover", function(e){ e.preventDefault(); });
document.addEventListener("drop", function(e){
  e.preventDefault();
  if (e.dataTransfer && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
});
$("file").addEventListener("change", function(){ handleFiles(this.files); this.value = ""; });
$("goAuto").addEventListener("click", startSearch);
$("go").addEventListener("click", runAll);
$("finishNow").addEventListener("click", function(){
  if (!state.pages.length){ addLog("пока нечего собирать — пришли хотя бы одну вкладку", "warn"); return; }
  state.passForced = true;   // итог собран до отчётов всех источников прохода
  finishSearch();
});
$("grabClip").addEventListener("click", grabClipboard);
(function(){ var g2 = $("grabClip2"); if (g2) g2.addEventListener("click", grabClipboard); })();
initHistory();     // чипы истории поисков (клик — тот же запрос заново)
(function(){ var dr = $("dlReport"); if (dr) dr.addEventListener("click", buildReport); })();
// кнопки со строкой действия (шаг лестницы, настройка) — делегированием;
// слушаем документ: такие кнопки есть и в строке статуса, и в панели
// «мало карточек» среди результатов
document.addEventListener("click", function(e){
  var t = e.target;
  var b = t && t.closest ? t.closest("button[data-act]") : null;
  if (!b) return;
  var act = b.getAttribute("data-act");
  if (act === "step"){
    // в панели «мало карточек» кнопка несёт конкретный шаг лестницы
    var n = parseInt(b.getAttribute("data-step"), 10);
    if (isFinite(n) && state.plan && state.plan.ladder && state.plan.ladder.ru[n] && state.stepOffered == null)
      state.stepOffered = n;
    openLadderStep(false);
  }
  else if (act === "setup") openSetup();
  else if (act === "stopstep"){
    // отменить авто-шаг лестницы (3.18): обход останавливаем, итог собираем
    // из того, что уже есть (полный сброс — кнопка «×», это мягче)
    stopHelper(); stopShuttle();
    addLog("авто-шаг лестницы остановлен — собираю итог из того, что уже есть");
    if (!state.finalized) finishSearch();
    renderChips();
    renderStatus();
  }
  else if (act === "corrected"){ $("q").value = state.corrected; startSearch(); }   // искать по исправленному запросу
});
// город пользователя: магазины рядом и уточнение запроса (помнится в браузере);
// страна — с геолокации: по ней выбирается площадка в подсказке Google (Amazon
// в России не работает — живой тест 3.18)
(function(){
  var r = $("region");
  if (!r) return;
  try { r.value = localStorage.getItem("fsRegion") || ""; } catch(e){}
  state.region = r.value.trim();
  try { state.country = String(localStorage.getItem("fsCountry") || "").toUpperCase().slice(0, 2); } catch(e){}
})();
// этап 0: контрольный запрос — подставить и искать; диалект — отметка о проверке
(function(){
  var ctl = $("ctl");
  if (ctl) ctl.addEventListener("click", function(e){
    var t = e.target;
    var b = t && t.closest ? t.closest("button[data-q]") : null;
    if (!b) return;
    $("q").value = b.getAttribute("data-q");
    try { window.scrollTo(0, 0); } catch(err){}
    startSearch();
  });
  var dia = $("dialect");
  if (dia) dia.addEventListener("click", function(e){
    var t = e.target;
    var b = t && t.closest ? t.closest("button[data-mark]") : null;
    if (!b) return;
    markDialect(b.getAttribute("data-mark"), b.getAttribute("data-ok") === "1");
  });
})();
$("q").addEventListener("keydown", function(e){ if (e.key === "Enter"){ e.preventDefault(); startSearch(); } });
$("reset").addEventListener("click", resetAll);
$("expJson").addEventListener("click", exportJson);
$("expCsv").addEventListener("click", exportCsv);
$("q").addEventListener("input", function(){
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(runSuggest, 450);
});
$("q").addEventListener("blur", function(){ setTimeout(function(){ $("sugg").hidden = true; }, 200); });

// ---- канал сбора: показ выбранного и запасной селектор ------------------------
function renderChannel(){
  var now = $("channelNow"), sel = $("channel");
  if (now) now.textContent = state.channel ? "— сейчас: " + (Ch ? Ch.label(state.channel) : state.channel) : "";
  if (sel && Ch) sel.value = Ch.pref();
}
(function(){
  var sel = $("channel");
  if (!sel || !Ch) return;
  sel.addEventListener("change", function(){
    var v = Ch.setPref(sel.value);
    addLog("канал сбора: запасной выбор — " + (v === "auto" ? "авто" : Ch.label(v)) + " (с ближайшего поиска)");
  });
})();

// ---- устаревшая вкладка ---------------------------------------------------------
// Сайт обновляется из main, а открытая вкладка живёт по старому коду. Раз в час
// тихо сверяем version.json (тот же origin, без кэша) с меткой страницы; если
// вышла другая версия — заметка в заголовке панели и в журнале, поиск не трогаем.
var VERSION_CHECK_MS = 60 * 60 * 1000;
function checkPageVersion(){
  if (location.protocol !== "https:" && location.protocol !== "http:") return;
  var h = document.documentElement;
  if (h.classList.contains("relay-mode") || h.classList.contains("worker-mode")) return;
  var mine = appVersion();
  if (!mine) return;
  try {
    fetch("version.json?t=" + Date.now(), { cache: "no-store" })
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(j){
        var v = j && j.version ? String(j.version) : "";
        if (!v || v === mine || v === state.staleVersion) return;
        state.staleVersion = v;
        addLog("на сайте версия " + esc(v) + ", эта вкладка открыта на " + esc(mine) +
          " — обновите страницу (F5) перед новым поиском: закладка и каналы могли измениться", "warn");
        updatePanelSummary();
      }, function(){});
  } catch(e){}
}

// экран релея остаётся только у адреса-релея: вкладка шаттла после обновления
// или главная страница с запасной ссылкой не должны остаться пустыми
(function(){
  var h = document.documentElement;
  if (!h.classList.contains("relay-mode")) return;
  // настоящая загрузка-релей: адрес обработчик уже вычистил (replaceState), но
  // экран релея должен остаться — «передано» показываем именно на нём
  if (relayLoaded) return;
  if (/(?:^|&)[?]?fsRelay=/.test(location.hash.slice(1))) return;
  h.classList.remove("relay-mode");
  if (Sh && Sh.load()) addLog("в этой вкладке осталась очередь шаттла — она продолжится со следующего нажатия закладки");
})();

renderControl();
renderDialectMarks();
renderDialectLinks();
renderChannel();
renderStatus();   // на первом визите — единственная подсказка: как передать выдачу
initAppMode();     // если страницу раздал помощник — включаем режим приложения
// номер версии из метки (проставляет сборщик из version.json) — в заголовке панели
(function(){ var tv = $("techVer"), v = appVersion(); if (tv && v) tv.textContent = "v" + v + " "; })();
window.__fsDebug = makeDebugHook();   // отладочный хук доступен и до первой выдачи
updatePasteHint();
checkPageVersion();
setInterval(checkPageVersion, VERSION_CHECK_MS);

function updatePasteHint(){
  var n = state.pages.filter(function(p){ return p.via !== "auto"; }).length;
  $("pasteHint").innerHTML = n === 0
    ? "выдачу можно и просто вставить сюда (<kbd>Ctrl+V</kbd> HTML или JSON от букмарклета) или перетащить файл"
    : "принесено страниц: <b>" + n + "</b>" + (serpCount() < 2 ? " — добавь ещё одно окно для перекрёстных подтверждений" : " — подтверждения между выдачами уже считаются");
}
})();
