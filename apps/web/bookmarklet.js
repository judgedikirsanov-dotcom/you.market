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
    .replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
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
function parseGoogle(html, doc){
  var out = [], seen = {};
  var skip = /(^|\.)(google\.[a-z.]+|gstatic\.com|youtube\.com|blogger\.com|googleads|consent\.google|accounts\.google|support\.google|policies\.google)$/i;
  function unwrapGoogle(u){
    var m = /^https?:\/\/(www\.)?google\.[a-z.]+\/url\?[^\s"']*[?&]q=(https?[^&"']+)/i.exec(String(u));
    if (!m) return u;
    try { return decodeURIComponent(m[2]); } catch(e){ return m[2]; }
  }
  function push(url, title, snippet){
    var u = unwrapGoogle(decodeEntities(String(url || "")));
    var t = decodeEntities(stripTags(String(title || ""))).replace(/[\s\u00a0\u202f]+/g, " ").trim();
    if (!u || !t || seen[u]) return;
    if (skip.test(hostOf(u))) return;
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
  // описание и цена живут ВНУТРЬ якоря-блока и после него
  re = /<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  while ((m = re.exec(html))){
    var t = headingIn(m[2]) || firstMeaning(m[2]);
    if (t) push(m[1], t, stripTags(m[2]) + " " + snippetAfter(html, m.index + m[0].length));
  }
  if (out.length || !doc) return out;
  Array.prototype.forEach.call(doc.querySelectorAll('a[href^="/url?q="], a[href^="http"]'), function(a){
    var h = a.querySelector("h3, h4, [role='heading']");
    var title = h ? h.textContent.trim() : (a.textContent || "").trim().slice(0, 140);
    if (!title) return;
    var snippet = "";
    try {
      var block = a.closest("[data-hveid]") || a.parentElement;
      snippet = ((block ? block.textContent : a.textContent) || "").replace(/[\s\u00a0\u202f]+/g, " ").trim().slice(0, 220);
    } catch(e){}
    push(a.href, title, snippet);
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
function parseGeneric(html, selfHost){
  var out = [], seen = {};
  eachAnchor(html, function(attrs, text){
    if (out.length >= 25) return;
    var href = attrGet(attrs, "href");
    if (!/^https?:\/\//i.test(href)){
      if (href.indexOf("//") === 0) href = "https:" + href; else return;
    }
    var title = stripTags(text);
    if (title.length < 25 || JUNK_TEXT.test(title)) return;
    var host = hostOf(href).replace(/^www\./, "");
    if (!host || JUNK_HOST.test(host)) return;
    if (selfHost && host === selfHost) return;
    if (seen[href]) return;
    seen[href] = 1;
    out.push({ title: title, url: href, snippet: "" });
  });
  return out;
}

function parseBySrc(src, html, doc){
  if (src === "google") return parseGoogle(html, doc);
  if (src === "yandex") return parseYandex(html, doc);
  if (src === "bing") return parseBingHtml(html, doc);
  if (src === "ddg") return parseDdg(html, doc);
  if (src === "brave") return parseGeneric(html, "search.brave.com");
  if (src === "mojeek") return parseGeneric(html, "www.mojeek.com");
  if (src === "marginalia") return parseGeneric(html, "marginalia-search.com");
  // маркетплейсы: парсеры (JSON-LD Ozon, JSON-блоб Ali, data-marker Avito)
  // живут в core.js — юзерскрипт подключает его рядом через @require
  if (src === "ozon" || src === "avito" || src === "ali"){
    var FS = (typeof root !== "undefined" && root.FSCore) ||
             (typeof window !== "undefined" && window.FSCore) || null;
    if (FS && typeof FS.parseBySource === "function") return FS.parseBySource(src, html);
    return [];
  }
  // новые площадки (3.11): парсера вёрстки НЕТ намеренно — вёрстка меняется;
  // страница поиска отдаёт ссылки generic-парсером, а цену с карточки товара
  // берёт кликовый проход помощника (JSON-LD/OG — стандарты, не классы CSS)
  var GENERIC_HOST = {
    wb: "wildberries.ru", yamarket: "market.yandex.ru", citilink: "citilink.ru",
    dns: "dns-shop.ru", mvideo: "mvideo.ru", megamarket: "megamarket.ru",
    ebay: "ebay.com", amazon: "amazon.com"
  };
  if (GENERIC_HOST[src]) return parseGeneric(html, GENERIC_HOST[src]);
  return [];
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
  var KEYS = ["q", "text", "query", "searchtext", "k"];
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
  return { src: src, q: q, items: items, ai: ai, html: html };
}

// ----------------------------------------------------------------------------
// кликовый проход (3.11) — «как человек»: нашли в выдаче ссылки на карточки
// товаров, КЛИКНУЛИ по ним, на странице товара взяли цену. Работаем только со
// стандартами (JSON-LD schema.org, микро-разметка itemprop, OpenGraph) и
// текстом — вёрстку площадок не разбираем и её смены не боимся.
// ----------------------------------------------------------------------------

// цена/название/картинка со страницы товара: doc передаётся для тестов,
// по умолчанию — живой документ. via: jsonld | micro | og | text
function productCollect(doc){
  doc = doc || document;
  var out = { url: (doc.location ? doc.location.href : ""), title: "", price: null,
              currency: null, img: null, via: "" };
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
          }
        }
        if (n.name) out.title = String(n.name).replace(/\s+/g, " ").trim().slice(0, 300);
        var im = imgOf(n.image);
        if (im && /^https?:/i.test(im)) out.img = im;
        if (out.price != null) out.via = "jsonld";
      }
    }
  } catch(e){}
  // 2) микро-разметка itemprop="price" (стандарт schema.org, не классы CSS)
  if (out.price == null){
    try {
      var pe = doc.querySelector('[itemprop="price"]'),
          ce = doc.querySelector('[itemprop="priceCurrency"]'),
          ne = doc.querySelector('[itemprop="name"]');
      if (pe){
        var mp = parseFloat(String(pe.getAttribute("content") || pe.textContent || "")
                            .replace(/[\s\u00a0\u202f]/g, "").replace(",", "."));
        if (isFinite(mp) && mp > 0){
          out.price = mp;
          out.currency = ce ? String(ce.getAttribute("content") || ce.textContent || "").trim().toUpperCase() : null;
          if (ne && !out.title) out.title = String(ne.textContent || "").trim().slice(0, 300);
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
  // 4) текст страницы — последнее средство: заголовок + h1 + описание
  if (out.price == null){
    var h1 = "";
    try { h1 = doc.querySelector("h1") ? (doc.querySelector("h1").textContent || "") : ""; } catch(e){}
    var txt = (doc.title || "") + " " + h1 + " " + metaVal('meta[name="description"]');
    var pv = priceFromText(txt, "");
    if (pv){ out.price = pv.price; out.currency = pv.currency; out.via = "text"; }
  }
  // название и картинка — из og, если JSON-LD не дал
  if (!out.title) out.title = (metaVal('meta[property="og:title"]') || doc.title || "").trim().slice(0, 300);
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
  if ((m = /[?&]uddg=([^&"']+)/i.exec(h))){ try { return decodeURIComponent(m[1]); } catch(e){ return m[1]; } }
  if (/duckduckgo\.com\/l\//i.test(h)) { var d = decodeDdgHref(h); if (d) return d; }
  if (/bing\.com\/(ck|aclick)/i.test(h)) return decodeBingCk(h) || h;
  var uy = unwrapYandex(h);
  return uy || h;
}

// какие ссылки выдачи КЛИКНУТЬ за ценами: карточки товаров (без цены в самой
// выдаче), маркетплейсы в приоритете, разные магазины — чтобы карточка в итоге
// получила цены нескольких площадок. limit — сколько кликов максимум
var MARKET_LINK_RE = /(^|\.)(ozon\.ru|wildberries\.ru|market\.yandex\.[a-z.]+|aliexpress\.[a-z.]+|citilink\.ru|dns-shop\.ru|mvideo\.ru|megamarket\.ru|avito\.ru|amazon\.[a-z.]+|ebay\.[a-z.]+|sbermegamarket\.ru)$/i;
function pickProductTargets(items, doc, limit){
  doc = doc || document;
  limit = limit || 2;
  var out = [];
  try {
    var anchors = doc.querySelectorAll("a[href]");
    // индекс: адрес → якорь (первый в документе = выше в выдаче)
    var byUrl = {};
    for (var i = 0; i < anchors.length; i++){
      var a = anchors[i];
      var real = String(anchorRealUrl(a)).split("#")[0];
      if (real && !byUrl[real]) byUrl[real] = a;
    }
    // лучший кандидат КАЖДОГО магазина (один клик — один магазин): без цены в
    // выдаче (её и идём узнавать) — приоритет, маркетплейс — выше, позиция — выше
    var byHost = {};
    (items || []).forEach(function(it, idx){
      var u = String((it && it.url) || "").split("#")[0];
      if (!u || !byUrl[u]) return;
      var host = String((byUrl[u].hostname || hostOf(u) || "")).replace(/^www\./, "");
      if (!host) return;
      var score = (it.price == null ? 3 : 0) + (MARKET_LINK_RE.test(host) ? 2 : 0) + (idx < 5 ? 1 : 0);
      if (!byHost[host] || score > byHost[host].score)
        byHost[host] = { url: u, title: String((it && it.title) || "").slice(0, 200), score: score };
    });
    out = Object.keys(byHost).map(function(k){ return byHost[k]; })
      .sort(function(x, y){ return y.score - x.score; });
  } catch(e){}
  return out.slice(0, limit);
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
             via: MARKET_IDS[src] ? "market" : null };
  var p = priceFromText(it.title, it.snippet);
  if (p) return { price: p.price, currency: p.currency, via: "snippet" };
  return { price: null, currency: null, via: null };
}
function buildPayload(c){
  var p = { fsBridge: 1, v: 2, src: c.src, q: c.q || "", ts: Date.now(),
            host: (typeof location !== "undefined" ? location.host : ""),
            items: (c.items || []).slice(0, 40).map(function(it){
              var pv = priceOfItem(it, c.src);
              // img — картинка результата (иначе карточка — плейсхолдер)
              return { title: String(it.title || "").slice(0, 300),
                       url: String(it.url || ""), snippet: String(it.snippet || "").slice(0, 300),
                       price: pv.price, currency: pv.currency, priceVia: pv.via,
                       img: /^https?:\/\//i.test(String(it.img || "")) ? String(it.img).slice(0, 500) : "",
                       sourceType: MARKET_IDS[c.src] ? "market" : "serp" };
            }),
            ai: c.ai ? { src: c.src, text: String(c.ai.text || "").slice(0, 4000), guess: !!c.ai.guess } : null };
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
// src в payload — id источника: 7 поисковиков или маркетплейс с ценами
function isKnownSrc(src){
  return /^(google|yandex|bing|ddg|brave|mojeek|marginalia|ozon|avito|ali|wb|yamarket|citilink|dns|mvideo|megamarket|ebay|amazon)$/.test(String(src));
}

var api = {
  decodeEntities: decodeEntities, stripTags: stripTags, eachAnchor: eachAnchor,
  attrGet: attrGet, b64ToUtf8: b64ToUtf8, decodeDdgHref: decodeDdgHref,
  hostOf: hostOf, unwrapYandex: unwrapYandex, decodeBingCk: decodeBingCk,
  parseGoogle: parseGoogle, parseYandex: parseYandex, parseBingHtml: parseBingHtml,
  parseDdg: parseDdg, parseGeneric: parseGeneric, parseBySrc: parseBySrc,
  extractAi: extractAi, aiFromHtmlRegex: aiFromHtmlRegex,
  detectSrcFromHost: detectSrcFromHost, detectQueryFromSearch: detectQueryFromSearch,
  collect: collect, buildPayload: buildPayload, legacyCopy: legacyCopy,
  priceFromText: priceFromText, priceOfItem: priceOfItem,
  productCollect: productCollect, anchorRealUrl: anchorRealUrl,
  pickProductTargets: pickProductTargets, clickByRealUrl: clickByRealUrl,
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
