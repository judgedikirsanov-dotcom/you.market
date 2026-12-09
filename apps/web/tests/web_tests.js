// ============================================================================
// web_tests.js — офлайн-тесты клиентской версии (filter-search-web).
// Прогоняют core.js в Node на тех же фикстурах, что и серверная v4:
// парсеры выдач/маркетплейсов/товарных страниц, определение источника,
// сравнение выдач, фильтр, перевод запроса. Сеть не нужна.
//   node tests/web_tests.js   → «ВСЕ КЛИЕНТСКИЕ ТЕСТЫ ЗЕЛЁНЫЕ»
// ============================================================================
"use strict";
var path = require("path");
var fs = require("fs");
var FC = require("../filter-core.js");
var FS = require("../core.js");

var FIX = path.join(__dirname, "fixtures");
function fixture(name){ return fs.readFileSync(path.join(FIX, name), "utf8"); }

var passed = 0, failed = 0;
function ok(cond, name, extra){
  if (cond){ passed++; console.log("  ✓ " + name); }
  else { failed++; console.log("  ✗ " + name + (extra ? " — " + extra : "")); }
}

console.log("== парсеры выдач поисковых систем ==");
(function(){
  var r = FS.parseGoogle(fixture("google_serp.html"));
  ok(r.length === 2, "Google classic /url?q=: " + r.length + " ссылок (как в v4)");
  var rr = FS.parseGoogle(fixture("google_serp_rendered.html"));
  ok(rr.length === 2, "Google отрендеренный (h3): " + rr.length + " ссылок (как в v4)");
  ok(rr.every(function(x){ return /savadeck-bike\.com/.test(x.url) || !/google\.com/.test(x.url); }),
     "Google: служебные ссылки отфильтрованы");

  var y = FS.parseYandex(fixture("yandex_serp.html"));
  ok(y.length === 2, "Яндекс organic: " + y.length + " ссылок (как в v4)");
  ok(y.every(function(x){ return /^https?:\/\//.test(x.url); }), "Яндекс: все ссылки абсолютные");

  var b = FS.parseBingRss(fixture("bing_rss.xml"));
  ok(b.length === 4, "Bing RSS: " + b.length + " ссылок");

  var d = FS.parseDdgHtml(fixture("ddg_html.html"));
  ok(d.length === 4, "DDG html: " + d.length + " ссылок");
  ok(d.some(function(x){ return x.url === "https://savadeck-bike.com/products/sava-a7l-pro-105-r7120"; }),
     "DDG: uddg-редирект развёрнут в настоящий адрес");
  var dl = FS.parseDdgLite(fixture("ddg_lite.html"));
  ok(dl.length === 2, "DDG lite: " + dl.length + " ссылок (как в v4)");
})();

console.log("== парсеры маркетплейсов ==");
(function(){
  // Ozon: JSON-LD из выдачи (фикстуры ozon_search.html в v4 нет — генерируем страницу)
  var ozonHtml = "<html><head><title>sava a7l — Ozon</title></head><body>" +
    '<script type="application/ld+json">{"@type":"Product","name":"SAVA A7L Carbon","url":"https://www.ozon.ru/product/1/","offers":{"price":129000,"priceCurrency":"RUB"}}<\/script>' +
    '<script type="application/ld+json">{"@type":"Product","name":"SAVA A7L 105","url":"https://www.ozon.ru/product/2/","offers":{"price":145000,"priceCurrency":"RUB"}}<\/script>' +
    "</body></html>";
  var oz = FS.parseOzonSearch(ozonHtml);
  ok(oz.length === 2, "Ozon JSON-LD: " + oz.length + " карточек");
  ok(oz.every(function(x){ return x.price > 0; }), "Ozon: у всех карточек цена");

  var al = FS.parseAliRuSearch(fixture("ali_search.html"));
  ok(al.length >= 2, "AliExpress RU: " + al.length + " карточек");
  ok(al.every(function(x){ return x.price > 0; }), "AliExpress: у всех цена");

  var av = FS.parseAvitoSearch(fixture("avito_search.html"));
  ok(av.length >= 2, "Avito: " + av.length + " карточек");
  ok(av.every(function(x){ return x.price > 0; }), "Avito: у всех цена");
})();

console.log("== определение источника вставки ==");
(function(){
  var g = FS.detectSource(fixture("google_serp_rendered.html"));
  ok(g.id === "google", "Google распознан (запрос: " + (g.query || "—") + ")");
  var g2 = FS.detectSource(fixture("google_serp_v2.html"));
  ok(g2.id === "google" && /iphone/i.test(g2.query || ""), "Google v2 (блоки-якоря) распознан, запрос: " + (g2.query || "—"));
  var y = FS.detectSource(fixture("yandex_serp.html"));
  ok(y.id === "yandex", "Яндекс распознан");
  var av = FS.detectSource(fixture("avito_search.html"));
  ok(av.id === "avito", "Avito распознан (синтетика без <title> — запроса нет, это норма)");
  var al = FS.detectSource(fixture("ali_search.html"));
  ok(al.id === "ali", "AliExpress распознан (синтетика без <title> — запроса нет, это норма)");
  var pp = FS.detectSource(fixture("product_page.html"));
  ok(pp.id === "unknown", "страница товара не спутана с выдачей");
})();

console.log("== Google: все виды вёрстки и цены из сниппетов ==");
(function(){
  // v2: смесь видов — блоки-якоря с [role="heading"], /url?q= с &amp;
  var v2 = FS.parseGoogle(fixture("google_serp_v2.html"));
  ok(v2.length === 3, "Google v2: " + v2.length + " результата (блоки-якоря + /url?q= вместе)");
  ok(v2.every(function(x){ return /^https:\/\/shop-\d/.test(x.url); }), "Google v2: адреса внешние, /url?q= развёрнут");
  var byPrice = {};
  v2.forEach(function(x){ var p = FS.priceFromText(x.title, x.snippet); if (p) byPrice[p.price] = x; });
  ok(!!byPrice[71999], "цена 71 999 ₽ из сниппета (символ ₽ ПЕРЕД числом, узкий пробел U+202F)");
  ok(!!byPrice[89990], "цена 89 990 из сниппета («89 990 Р» без точки)");
  ok(!!byPrice[122990], "цена 122 990 руб. из сниппета после /url?q=-результата");
  // классика и старый рендер не сломались
  ok(FS.parseGoogle(fixture("google_serp.html")).length === 2, "Google классика /url?q=: 2 результата");
  ok(FS.parseGoogle(fixture("google_serp_rendered.html")).length === 2, "Google рендеренный <h3>: 2 результата");
})();

console.log("== чистота текста карточек: обрывки разметки и сущности ==");
(function(){
  // живой тест 3.15: в текстах карточек встречались обрывки тегов — вырезка
  // сниппета попадала внутрь тега, а «>» в значении атрибута рвал вырезку
  var dirty = '<div><h3>Кофемашина <b>Delonghi</b></h3></div>' +
    '<span class="a">Описание со скидкой > 30%</span>' +
    '<span cla';
  var clean = FS.stripTags(dirty);
  ok(clean.indexOf("<") < 0 && clean.indexOf("<span") < 0 && clean.indexOf("cla") !== clean.length - 3,
     "stripTags: обрывок тега на границе вырезки убран", JSON.stringify(clean));
  ok(FS.cleanText('дёшево">Кофемашина Dolce') === "Кофемашина Dolce",
     "cleanText: хвост разрезанного атрибута убран", JSON.stringify(FS.cleanText('дёшево">Кофемашина Dolce')));
  ok(FS.cleanText("Кофемашина &amp; капсулы") === "Кофемашина & капсулы",
     "cleanText: сущности разобраны", JSON.stringify(FS.cleanText("Кофемашина &amp; капсулы")));
  ok(FS.snippetAfter('<div class="x"><span cla', 0).indexOf("<") < 0,
     "snippetAfter: сегмент, начатый внутри тега, без обрывка", JSON.stringify(FS.snippetAfter('<div class="x"><span cla', 0)));
})();

console.log("== цена из текста: форматы ==");
(function(){
  var cases = [
    ["телефон", "₽\u202f71\u202f999 в наличии", 71999, "RUB"],       // символ до числа, узкие пробелы
    ["iPhone 15", "от 89 990 Р", 89990, "RUB"],                     // «Р» без точки
    ["рама", "12 990 руб. со скидкой", 12990, "RUB"],
    ["kit", "price $1,499.00 today", 1499, "USD"],
    ["рама", "€89,99 netto", 89.99, "EUR"],
    ["gіт", "1 299 грн лише", 1299, "UAH"],
    ["рама", "89 990 ₸ бағасы", 89990, "KZT"],
    ["A7L 24", "12 500 ₽", 12500, "RUB"]                            // «24» не съедает тысячи
  ];
  cases.forEach(function(c){
    var p = FS.priceFromText(c[0], c[1]);
    ok(!!p && p.price === c[2] && p.currency === c[3],
       "«" + c[1] + "» → " + (p ? p.price + " " + p.currency : "нет"));
  });
  ok(!FS.priceFromText("велосипед горный 27,5"), "без цены — null");
})();

console.log("== картинки товаров из маркетплейсов ==");
(function(){
  var av = FS.parseAvitoSearch(fixture("avito_search.html"));
  ok(av.length === 3, "Avito: " + av.length + " карточек");
  ok(!!av[0].img && /2869000000/.test(av[0].img), "Avito: фото объявления из <img src>");
  ok(!!av[1].img && /2869000001/.test(av[1].img), "Avito: ленивое фото из data-src");
  ok(!av[2].img, "Avito: без фото — null (не undefined)");
  var al = FS.parseAliRuSearch(fixture("ali_search.html"));
  ok(al.length === 2, "AliExpress: " + al.length + " карточек");
  ok(!!al[0].img && /\/1\.jpg$/.test(al[0].img), "AliExpress: picUrl привязан к первому товару");
  ok(!!al[1].img && /\/2\.jpg$/.test(al[1].img), "AliExpress: image (с \\/) развёрнут и привязан ко второму");
  // Ozon: JSON-LD с "image"
  var oz = FS.parseOzonSearch("<html><head><script type=\"application/ld+json\">" +
    "{\"@type\":\"Product\",\"name\":\"SAVA A7L Carbon\",\"url\":\"https://www.ozon.ru/product/1/\"," +
    "\"image\":\"https://cdn.ozon.example/m/1.jpg\"," +
    "\"offers\":{\"price\":129000,\"priceCurrency\":\"RUB\"}}" +
    "<\/script></head><body></body></html>");
  ok(oz.length === 1 && oz[0].price === 129000, "Ozon: карточка с ценой из JSON-LD");
  ok(!!oz[0].img && /1\.jpg$/.test(oz[0].img), "Ozon: картинка из JSON-LD image");
})();

console.log("== сниппеты выдач: цены доходят до предложений ==");
(function(){
  // сниппет — текст после якоря результата: parseBySource помечает цену «snippet»
  var ya = FS.parseBySource("yandex", fixture("yandex_serp.html"));
  ok(ya.length === 2, "Яндекс: " + ya.length + " ссылки");
  ok(ya.every(function(x){ return typeof x.snippet === "string"; }), "Яндекс: сниппет есть у всех");
  var withPrice = ya.filter(function(x){ return x.price != null; });
  ok(withPrice.length >= 1, "Яндекс: цена из сниппета вынута хотя бы у одной (" + withPrice.length + ")");
  ok(ya.every(function(x){ return x.price != null ? x.priceVia === "snippet" : true; }), "Яндекс: происхождение цены — snippet");
})();

console.log("== Яндекс Маркет: карточки выдачи относительными ссылками ==");
(function(){
  // выдача площадки ссылается на свои карточки путями без домена
  // (/product--…): без разрешения против адреса выдачи разбиралось в ноль
  var ym = FS.parseBySource("yamarket", fixture("yamarket_search.html"));
  var cards = ym.filter(function(x){ return /^https:\/\/market\.yandex\.ru\/product--/.test(x.url); });
  ok(cards.length === 3, "ЯМ: три карточки площадки увидены (" + ym.length + " ссылок всего)");
  ok(ym.every(function(x){ return /^https:\/\//.test(x.url); }), "ЯМ: относительные ссылки разрешены против адреса выдачи");
  ok(cards.every(function(x){ return x.title.length >= 12 && /SAVA|Велосипед/.test(x.title); }), "ЯМ: названия карточек на месте");
  var nav = ym.filter(function(x){ return /\/(help|legal|my)\//.test(x.url); });
  ok(nav.length <= 1, "ЯМ: служебные ссылки не выглядят карточками (" + nav.length + ")");
})();

console.log("== JSON-LD / OpenGraph ==");
(function(){
  var ld = FS.extractJsonLd(fixture("product_page.html"));
  ok(ld.length >= 1, "JSON-LD Product найден");
  var p = ld.length ? FS.priceFromLd(ld[0]) : null;
  ok(!!p && p.price > 0, "цена из JSON-LD: " + (p ? p.price + " " + p.currency : "нет"));
  var og = FS.extractOg(fixture("product_page.html"));
  ok(!!og.title, "OG title: " + (og.title || "").slice(0, 40));
})();

console.log("== сравнение выдач и подтверждения ==");
(function(){
  var g = FS.parseGoogle(fixture("google_serp_rendered.html")).map(function(r){
    return { engine: "google", title: r.title, url: r.url, snippet: r.snippet };
  });
  var d = FS.parseDdgHtml(fixture("ddg_html.html")).map(function(r){
    return { engine: "ddg", title: r.title, url: r.url, snippet: r.snippet };
  });
  // имитируем пересечение: DDG-хит с тем же title/url, что у Google
  if (g[0] && d[0]){
    d[0].url = g[0].url;
    d[0].title = g[0].title;
  }
  var cmp = FS.compareHits(g.concat(d), "sava a7l carbon road bike");
  ok(cmp.candidates.length >= 2, "кандидатов: " + cmp.candidates.length);
  var conf = cmp.candidates.filter(function(c){ return c.confirmedBy > 1; });
  ok(conf.length >= 1, "пересечение подтверждено двумя источниками: " + conf.length);
  ok(cmp.candidates[0].confirmedBy >= cmp.candidates[cmp.candidates.length - 1].confirmedBy,
     "сортировка: подтверждённые сверху");
  // ключ совпадения — адрес, а не «домен + два слова»: разные товары одного
  // магазина не склеиваются (иначе чужая модель исчезала до оценки)
  var same = FS.compareHits([
    { engine: "ozon", title: "Велосипед SAVA A7L Carbon Road Bike 27.5", url: "https://www.ozon.ru/product/1/" },
    { engine: "ozon", title: "Велосипед SAVA DECK 300", url: "https://www.ozon.ru/product/4" },
    { engine: "yandex", title: "Велосипед SAVA A7L Carbon Road Bike 27.5", url: "HTTP://WWW.OZON.ru/product/1#top" }
  ], "sava a7l carbon");
  ok(same.candidates.length === 2, "разные адреса одного магазина — разные кандидаты: " + same.candidates.length);
  ok(same.candidates.some(function(c){ return c.confirmedBy === 2 && c.engines.indexOf("yandex") >= 0; }),
     "тот же адрес из двух источников — подтверждён");
})();

console.log("== фильтр и медиана (ядро v4 без изменений) ==");
(function(){
  var offers = [
    { title: "SAVA A7L Carbon Road Bike 105", price: 1299, currency: "USD", url: "https://a.com/1", available: true },
    { title: "SAVA A7L Carbon Road Bike 105", price: 1249, currency: "USD", url: "https://b.com/2", available: true },
    { title: "SAVA A5L Carbon Road Bike", price: 899, currency: "USD", url: "https://c.com/3", available: true },   // другая модель (a5l нет в запросе)
    { title: "SAVA A7L Replica 1:1 quality", price: 300, currency: "USD", url: "https://d.com/4", available: true }, // подделка
    { title: "Case Cover for SAVA A7L", price: 15, currency: "USD", url: "https://e.com/5", available: true },       // аксессуар
    { title: "SAVA A7L Carbon Road Bike", price: 100, currency: "USD", url: "https://f.com/6", available: true }     // вдвое ниже рынка
  ];
  var f = FC.filterOffers(offers, "sava a7l carbon road bike");
  ok(f.kept.length === 2, "прошли 2 честные карточки (получено " + f.kept.length + ")");
  ok(f.hidden.length === 4, "скрыто 4 с причинами (получено " + f.hidden.length + ")");
  ok(f.medians.USD > 1000, "медиана USD ≈ 1274 (получено " + f.medians.USD + ")");
  var reasons = f.hidden.map(function(h){ return h.reason; }).join(" | ");
  ok(/подделк/.test(reasons), "подделка скрыта с причиной");
  // 1:1 со сценарием v4-теста (filter_tests.js): запрос «sava al pro» — термы
  // в «Case Cover for SAVA A7L Pro» совпадают, доходит до правила аксессуара
  var accV = FC.checkOffer({ title: "Case Cover for SAVA A7L Pro", price: 15, url: "https://x/1", available: true },
                           FC.significantTerms("sava al pro"));
  ok(!accV.keep && /аксессуар/.test(accV.reason), "аксессуар скрывается правилом (как в v4)");
  ok(/ниже рынка/.test(reasons), "подозрительная цена скрыта с причиной");
})();

console.log("== перевод запроса (словарь v4) ==");
(function(){
  var tr = FC.translateQuery("детский велосипед sava");
  ok(/kids bike/.test(tr.query) && /sava/.test(tr.query), "перевод: «" + tr.query + "»");
  ok(tr.translated, "флаг перевода выставлен");
  var tr2 = FC.translateQuery("карбоновый шоссейный велосипед");
  ok(/carbon/.test(tr2.query) && /road bike/.test(tr2.query), "словарные основы: «" + tr2.query + "»");
})();

console.log("== unwrapYandex без Buffer (браузерный путь) ==");
(function(){
  // u= с процент-энкодом
  var a = FS.unwrapYandex("https://yandex.ru/clck/redir/AiuY0DBWFJ4e?u=https%3A%2F%2Fwww.savadeck-bike.com%2Fa7l");
  ok(/savadeck-bike\.com/.test(a), "энкод разворачивается: " + a.slice(0, 50));  // u= с base64url
  var b64 = "aHR0cHM6Ly9zYXZhZGVjay1iaWtlLmNvbS9hN2w=";
  var b = FS.unwrapYandex("https://yandex.ru/clck/redir?u=" + b64);
  ok(/savadeck-bike\.com/.test(b), "base64url разворачивается (через TextDecoder): " + b.slice(0, 50));
})();

console.log("== Shopify-канал: нормализация (без сети) ==");
(function(){
  var shop = FS.SHOPS[0];
  var it = { title: "SAVA A7L Carbon", price: "12.99", handle: "a7l", available: true, vendor: "SAVA" };
  var o = null;
  // shopifyNormalize не экспортирован — проверяем через открытый формат suggest
  ok(shop && shop.domain === "savadeck-bike.com", "реестр магазинов на месте: " + FS.SHOPS.length + " магазинов");
  ok(typeof FS.shopifyChannel === "function", "канал магазина доступен");
})();

console.log("== карточка товара из вставленного HTML ==");
(function(){
  var card = FS.productHtmlToOffer("https://shop.example/product", fixture("product_page.html"), []);
  ok(card.price > 0, "карточка: цена " + card.price + " " + card.currency);
  ok(card.verified === true, "карточка помечена проверенной");
  ok(!!card.title, "название: " + (card.title || "").slice(0, 40));
})();

console.log("== маскированный поток: конструкторы URL поисковиков ==");
(function(){
  var g = FS.buildEngineUrl("google", "sava a7l carbon");
  ok(g === "https://www.google.com/search?q=sava%20a7l%20carbon&udm=14&hl=ru&num=20", "Google URL (вкладка «Сайты», udm=14): " + g);
  var y = FS.buildEngineUrl("yandex", "sava a7l");
  ok(y === "https://yandex.ru/search/?text=sava%20a7l", "Яндекс URL: " + y);
  var o = FS.buildEngineUrl("ozon", "велосипед");
  ok(o === "https://www.ozon.ru/search/?text=" + encodeURIComponent("велосипед"), "Ozon URL: " + o);
  var a = FS.buildEngineUrl("avito", "sava");
  ok(a === "https://www.avito.ru/all?q=sava", "Avito URL: " + a);
  var al = FS.buildEngineUrl("ali", "sava");
  ok(al === "https://aliexpress.ru/wholesale?SearchText=sava", "AliExpress URL: " + al);
  ok(FS.buildEngineUrl("нет-такого", "q") === null, "неизвестный движок → null");
})();

console.log("== маскированный поток: очередь движков ==");
(function(){
  ok(FS.nextEngine([], null) === "google", "первый в очереди — Google");
  ok(FS.nextEngine(["google"], null) === "yandex", "после Google — Яндекс");
  ok(FS.nextEngine(["google", "yandex"], null) === "ozon", "после Яндекса — Ozon (для цен)");
  ok(FS.nextEngine(["google", "yandex", "ozon"], null) === null, "очередь исчерпана → null");
  ok(FS.nextEngine(["google"], ["google"]) === null, "кастомная очередь уважается");
  // вставка Ozon минуя очередь не должна ломать порядок SERP
  ok(FS.nextEngine(["ozon"], null) === "google", "Ozon не входит в SERP-очередь");
})();

console.log("== парсеры DDG lite и Bing RSS (без сети, моки страниц) ==");
(function(){
  // мок DDG lite — серверный HTML, какой отдаёт lite.duckduckgo.com (проба 2026-11-24)
  var mockLite = '<html><body><table>' +
    '<tr><td><a class="result-link" href="https://savadeck-bike.com/products/sava-a7l">SAVA A7L Carbon Road Bike</a></td>' +
    '<td class="result-snippet">carbon road bike 105</td></tr>' +
    '<tr><td><a class="result-link" href="https://market.example/sava">Sava Deck bike shop</a></td>' +
    '<td class="result-snippet">best bikes</td></tr>' +
    '</table></body></html>';
  var items = FS.parseDdgLite(mockLite);
  ok(items.length === 2, "DDG lite мок: " + items.length + " результатов");
  ok(items[0].url === "https://savadeck-bike.com/products/sava-a7l", "ссылка без uddg-обёртки");
  ok(items[0].snippet.length > 0, "сниппет прочитан");

  var mockRss = '<rss><channel>' +
    '<item><title>SAVA A7L</title><link>https://shop.example/a7l</link><description>road</description></item>' +
    '<item><title>Bike B</title><link>https://shop.example/b</link><description>mtb</description></item>' +
    '</channel></rss>';
  var r = FS.parseBingRss(mockRss);
  ok(r.length === 2, "Bing RSS мок: " + r.length + " результатов");
  ok(r[0].title === "SAVA A7L" && r[0].url === "https://shop.example/a7l", "RSS item разобран");

  // detectBlock на моках: капча и согласие распознаются
  ok(/капча/.test(FS.detectBlock("google unusual traffic recaptcha") || ""), "антибот-капча распознана");
  ok(/согласия/.test(FS.detectBlock("consent.google.com Before you continue") || ""), "страница согласия распознана");
})();

console.log("== вставка с принудительным id (авто-каналы) ==");
(function(){
  // addPage-логика для авто: страница с forcedId не парсится заново, items кладёт канал
  // проверяем сопоставление SERP_IDS-типов через compareHits с двумя источниками
  var g = FS.parseGoogle(fixture("google_serp_rendered.html")).map(function(r){
    return { engine: "google", title: r.title, url: r.url, snippet: r.snippet };
  });
  var ddgAuto = [{ engine: "ddg", title: g[0].title, url: g[0].url, snippet: "" }];  // авто-канал нашёл то же
  var cmp = FS.compareHits(g.concat(ddgAuto), "sava a7l carbon road bike");
  ok(cmp.stats.confirmed >= 1, "авто-выдача подтверждает вставку Google: " + cmp.stats.confirmed);
  ok(cmp.candidates[0].engines.indexOf("ddg") >= 0, "в подтверждении участвует ddg (авто)");
})();

console.log("== фрейм-режим: очередь frameFirstQueue и framable-флаги ==");
(function(){
  var q = FS.frameFirstQueue();
  ok(q[0] === "bing", "первый в фрейм-очереди — Bing (запретов нет по пробе)");
  ok(q.indexOf("marginalia") >= 0, "Marginalia в фрейм-очереди");
  ok(q.indexOf("google") < 0, "Google не во фрейм-очереди (SAMEORIGIN)");
  ok(FS.nextEngine([], q) === "bing", "nextEngine уважает фрейм-очередь");
  ok(FS.nextEngine(["bing"], q) === "marginalia", "после Bing — Marginalia");
  ok(FS.nextEngine(["bing", "marginalia"], q) === "yandex", "затем Яндекс");
  var defs = FS.ENGINE_DEFS;
  ok(defs.filter(function(e){ return e.id === "bing"; })[0].framable === true, "bing.framable = true");
  ok(defs.filter(function(e){ return e.id === "google"; })[0].framable === false, "google.framable = false");
  var marg = FS.buildEngineUrl("marginalia", "sava bike");
  ok(marg === "https://marginalia-search.com/search?query=" + encodeURIComponent("sava bike"), "Marginalia URL: " + marg);
  var ddgH = FS.buildEngineUrl("ddg", "sava");
  ok(ddgH === "https://lite.duckduckgo.com/lite/?q=sava", "DDG lite URL (без самозакрытия окна): " + ddgH);
})();

console.log("== фрейм-режим: parseBingHtml на живой структуре Bing ==");
(function(){
  // живая структура bing.com 2026-11-24: <li class="b_algo">… <h2><a href="bing.com/ck/a?…u=a1<base64url>">
  var real = '<ol id="b_results"><li class="b_algo" data-id iid=SERP.1>' +
    '<h2><a target="_blank" href="https://www.bing.com/ck/a?!&amp;&amp;p=abcJmltdHM9MQ&amp;u=a1aHR0cHM6Ly9zYXZhZGVjay1iaWtlLmNvbS9wcm9kdWN0cy9zYXZhLWE3bA">SAVA A7L Carbon Road Bike</a></h2></li>' +
    '<li class="b_algo"><h2><a href="https://www.cyclingweekly.com/bikes">Best carbon road bikes</a></h2></li>' +
    '<li class="b_algo"><h2><a href="https://www.bing.com/search?q=x">служебная ссылка</a></h2></li>' +
    '</ol>';
  var items = FS.parseBingHtml(real);
  ok(items.length === 2, "Bing HTML: " + items.length + " результатов (служебная отброшена)");
  ok(items[0].url === "https://savadeck-bike.com/products/sava-a7l", "ck/a-редирект развёрнут из base64url: " + items[0].url);
  ok(items[0].title === "SAVA A7L Carbon Road Bike", "заголовок прочитан");
  // parseBySource("bing") теперь умеет HTML (раньше умел только RSS)
  var viaSource = FS.parseBySource("bing", real);
  ok(viaSource.length === 2, "parseBySource(bing) на HTML: " + viaSource.length);
  // энтити в заголовках декодируются
  var ent = '<li class="b_algo"><h2><a href="https://x.example/1">C&#225;ch X&#243;a &#194;m</a></h2></li>';
  var t = FS.parseBingHtml(ent);
  ok(t.length === 1 && t[0].title === "Cách Xóa Âm", "HTML-энтити декодированы: " + t[0].title);
})();

console.log("== мост-режим (расширение): очередь bridgeQueue ==");
(function(){
  var q = FS.bridgeQueue();
  ok(q[0] === "google" && q[1] === "yandex", "с мостом Google и Яндекс — приоритет: " + q.join("→"));
  ok(q.indexOf("bing") >= 0 && q.indexOf("ddg") >= 0, "запасные движки тоже под капотом (fetch не знает XFO)");
  ok(FS.nextEngine([], q) === "google", "nextEngine: первым под капотом идёт Google");
  ok(FS.nextEngine(["google"], q) === "yandex", "после Google — Яндекс");
  ok(FS.nextEngine(["google", "yandex"], q) === "bing", "затем запасные (Bing)");
})();

// (с 3.16 расширения в продукте нет — allowlist SERP уехал вместе с ним;
// приём отчётов прежних установок остался, см. каналы в channels.js)

console.log("== мост-режим: parseBySource на HTML, принесённом мостом ==");
(function(){
  // мост приносит настоящий HTML выдачи — парсится как вставленный
  var g = FS.parseBySource("google", fixture("google_serp_rendered.html"));
  ok(g.length > 0, "Google HTML через мост парсится: " + g.length + " результатов");
  var y = FS.parseBySource("yandex", fixture("yandex_serp.html"));
  ok(y.length > 0, "Яндекс HTML через мост парсится: " + y.length + " результатов");
  // оба движка в одной сводке — перекрёстное подтверждение работает
  var hits = [].concat(
    g.map(function(r){ return { engine: "google", title: r.title, url: r.url, snippet: r.snippet || "" }; }),
    y.map(function(r){ return { engine: "yandex", title: r.title, url: r.url, snippet: r.snippet || "" }; })
  );
  var cmp = FS.compareHits(hits, "sava a7l carbon road bike");
  ok(cmp.stats.links >= g.length + y.length - 2, "ссылок из двух движков: " + cmp.stats.links);
})();

console.log("== цены из выдачи: FS.priceFromText и priceVia-разметка ==");
(function(){
  var p;
  p = FS.priceFromText("Детский велосипед 20 дюймов", "цена от 12 990 ₽ в магазине");
  ok(p && p.price === 12990 && p.currency === "RUB", "«12 990 ₽» → 12990 RUB");
  p = FS.priceFromText("Sava A7L Carbon", "offers from $1,499.00");
  ok(p && p.price === 1499 && p.currency === "USD", "«$1,499.00» → 1499 USD");
  p = FS.priceFromText("Велосипед от 9500 руб.", "");
  ok(p && p.price === 9500 && p.currency === "RUB", "«от 9500 руб.» → 9500 RUB");
  p = FS.priceFromText("Детский велосипед Sava A7L 24", "12 500 ₽ с доставкой");
  ok(p && p.price === 12500, "«A7L 24 + 12 500 ₽» → 12500 (не склейка «24 12500»)");
  p = FS.priceFromText("Laptop 89,99 € today", "");
  ok(p && p.price === 89.99 && p.currency === "EUR", "«89,99 €» → 89.99 EUR");
  ok(FS.priceFromText("детский велосипед без цены", "для ребёнка 6 лет") === null, "без цены → null");
  ok(FS.priceFromText("", "") === null, "пустой текст → null");
  // parseBySource размечает priceVia: сниппет → snippet, маркетплейс → market
  var oz = FS.parseBySource("ozon", '<html><script type="application/ld+json">' +
    JSON.stringify([{ "@type": "Product", name: "Велосипед Sava A7L",
      url: "https://www.ozon.ru/product/123", offers: { price: "24990", priceCurrency: "RUB" } }]) +
    '</script></html>');
  ok(oz.length === 1 && oz[0].price === 24990 && oz[0].priceVia === "market",
    "Ozon JSON-LD → priceVia=market");
  var bing = FS.parseBySource("bing", '<li class="b_algo"><h2><a href="https://shop.example.com/kids">Детский велосипед Sava</a></h2></li>');
  ok(bing.length === 1 && bing[0].price === null, "SERP без цены → price null");
  // candidates несут priceVia дальше (hits такие же, как строит runCompare)
  var hits = [{ engine: "ozon", title: "Велосипед Sava A7L", url: "https://www.ozon.ru/product/123",
                price: 24990, currency: "RUB", sourceType: "market" },
              { engine: "bing", title: "Велосипед Sava A7L", url: "https://shop.example.com/kids",
                price: null, currency: null, sourceType: "serp" }];
  var cmp = FS.compareHits(hits, "велосипед sava");
  var withPrice = cmp.candidates.filter(function(c){ return c.price != null; });
  ok(withPrice.length === 1 && withPrice[0].priceVia === "market", "candidate → priceVia market");
})();

console.log("== формы слова после числа (строки статуса) ==");
(function(){
  var P = function(n){ return FS.plural(n, "поисковик", "поисковика", "поисковиков"); };
  ok(P(1) === "1 поисковик" && P(2) === "2 поисковика" && P(4) === "4 поисковика", "1 поисковик, 2–4 поисковика");
  ok(P(5) === "5 поисковиков" && P(11) === "11 поисковиков" && P(21) === "21 поисковик" &&
     P(112) === "112 поисковиков" && P(0) === "0 поисковиков", "5+, 11–14, 21, 112, 0");
  ok(FS.plural("3", "страница", "страницы", "страниц") === "3 страницы" &&
     FS.plural(null, "источник", "источника", "источников") === "0 источников", "строка и null на входе");
  var many = FS.compareHits([
    { engine: "yandex", title: "SAVA A7L Carbon Road Bike", url: "https://www.savabike.com/a7l", sourceType: "serp" },
    { engine: "google", title: "SAVA A7L Carbon Road Bike", url: "https://www.savabike.com/a7l", sourceType: "serp" }
  ], "sava a7l carbon");
  var c = many.candidates.filter(function(x){ return x.confirmedBy > 1; })[0];
  var flag = c && FS.serpCandidateToOffer(c).flags[0];
  ok(flag === "ссылку независимо показали 2 источника: yandex, google", "флаг карточки: «показали 2 источника: …»", flag);
})();

console.log("== мост: цена со страницы товара (кликовый проход, 3.11) ==");
(function(){
  var FB = require("../bridge-lib.js");
  // фейковый DOM: только те вызовы, что делает productCollect
  function ldDoc(json, title){
    return { location: { href: "https://shop.example/item/9" }, title: title || "магазин",
      querySelector: function(){ return null; },
      querySelectorAll: function(sel){
        return sel === 'script[type="application/ld+json"]' ? [{ textContent: json }] : [];
      } };
  }
  var p = FB.productCollect(ldDoc(JSON.stringify(
    { "@type": "Product", name: "Смартфон Apple iPhone 15 128Gb", image: "https://img.example/1.jpg",
      offers: { "@type": "Offer", price: 69990, priceCurrency: "RUB" } })));
  ok(p.price === 69990 && p.currency === "RUB" && p.via === "jsonld" && p.title.indexOf("iPhone 15") >= 0 &&
     p.img === "https://img.example/1.jpg", "JSON-LD: цена, валюта, название, картинка", JSON.stringify(p));
  // @graph и список оферов: первый с ценой
  var p2 = FB.productCollect(ldDoc(JSON.stringify({ "@graph": [
    { "@type": "WebSite", name: "магазин" },
    { "@type": "Product", name: "Велосипед", offers: { price: 19900, priceCurrency: "RUB" } }] })));
  ok(p2.price === 19900 && p2.via === "jsonld", "JSON-LD в @graph: цена найдена", JSON.stringify(p2));
  // микро-разметка (Avito-стиль): itemprop=price/content
  function microDoc(){
    var bySel = { '[itemprop="price"]': { getAttribute: function(){ return "8500"; }, textContent: "8500" },
                  '[itemprop="priceCurrency"]': { getAttribute: function(){ return "RUB"; }, textContent: "" },
                  '[itemprop="name"]': { getAttribute: function(){ return null; }, textContent: "Велосипед горный" } };
    return { location: { href: "https://avito.ru/item_9" }, title: "Авито",
      querySelector: function(sel){ return bySel[sel] || null; }, querySelectorAll: function(){ return []; } };
  }
  var p3 = FB.productCollect(microDoc());
  ok(p3.price === 8500 && p3.currency === "RUB" && p3.via === "micro", "микро-разметка itemprop: цена и валюта", JSON.stringify(p3));
  // OpenGraph: product:price:amount + og:title/og:image
  function ogDoc(){
    var metas = {
      'meta[property="product:price:amount"]': { getAttribute: function(k){ return k === "content" ? "129.99" : null; } },
      'meta[property="product:price:currency"]': { getAttribute: function(k){ return k === "content" ? "USD" : null; } },
      'meta[property="og:title"]': { getAttribute: function(k){ return k === "content" ? "Road Bike 27.5" : null; } },
      'meta[property="og:image"]': { getAttribute: function(k){ return k === "content" ? "https://img.example/bike.jpg" : null; } }
    };
    return { location: { href: "https://shop.example/bike" }, title: "shop",
      querySelector: function(sel){ return metas[sel] || null; }, querySelectorAll: function(){ return []; } };
  }
  var p4 = FB.productCollect(ogDoc());
  ok(p4.price === 129.99 && p4.currency === "USD" && p4.via === "og" &&
     p4.title === "Road Bike 27.5" && p4.img === "https://img.example/bike.jpg",
     "OpenGraph: цена со страницы, название и картинка", JSON.stringify(p4));
  // текст — последнее средство: цена в заголовке страницы
  function textDoc(){
    return { location: { href: "https://shop.example/x" }, title: "Велосипед горный — 12 500 ₽",
      querySelector: function(){ return null; }, querySelectorAll: function(){ return []; } };
  }
  var p5 = FB.productCollect(textDoc());
  ok(p5.price === 12500 && p5.currency === "RUB" && p5.via === "text", "текст страницы: цена из заголовка", JSON.stringify(p5));
  // DOM-фолбэк (живой тест 3.16): магазин без schema.org-разметки — цена
  // только в узле с классом price; раньше такая страница оставалась «без цены»
  function domPriceDoc(){
    return { location: { href: "https://shop.example/no-markup" }, title: "магазин без разметки",
      querySelector: function(){ return null; },
      querySelectorAll: function(sel){
        if (sel === 'script[type="application/ld+json"]') return [];
        if (sel.indexOf("price") >= 0 || sel.indexOf("cost") >= 0 || sel.indexOf("стоимост") >= 0)
          return [{ textContent: "89 990 ₽ в наличии" }];
        return [];
      } };
  }
  var p6 = FB.productCollect(domPriceDoc());
  ok(p6.price === 89990 && p6.via === "text", "DOM-фолбэк: цена из узла с классом price (магазин без разметки)", JSON.stringify(p6));
  // разворот редиректов выдач в anchorRealUrl — чтобы якорь нашёлся по адресу из отчёта
  ok(FB.anchorRealUrl({ href: "https://www.google.com/url?q=https%3A%2F%2Fshop.example%2Fa&sa=U" }) === "https://shop.example/a",
     "anchorRealUrl: Google /url?q=");
  ok(FB.anchorRealUrl({ href: "//duckduckgo.com/l/?uddg=https%3A%2F%2Fshop.example%2Fb" }) === "https://shop.example/b",
     "anchorRealUrl: DDG uddg");
  ok(FB.anchorRealUrl({ href: "https://shop.example/c" }) === "https://shop.example/c", "anchorRealUrl: прямая ссылка");
  // выбор целей клика: без цены — приоритет, маркетплейсы — выше, один клик на магазин
  function anchor(href, host){
    return { href: href, hostname: host, getAttribute: function(){ return null; },
             setAttribute: function(){}, removeAttribute: function(){},
             scrollIntoView: function(){}, click: function(){ this.clicked = true; } };
  }
  var a1 = anchor("https://www.ozon.ru/product/111", "www.ozon.ru"),
      a2 = anchor("https://shop.example/bike-1", "shop.example"),
      a3 = anchor("https://shop.example/bike-2", "shop.example");
  var serpDoc = { querySelectorAll: function(sel){ return sel === "a[href]" ? [a1, a2, a3] : []; } };
  var items = [
    { url: "https://shop.example/bike-1", title: "велосипед с ценой уже в выдаче", price: 100 },
    { url: "https://shop.example/bike-2", title: "велосипед без цены в выдаче", price: null },
    { url: "https://www.ozon.ru/product/111", title: "велосипед на Ozon без цены", price: null }
  ];
  var targets = FB.pickProductTargets(items, serpDoc, 2);
  ok(targets.length === 2 &&
     targets.some(function(t){ return /ozon\.ru/.test(t.url); }) &&
     targets.some(function(t){ return /bike-2/.test(t.url); }) &&
     !targets.some(function(t){ return /bike-1/.test(t.url); }),
     "кликаем: без цены + маркетплейс, один клик на магазин", JSON.stringify(targets.map(function(t){ return t.url; })));
  // сам клик: по адресу из отчёта, target нормализуется в _self
  ok(FB.clickByRealUrl("https://shop.example/bike-2", serpDoc) === true && a3.clicked === true,
     "клик по адресу из отчёта — настоящий click() на якорь");
  ok(FB.clickByRealUrl("https://no-such.example/x", serpDoc) === false, "якоря нет — честный false");

  // ---- наличие (3.18, M3): availability со страницы и витрины → в карточку --
  function avDoc(offers){
    return ldDoc(JSON.stringify({ "@type": "Product", name: "Велосипед SAVA A7L",
      image: "https://img.example/a.jpg", offers: offers }));
  }
  var pn = FB.productCollect(avDoc({ price: 45000, priceCurrency: "RUB",
                                     availability: "https://schema.org/InStock" }));
  ok(pn.available === true, "наличие: JSON-LD InStock → available:true", JSON.stringify(pn.available));
  var pout = FB.productCollect(avDoc({ price: 45000, priceCurrency: "RUB",
                                       availability: "https://schema.org/OutOfStock" }));
  ok(pout.available === false, "наличие: JSON-LD OutOfStock → available:false", JSON.stringify(pout.available));
  var pold = FB.productCollect(avDoc({ price: 45000, priceCurrency: "RUB",
                                       availability: "https://schema.org/Discontinued" }));
  ok(pold.available === false, "наличие: Discontinued (снят с производства) → available:false");
  var pweird = FB.productCollect(avDoc({ price: 45000, priceCurrency: "RUB",
                                         availability: "https://schema.org/WhateverNewValue" }));
  ok(pweird.available === null, "наличие: незнакомое значение — null (не знаем, не врём)", JSON.stringify(pweird.available));
  // микро-разметка: itemprop="availability" рядом с ценой
  var pm = FB.productCollect({ location: { href: "https://shop.example/i" }, title: "shop",
    querySelector: function(sel){
      if (sel === '[itemprop="availability"]')
        return { getAttribute: function(k){ return k === "href" ? "https://schema.org/OutOfStock" : (k === "content" ? null : null); },
                 textContent: "" };
      if (sel === '[itemprop="price"]')
        return { getAttribute: function(){ return "12000"; }, textContent: "12000" };
      if (sel === '[itemprop="priceCurrency"]')
        return { getAttribute: function(){ return "RUB"; }, textContent: "RUB" };
      return null;
    },
    querySelectorAll: function(){ return []; } });
  ok(pm.price === 12000 && pm.available === false, "наличие: микро-разметка itemprop=availability (href schema.org)", JSON.stringify([pm.price, pm.available]));
  // OG: product:availability
  var po = FB.productCollect({ location: { href: "https://shop.example/o" }, title: "shop",
    querySelector: function(sel){
      var m = {
        'meta[property="product:price:amount"]': { getAttribute: function(){ return "99.9"; } },
        'meta[property="product:availability"]': { getAttribute: function(){ return "out of stock"; } },
        'meta[property="og:title"]': { getAttribute: function(){ return "SAVA A7L"; } }
      };
      return m[sel] || null;
    },
    querySelectorAll: function(){ return []; } });
  ok(po.price === 99.9 && po.available === false, "наличие: OpenGraph product:availability = out of stock → false", JSON.stringify([po.price, po.available]));
})();

console.log("== наличие: витрины и отчёты → карточки (3.18, M3) ==");
(function(){
  var FS = require("../core.js");
  var FC = require("../filter-core.js");
  // Ozon-выдача: availability в том же JSON-LD, что цена
  var ozOut = FS.parseOzonSearch("<html><head><script type=\"application/ld+json\">" +
    JSON.stringify([{ "@type": "Product", name: "SAVA A7L", url: "https://www.ozon.ru/product/1/",
      offers: { price: 45000, priceCurrency: "RUB", availability: "https://schema.org/OutOfStock" } }]) +
    "</script></head><body></body></html>");
  ok(ozOut.length === 1 && ozOut[0].available === false, "Ozon-витрина: OutOfStock вынут из JSON-LD", JSON.stringify(ozOut));
  // кандидат сравнения → карточка: признак доезжает до оффера
  var cmp = FS.compareHits([{ engine: "ozon", title: "SAVA A7L", url: "https://www.ozon.ru/product/1/",
    price: 45000, currency: "RUB", sourceType: "market", available: false }], "sava a7l");
  var offer = FS.marketCardToOffer(cmp.candidates[0], "ozon", "RUB");
  ok(offer.available === false, "карточка витрины: available:false вместо молчаливого «в наличии»", JSON.stringify(offer.available));
  // отчёт страницы товара (кликовый проход) → карточка
  var po = FS.productReportToOffer({ url: "https://shop.example/i", of: "https://serp.example/r",
    title: "SAVA A7L", price: 44900, currency: "RUB", via: "jsonld", available: false }, []);
  ok(po.available === false, "карточка из отчёта страницы: available:false доезжает");
  var po2 = FS.productReportToOffer({ url: "https://shop.example/i2", title: "SAVA A7L",
    price: 44900, via: "jsonld" }, []);
  ok(po2.available === true, "отчёт без признака — по-прежнему «в наличии»");
  // фильтр: «нет в наличии» больше не прячет карточку, а помечает (3.18)
  var noStock = { title: "SAVA A7L", price: 44900, currency: "RUB",
                  url: "https://shop.example/i", available: false };
  var v = FC.checkOffer(noStock, ["sava", "a7l"], "all", true);
  ok(v.keep === true && v.flags.some(function(f){ return /нет в наличии/.test(f); }),
     "фильтр: снятый товар остаётся с пометкой «нет в наличии»", JSON.stringify(v));
  var v2 = FC.checkOffer({ title: "SAVA A7L", price: 44900, currency: "RUB",
                           url: "https://shop.example/i2", available: true }, ["sava", "a7l"], "all", true);
  ok(v2.keep === true && !v2.flags.some(function(f){ return /наличии/.test(f); }),
     "фильтр: доступный товар — без пометки", JSON.stringify(v2));

  // ---- пересчёт в рубли (3.19, M5) ------------------------------------------
  var RATES = { USD: 81.5, EUR: 95.2, KZT: 0.17 };
  ok(FS.rubApprox(100, "RUB", RATES) === 100, "пересчёт: рубли — без изменений");
  ok(FS.rubApprox(100, "USD", RATES) === 8150, "пересчёт: доллары → ₽ по курсу");
  ok(FS.rubApprox(49.9, "EUR", RATES) === 4750, "пересчёт: евро → ₽ с округлением до рубля");
  ok(FS.rubApprox(50000, "KZT", RATES) === 8500, "пересчёт: тенге → ₽");
  ok(FS.rubApprox(100, "GBP", RATES) === null, "пересчёт: незнакомая валюта — null (не знаем — не врём)");
  ok(FS.rubApprox(100, "USD", null) === null, "пересчёт: без таблицы курсов — null");
  ok(FS.rubApprox(0, "USD", RATES) === null && FS.rubApprox(-5, "USD", RATES) === null,
     "пересчёт: нулевая и отрицательная цена — null");
  ok(FS.rubApprox(100, "руб", RATES) === 100, "пересчёт: «руб» — тоже рубли");
  // parseShop: витрина магазина (JSON-LD ItemList) несёт наличие
  var FB2 = require("../bridge-lib.js");
  var shopDoc = { location: { href: "https://store.example/search?q=x" }, querySelector: function(){ return null; },
    querySelectorAll: function(sel){
      if (sel !== 'script[type="application/ld+json"]') return [];
      return [{ textContent: JSON.stringify([{ "@type": "Product", name: "SAVA A7L 27.5",
        url: "/item/1", offers: { price: 45000, priceCurrency: "RUB", availability: "https://schema.org/OutOfStock" } }]) }];
    } };
  var shopItems = FB2.parseShop(shopDoc);
  ok(shopItems.length === 1 && shopItems[0].available === false,
     "витрина магазина: OutOfStock из JSON-LD → карточка со снятым товаром", JSON.stringify(shopItems));
})();

console.log("");
if (failed){ console.log("ПРОВАЛЕНО: " + failed); process.exit(1); }
console.log("ВСЕ КЛИЕНТСКИЕ ТЕСТЫ ЗЕЛЁНЫЕ (" + passed + " проверок)");
