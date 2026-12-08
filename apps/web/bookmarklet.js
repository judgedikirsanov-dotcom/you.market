// ============================================================================
// bridge-lib.js — единая библиотека «скрипт-моста» честного поиска товаров.
//
// Работает в четырёх ролях из ОДНОГО исходника (без расползания копий):
//   • на сайте агрегатора: window.FSBridge — приём/валидация payload'ов;
//   • в пользовательском скрипте (Violentmonkey/Tampermonkey): подключается
//     через @require — авто-отчёт вкладки + кнопка/Alt+S;
//   • в букмарклете: целиком инлайнится скриптом build_bookmarklet.js
//     (CSP страницы букмарклет не запрещает, но внешние <script src> — да,
//     поэтому код букмарклета самодостаточен);
//   • в расширении-мосте: та же копия лежит в apps/ext/bridge-lib.js (её
//     сверяют tools/check_versions.js) и собирает выдачу в СВОИХ вкладках.
//
// Философия: мы не конкуренты поисковикам, мы их продвинутые пользователи.
// Всё выполняется В БРАУЗЕРЕ ПОЛЬЗОВАТЕЛЯ от его лица: его IP, его куки,
// его вкладки. Никаких серверов и прокси. Выдача попадает на страницу
// агрегатора «вкладкой-почтальоном»: вкладка выдачи навигируется на наш сайт с
// данными в адресе (#fsRelay=…, см. relayHash), страница-релей передаёт их
// агрегатору через BroadcastChannel. Запасные пути — window.opener.postMessage
// (пока сайт источника не порвал opener через COOP) и буфер обмена.
//
// Payload: {fsBridge:1, v:2, src, q, ts, host, items:[{title,url,snippet}...],
//           ai:{src,text}|null, html?:строка (только если парсер не распознал),
//           htmlCut?:исходная длина html (страницу обрезали, чтобы влез в адрес)}
// ============================================================================
(function(root){
"use strict";

// ----------------------------------------------------------------------------
// базовый разбор HTML (логика 1:1 с core.js агрегатора)
// ----------------------------------------------------------------------------
function decodeEntities(s){
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, function(_, h){ return String.fromCharCode(parseInt(h, 16)); })
    .replace(/&#(\d+);/g, function(_, d){ return String.fromCharCode(+d); })
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ");
}
function eachAnchor(html, cb){
  var re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi, m;
  while ((m = re.exec(html))) cb(m[1], m[2]);
}
function attrGet(attrs, name){
  var m = new RegExp(name + "\\s*=\\s*([\"'])([\\s\\S]*?)\\1", "i").exec(attrs);
  return m ? m[2] : "";
}
function stripTags(s){
  return decodeEntities(String(s || "").replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^<>]*>/g, " ")            // целые теги
    .replace(/^[^<>]*">/, " ")            // хвост атрибута, разрезанного «>» внутри значения
    .replace(/<[\/a-z!][^<>]*>?$/i, " ")   // обрывок тега на границе вырезки
    ).replace(/[\s\u00a0\u202f]+/g, " ").trim();
}
// дочистка уже собранных строк (названия товаров): обрывки разметки и
// показанные сущности из JSON-LD/og не должны попадать в карточки (3.15)
function cleanText(s){
  return decodeEntities(String(s || ""))
    .replace(/<[\/a-z!][^<>]*>/gi, " ")
    .replace(/^[^<>]*">/, " ")
    .replace(/<[\/a-z!][^<>]*$/i, " ")
    .replace(/[\s\u00a0\u202f]+/g, " ").trim();
}
function b64ToUtf8(b64){
  if (typeof Buffer !== "undefined") return Buffer.from(b64, "base64").toString("utf8");
  var bin = atob(b64.replace(/-/g, "+").replace(/_/g, "/"));
  var bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}
function decodeDdgHref(h){
  h = String(h || "").trim();
  if (h.indexOf("//") === 0) h = "https:" + h;
  var m = /[?&]uddg=([^&]+)/.exec(h);
  if (m){ try { return decodeURIComponent(m[1]); } catch(e){ return m[1]; } }
  return h;
}
function hostOf(u){
  var m = /^https?:\/\/([^\/"']+)/.exec(String(u || ""));
  return m ? m[1] : "";
}
function unwrapYandex(u){
  u = decodeEntities(u);
  var m = u.match(/^https?:\/\/yandex\.[a-z.]+\/clck\/[^\s"']*?[?&](?:u|url)=([^&"']+)/i);
  if (!m) return u;
  var dec = m[1];
  try { dec = decodeURIComponent(dec); } catch(e){}
  if (/^https?:\/\//i.test(dec)) return dec;
  var b64 = dec.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  try {
    var url2 = b64ToUtf8(b64);
    if (/^https?:\/\//i.test(url2)) return url2;
  } catch(e){}
  return u;
}
function decodeBingCk(href){
  var m = /u=a1([A-Za-z0-9_-]+)/.exec(String(href || ""));
  if (!m) return href;
  try { return b64ToUtf8(m[1]); } catch(e){ return href; }
}

// ----------------------------------------------------------------------------
// парсеры выдач (DOM-aware: серверный HTML + отрендеренный DOM)
// ----------------------------------------------------------------------------
// Google: вёрстка меняется — /url?q=; блоки с <h3>; «блоки-якоря» с
// [role="heading"]; сниппет (и цены) — внутри якоря и после него
// Google: ссылки результатов бывают прямыми, редиректными /url?q=<адрес> и —
// реклама, товары и часть локалей — /url?esrc=…&url=<адрес целиком в %XX>.
// Разворачиваем все три вида; относительный «/url?…» тоже (для атрибута href)
function unwrapGoogle(u){
  var s = String(u);
  var m = /^https?:\/\/(www\.)?google\.[a-z.]+\/url\?[^\s"']*[?&]q=(https?[^&"']+)/i.exec(s);
  if (m){ try { return decodeURIComponent(m[1]); } catch(e){ return m[1]; } }
  m = /^(?:https?:\/\/(?:www\.)?google\.[a-z.]+)?\/url\?[^\s"']*[?&]url=(https?[^&"']+)/i.exec(s);
  if (m){ try { return decodeURIComponent(m[1]); } catch(e){ return m[1]; } }
  return s;
}
function parseGoogle(html, doc){
  var out = [], seen = {};
  var skip = /(^|\.)(google\.[a-z.]+|gstatic\.com|youtube\.com|blogger\.com|googleads|consent\.google|accounts\.google|support\.google|policies\.google)$/i;
  function push(url, title, snippet){
    var u = unwrapGoogle(decodeEntities(String(url || "")));
    if (u.indexOf("//") === 0) u = "https:" + u;   // протокол-относительная ссылка
    var t = decodeEntities(stripTags(String(title || ""))).replace(/[\s\u00a0\u202f]+/g, " ").trim();
    if (!u || !t || seen[u]) return;
    if (!/^https?:\/\//i.test(u) || skip.test(hostOf(u))) return;
    seen[u] = 1;
    out.push({ title: t, url: u, snippet: String(snippet || "").slice(0, 220) });
  }
  function headingIn(inner){
    var m = /<h[34][^>]*>([\s\S]*?)<\/h[34]>/i.exec(inner) ||
            /<[a-z]+[^>]*\srole=["']heading["'][^>]*>([\s\S]*?)<\/[a-z]+>/i.exec(inner);
    return m ? m[1] : "";
  }
  function firstMeaning(inner){
    var lines = inner.replace(/<[^>]+>/g, "\n").split("\n")
      .map(function(s){ return s.replace(/[\s\u00a0\u202f]+/g, " ").trim(); })
      .filter(function(s){ return s.length >= 10 && s.length <= 140 && !/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(s); });
    return lines[0] || "";
  }
  var re = /<a[^>]*href="\/url\?q=(https?:\/\/[^&"]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g, m;
  // страница бывает смесью видов — собираем все (дедуп: seen)
  while ((m = re.exec(html))) push(m[1], headingIn(m[2]) || m[2], snippetAfter(html, m.index + m[0].length));
  // реклама и товары: /url?…&url=https%3A%2F%2F… (адрес закодирован целиком)
  re = /<a[^>]*href="\/url\?[^"]*[?&]url=(https?[^&"]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  while ((m = re.exec(html))) push("/url?url=" + m[1], headingIn(m[2]) || m[2], snippetAfter(html, m.index + m[0].length));
  // описание и цена живут ВНУТРЬ якоря-блока и после него
  re = /<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  while ((m = re.exec(html))){
    var t = headingIn(m[2]) || firstMeaning(m[2]);
    if (t) push(m[1], t, stripTags(m[2]) + " " + snippetAfter(html, m.index + m[0].length));
  }
  if (out.length || !doc) return out;
  Array.prototype.forEach.call(doc.querySelectorAll('a[href^="/url?q="], a[href^="/url?"], a[href^="http"]'), function(a){
    var h = a.querySelector("h3, h4, [role='heading']");
    var title = h ? h.textContent.trim() : (a.textContent || "").trim().slice(0, 140);
    if (!title) return;
    var snippet = "";
    try {
      var block = a.closest("[data-hveid]") || a.parentElement;
      snippet = ((block ? block.textContent : a.textContent) || "").replace(/[\s\u00a0\u202f]+/g, " ").trim().slice(0, 220);
    } catch(e){}
    push(a.getAttribute("href") || a.href, title, snippet);
  });
  // новый вид: заголовок <h3> лежит вне якоря, а ссылка результата — ближайший
  // якорь вокруг заголовка (или внутри него)
  if (!out.length) Array.prototype.forEach.call(doc.querySelectorAll("h3"), function(h){
    var title = (h.textContent || "").trim();
    if (!title || title.length > 300) return;
    var a = h.closest("a[href]") || (h.parentElement && h.parentElement.closest("a[href]"));
    if (!a) return;
    var snippet = "";
    try {
      var block = h.closest("[data-hveid]") || h.parentElement;
      snippet = ((block ? block.textContent : "") || "").replace(/[\s\u00a0\u202f]+/g, " ").trim().slice(0, 220);
    } catch(e){}
    push(a.getAttribute("href") || a.href, title, snippet);
  });
  return out;
}

// сниппет результата: текст после якоря до следующего (там цены)
function snippetAfter(html, from){
  var seg = String(html || "").slice(from, from + 1600);
  var cut = seg.indexOf("<a ", 1);
  if (cut > 0) seg = seg.slice(0, cut);
  var t = seg.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<[^>]+>/g, " ");
  t = t.replace(/[\s\u00a0\u202f]+/g, " ").trim();
  return t.slice(0, 220);
}

function parseYandex(html, doc){
  var out = [], seen = {};
  function push(url, title, snippet){
    if (!url || !title) return;
    var real = unwrapYandex(url);
    if (seen[real]) return;
    if (/^https?:\/\/(www\.)?(yandex\.[a-z.]+|ya\.ru)(\/|$)/i.test(real) &&
        real.indexOf("/clck/") < 0) return;
    seen[real] = 1;
    out.push({ title: title, url: real, snippet: String(snippet || "").slice(0, 220) });
  }
  var re = /<a[^>]*class="[^"]*organic[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g, m;
  while ((m = re.exec(html))) push(m[1], m[2].replace(/<[^>]+>/g, "").trim(), snippetAfter(html, m.index + m[0].length));
  re = /<a[^>]*href="([^"]+)"[^>]*class="[^"]*organic[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  while ((m = re.exec(html))) push(m[1], m[2].replace(/<[^>]+>/g, "").trim(), snippetAfter(html, m.index + m[0].length));
  if (out.length || !doc) return out;
  Array.prototype.forEach.call(doc.querySelectorAll(
    "a.OrganicTitle-Link, a.organic__url, .organic a.Link, .serp-item a.Link"), function(a){
    var t = (a.querySelector(".OrganicTitleContentSpan, .organic__url-text") || a).textContent.trim();
    var sn = "";
    try {
      var block = a.closest(".serp-item, .organic") || a.parentElement;
      sn = ((block ? block.textContent : "") || "").replace(/[\s\u00a0\u202f]+/g, " ").trim().slice(0, 220);
    } catch(e){}
    push(a.href, t, sn);
  });
  return out;
}

function parseBingHtml(html, doc){
  var out = [], seen = {};
  function push(url, title){
    if (!url || !title || seen[url]) return;
    if (/bing\.com\/(ck|aclick)/i.test(url)) url = decodeBingCk(url);
    if (!/^https?:\/\//i.test(url) || /bing\.com\/search/i.test(url)) return;
    seen[url] = 1;
    out.push({ title: title, url: url, snippet: "" });
  }
  var re = /<li class="b_algo"[\s\S]*?<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, m;
  while ((m = re.exec(html)))
    push(decodeEntities(m[1]), decodeEntities(stripTags(m[2])).replace(/\s+/g, " ").trim());
  if (out.length || !doc) return out;
  Array.prototype.forEach.call(doc.querySelectorAll("li.b_algo h2 a"), function(a){
    push(a.href, a.textContent.trim());
  });
  return out;
}

function parseDdg(html, doc){
  var titles = [], hrefs = [], snips = [], m;
  var reT = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = reT.exec(html))) titles.push(m[1]);
  var reH = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href=("[^"]*"|'[^']*')[^>]*>/gi;
  while ((m = reH.exec(html))) hrefs.push(m[1].slice(1, -1));
  var reS = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = reS.exec(html))) snips.push(m[1]);
  var out = [];
  for (var i = 0; i < titles.length; i++){
    var url = decodeDdgHref(hrefs[i] || "");
    var title = stripTags(titles[i]);
    if (url && title) out.push({ title: title, url: url,
      snippet: snips[i] !== undefined ? stripTags(snips[i]) : "" });
  }
  if (out.length || !doc) return out;
  Array.prototype.forEach.call(doc.querySelectorAll("a.result__a"), function(a){
    var t = a.textContent.trim();
    if (t) out.push({ title: t, url: a.href, snippet: "" });
  });
  return out;
}

var JUNK_HOST = /(^|\.)(duckduckgo\.com|brave\.com|bing\.com|google\.[a-z.]+|yandex\.[a-z.]+|ya\.ru|marginalia\.nu|mojeek\.com|github\.com|mozilla\.org|wikipedia\.org|accounts\.|support\.|help\.|policies\.|privacy\.|login\.|signin\.|settings|preferences|consent)/i;
var JUNK_TEXT = /^(назад|далее|ещё|more|next|previous|sign in|log in|register|settings|privacy|terms|about|help|support|feedback|careers|blog|home)\b/i;
function parseGeneric(html, selfHost, base){
  var out = [], seen = {};
  // страницы площадок ссылаются на свои карточки относительными путями
  // (/product--…): разрешаем их против адреса страницы поиска, если он есть
  var origin = base ? (/^https?:\/\/[^\/]+/i.exec(String(base)) || [])[0] : "";
  eachAnchor(html, function(attrs, text){
    if (out.length >= 25) return;
    var href = attrGet(attrs, "href");
    if (!/^https?:\/\//i.test(href)){
      if (href.indexOf("//") === 0) href = "https:" + href;
      else if (origin && href.charAt(0) === "/") href = origin + href;
      else return;
    }
    var title = stripTags(text);
    // ссылка на карточку товара допускает короткое название — планка в 25
    // знаков для обычных ссылок режет «SAVA A7L Pro» и подобные
    var productLink = /\/(product--|products?|item|offer|goods)\//i.test(href);
    if (title.length < (productLink ? 12 : 25) || JUNK_TEXT.test(title)) return;
    var host = hostOf(href).replace(/^www\./, "");
    // ссылки самой площадки — это её выдача, а не мусор поисковика:
    // JUNK_HOST роняет market.yandex.ru как «яндекс», пропускаем свой хост
    var ownHost = origin ? String((/^https?:\/\/([^\/]+)/i.exec(origin) || [])[1] || "").replace(/^www\./, "") : "";
    if (!host || (JUNK_HOST.test(host) && host !== ownHost)) return;
    if (selfHost && host === selfHost) return;
    if (seen[href]) return;
    seen[href] = 1;
    out.push({ title: title, url: href, snippet: "" });
  });
  return out;
}

// страховка по живому DOM: поисковики уже не раз меняли вёрстку, и регексы по
// html рвутся на ней. Когда свой разбор выдачи ничего не нашёл, берём якоря
// прямо из документа: ссылка + заголовок внутри (h3/h4/role=heading) или
// текст якоря. Для страницы без результатов это ничего не добавит, а выдачу
// с непривычной вёрсткой — спасёт
function domAnchors(doc, skipHost){
  var out = [], seen = {};
  try {
    var as = doc.querySelectorAll("a[href]");
    for (var i = 0; i < as.length && out.length < 60; i++){
      var a = as[i];
      var href = String(a.getAttribute("href") || "");
      if (!href || href.charAt(0) === "#") continue;
      var url = href;
      var m = /^\/url\?(?:[^&#]*&)?(?:q|url)=(https?[^&"']+)/i.exec(href);
      if (m){ try { url = decodeURIComponent(m[1]); } catch (e){ url = m[1]; } }
      else if (href.indexOf("//") === 0) url = "https:" + href;
      if (!/^https?:\/\//i.test(url)) continue;
      var hm = /^https?:\/\/([^\/"']+)/.exec(url);
      var host = hm ? hm[1].replace(/^www\./, "") : "";
      if (!host || skipHost.test(host)) continue;
      var t = "";
      var h = a.querySelector ? a.querySelector("h3, h4, [role='heading']") : null;
      if (h) t = String(h.textContent || "");
      if (!t) t = String(a.getAttribute("aria-label") || "");
      if (!t) t = String(a.textContent || "");
      t = t.replace(/[\s\u00a0\u202f]+/g, " ").trim();
      if (t.length < 8 || JUNK_TEXT.test(t)) continue;
      if (seen[url]) continue;
      seen[url] = 1;
      out.push({ title: t.slice(0, 200), url: url, snippet: "" });
    }
  } catch (e){}
  return out;
}

function parseBySrc(src, html, doc){
  // адрес открытой страницы: площадки дают ссылки карточек без домена —
  // относительные пути разрешаем против него
  var pageUrl = (doc && doc.location && doc.location.href) || "";
  if (src === "google"){
    var g = parseGoogle(html, doc);
    if (!g.length && doc && doc.querySelectorAll)
      g = domAnchors(doc, /(^|\.)(google\.[a-z.]+|gstatic\.com|youtube\.com|blogger\.com|googleads|consent\.google|accounts\.google|support\.google|policies\.google)$/i);
    return g;
  }
  if (src === "yandex") return parseYandex(html, doc);
  if (src === "bing") return parseBingHtml(html, doc);
  if (src === "ddg"){
    var d = parseDdg(html, doc);
    if (!d.length && doc && doc.querySelectorAll)
      d = domAnchors(doc, /(^|\.)duckduckgo\.com$/i);
    return d;
  }
  if (src === "brave") return parseGeneric(html, "search.brave.com", pageUrl);
  if (src === "mojeek") return parseGeneric(html, "www.mojeek.com", pageUrl);
  if (src === "marginalia") return parseGeneric(html, "marginalia-search.com", pageUrl);
  // маркетплейсы: парсеры (JSON-LD Ozon, JSON-блоб Ali, data-marker Avito)
  // живут в core.js — юзерскрипт подключает его рядом через @require
  var items = [];
  if (src === "ozon" || src === "avito" || src === "ali"){
    var FS = (typeof root !== "undefined" && root.FSCore) ||
             (typeof window !== "undefined" && window.FSCore) || null;
    if (FS && typeof FS.parseBySource === "function") items = FS.parseBySource(src, html);
  }
  // новые площадки (3.11): парсера вёрстки НЕТ намеренно — вёрстка меняется;
  // страница поиска отдаёт ссылки generic-парсером, а цену с карточки товара
  // берёт кликовый проход помощника (JSON-LD/OG — стандарты, не классы CSS).
  // Свои ссылки площадки НЕ выкидываем: у неё на странице поиска товары
  // и есть результаты (selfHost годится поисковикам, не площадкам) — иначе
  // карточки собственной выдачи терялись, а сторонних ссылок там почти нет
  var GENERIC_HOST = {
    wb: "wildberries.ru", yamarket: "market.yandex.ru", citilink: "citilink.ru",
    dns: "dns-shop.ru", mvideo: "mvideo.ru", megamarket: "megamarket.ru",
    ebay: "ebay.com", amazon: "amazon.com"
  };
  if (GENERIC_HOST[src]) items = parseGeneric(html, null, pageUrl);
  // на живой странице площадки карточки ищем по цене и ссылке (parseShop):
  // вёрстку не разбираем, поэтому способ один для всех площадок
  if (MARKET_IDS[src] && doc && doc.querySelectorAll)
    items = mergeShopItems(items, parseShop(doc));
  return items;
}

// ----------------------------------------------------------------------------
// страница поиска магазина без своего парсера (площадки из списка источников
// и магазины из реестра). Классов вёрстки не знаем: карточку ищем по ЦЕНЕ —
// узел с текстом «1 234 ₽» — и ссылке на товар в общем с ценой предке.
// Первым берём JSON-LD со списком товаров (ItemList), где он есть
// ----------------------------------------------------------------------------
var SHOP_PRICE_RE = /^(\d{1,3}(?:[\s\u00a0]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(₽|руб(?:\.|лей|ля|лях)?|р\.?|[$€₸₴]|у\.е\.?)$/i;
var SHOP_SECTION_RE = /^\/(?:search|cart|checkout|login|registration|account|wishlist|compare|blog|news|articles?|info|pages?|about|contacts?|delivery|brands?|stores?|category|categories|reviews?)(?:\/|$)/i;
// цена с разделителями разрядов («1 234 567,89 ₽», «1,234.56», JSON-LD «1 234») —
// те же правила, что у numPrice на странице (core.js); bridge-lib собирается и в
// закладку, и в расширение, где core.js нет — держим местную копию
function numPrice(v){
  if (typeof v === "number") return isFinite(v) ? v : NaN;
  var m = String(v == null ? "" : v).replace(/[\s\u00a0\u202f\u2009]/g, "").match(/-?\d+(?:[.,]\d+)*/);
  if (!m) return NaN;
  var s = m[0], c = s.lastIndexOf(","), d = s.lastIndexOf(".");
  if (c >= 0 && d >= 0) s = c > d ? s.replace(/,/g, "") : s.replace(/\./g, "").replace(",", ".");
  else if (c >= 0) s = s.indexOf(",") !== c || /^\-?\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, "") : s.replace(",", ".");
  else if (d >= 0) s = /^\-?\d{1,3}(\.\d{3})+$/.test(s) ? s.replace(/\./g, "") : s;
  return parseFloat(s);
}
function parseShop(doc, base){
  var out = [], seen = {};
  if (!doc || !doc.querySelectorAll) return out;
  base = base || (doc.location && doc.location.href) || "";
  var selfPath = "";
  try { selfPath = new URL(base).pathname.replace(/\/+$/, ""); } catch(e){}
  function abs(u){
    u = String(u || "").trim();
    if (!u || /^(javascript:|mailto:|tel:|#)/i.test(u)) return "";
    try {
      var x = new URL(u, base);
      return /^https?:$/.test(x.protocol) ? x.href.split("#")[0] : "";
    } catch(e){ return ""; }
  }
  // товарная ссылка: внешняя или той же страницы; не раздел каталога и не
  // служебная страница (адрес с длинным числом товаром может быть и внутри
  // раздела: /catalog/123456/…) и не тот же адрес, что у страницы поиска
  function productUrl(u){
    if (!u || seen[u]) return "";
    var host = String(hostOf(u) || "").replace(/^www\./, "");
    if (!host || JUNK_HOST.test(host)) return "";
    var path = "";
    try { path = new URL(u).pathname; } catch(e){ return ""; }
    if (!path || path === "/" || path === selfPath) return "";
    if (SHOP_SECTION_RE.test(path) && !/\d{3,}/.test(path)) return "";
    return u;
  }
  function anchorTitle(a){
    var t = String(a.getAttribute("aria-label") || a.getAttribute("title") || "").replace(/\s+/g, " ").trim();
    if (t.length < 15){
      try {
        var img = a.querySelector ? a.querySelector("img[alt]") : null;
        if (img && t.length < 15) t = String(img.getAttribute("alt") || "").replace(/\s+/g, " ").trim();
      } catch(e){}
    }
    if (t.length < 15) t = String(a.textContent || "").replace(/\s+/g, " ").trim();
    // подпись карточки часто содержит и цену: «Смартфон … 1 234 ₽» — отрезаем
    return t.replace(/\s+\d[\d\s\u00a0.,]*(?:₽|руб\.?|\$|€|₸|₴).{0,80}$/, "").trim();
  }
  function currency(v){
    if (/₽|руб|р\.?$/i.test(v)) return "RUB";
    if (/\$|у\.е/i.test(v)) return "USD";
    if (/€/.test(v)) return "EUR";
    if (/₸/.test(v)) return "KZT";
    if (/₴/.test(v)) return "UAH";
    return null;
  }
  // 1) JSON-LD: список товаров (ItemList / @graph / Product) — имя, адрес, цена
  try {
    var scripts = doc.querySelectorAll('script[type="application/ld+json"]');
    for (var i = 0; i < scripts.length && out.length < 40; i++){
      var data = null;
      try { data = JSON.parse(scripts[i].textContent); } catch(e){ continue; }
      var nodes = [].concat(data || []);
      if (data && data["@graph"]) nodes = nodes.concat(data["@graph"]);
      var list = [];
      nodes.forEach(function(n){
        if (!n) return;
        if (String(n["@type"] || "").toLowerCase().indexOf("product") >= 0) list.push(n);
        if (n.itemListElement) [].concat(n.itemListElement).forEach(function(e){
          if (e && e.item) list.push(e.item);
          if (e && e.url) list.push(e);
        });
      });
      list.forEach(function(n){
        var name = String(n.name || "").replace(/\s+/g, " ").trim();
        var u = productUrl(abs(n.url || (n.offers && n.offers.url) || ""));
        var offers = [].concat(n.offers || []), price = null, cur = null, avail = null;
        for (var k = 0; k < offers.length && price == null; k++){
          var o = offers[k];
          if (!o) continue;
          var pv = numPrice(o.price != null ? o.price : o.lowPrice);
          if (isFinite(pv) && pv > 0){ price = pv; cur = String(o.priceCurrency || "").toUpperCase() || null; }
          if (avail == null && o){ var av = stockOf(o.availability); if (av != null) avail = av; }
        }
        if (!name || !u) return;
        seen[u] = 1;
        out.push({ title: name.slice(0, 300), url: u, snippet: "", price: price, currency: cur,
                   priceVia: price != null ? "shop" : null,
                   available: avail === false ? false : true,
                   img: /^https?:/i.test(String(n.image || "")) ? String(n.image).slice(0, 500) : "" });
      });
    }
  } catch(e){}
  // 2) цена в тексте → карточка: узел цены и ссылка на товар в общем предке
  var body = doc.body || doc, walker = null, prices = [];
  try { walker = doc.createTreeWalker(body, 4); } catch(e){}   // 4 = SHOW_TEXT
  if (!walker) return out;
  var cs = (doc.defaultView && typeof doc.defaultView.getComputedStyle === "function")
    ? function(el){ try { return doc.defaultView.getComputedStyle(el); } catch(e){ return null; } } : null;
  var node;
  while ((node = walker.nextNode()) && prices.length < 400){
    var v = String(node.nodeValue || "").replace(/[\s\u00a0\u202f]+/g, " ").trim();
    if (v.length < 3 || v.length > 24 || !SHOP_PRICE_RE.test(v)) continue;
    // зачёркнутая старая цена не считается: <s>/<del>/<strike> или line-through
    var struck = false, up = node.parentElement;
    for (var n2 = 0; up && n2 < 3 && !struck; up = up.parentElement, n2++){
      if (/^(S|DEL|STRIKE)$/.test(up.tagName)) struck = true;
      else if (cs){ var td = cs(up); if (td && /line-through/.test(td.textDecorationLine || td.textDecoration || "")) struck = true; }
    }
    if (!struck) prices.push(node);
  }
  prices.forEach(function(pn){
    if (out.length >= 40) return;
    var el = pn.parentElement, hit = null, box = null;
    for (var depth = 0; el && el !== body && depth < 8 && !hit; depth++, el = el.parentElement){
      var anchors = el.querySelectorAll ? el.querySelectorAll("a[href]") : [], best = null, before = null;
      for (var a = 0; a < anchors.length && a < 60; a++){
        var one = anchors[a], u2 = productUrl(abs(one.getAttribute("href") || ""));
        if (!u2) continue;
        var t2 = { a: one, u: u2, t: anchorTitle(one) };
        // предок шире карточки (весь список): цена относится к ближайшему
        // товару ПЕРЕД ней — иначе карточки перепутаются
        var precedes = false;
        try { precedes = !!(one.compareDocumentPosition(pn) & 4); } catch(e){}   // 4 = FOLLOWING
        if (precedes) before = t2;
        if (!best || t2.t.length > best.t.length) best = t2;
      }
      if (best){
        var wide = String(el.textContent || "").length > 1500 && anchors.length > 8;
        hit = wide && before ? before : best;
        box = el;
      }
    }
    if (!hit) return;
    var url = productUrl(hit.u);
    if (!url) return;
    seen[url] = 1;
    var title = hit.t;
    if (title.length < 15){
      // у ссылки короткий текст («Подробнее») — название ищем рядом с ценой
      var texts = box && box.querySelectorAll ? box.querySelectorAll("h1,h2,h3,h4,h5,span,div,p") : [];
      for (var x = 0; x < texts.length && x < 40; x++){
        var s = String(texts[x].textContent || "").replace(/\s+/g, " ").trim();
        if (s.length > title.length && s.length >= 15 && s.length <= 200 && !SHOP_PRICE_RE.test(s)) title = s;
      }
    }
    var img = "";
    try {
      var im = hit.a.querySelector ? hit.a.querySelector("img") : null;
      if (!im && box && box.querySelector) im = box.querySelector("img");
      if (im){
        img = im.getAttribute("data-src") || im.getAttribute("src") || "";
        if (!img && im.getAttribute("srcset")) img = String(im.getAttribute("srcset")).split(",")[0].split(/\s+/)[0];
        if (img && !/^https?:/.test(img)) img = abs(img);
      }
    } catch(e){}
    var price = numPrice(pn.nodeValue);
    out.push({ title: title.slice(0, 300), url: url, snippet: "", price: isFinite(price) && price > 0 ? price : null,
               currency: currency(String(pn.nodeValue || "")), priceVia: "shop",
               img: /^https?:\/\//i.test(img) ? img.slice(0, 500) : "" });
  });
  return out;
}
// соединить карточки двух разборов одной страницы: по адресу, карточка с ценой
// побеждает карточку без цены
function mergeShopItems(a, b){
  var out = a.slice(), idx = {};
  out.forEach(function(it, i){ if (it.url && idx[it.url] == null) idx[it.url] = i; });
  (b || []).forEach(function(it){
    if (!it || !it.url) return;
    if (idx[it.url] == null){ idx[it.url] = out.length; out.push(it); return; }
    if (it.price != null && out[idx[it.url]].price == null) out[idx[it.url]] = it;
  });
  return out;
}

// ----------------------------------------------------------------------------
// ИИ-ответы поисковиков: Google «AI Overview», Яндекс «Нейро», Bing «Copilot»,
// Brave «Answer with AI». Блоки ленивые и вёрстка меняется — работаем
// эвристиками и честно помечаем guess:true. ИИ-ответ — это сводка поисковика,
// НЕ предложение товара: на сайт идёт отдельным полем, в медиану не входит.
// ----------------------------------------------------------------------------
var AI_HEADINGS = {
  google: /^(ai overview|обзор с ии|обзор с помощью ии|обзор, созданный ии|ai-обзор)/i,
  yandex: /^(нейро|yandexgpt|ответ нейро)/i,
  bing:   /^(copilot|краткий ответ|копилот)/i,
  brave:  /^(answer with ai|ответ с ии|ai-ответ)/i
};
function aiFromHtmlRegex(src, html){
  // запасной путь для тестов и серверного HTML: заголовок → текст до ~1200 символов
  // (^ в AI_HEADINGS нужен для DOM-заголовков; в HTML заголовок в середине строки,
  // а группа делаем незахватывающей — иначе она съедает m[1])
  if (!AI_HEADINGS[src]) return null;
  var headSrc = AI_HEADINGS[src].source.replace(/^\^/, "").replace("(", "(?:");
  var re = new RegExp(headSrc +
    "[\\s\\S]{0,400}?(?:<p[^>]*>|<span[^>]*>|<div[^>]*>)([\\s\\S]{80,1200}?)</(?:p|span)>", "i");
  var m = re.exec(html);
  if (!m) return null;
  var text = stripTags(m[1]);
  return (text.length >= 60) ? text : null;
}
function aiFromDom(src, doc){
  if (!doc || !doc.querySelectorAll) return null;
  // 1) ищем заголовок блока ИИ по тексту
  var heads = doc.querySelectorAll("h1,h2,h3,h4,div[role='heading'],span[role='heading'],[class*='heading' i]");
  for (var i = 0; i < heads.length; i++){
    var t = (heads[i].textContent || "").trim();
    if (!t || t.length > 80) continue;
    if (!AI_HEADINGS[src] || !AI_HEADINGS[src].test(t)) continue;
    // 2) поднимаемся к контейнеру с содержательным текстом
    var el = heads[i];
    for (var up = 0; up < 5 && el; up++){
      el = el.parentElement;
      if (!el) break;
      var txt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      if (txt.length >= 80 && txt.length <= 4000) return txt;
    }
  }
  // 3) класс-эвристики для известных блоков
  var sel = {
    google: "[class*='ai-overview' i],[data-rl],div[id*='aio']",
    yandex: "[class*='Neuro' i],[class*='neuro' i]",
    bing:   "[class*='copilot' i],.b_ans .b_promTxt",
    brave:  "[class*='answer' i][class*='ai' i],[data-type='answer']"
  }[src];
  if (sel){
    var els = doc.querySelectorAll(sel);
    for (var j = 0; j < els.length; j++){
      var txt2 = (els[j].innerText || els[j].textContent || "").replace(/\s+/g, " ").trim();
      if (txt2.length >= 80 && txt2.length <= 4000) return txt2;
    }
  }
  return null;
}
function extractAi(src, html, doc){
  var t = aiFromDom(src, doc);
  if (t) return { text: t, guess: false };
  var t2 = aiFromHtmlRegex(src, html);
  if (t2) return { text: t2, guess: true };
  return null;
}

// ----------------------------------------------------------------------------
// определение источника/запроса, сбор данных со страницы выдачи
// ----------------------------------------------------------------------------
var SRC_HOSTS = [
  [/(^|\.)google\.[a-z.]+$/i, "google"],
  [/^market\.yandex\.[a-z.]+$/i, "yamarket"],          // до «yandex»: это отдельный источник
  [/(^|\.)yandex\.[a-z.]+$|(^|\.)ya\.ru$/i, "yandex"],
  [/(^|\.)bing\.com$/i, "bing"],
  [/(^|\.)duckduckgo\.com$/i, "ddg"],           // html./lite. — тоже DDG
  [/(^|\.)brave\.com$/i, "brave"],
  [/(^|\.)mojeek\.com$/i, "mojeek"],
  [/(^|\.)marginalia-search\.com$/i, "marginalia"],
  // маркетплейсы: скрипт-мост работает и на них — цены в рублях летят сами
  [/(^|\.)ozon\.ru$/i, "ozon"],
  [/(^|\.)avito\.ru$/i, "avito"],
  [/(^|\.)aliexpress\.ru$/i, "ali"],
  // новые площадки (3.11): страница поиска — без парсера вёрстки, ссылки берёт
  // generic, цену с карточки товара берёт кликовый проход (JSON-LD/OG на месте)
  [/(^|\.)wildberries\.ru$/i, "wb"],
  [/(^|\.)citilink\.ru$/i, "citilink"],
  [/(^|\.)dns-shop\.ru$/i, "dns"],
  [/(^|\.)mvideo\.ru$/i, "mvideo"],
  [/(^|\.)megamarket\.ru$/i, "megamarket"],
  [/(^|\.)ebay\.[a-z.]+$/i, "ebay"],
  [/(^|\.)amazon\.[a-z.]+$/i, "amazon"]
];
function detectSrcFromHost(host){
  for (var i = 0; i < SRC_HOSTS.length; i++)
    if (SRC_HOSTS[i][0].test(String(host || ""))) return SRC_HOSTS[i][1];
  return null;
}
// v9: запрос узнаётся в любом регистре параметра (AliExpress ?SearchText=…),
// item'ы выдачи получают картинку результата (img) — ec-карточка рисует её
// слева; потерялась — плейсхолдер с первой буквой.
function detectQueryFromSearch(search){
  var KEYS = ["q", "text", "query", "searchtext", "k", "search", "searchword", "s", "keyword", "find", "what"];
  try {
    var sp = new URLSearchParams(String(search || ""));
    var hit = null;
    sp.forEach(function(v, key){
      var lk = String(key).toLowerCase();
      if (!hit && KEYS.indexOf(lk) >= 0 && v) hit = v;
    });
    return hit || "";
  } catch(e){ return ""; }
}
// номер страницы выдачи по параметрам адреса (1 — первая). Вторая страница
// нужна, чтобы отчёты разных страниц одного поисковика не считались дублем
// (запрос у них одинаковый): Google ?start=10, Яндекс ?p=1, Bing ?first=11,
// DDG ?s=30, Brave ?offset=1, Mojeek/Marginalia ?page=2
function detectPage(search){
  try {
    var sp = new URLSearchParams(String(search || ""));
    var num = function(k){ var v = parseInt(sp.get(k) || "0", 10); return isFinite(v) && v > 0 ? v : 0; };
    if (sp.has("start")) return Math.floor(num("start") / 10) + 1;
    if (sp.has("p")) return num("p") + 1;
    if (sp.has("first")) return Math.floor((num("first") - 1) / 10) + 1;
    if (sp.has("s")) return Math.floor(num("s") / 30) + 1;
    if (sp.has("offset")) return num("offset") + 1;
    return sp.has("page") ? num("page") : 1;
  } catch(e){ return 1; }
}
// поправки и подсказки поисковика по запросу: corrected — «Показаны результаты
// для …», «Исправлено», «Did you mean»; related — «Похожие запросы», «Люди
// ищут». Из них страница берёт варианты моделей, когда пользователь мог
// ошибиться в модели или ввести только бренд («iphone»). DOM — когда есть
// живая страница, regex по html — запасной путь (тесты, вставленный html)
var CORR_HTML_RE = /(?:показаны результаты (?:для|по запросу)|вместо этого искать|исправлено|showing results for|search instead for|did you mean|including results for)[\s\S]{0,160}?<(?:b|a|strong|em)\b[^>]*>([\s\S]{2,80}?)<\/(?:b|a|strong|em)>/i;
var CORR_TEXT_RE = /^(?:показаны результаты (?:для|по запросу)|вместо этого искать|исправлено|showing results for|search instead for|did you mean|including results for)\s*:?\s*/i;
var RELATED_HREF_RE = /href=["']([^"'<>]*(?:\/search\?|\/search\/\?)[^"'<>]*?[?&](?:q|text)=([^&"'<>]+))["']/gi;
function extractSuggest(src, doc, html, q){
  var out = { corrected: "", related: [] };
  var cur = String(q || "").toLowerCase().replace(/\s+/g, " ").trim();
  var clean = function(s){
    s = decodeEntities(stripTags(String(s || ""))).replace(/[\s\u00a0\u202f]+/g, " ").trim();
    return s.length > 80 ? "" : s;
  };
  var addRelated = function(s){
    s = clean(s);
    if (!s || s.length < 2 || /^site:/i.test(s)) return;
    var low = s.toLowerCase();
    if (low === cur || low.replace(/\+/g, " ") === cur) return;
    if (out.related.indexOf(s) < 0 && out.related.length < 8) out.related.push(s);
  };
  function pickCorrection(text, el){
    if (!text) return "";
    var m = CORR_TEXT_RE.exec(text);
    if (!m) return "";
    var bold = el && el.querySelector ? el.querySelector("b, a, strong, em") : null;
    var rest = bold && bold !== el ? clean(bold.textContent) : "";
    if (rest) return rest;
    var tail = clean(text.slice(m[0].length));
    return (tail && tail.length <= 60) ? tail : "";
  }
  // 1) поправка: ищем элемент с фразой поправки; в нём жирным/ссылкой — сам запрос
  var anyRe = new RegExp(CORR_TEXT_RE.source.replace(/^\^/, ""), "i");
  if (doc && doc.querySelectorAll){
    var nodes = doc.querySelectorAll("p, span, b, a, h2, h3");
    for (var i = 0; i < nodes.length && !out.corrected; i++){
      var t = (nodes[i].textContent || "").replace(/\s+/g, " ").trim();
      var at = t.search(anyRe);
      if (at < 0 || t.length - at > 160) continue;
      var c = pickCorrection(t.slice(at), nodes[i]);
      if (c && c.toLowerCase() !== cur) out.corrected = c;
    }
  }
  if (!out.corrected && html){
    var cm = CORR_HTML_RE.exec(String(html));
    if (cm){
      var cc = clean(cm[1]);
      if (cc && cc.toLowerCase() !== cur) out.corrected = cc;
    }
  }
  // 2) похожие запросы: ссылки внутреннего поиска страницы с другим текстом запроса
  var seen = {};
  if (doc && doc.querySelectorAll){
    var list = Array.prototype.slice.call(doc.querySelectorAll("a[href*='/search?'], a[href*='/search/?']"), 0, 80);
    list.forEach(function(a){
      try {
        var h = String(a.getAttribute("href") || "");
        var u = new URL(h, doc.baseURI || doc.location.href);
        var v = u.searchParams.get("q") || u.searchParams.get("text") || "";
        if (!v || seen[v]) return;
        seen[v] = 1;
        // текст ссылки точнее параметра (в нём — модель без служебных слов)
        addRelated(clean(a.textContent) || v);
      } catch(e){}
    });
  }
  if (!out.related.length && html){
    var h2 = String(html), rm;
    RELATED_HREF_RE.lastIndex = 0;
    while ((rm = RELATED_HREF_RE.exec(h2))){
      try { addRelated(decodeURIComponent(rm[2])); } catch(e){}
    }
  }
  return out;
}
// страница без результатов: чем она была (для честной причины в журнале) —
// заголовок, число ссылок и заголовков, статус главного документа
function pageDiag(doc){
  doc = doc || document;
  var d = { t: "", a: 0, h3: 0, st: 0 };
  try {
    d.t = String(doc.title || "").replace(/\s+/g, " ").slice(0, 90);
    d.a = doc.querySelectorAll("a[href]").length;
    d.h3 = doc.querySelectorAll("h3").length;
    var nav = (typeof performance !== "undefined" && performance.getEntriesByType)
      ? performance.getEntriesByType("navigation") : null;
    d.st = nav && nav[0] && nav[0].responseStatus ? nav[0].responseStatus : 0;
  } catch(e){}
  return d;
}
// поисковая форма магазина → шаблон адреса поиска «…?q={q}»: на странице товара
// находим <form role="search"> (или форму с полем q/query/text…) и запоминаем,
// как в этом магазине ищут. Так реестр магазинов пополняется адресами поиска
// магазинов, найденных в выдаче, без разбора их вёрстки
var SEARCH_INPUT_RE = /^(q|query|text|search|searchtext|s|keyword|keywords|search_query|term|what|find|phrase|name|word|words|str|searchterm|search_string|poisk)$/i;
function detectSearchForm(doc){
  doc = doc || document;
  try {
    var forms = doc.querySelectorAll("form");
    for (var i = 0; i < forms.length; i++){
      var f = forms[i];
      var role = String(f.getAttribute("role") || "").toLowerCase();
      var meta = String(f.className || "") + " " + String(f.id || "") + " " +
                 String(f.getAttribute("action") || "") + " " + String(f.getAttribute("aria-label") || "");
      var method = String(f.getAttribute("method") || "get").toLowerCase();
      if (method !== "get") continue;
      if (role !== "search" && !/search|поиск|find|искать/i.test(meta)) continue;
      var inputs = f.querySelectorAll("input[name]");
      var input = null;
      for (var j = 0; j < inputs.length; j++){
        var ty = String(inputs[j].getAttribute("type") || "text").toLowerCase();
        if (SEARCH_INPUT_RE.test(String(inputs[j].getAttribute("name") || "")) &&
            (ty === "text" || ty === "search" || ty === "")) { input = inputs[j]; break; }
      }
      if (!input) continue;
      var action = String(f.getAttribute("action") || "");
      var base;
      try { base = new URL(action || doc.location.href, doc.baseURI || doc.location.href); } catch(e){ continue; }
      if (!/^https?:$/.test(base.protocol)) continue;
      // поиск должен оставаться на том же сайте (поддомен — можно)
      var site = String(doc.location.hostname || "").toLowerCase().replace(/^www\./, "");
      var target = base.hostname.toLowerCase().replace(/^www\./, "");
      var root = function(h){ return h.split(".").slice(-2).join("."); };
      if (site && target !== site && root(target) !== root(site)) continue;
      return { url: base.origin + base.pathname + "?" + input.getAttribute("name") + "={q}", host: base.host };
    }
  } catch(e){}
  return null;
}
// ключ адреса для сверки «цена из выдачи» с «ценой со страницы»: один и тот же
// товар бывает доступен по адресам, отличающимся только метками отслеживания
// (utm_*, from, ref…) и косой чертой в конце. loose — только хост + путь
var TRACK_PARAM_RE = /^(utm_.*|from|ref|referr?er|yclid|gclid|fbclid|dclid|msclkid|igshid|openstat|_openstat|source|sourceid|campaign|content|term|medium|promo|promocode|clickid|_ga.*|_gac.*|_gid|mc_cid|mc_eid|mkt_tok|wprid|wctx|wjesid|share_.*|spm|yyOrigi|sku_id|offerid|advid|adid|ab_.*|sc_.*|pk_.*|hmb_.*|feature|tracking|track|roistat|rgid|ymclid|sa|ved|ei|sei|gs_l|sclient|oq|gs_id|yclid|_r|sb_id|crc|crcd|tpa|src_pav|src_cli|gbraid|wbraid|refloc|adv|crn|clct|tab|art|ads_offset|ads_product_id|ads_uid|ads_cmp|ads_content|ads_query)$/i;
function urlKey(u, loose){
  try {
    var url = new URL(String(u || ""));
    if (!/^https?:$/.test(url.protocol)) return String(u || "");
    var host = url.hostname.toLowerCase().replace(/^www\./, "");
    var path = url.pathname.replace(/\/+$/, "");
    var keep = [];
    url.searchParams.forEach(function(v, k){
      if (!TRACK_PARAM_RE.test(k)) keep.push(k.toLowerCase() + "=" + v);
    });
    keep.sort();
    return host + path + (keep.length && !loose ? "?" + keep.join("&") : "");
  } catch(e){ return String(u || ""); }
}
// «URL → картинка»: <img> в ссылке, её контейнере или соседнем
function extractImages(doc){
  var map = {};
  try {
    var list = doc.querySelectorAll("a[href]");
    for (var i = 0; i < list.length && Object.keys(map).length < 80; i++){
      var a = list[i], img = a.querySelector("img");
      if (!img){
        var p = a.parentElement;
        if (p) img = p.querySelector("img");
      }
      if (!img){
        var pp = a.parentElement && a.parentElement.parentElement;
        if (pp) img = pp.querySelector("img");   // карточка результата шире якоря
      }
      if (!img) continue;
      var u = img.currentSrc || img.getAttribute("src") || img.getAttribute("data-src") || "";
      if (!u){
        var ss = img.getAttribute("srcset") || "";
        u = ss.split(",")[0].split(/\s+/)[0] || "";
      }
      if (!u || /^data:image\/svg/.test(u) || /favicon|logo|sprite|\/icons?\//i.test(u)) continue;
      if (!/^https?:/.test(u)) u = (new URL(u, doc.baseURI)).href;
      var keys = [a.href, a.href.split("?")[0]];
      try { keys.push(decodeURIComponent(a.href)); } catch(e){}
      keys.forEach(function(k){ if (k && !map[k]) map[k] = u; });
    }
  } catch(e){}
  return map;
}
function collect(){
  var src = detectSrcFromHost(location.host);
  var q = detectQueryFromSearch(location.search);
  var html = document.documentElement.outerHTML;
  var items = src ? parseBySrc(src, html, document) : [];
  // магазин из реестра (страницу поиска открыли с нашим маркером fsx=1): у него
  // нет своего парсера — карточки по цене и ссылке на товар
  if (!src && /(^|[?&])fsx=1(&|$)/.test(location.search)){
    var shop = parseShop(document);
    if (shop.length){ src = "shop"; items = shop; }
  }
  if (items.length && document.querySelectorAll("img").length){
    var imgs = extractImages(document);
    items.forEach(function(it){
      if (it.img) return;
      var keys = [it.url, String(it.url || "").split("?")[0]];
      try { keys.push(decodeURIComponent(it.url)); } catch(e){}
      for (var j = 0; j < keys.length; j++){
        if (keys[j] && imgs[keys[j]]){ it.img = imgs[keys[j]]; break; }
      }
    });
  }
  var ai = src ? extractAi(src, html, document) : null;
  // номер страницы выдачи (вторая страница — не дубль первой) и подсказки
  // поисковика (поправка запроса, похожие запросы — варианты моделей)
  var page = detectPage(location.search);
  var suggest = src ? extractSuggest(src, document, null, q) : null;
  return { src: src, q: q, page: page, items: items, ai: ai, html: html, suggest: suggest };
}

// ----------------------------------------------------------------------------
// кликовый проход (3.11) — «как человек»: нашли в выдаче ссылки на карточки
// товаров, КЛИКНУЛИ по ним, на странице товара взяли цену. Работаем только со
// стандартами (JSON-LD schema.org, микро-разметка itemprop, OpenGraph) и
// текстом — вёрстку площадок не разбираем и её смены не боимся.
// ----------------------------------------------------------------------------

// наличие со страницы товара (3.18): schema.org/OG пишут его рядом с ценой —
// InStock/OutOfStock у JSON-LD и микро-разметки, in stock/out of stock у OG.
// Распознаём только известные значения: незнакомое или пустое — null («не
// знаем»), карточка остаётся «в наличии», а не прячет товар молча
var STOCK_IN_RE = /^(https?:\/\/schema\.org\/)?(InStock|PreOrder|LimitedAvailability)$/i;
var STOCK_OUT_RE = /^(https?:\/\/schema\.org\/)?(OutOfStock|SoldOut|Discontinued|OfflinePermanently)$/i;
function stockOf(v){
  if (v === true) return true;
  if (v === false) return false;
  var s = String(v == null ? "" : v).trim();
  if (!s) return null;
  if (STOCK_IN_RE.test(s) || /^(in stock|instock|available for purchase)$/i.test(s)) return true;
  if (STOCK_OUT_RE.test(s) || /^(out of stock|outofstock|oos|discontinued|нет в наличии|снят с производства)$/i.test(s)) return false;
  return null;
}

// цена/название/картинка со страницы товара: doc передаётся для тестов,
// по умолчанию — живой документ. via: jsonld | micro | og | text
function productCollect(doc){
  doc = doc || document;
  var out = { url: (doc.location ? doc.location.href : ""), title: "", price: null,
              currency: null, img: null, via: "", available: null };
  function metaVal(sel){
    var el = doc.querySelector(sel);
    if (!el) return "";
    return String(el.getAttribute("content") || el.textContent || "").trim();
  }
  function imgOf(v){
    if (!v) return "";
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.length) return imgOf(v[0]);
    if (v.url) return String(v.url);
    return "";
  }
  // 1) JSON-LD (schema.org): Product с offers → цена; @graph и списки тоже
  try {
    var scripts = doc.querySelectorAll('script[type="application/ld+json"]');
    for (var i = 0; i < scripts.length && out.price == null; i++){
      var data = null;
      try { data = JSON.parse(scripts[i].textContent); } catch(e){ continue; }
      var nodes = [].concat(data || []);
      if (data && data["@graph"]) nodes = nodes.concat(data["@graph"]);
      for (var j = 0; j < nodes.length && out.price == null; j++){
        var n = nodes[j];
        if (!n || String(n["@type"] || "").toLowerCase().indexOf("product") < 0) continue;
        var offers = [].concat(n.offers || []);
        for (var k = 0; k < offers.length; k++){
          var o = offers[k];
          if (!o) continue;
          var p = o.price != null ? o.price : (o.lowPrice != null ? o.lowPrice : null);
          if (p == null && o.priceSpecification && o.priceSpecification.price != null)
            p = o.priceSpecification.price;
          p = parseFloat(p);
          if (isFinite(p) && p > 0){
            out.price = p;
            out.currency = String(o.priceCurrency || "").toUpperCase() || null;
            // наличие — из того же предложения, что дало цену
            if (out.available == null){
              var av = stockOf(o.availability);
              if (av != null) out.available = av;
            }
          }
        }
        if (n.name) out.title = cleanText(n.name).slice(0, 300);
        var im = imgOf(n.image);
        if (im && /^https?:/i.test(im)) out.img = im;
        if (out.price != null) out.via = "jsonld";
      }
    }
  } catch(e){}
  // 2) микро-разметка itemprop="price" (стандарт schema.org, не классы CSS)
  if (out.price == null || out.available == null){
    try {
      var pe = doc.querySelector('[itemprop="price"]'),
          ce = doc.querySelector('[itemprop="priceCurrency"]'),
          ne = doc.querySelector('[itemprop="name"]'),
          ae = doc.querySelector('[itemprop="availability"]');
      if (ae){
        var avm = stockOf(ae.getAttribute("content") || ae.getAttribute("href") || ae.textContent || "");
        if (avm != null) out.available = avm;
      }
      if (out.price == null && pe){
        var mp = parseFloat(String(pe.getAttribute("content") || pe.textContent || "")
                            .replace(/[\s\u00a0\u202f]/g, "").replace(",", "."));
        if (isFinite(mp) && mp > 0){
          out.price = mp;
          out.currency = ce ? String(ce.getAttribute("content") || ce.textContent || "").trim().toUpperCase() : null;
          if (ne && !out.title) out.title = cleanText(ne.textContent || "").slice(0, 300);
          out.via = "micro";
        }
      }
    } catch(e){}
  }
  // 3) OpenGraph: og:title, og:image, product:price:amount / og:price:amount
  if (out.price == null){
    var op = metaVal('meta[property="product:price:amount"]') || metaVal('meta[property="og:price:amount"]');
    var oc = metaVal('meta[property="product:price:currency"]') || metaVal('meta[property="og:price:currency"]');
    var p2 = parseFloat(op.replace(/[\s\u00a0]/g, "").replace(",", "."));
    if (isFinite(p2) && p2 > 0){
      out.price = p2;
      out.currency = (oc || "").toUpperCase() || null;
      out.via = "og";
    }
  }
  // наличие из OG — отдельно от цены: страница без разметки цены всё равно
  // честно говорит, что товара нет (3.18)
  if (out.available == null){
    var aog = metaVal('meta[property="product:availability"]') || metaVal('meta[property="og:availability"]');
    if (aog){
      var avo = stockOf(aog);
      if (avo != null) out.available = avo;
    }
  }
  // 4) текст страницы — последнее средство: явные ценовые узлы разметки
  // (классы/маркеры со словом price — магазины без schema.org пишут цену
  // именно в таких узлах; живой тест 3.16: цена на странице видна, разметки
  // нет), затем заголовок + h1 + описание
  if (out.price == null){
    var h1 = "";
    try { h1 = doc.querySelector("h1") ? (doc.querySelector("h1").textContent || "") : ""; } catch(e){}
    var txt = (doc.title || "") + " " + h1 + " " + metaVal('meta[name="description"]');
    try {
      var pn = doc.querySelectorAll('[class*="price" i], [data-marker*="price" i], [class*="стоимост" i], [class*="cost" i]');
      var chunks = [];
      for (var pi = 0; pi < pn.length && chunks.length < 12; pi++){
        var pt = (pn[pi].textContent || "").replace(/[\s\u00a0\u202f]+/g, " ").trim();
        if (pt && pt.length <= 120) chunks.push(pt);
      }
      if (chunks.length) txt = chunks.join(" ") + " " + txt;
    } catch(e){}
    var pv = priceFromText(txt, "");
    if (pv){ out.price = pv.price; out.currency = pv.currency; out.via = "text"; }
  }
  // название и картинка — из og, если JSON-LD не дал
  if (!out.title) out.title = cleanText(metaVal('meta[property="og:title"]') || doc.title || "").slice(0, 300);
  if (!out.img){
    var oi = metaVal('meta[property="og:image"]');
    if (/^https?:/i.test(oi)) out.img = oi;
  }
  return out;
}

// развёрнутый адрес якоря: выдачи прячут ссылки за своими редиректорами
// (/url?q= у Google, uddg у DDG, ck у Bing) — разворачиваем теми же правилами,
// что и парсеры, чтобы якорь на странице нашёлся по адресу из отчёта
function anchorRealUrl(a){
  var h = String(a.href || "");
  var m;
  if ((m = /[?&](?:q|u)=(https?[^&"']+)/i.exec(h)))
    { try { return decodeURIComponent(m[1]); } catch(e){ return m[1]; } }
  if ((m = /[?&]url=(https?[^&"']+)/i.exec(h)) && /google\.[a-z.]+\/url\?/i.test(h))
    { try { return decodeURIComponent(m[1]); } catch(e){ return m[1]; } }
  if ((m = /[?&]uddg=([^&"']+)/i.exec(h))){ try { return decodeURIComponent(m[1]); } catch(e){ return m[1]; } }
  if (/duckduckgo\.com\/l\//i.test(h)) { var d = decodeDdgHref(h); if (d) return d; }
  if (/bing\.com\/(ck|aclick)/i.test(h)) return decodeBingCk(h) || h;
  var uy = unwrapYandex(h);
  return uy || h;
}

// какие ссылки выдачи ОТКРЫТЬ за ценами: карточки товаров (без цены в самой
// выдаче), маркетплейсы в приоритете, разные магазины — чтобы карточка в итоге
// получила цены нескольких площадок. limit — сколько ссылок максимум.
// Сначала лучший кандидат каждого магазина, затем вторые и следующие — так при
// малом лимите собираются разные магазины, а при большом — больше товаров.
// q — запрос пользователя: ссылки, в названии которых есть его слова, идут
// раньше (помощник проверяет сначала то, что попадёт в карточки)
var MARKET_LINK_RE = /(^|\.)(ozon\.ru|wildberries\.ru|market\.yandex\.[a-z.]+|aliexpress\.[a-z.]+|citilink\.ru|dns-shop\.ru|mvideo\.ru|megamarket\.ru|avito\.ru|amazon\.[a-z.]+|ebay\.[a-z.]+|sbermegamarket\.ru)$/i;
var QUERY_NOISE_RE = /^(ozon|wildberries|wb|яндекс|маркет|yandex|market|aliexpress|алиэкспресс|ситилинк|citilink|dns|мвидео|mvideo|мегамаркет|megamarket|amazon|амазон|ebay|авито|avito|купить|buy|цена|цены|price|заказать|дешево|дёшево|недорого|доставка|интернет|магазин|магазина|shop|store|отзывы|обзор)$/i;
function queryTokens(q){
  var out = {};
  String(q || "").toLowerCase().replace(/(^|\s)-\S+/g, " ").split(/[^a-zа-яё0-9]+/).forEach(function(w){
    if (w.length >= 2 && !QUERY_NOISE_RE.test(w)) out[w] = 1;
  });
  return out;
}
// непродуктовые страницы: политики, служебные и справочные разделы — цены на
// них не бывает, а проверка только тратит время поиска
var NON_PRODUCT_RE = /^(политика|условия|правила|оферта|оферты|соглашение|вакансии|контакты|помощь|поддержка|вопросы|доставка|оплата|возврат|гарантия|гарантии|отзывы|алгоритмы|сведения|о магазине|о компании|личный кабинет|регистрация|войти|корзина|избранное|акции|блог|новости)(\s|$)/i;

function pickProductTargets(items, doc, limit, q){
  doc = doc || (typeof document !== "undefined" ? document : null);
  limit = limit || 2;
  var qt = queryTokens(q), qn = Object.keys(qt).length;
  var byHost = {}, hosts = [], seenUrl = {}, seenCard = {};
  (items || []).forEach(function(it, idx){
    var u = String((it && it.url) || "").split("#")[0];
    if (!u || !/^https?:/i.test(u)) return;
    var host = String(hostOf(u) || "").replace(/^www\./, "");
    if (!host) return;
    var title = String((it && it.title) || "");
    var low = title.toLowerCase();
    // одна страница товара — одна проверка: выдача повторяет одну и ту же
    // карточку по несколько раз (в логах Ozon одна встречалась трижды)
    if (seenUrl[u]) return;
    var cardKey = host + " " + low.replace(/[\s\u00a0]+/g, " ").trim();
    if (seenCard[cardKey]) return;
    // без единого слова запроса открывать нечего: чужой товар, статья или
    // служебная страница — цена там не про наш запрос. Слово должно
    // встретиться целиком, а не внутри другого («al» в «VitaMeal»)
    var hay = " " + (low + " " + String((it && it.snippet) || "").toLowerCase())
      .replace(/[^a-zа-яё0-9]+/gi, " ").replace(/\s+/g, " ").replace(/^ | $/g, "") + " ";
    var overlap = 0;
    if (qn) Object.keys(qt).forEach(function(w){ if (hay.indexOf(" " + w + " ") >= 0) overlap++; });
    if (qn && !overlap) return;
    if (NON_PRODUCT_RE.test(low)) return;
    var score = (it.price == null ? 3 : 0) + (MARKET_LINK_RE.test(host) ? 2 : 0) +
                (qn ? 2 * overlap / qn : 0) + (idx < 10 ? 1 : 0);
    seenUrl[u] = 1; seenCard[cardKey] = 1;
    if (!byHost[host]){ byHost[host] = []; hosts.push(host); }
    byHost[host].push({ url: u, title: title.slice(0, 200), score: score, idx: idx });
  });
  // раунд = место кандидата внутри своего магазина: 0 — лучший, 1 — следующий
  var all = [];
  hosts.forEach(function(h){
    byHost[h].sort(function(a, b){ return b.score - a.score || a.idx - b.idx; });
    byHost[h].forEach(function(t, i){ t.round = i; all.push(t); });
  });
  all.sort(function(a, b){ return a.round - b.round || b.score - a.score || a.idx - b.idx; });
  return all.slice(0, limit).map(function(t){ return { url: t.url, title: t.title }; });
}

// настоящий клик по ссылке выдачи: прокрутка к ссылке (как человек), клик
// без открытия новой вкладки (target временно _self), навигация в этой же
// вкладке. false — якоря на странице нет
function clickByRealUrl(url, doc){
  doc = doc || document;
  try {
    var anchors = doc.querySelectorAll("a[href]");
    for (var i = 0; i < anchors.length; i++){
      var a = anchors[i];
      if (String(anchorRealUrl(a)).split("#")[0] !== String(url).split("#")[0]) continue;
      try { a.scrollIntoView({ block: "center" }); } catch(e){}
      var was = a.getAttribute("target");
      a.setAttribute("target", "_self");   // открываем в этой же вкладке
      a.click();
      if (was != null) { if (was) a.setAttribute("target", was); else a.removeAttribute("target"); }
      return true;
    }
  } catch(e){}
  return false;
}
// цена из текста результата — логика 1:1 с core.js агрегатора (FS.priceFromText)
function priceFromText(title, snippet){
  var t = String(title || "") + " " + String(snippet || "");
  // число: «12 500», «1,499.00», «12990», «89,99» — но НЕ «24 12 500» из
  // «…A7L 24 12 500 ₽» (группы тысяч строго по 3 цифры после разделителя)
  var numRe = "\\d{1,3}(?:[\\s\\u00a0,]\\d{3})+(?:\\.\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?";
  var m, num, cur;
  if ((m = new RegExp("(от\\s+)?(" + numRe + ")\\s*(?:₽|руб\\.?|rub|р\\.)(?![\\wа-яё])", "i").exec(t))){
    num = m[2]; cur = "RUB";
  } else if ((m = new RegExp("(от\\s+)?([$€])\\s*(" + numRe + ")").exec(t))){
    num = m[3]; cur = m[2] === "$" ? "USD" : "EUR";
  } else if ((m = new RegExp("(от\\s+)?(" + numRe + ")\\s*([$€])").exec(t))){
    num = m[2]; cur = m[3] === "$" ? "USD" : "EUR";
  } else return null;
  // разделители: «1,499.00» → 1499.00, «89,99» → 89.99, «12.990» → 12990 — 1:1 с core.js
  num = num.replace(/[\s\u00a0]/g, "");
  var parts = /^(.+?)([.,])(\d{1,2})$/.exec(num);
  if (parts) num = parts[1].replace(/[.,]/g, "") + "." + parts[3];
  else num = num.replace(/[.,]/g, "");
  var v = parseFloat(num);
  return (isFinite(v) && v > 0) ? { price: v, currency: cur } : null;
}
// честное происхождение цены: market — парсер площадки, snippet — из выдачи (≈)
var MARKET_IDS = { ozon: 1, avito: 1, ali: 1, wb: 1, yamarket: 1, citilink: 1,
                   dns: 1, mvideo: 1, megamarket: 1, ebay: 1, amazon: 1 };
function priceOfItem(it, src){
  if (it.price != null && isFinite(it.price))
    return { price: it.price, currency: it.currency || (MARKET_IDS[src] ? "RUB" : null),
             via: it.priceVia || (MARKET_IDS[src] ? "market" : null) };
  var p = priceFromText(it.title, it.snippet);
  if (p) return { price: p.price, currency: p.currency, via: "snippet" };
  return { price: null, currency: null, via: null };
}
function buildPayload(c){
  var p = { fsBridge: 1, v: 2, src: c.src, q: c.q || "", ts: Date.now(),
            page: c.page || 1,
            host: (typeof location !== "undefined" ? location.host : ""),
            items: (c.items || []).slice(0, 40).map(function(it){
              var pv = priceOfItem(it, c.src);
              // img — картинка результата (иначе карточка — плейсхолдер);
              // available — признак наличия с витрины, если она его отдаёт (3.18)
              return { title: String(it.title || "").slice(0, 300),
                       url: String(it.url || ""), snippet: String(it.snippet || "").slice(0, 300),
                       price: pv.price, currency: pv.currency, priceVia: pv.via,
                       available: it.available === false ? false : true,
                       img: /^https?:\/\//i.test(String(it.img || "")) ? String(it.img).slice(0, 500) : "",
                       sourceType: MARKET_IDS[c.src] ? "market" : "serp" };
            }),
            ai: c.ai ? { src: c.src, text: String(c.ai.text || "").slice(0, 4000), guess: !!c.ai.guess } : null };
  if (c.suggest && (c.suggest.corrected || (c.suggest.related || []).length))
    p.suggest = { corrected: String(c.suggest.corrected || "").slice(0, 80),
                  related: (c.suggest.related || []).slice(0, 8) };
  if (!p.items.length) p.html = String(c.html || "").slice(0, 1500000);
  return p;
}

// ----------------------------------------------------------------------------
// «#» страницы-релея: данные выдачи едут в адресе, а адрес ограничен движком —
// Chromium довозит 2 097 152 символов, Firefox 1 048 576, длиннее навигация
// молча не доходит (измерено в обоих). Режем до RELAY_MAX_URL только html —
// страницу целиком, которую парсеры на месте не распознали; htmlCut = исходная
// длина, агрегатор предупреждает. Скрипт-мост и расширение площадки парсят на
// месте, html в их payload не бывает.
// → { hash: "#fsRelay=…[&fsh=1]", cut: сколько знаков html отрезано }
// ----------------------------------------------------------------------------
var RELAY_MAX_URL = 900000;
function b64url(s){
  return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function relayHash(payload, shuttle){
  var tail = shuttle ? "&fsh=1" : "";
  function enc(p){ return "#fsRelay=" + b64url(JSON.stringify(p)) + tail; }
  var html = (payload && typeof payload.html === "string") ? payload.html : null;
  var full = { keep: html ? html.length : 0, len: enc(payload).length };
  if (full.len <= RELAY_MAX_URL || !html) return { hash: enc(payload), cut: 0 };
  function withHtml(n){          // копия payload с html до n знаков
    var p = {};
    for (var k in payload) p[k] = payload[k];
    p.html = html.slice(0, n); p.htmlCut = html.length;
    return { keep: n, hash: enc(p), len: 0 };
  }
  // длина адреса линейна по длине html: от пропорциональной оценки — секущей
  // к цели (99,7 % лимита); best — лучший влезший вариант
  var goal = RELAY_MAX_URL * 0.997, best = null, pt;
  var keep = Math.floor(html.length * RELAY_MAX_URL / full.len);
  for (var i = 0; i < 8 && keep > 0 && keep < html.length; i++){
    pt = withHtml(keep); pt.len = pt.hash.length;
    if (pt.len <= RELAY_MAX_URL){ best = pt; if (pt.len >= goal) break; }
    keep = Math.floor(pt.keep + (goal - pt.len) * (pt.keep - full.keep) / (pt.len - full.len));
  }
  if (best) return { hash: best.hash, cut: html.length - best.keep };
  // не влезло и так (не бывает) — без html: адрес дойдёт, агрегатор скажет «не распознано»
  var bare = {};
  for (var j in payload) bare[j] = payload[j];
  delete bare.html; bare.htmlCut = html.length;
  return { hash: enc(bare), cut: html.length };
}
// фолбэк-копирование в буфер (когда navigator.clipboard недоступен)
function legacyCopy(text){
  var ta = document.createElement("textarea");
  ta.value = text;
  ta.style.cssText = "position:fixed;left:-9999px;top:0";
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand("copy"); } catch(e){}
  ta.remove();
}

// ----------------------------------------------------------------------------
// приём на стороне агрегатора: валидация payload'а (сам парсинг делает app.js)
// ----------------------------------------------------------------------------
function validatePayload(p){
  return !!(p && p.fsBridge === 1 && p.src && isKnownSrc(p.src) && (Array.isArray(p.items) || typeof p.html === "string"));
}
// src в payload — id источника: 7 поисковиков, маркетплейс или «shop» (магазин
// из реестра: площадку определяет поле host)
function isKnownSrc(src){
  return /^(google|yandex|bing|ddg|brave|mojeek|marginalia|ozon|avito|ali|wb|yamarket|citilink|dns|mvideo|megamarket|ebay|amazon|shop)$/.test(String(src));
}

var api = {
  decodeEntities: decodeEntities, stripTags: stripTags, eachAnchor: eachAnchor,
  attrGet: attrGet, b64ToUtf8: b64ToUtf8, decodeDdgHref: decodeDdgHref,
  hostOf: hostOf, unwrapYandex: unwrapYandex, decodeBingCk: decodeBingCk, unwrapGoogle: unwrapGoogle,
  parseGoogle: parseGoogle, parseYandex: parseYandex, parseBingHtml: parseBingHtml,
  parseDdg: parseDdg, parseGeneric: parseGeneric, parseBySrc: parseBySrc,
  parseShop: parseShop, mergeShopItems: mergeShopItems,
  extractAi: extractAi, aiFromHtmlRegex: aiFromHtmlRegex,
  detectSrcFromHost: detectSrcFromHost, detectQueryFromSearch: detectQueryFromSearch,
  detectPage: detectPage, extractSuggest: extractSuggest, pageDiag: pageDiag,
  detectSearchForm: detectSearchForm, urlKey: urlKey,
  collect: collect, buildPayload: buildPayload, legacyCopy: legacyCopy,
  priceFromText: priceFromText, priceOfItem: priceOfItem,
  productCollect: productCollect, anchorRealUrl: anchorRealUrl,
  pickProductTargets: pickProductTargets, clickByRealUrl: clickByRealUrl,
  domAnchors: domAnchors,
  validatePayload: validatePayload, b64url: b64url, relayHash: relayHash,
  RELAY_MAX_URL: RELAY_MAX_URL
};

if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.FSBridge = api;
})(typeof window !== "undefined" ? window : this);

/* ==== действие закладки ==== */
// Действие букмарклета: работает ПОСЛЕ inline bridge-lib.js (window.FSBridge готов).
// Клик на закладке «📨 в фильтр товаров» на странице выдачи:
//   1) парсим выдачу + ИИ-ответ прямо в контексте страницы (наши парсеры);
//   2) «вкладка-почтальон»: навигируем вкладку на сайт агрегатора с данными в
//      адресе (#fsRelay=…); страница-релей на нашем origin передаёт payload
//      агрегатору через BroadcastChannel. Дальше релей решает сам:
//      • обычное окно или вкладка — закрывается (или показывает «можно закрыть»);
//      • вкладка «Шаттла» — ведёт ту же вкладку к следующему источнику очереди
//        и после последнего закрывается.
//   Быстрый путь через window.opener не используется: во «Шаттле» вкладка обязана
//   дойти до релея, а сайт источника мог переписать адрес и потерять маркер —
//   релей узнаёт шаттл по копии очереди в хранилище вкладки, а не по адресу.
//   COOP (Google/Яндекс/Bing рвут opener) навигации и BroadcastChannel не мешает.
(function(){
  var FB = (typeof FSBridge !== "undefined") ? FSBridge : (window && window.FSBridge);
  if (!FB || typeof FB.collect !== "function"){ alert("мост не собрался — переустанови закладку"); return; }
  if (!FB.detectSrcFromHost(location.host)){
    alert("это не страница выдачи поисковика — открой Google / Яндекс / Bing / DDG / Brave с результатами поиска");
    return;
  }
  var c = FB.collect();
  if (!c.items.length && !c.ai){
    alert("выдача не распознана (вёрстка изменилась или это страница-заглушка) — в фильтр уйдёт вся страница целиком, он разберёт сам");
  }
  var payload = FB.buildPayload(c);

  // маркер «Шаттла» в адресе источника (ставит агрегатор, apps/web/shuttle.js)
  var shuttle = /[?&]fsh=1(?=&|#|$)/.test(location.search);

  // релей: вкладка возвращается на сайт с данными в адресе. Лимит адреса
  // движка — в bridge-lib (relayHash): не влезшая страница режется с пометкой htmlCut
  location.replace("https://judgedikirsanov-dotcom.github.io/you.market/" +
    FB.relayHash(payload, shuttle).hash);
})();
