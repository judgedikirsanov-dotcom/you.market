// ============================================================================
// registry.js — реестр магазинов (UMD: страница приложения и Node-помощник).
//
// Поисковики дают ссылки на карточки товаров, но не все магазины попадают в
// выдачу по каждому запросу. Реестр — список площадок, сетевых и интернет-
// магазинов, которые помощник обходит НАПРЯМУ, дополнительно к выдаче.
//
// Три источника записей:
//   1. встроенный список — маркетплейсы и федеральные сети с проверенными
//      адресами поиска (адрес строит core.js buildEngineUrl, у них есть id);
//   2. найденные при поиске — на странице товара помощник находит поисковую
//      форму магазина (bridge-lib detectSearchForm) и запоминает, как в этом
//      магазине ищут: магазин, у которого купили цену, попадает в реестр;
//   3. обновление при запуске помощника — по последней теме поисков
//      пользователя помощник спрашивает поисковики, какие магазины продают
//      рядом с ним (поисковик ранжирует по адресу сети), и вносит новых.
//
// Реестр живёт в папке данных помощника (registry.json) и приходит странице
// в /ping. Запись: { host, name, search, cats: [], kind, src, hits, seen }.
//   search — шаблон адреса поиска с «{q}» (текст подставляет страница);
//   cats   — категории планировщика, по которым магазин находили (пусто — все);
//   kind   — market (маркетплейс) | chain (сеть: офлайн- и интернет-магазины)
//            | online (интернет-магазин);
//   src    — builtin | startup | search.
// Никаких персональных данных в реестре нет: только адреса магазинов.
// ============================================================================
(function(root){
"use strict";

var VERSION = 1;
var REFRESH_DAYS = 7;        // как часто помощник обновляет реестр при запуске
var MAX_STORES = 300;

// адреса поиска площадок с id источника строит core.js; здесь — только ключ
// хоста, чтобы найденные записи не дублировали встроенные источники
var MARKET_HOSTS = {
  ozon: "ozon.ru", wb: "wildberries.ru", yamarket: "market.yandex.ru", citilink: "citilink.ru",
  dns: "dns-shop.ru", mvideo: "mvideo.ru", megamarket: "megamarket.ru", ali: "aliexpress.ru",
  avito: "avito.ru", ebay: "ebay.com", amazon: "amazon.com"
};
var MARKET_KIND = {
  ozon: "market", wb: "market", yamarket: "market", megamarket: "market", ali: "market",
  avito: "market", ebay: "market", amazon: "market",
  citilink: "chain", dns: "chain", mvideo: "chain"
};

// встроенный список: магазины вне списка источников core.js. Адреса поиска
// проверены запросом из песочницы 2026-12-04 (страница поиска отвечает,
// содержит текст запроса); адреса площадок с id проверены прогоном 3.11
var BUILTIN = [
  { host: "www.eldorado.ru", name: "Эльдорадо", search: "https://www.eldorado.ru/search/?q={q}",
    cats: [], kind: "chain", src: "builtin" },
  { host: "kaspi.kz", name: "Kaspi", search: "https://kaspi.kz/shop/search/?text={q}",
    cats: [], kind: "market", src: "builtin", region: "KZ" },
  { host: "www.regard.ru", name: "Regard", search: "https://www.regard.ru/catalog?search={q}",
    cats: [], kind: "online", src: "builtin" }
];

// поисковики, соцсети, энциклопедии и прочие не-магазины: в реестр не попадают
var NOT_SHOP_RE = /(^|\.)(google\.[a-z.]+|yandex\.[a-z.]+|ya\.ru|bing\.com|duckduckgo\.com|brave\.com|mojeek\.com|marginalia-search\.com|wikipedia\.org|youtube\.com|youtu\.be|vk\.com|vk\.ru|ok\.ru|telegram\.org|t\.me|dzen\.ru|rambler\.ru|mail\.ru|habr\.com|reddit\.com|pinterest\.[a-z.]+|instagram\.com|facebook\.com|x\.com|twitter\.com|tiktok\.com|github\.com|apple\.com|developer\.|docs\.|support\.|help\.|forum\.[a-z0-9.-]+|community\.|answers\.|quora\.com|stackexchange\.com|stackoverflow\.com|avito\.ru|aliexpress\.ru|ozon\.ru|wildberries\.ru|market\.yandex\.[a-z.]+|citilink\.ru|dns-shop\.ru|mvideo\.ru|megamarket\.ru|ebay\.[a-z.]+|amazon\.[a-z.]+|web\.archive\.org|archive\.org)$/i;

function normHost(h){
  return String(h || "").trim().toLowerCase()
    .replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^www\./, "");
}
function keyOf(store){ return normHost(store && store.host); }
function searchUrl(store, q){
  var t = String((store && store.search) || "");
  if (!t) return "";
  return t.replace("{q}", encodeURIComponent(String(q || "").trim()));
}
function valid(store){
  if (!store || !keyOf(store)) return false;
  var t = String(store.search || "");
  if (!/^https?:\/\/[^\s/]+\/[^\s]*\{q\}[^\s]*$/.test(t)) return false;
  if (NOT_SHOP_RE.test(keyOf(store))) return false;
  return true;
}
function isShopHost(host){
  var h = normHost(host);
  return !!h && !NOT_SHOP_RE.test(h) && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?|0\.0\.0\.0)$/.test(h) &&
         !/^(\d{1,3}\.){3}\d{1,3}$/.test(h) && !/\.(local|internal|localhost|lan|home|test|invalid|example)$/.test(h) &&
         /* имя магазина — с точкой и без IPv6: «router», [::ffff:7f00:1], 127.0.0.1.nip.io — не магазины */
         /\./.test(h) && !/^\[?[0-9a-f:]+\]?$/.test(h) && !/^\d+([.-]\d+){3}\./.test(h);
}

// пустой реестр: встроенные записи с адресами поиска + поля файла
function empty(){
  return { v: VERSION, updatedAt: 0, region: "", refreshedAt: 0, stores: BUILTIN.map(function(s){ return Object.assign({}, s); }) };
}
function load(text){
  var r = empty();
  if (!text) return r;
  var j = null;
  try { j = JSON.parse(text); } catch(e){ return r; }
  if (!j || typeof j !== "object" || !Array.isArray(j.stores)) return r;
  r.updatedAt = +j.updatedAt || 0;
  r.refreshedAt = +j.refreshedAt || 0;
  r.region = String(j.region || "").slice(0, 80);
  j.stores.forEach(function(s){
    if (r.stores.length >= MAX_STORES) return;
    if (valid(s)) r.stores.push(clean(s));
  });
  // встроенные записи — всегда в реестре (файл мог быть урезан)
  r.stores = merge(r.stores, BUILTIN);
  return r;
}
function clean(s){
  return { host: String(s.host || "").slice(0, 120), name: String(s.name || "").slice(0, 80),
           search: String(s.search || "").slice(0, 300), cats: (Array.isArray(s.cats) ? s.cats : []).slice(0, 12),
           kind: /^(market|chain|online)$/.test(s.kind) ? s.kind : "online", src: /^(builtin|startup|search)$/.test(s.src) ? s.src : "search",
           region: String(s.region || "").slice(0, 40), hits: Math.max(0, +s.hits || 0),
           seen: +s.seen || 0, foundWith: String(s.foundWith || "").slice(0, 80) };
}
// соединить два списка: общий ключ — хост без «www.»; hits складываются,
// cats объединяются, более свежая запись даёт имя и адрес поиска
function merge(list, found){
  var out = [], idx = {};
  (list || []).concat(found || []).forEach(function(s){
    if (!valid(s)) return;
    var c = clean(s), k = keyOf(c);
    if (!k) return;
    if (idx[k] === undefined){
      idx[k] = out.length;
      out.push(c);
      return;
    }
    var o = out[idx[k]];
    o.hits = Math.min(100000, (o.hits || 0) + (c.hits || 0));
    if (c.seen > (o.seen || 0)){ o.seen = c.seen; o.name = o.name || c.name; }
    if (c.src === "builtin"){ o.src = "builtin"; o.search = c.search; o.name = c.name; o.kind = c.kind; }
    else if (!o.search) o.search = c.search;
    c.cats.forEach(function(x){ if (o.cats.indexOf(x) < 0 && o.cats.length < 12) o.cats.push(x); });
    if (!o.region && c.region) o.region = c.region;
    if (!o.foundWith && c.foundWith) o.foundWith = c.foundWith;
  });
  return out.slice(0, MAX_STORES);
}
// новая находка со страницы товара: {host, name, search} → обновлённая запись
function learn(registry, found, now){
  if (!valid(found)) return null;
  var f = clean(Object.assign({ hits: 1, seen: now || Date.now(), src: found.src || "search" }, found));
  var k = keyOf(f), hit = null;
  (registry.stores || []).forEach(function(s){ if (keyOf(s) === k) hit = s; });
  if (hit){
    hit.hits = Math.min(100000, (hit.hits || 0) + 1);
    hit.seen = f.seen;
    if (hit.src !== "builtin" && f.search) hit.search = f.search;
    (f.cats || []).forEach(function(x){ if (hit.cats.indexOf(x) < 0 && hit.cats.length < 12) hit.cats.push(x); });
    if (!hit.name && f.name) hit.name = f.name;
  } else {
    registry.stores.push(f);
    if (registry.stores.length > MAX_STORES){
      // переполнение: уступают места давно не встречавшиеся не-встроенные записи
      var evict = registry.stores.filter(function(s){ return s.src !== "builtin"; })
        .sort(function(a, b){ return (a.seen || 0) - (b.seen || 0) || (a.hits || 0) - (b.hits || 0); })[0];
      if (evict) registry.stores.splice(registry.stores.indexOf(evict), 1);
    }
    hit = f;
  }
  registry.updatedAt = now || Date.now();
  return hit;
}
function saveText(registry){ return JSON.stringify(registry); }
function stale(registry, now){
  var t = registry && +registry.refreshedAt || 0;
  return !t || (now || Date.now()) - t > REFRESH_DAYS * 86400000;
}

// какие магазины обойти напрямую в этом поиске: сначала подходящие по
// категории, затем встроенные, затем по числу найденных цен. Площадки из
// plan.sources (у них адрес строит планировщик) не повторяются
function pick(registry, plan, budget){
  var out = [], used = {};
  (plan && plan.sources || []).forEach(function(id){ if (MARKET_HOSTS[id]) used[MARKET_HOSTS[id]] = 1; });
  var cat = plan && plan.entities ? plan.entities.category : null;
  var catRu = plan && plan.entities ? plan.entities.categoryRu : null;
  (registry && registry.stores || []).forEach(function(s){
    var k = keyOf(s);
    if (!valid(s) || used[k]) return;
    used[k] = 1;
    var match = cat && (s.cats.indexOf(cat) >= 0 || (catRu && s.cats.indexOf(catRu) >= 0)) ? 4 : 0;
    var known = s.src === "builtin" ? 3 : 0;
    var hits = Math.min(3, Math.floor(Math.log((s.hits || 0) + 1) / Math.LN2));
    out.push({ host: s.host, name: s.name || k, search: s.search, kind: s.kind, cats: s.cats.slice(),
               src: s.src, hits: s.hits || 0, _score: match + known + hits });
  });
  out.sort(function(a, b){ return b._score - a._score; });
  return out.slice(0, budget || 0).map(function(s){ delete s._score; return s; });
}
// сводка для страницы: сколько магазинов в реестре и сколько нашёл помощник
function summary(registry){
  var stores = (registry && registry.stores) || [];
  return { total: stores.length, builtin: stores.filter(function(s){ return s.src === "builtin"; }).length,
           discovered: stores.filter(function(s){ return s.src !== "builtin"; }).length,
           updatedAt: (registry && registry.updatedAt) || 0, refreshedAt: (registry && registry.refreshedAt) || 0 };
}

var Registry = {
  VERSION: VERSION, REFRESH_DAYS: REFRESH_DAYS, BUILTIN: BUILTIN, MARKET_HOSTS: MARKET_HOSTS, MARKET_KIND: MARKET_KIND,
  normHost: normHost, keyOf: keyOf, searchUrl: searchUrl, valid: valid, isShopHost: isShopHost,
  empty: empty, load: load, merge: merge, learn: learn, saveText: saveText, stale: stale, pick: pick, summary: summary
};

if (typeof module !== "undefined" && module.exports) module.exports = Registry;
else root.FSRegistry = Registry;
})(typeof window !== "undefined" ? window : globalThis);
