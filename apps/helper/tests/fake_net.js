// ============================================================================
// fake_net.js — поддельная сеть для тестов помощника: HTTPS-сервер на 127.0.0.1
// с самоподписанным сертификатом, который отвечает за все источники поиска.
//
// Браузер помощника запускается с --host-resolver-rules (имена источников →
// этот сервер) и --ignore-certificate-errors, поэтому для страницы в вкладке
// адрес настоящий — https://yandex.ru/search/?text=… — и FSBridge.collect()
// работает ровно как на живом сайте: тот же хост, тот же параметр запроса.
//
// Страницы собраны по разметке, которую разбирают парсеры bridge-lib.js и
// core.js. Управление через параметры адреса:
//   fsblock=1   страница-заглушка (капча) — как антибот поисковика
//   fsblank=1   пустая страница — результатов нет, уходит html
//   fsslow=N    ответ держится N миллисекунд — проверка отмены и замены поиска
//   fslate=N    (Яндекс) выдача появляется через N мс после загрузки — рисует скрипт
//   fsdrop=1    соединение обрывается без ответа — сбой сети
//   fsn=N       сколько результатов на странице (по умолчанию 6)
//   fsscriptslow=N (капча) скрипт капчи в голове грузится N мс — парсер стоит,
//                страница дозревает позже, как на медленной сети
//   fspage=N    номер страницы выдачи: другие ссылки и пометка «стр. N» в заголовках
//   fsshop=1    ссылки выдачи ведут в «настоящие» магазины сети (store-N.store);
//                то же самое — для запроса со словом «купить» в конце (так
//                помощник спрашивает поисковики при обновлении реестра)
//   fslazy=1    (Ozon) лента: вторая порция карточек появляется, когда страница
//                доскроллена до низа
//   fsarch=err  (архив) архив отвечает ошибкой 500
//
// Опции startFakeNet: hosts — дополнительные имена (тем же сервером), siteDir —
// папка страницы сайта: тогда хост сайта отдаёт её файлы по настоящему адресу
// https://judgedikirsanov-dotcom.github.io/you.market/… — контент-скрипт
// расширения работал только на этом хосте (с 3.16 расширения в продукте нет).
// ============================================================================
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const http = require("http");
const { spawnSync } = require("child_process");

const HOSTS = ["yandex.ru", "ya.ru", "www.google.com", "google.com", "www.bing.com", "bing.com",
               "lite.duckduckgo.com", "html.duckduckgo.com", "duckduckgo.com", "search.brave.com", "brave.com",
               "www.mojeek.com", "mojeek.com", "marginalia-search.com", "www.ozon.ru", "ozon.ru",
               "www.avito.ru", "avito.ru", "aliexpress.ru",
               // новые площадки (3.11): страницы поиска разбирает generic-парсер,
               // цены с карточек берёт кликовый проход
               "www.wildberries.ru", "wildberries.ru", "market.yandex.ru", "www.citilink.ru", "citilink.ru",
               "www.dns-shop.ru", "dns-shop.ru", "www.mvideo.ru", "mvideo.ru", "megamarket.ru",
               "www.ebay.com", "ebay.com", "www.amazon.com", "amazon.com",
               // «магазины» из выдачи: страницы товаров для проверки цен
               "shop-1.example", "shop-2.example", "shop-3.example", "shop-4.example",
               "shop-5.example", "shop-6.example",
               // «настоящие» магазины сети (3.12): главная с формой поиска,
               // витрина поиска и страницы товаров — для реестра магазинов
               "store-1.store", "store-2.store", "store-3.store",
               // архив Internet Archive (история цен): список снимков и сами снимки
               "web.archive.org"];
const SITE_HOST = "judgedikirsanov-dotcom.github.io";
const SITE_PREFIX = "/you.market";
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                ".json": "application/json; charset=utf-8", ".css": "text/css; charset=utf-8",
                ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

// где openssl: переменная FS_OPENSSL, затем PATH, затем известные папки Windows
// (там openssl обычно лежит только внутри Git for Windows и в PATH не попадает)
function opensslPath(){
  const cands = [process.env.FS_OPENSSL, process.env.OPENSSL, "openssl"].filter(Boolean);
  if (process.platform === "win32"){
    ["C:\\Program Files\\Git\\usr\\bin\\openssl.exe", "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe",
     "C:\\Program Files\\OpenSSL-Win64\\bin\\openssl.exe"].forEach((p) => { if (fs.existsSync(p)) cands.push(p); });
  }
  for (const c of cands){
    const r = spawnSync(c, ["version"], { encoding: "utf8", timeout: 5000 });
    if (!r.error && r.status === 0) return c;
  }
  return null;
}

// есть ли openssl (нужен для самоподписанного сертификата)
function opensslAvailable(){
  return !!opensslPath();
}

// самоподписанный сертификат на два дня — только для тестов; ключ создаётся
// во временной папке и никуда не попадает
function makeCert(dir, hosts){
  fs.mkdirSync(dir, { recursive: true });
  const key = path.join(dir, "key.pem"), cert = path.join(dir, "cert.pem");
  const openssl = opensslPath();
  const base = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=fs-helper-test"];
  let r = spawnSync(openssl, base.concat(["-addext", "subjectAltName=" + hosts.map((h) => "DNS:" + h).join(",")]),
                    { encoding: "utf8", timeout: 20000 });
  if (r.status !== 0)
    r = spawnSync(openssl, base, { encoding: "utf8", timeout: 20000 });   // старый openssl без -addext
  if (r.status !== 0 || !fs.existsSync(key) || !fs.existsSync(cert))
    throw new Error("openssl не создал сертификат: " + String(r.stderr || r.error || "").slice(0, 300));
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

function esc(s){ return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

// заголовок результата — с запросом, чтобы проверить, что запрос дошёл до страницы
function title(q, i, pg){ return esc(q) + " — вариант " + i + ", велосипед горный " + ["Stels", "Forward", "Stark", "Merida", "Trek", "Giant"][i % 6] + " 27,5" + (pg > 1 ? " (стр. " + pg + ")" : ""); }

function page(host, q, o){
  const n = o.n, pg = o.page || 1;
  // ссылка результата: страница товара в «магазине» из выдачи (магазинов шесть,
  // ссылки идут по кругу); на второй странице — другие товары (номер больше на
  // 10); fsshop — «настоящие» магазины
  const link = (i) => (o.shop ? "https://store-" + ((i - 1) % 3 + 1) + ".store/item/" + (i + (pg - 1) * 10)
                             : "https://shop-" + ((i - 1) % 6 + 1) + ".example/item/" + (i + (pg - 1) * 10)) + "?q=" + encodeURIComponent(q);
  let body = "";
  if (/yandex\.ru$|ya\.ru$/.test(host)){
    body = "<h1>Яндекс: нашли " + n + " результатов</h1><div id='serp'>";
    for (let i = 1; i <= n; i++)
      body += "<div class='serp-item'><a class='organic__url' href='" + link(i) + "'>" + title(q, i, pg) + "</a></div>";
    body += "</div>";
    body += "<div class='neuro'><h2>Нейро</h2><div><p>" + esc(q) + ": по выдаче источников видно, что цены на горные велосипеды " +
            "с колёсами 27,5 дюймов начинаются от двенадцати тысяч рублей; перед покупкой стоит сравнить размеры рамы, " +
            "тип тормозов и наличие амортизационной вилки в конкретной комплектации выбранной модели.</p></div></div>";
    // выдача появляется позже события load — как на страницах, которые рисует скрипт
    if (o.late){
      const items = [];
      for (let i = 1; i <= n; i++) items.push("<a class='organic__url' href='" + link(i) + "'>" + title(q, i, pg) + "</a>");
      body = "<h1>Яндекс</h1><div id='serp'></div><script>setTimeout(function(){ document.getElementById('serp').innerHTML = " +
             JSON.stringify(items.join("")) + "; }, " + o.late + ");</script>";
    }
  } else if (/google\.com$/.test(host)){
    body = "<h1>Поиск в Google</h1><div id='search'>";
    for (let i = 1; i <= n; i++)
      body += "<a href=\"/url?q=" + link(i) + "&amp;sa=U\">" + title(q, i, pg) + "</a><br>";
    body += "</div>";
  } else if (/bing\.com$/.test(host)){
    body = "<ol id='b_results'>";
    for (let i = 1; i <= n; i++)
      body += "<li class='b_algo'><h2><a href='" + link(i) + "'>" + title(q, i, pg) + "</a></h2></li>";
    body += "</ol>";
  } else if (/duckduckgo\.com$/.test(host)){
    body = "<div class='results'>";
    for (let i = 1; i <= n; i++)
      body += "<a class='result__a' href='//duckduckgo.com/l/?uddg=" + encodeURIComponent(link(i)) + "'>" + title(q, i, pg) + "</a>";
    body += "</div>";
  } else if (/ozon\.ru$/.test(host)){
    const tile = (i) => ({ "@type": "Product", name: title(q, i, pg), url: "https://www.ozon.ru/product/" + (1000 + i) + "/",
                           offers: { "@type": "Offer", price: 12990 + i * 750, priceCurrency: "RUB" } });
    const items = [];
    for (let i = 1; i <= n; i++) items.push(tile(i));
    body = "<h1>Результаты поиска</h1><script type='application/ld+json'>" + JSON.stringify(items) + "</script>";
    if (o.lazy){
      // лента: следующая порция карточек появляется, когда страница доскроллена до низа
      const more = [];
      for (let i = n + 1; i <= n * 2; i++) more.push(tile(i));
      body += "<div style='height:2500px'></div><script>window.addEventListener('scroll', function(){ " +
              "if (window.__fsMore || window.innerHeight + window.scrollY < document.documentElement.scrollHeight - 5) return; " +
              "window.__fsMore = 1; var s = document.createElement('script'); s.type = 'application/ld+json'; s.textContent = " +
              JSON.stringify(JSON.stringify(more)) + "; document.body.appendChild(s); });</script>";
    }
  } else if (/avito\.ru$/.test(host)){
    body = "<div data-marker='catalog-serp'>";
    for (let i = 1; i <= n; i++)
      body += "<div class='item'><a data-marker='item-title' href='/item_" + i + "'>" + title(q, i) + "</a>" +
              "<meta itemprop='price' content='" + (8500 + i * 300) + "'></div>";
    body += "</div>";
  } else if (/aliexpress\.ru$/.test(host)){
    const parts = [];
    for (let i = 1; i <= n; i++)
      parts.push({ itemId: String(100200300 + i), title: title(q, i), formatedAmount: (5990 + i * 100) + " ₽" });
    body = "<h1>AliExpress</h1><script>window.__INITIAL_STATE__ = " + JSON.stringify({ items: parts }) + ";</script>";
  } else {   // brave / mojeek / marginalia — generic: длинные заголовки
    body = "<ul class='results-standard'>";
    for (let i = 1; i <= n; i++)
      body += "<li><a class='snippet-title' href='" + link(i) + "'>" + title(q, i) + "</a></li>";
    body += "</ul>";
  }
  return "<!doctype html><html lang='ru'><head><meta charset='utf-8'><title>" + esc(host) + ": " + esc(q) + "</title></head><body>" + body + "</body></html>";
}

// страница-заглушка «антибот поисковика». fsscriptslow=N — скрипт капчи в
// голове грузится N миллисекунд (медленная сеть): парсер стоит на нём, и
// страница «дозревает» только потом — как настоящая капча на плохом канале.
// refresh=true — заглушка сама перезагружается через 2 с (как проверка,
// которую «прошёл» человек): помощник должен подхватить выдачу после неё
function blockPage(host, q, slow, refresh){
  const yandex = /yandex\.ru$|ya\.ru$/.test(host);
  return "<!doctype html><html lang='ru'><head><meta charset='utf-8'><title>Подтверждение</title>" +
         (refresh ? "<meta http-equiv='refresh' content='5'>" : "") +
         (yandex ? "" : "<script src='https://www.google.com/recaptcha/api.js" + (slow ? "?fsscriptslow=" + slow : "") + "'></script>") + "</head><body>" +
         (yandex ? "<div class='SmartCaptcha'>Подтвердите, что запросы отправлял человек</div>" :
                  "<h1>Our systems have detected unusual traffic from your computer network</h1><div class='g-recaptcha'></div>") +
         "</body></html>";
}

// страница товара в «магазине» из выдачи — то, что открывает проверка цен:
// цена в JSON-LD (schema.org) и OpenGraph-картинка. Без классов CSS — как
// настоящие карточки: productCollect читает только стандарты. Каждый третий
// товар (номер кратен трём) — «нет в наличии»: availability со страницы
// обязана доехать до карточки на странице приложения (3.18)
function productPage(i){
  const brand = ["Stels", "Forward", "Stark", "Merida", "Trek", "Giant"][i % 6];
  const price = 12990 + (i % 6) * 750;
  const name = "Велосипед горный " + brand + " 27,5 — карточка товара";
  const ld = { "@type": "Product", name: name,
              image: "https://cdn.example/product-" + (i % 6) + ".jpg",
              offers: { "@type": "Offer", price: price, priceCurrency: "RUB",
                        availability: (i % 3 === 0) ? "https://schema.org/OutOfStock" : "https://schema.org/InStock" } };
  return "<!doctype html><html lang='ru'><head><meta charset='utf-8'><title>" + name + "</title>" +
         "<meta property='og:title' content='" + name + "'>" +
         "<meta property='og:image' content='https://cdn.example/product-" + (i % 6) + ".jpg'>" +
         "</head><body><h1>" + name + "</h1><p>Цена: " + price + " ₽</p>" +
         "<script type='application/ld+json'>" + JSON.stringify(ld) + "</script></body></html>";
}

// «настоящий» магазин поддельной сети (store-N.store): на каждой странице —
// форма поиска (role="search"), по ней помощник узнаёт адрес поиска магазина
const SHOP_FORM = "<form role='search' action='/search' method='get'><input type='search' name='q' aria-label='Поиск по магазину'></form>";
function shopHome(host){
  return "<!doctype html><html lang='ru'><head><meta charset='utf-8'><title>Магазин " + esc(host) + "</title></head>" +
         "<body><h1>Магазин " + esc(host) + "</h1>" + SHOP_FORM + "<p>Добро пожаловать</p></body></html>";
}
// витрина поиска магазина: карточки с ценами (JSON-LD) и ссылками на страницы
// товаров — как каталог настоящего магазина
function shopList(q){
  const items = [];
  for (let i = 1; i <= 5; i++)
    items.push({ "@type": "Product", name: "Велосипед " + ["Stels", "Forward", "Stark", "Merida", "Trek"][i - 1] + " 27,5 — " + esc(q),
                 url: "/item/" + (20 + i), image: "https://cdn.example/product-" + i + ".jpg",
                 offers: { "@type": "Offer", price: 11100 + i * 900, priceCurrency: "RUB" } });
  return "<!doctype html><html lang='ru'><head><meta charset='utf-8'><title>Поиск: " + esc(q) + "</title>" +
         "<script type='application/ld+json'>" + JSON.stringify(items) + "</script></head>" +
         "<body><h1>Поиск: " + esc(q) + "</h1>" + SHOP_FORM + "<div id='list'>" +
         items.map((it) => "<a href='" + it.url + "'>" + it.name + "</a> — " + it.offers.price + " ₽<br>").join("") +
         "</div></body></html>";
}
// снимок страницы товара в архиве: та же страница, цена — по месяцу снимка
// (чем свежее снимок, тем дороже: сентябрь 2026 — 15 000, август — 14 000, июль — 13 000)
function archivePage(ts, original){
  const n = parseInt((String(original).match(/item\/(\d+)/) || [])[1] || "1", 10) || 1;
  const html = productPage(n);
  const month = parseInt(String(ts).slice(4, 6), 10);
  const price = 15000 - ((9 - month) % 12) * 1000;
  return html.replace(/"price":\d+/g, '"price":' + price).replace(/Цена: \d+ ₽/, "Цена: " + price + " ₽");
}

// страница сайта из папки apps/web (+ version.json рядом) — по настоящему
// адресу: /you.market/ → index.html, /you.market/<файл> → файл из папки.
// Выход за пределы папки — 404
function serveSite(req, res, u, dir){
  const bad = (code, text) => { res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" }); res.end(text); };
  let rel;
  try { rel = decodeURIComponent(u.pathname); } catch(e){ return bad(404, "bad path"); }
  if (rel === SITE_PREFIX || rel === SITE_PREFIX + "/") rel = SITE_PREFIX + "/index.html";
  if (rel.indexOf(SITE_PREFIX + "/") !== 0) return bad(404, "нет такого адреса");
  const file = path.join(dir, rel.slice(SITE_PREFIX.length + 1));
  const back = path.relative(dir, file);
  if (back.startsWith("..") || path.isAbsolute(back)) return bad(404, "вне папки");
  fs.readFile(file, (err, data) => {
    if (err) return bad(404, "нет файла");
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(data);
  });
}

// → Promise<{ port, rules, browserArgs, hits, close() }>
//   rules       — значение --host-resolver-rules
//   browserArgs — готовые флаги для запуска браузера (правила имён + сертификат)
//   hits        — запросы источников: { host, path, q, at }
// opts: hosts — дополнительные имена; siteDir — папка страницы сайта
async function startFakeNet(opts){
  opts = opts || {};
  if (!opensslAvailable()) throw Object.assign(new Error("нет openssl — самоподписанный сертификат для теста не создать"), { code: "ENOSSL" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-cert-"));
  const hosts = HOSTS.concat((opts.hosts || []).filter((h) => HOSTS.indexOf(h) < 0));
  const creds = makeCert(dir, hosts);
  const site = opts.siteDir ? path.resolve(opts.siteDir) : null;
  const hits = [];
  // «капча, которую прошёл человек» (fsblockonce): первый заход — заглушка с
  // авто-перезагрузкой, второй — обычная выдача (как после проверки)
  const seenOnce = new Map();
  const handler = (req, res) => {
    const u = new URL(req.url, "https://" + (req.headers.host || "yandex.ru"));
    const host = String(req.headers.host || "yandex.ru").split(":")[0];
    const html = (text) => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); res.end(text); };
    // курсы ЦБ для пересчёта в рубли (3.19, M5): помощник спрашивает по HTTP
    // (адрес подменён на этот сервер, как у архива), отвечаем как daily_json.js
    if (u.pathname === "/daily_json.js"){
      hits.push({ host: host, path: u.pathname, q: "", at: Date.now() });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ Date: new Date().toISOString(), Valute: {
        USD: { CharCode: "USD", Value: 81.5, Nominal: 1 },
        EUR: { CharCode: "EUR", Value: 95.2, Nominal: 1 },
        KZT: { CharCode: "KZT", Value: 0.17, Nominal: 1 }
      } }));
    }
    // архив Internet Archive: список снимков страницы (CDX) и сами снимки.
    // Хост не важен: помощник спрашивает архив и по HTTP (адрес подменяется
    // на этот сервер), поэтому узнаём по пути
    if (u.pathname === "/cdx/search/cdx"){
      hits.push({ host: "web.archive.org", path: u.pathname + u.search, q: u.searchParams.get("url") || "", at: Date.now() });
      if (u.searchParams.get("fsarch") === "err"){ res.writeHead(500, { "Content-Type": "text/plain" }); return res.end("archive down"); }
      const want = u.searchParams.get("url") || "";
      const rows = [["timestamp", "original"]];
      [8, 7, 6].forEach((m) => rows.push(["2026" + String(m + 1).padStart(2, "0") + "15000000", "https://" + want]));
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify(rows));
    }
    const snap = /^\/web\/(\d{14})id_\/(.*)$/.exec(u.pathname);
    if (snap){
      hits.push({ host: "web.archive.org", path: u.pathname, q: "", at: Date.now() });
      return html(archivePage(snap[1], snap[2]));
    }
    if (site && host === SITE_HOST){
      hits.push({ host: host, path: u.pathname, q: "", at: Date.now(), site: true });
      return serveSite(req, res, u, site);
    }
    // «магазин» из выдачи: страница товара (её открывает проверка цен)
    if (/^shop-\d+\.example$/.test(host)){
      hits.push({ host: host, path: u.pathname, q: "", at: Date.now() });
      const n = parseInt((u.pathname.match(/item\/(\d+)/) || [])[1] || "1", 10) || 1;
      return html(productPage(n));
    }
    // «настоящий» магазин сети: страница товара (с формой поиска — по ней
    // помощник узнаёт магазин и вносит его в реестр), витрина поиска, главная
    if (/^store-\d+\.store$/.test(host)){
      hits.push({ host: host, path: u.pathname, q: u.searchParams.get("q") || "", at: Date.now() });
      const n = parseInt((u.pathname.match(/item\/(\d+)/) || [])[1] || "1", 10) || 1;
      if (/^\/item\/\d+/.test(u.pathname)) return html(productPage(n).replace("</body>", SHOP_FORM + "</body>"));
      if (u.pathname === "/search") return html(shopList(u.searchParams.get("q") || ""));
      return html(shopHome(host));
    }
    // страница товара площадки: у витрины Ozon карточки ссылаются на свои
    // страницы товаров — проверка цен сверяет цену витрины с ними
    if (/^www\.ozon\.ru$/.test(host) && /^\/product\/\d+/.test(u.pathname)){
      hits.push({ host: host, path: u.pathname, q: "", at: Date.now() });
      return html(productPage(parseInt((u.pathname.match(/product\/(\d+)/) || [])[1] || "1", 10) || 1));
    }
    const q = u.searchParams.get("text") || u.searchParams.get("q") || u.searchParams.get("query") || u.searchParams.get("SearchText") || "";
    hits.push({ host: host, path: u.pathname + u.search, q: q, at: Date.now() });
    if (u.searchParams.get("fsdrop")){ req.socket.destroy(); return; }   // обрыв соединения — как сбой сети
    // скрипт капчи — настоящий api.js, то есть скрипт, а не страница: страница
    // поиска под видом JavaScript (как было раньше) режется ORB Chrome 158+
    // (ERR_BLOCKED_BY_ORB), и парсер страницы капчи стоит на скрипте в голове.
    // fsscriptslow=N — держать ответ N мс: медленная сеть, страница дозревает позже
    if (/google\.com$/.test(host) && u.pathname === "/recaptcha/api.js"){
      const js = "/* fs fake recaptcha */window.grecaptcha=window.grecaptcha||{render:function(){}};";
      const slowScript = parseInt(u.searchParams.get("fsscriptslow") || "0", 10) || 0;
      const out = () => {
        try { res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" }); res.end(js); }
        catch (e){ /* соединение уже оборвано — например, браузер закрыли */ }
      };
      if (slowScript) setTimeout(out, slowScript); else out();
      return;
    }
    const send = () => {
      // капча, которую «прошёл» человек (fsblockonce): первый заход — заглушка,
      // которая сама перезагружается, второй — обычная выдача
      if (u.searchParams.get("fsblockonce")){
        const key = host + u.pathname + u.search;
        const n = (seenOnce.get(key) || 0) + 1;
        seenOnce.set(key, n);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(n === 1 ? blockPage(host, q, 0, true) :
                 page(host, q, { n: parseInt(u.searchParams.get("fsn") || "6", 10) || 6, late: 0 }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(u.searchParams.get("fsblock") ? blockPage(host, q, parseInt(u.searchParams.get("fsscriptslow") || "0", 10) || 0) :
              u.searchParams.get("fsblank") ? "<!doctype html><html><body><h1>Ничего не найдено</h1></body></html>" :
              page(host, q, { n: parseInt(u.searchParams.get("fsn") || "6", 10) || 6,
                              late: parseInt(u.searchParams.get("fslate") || "0", 10) || 0,
                              page: parseInt(u.searchParams.get("fspage") || "1", 10) || 1,
                              shop: u.searchParams.get("fsshop") === "1" || / купить$/.test(q), lazy: u.searchParams.get("fslazy") === "1" }));
    };
    const slow = parseInt(u.searchParams.get("fsslow") || "0", 10) || 0;
    if (slow) setTimeout(() => { try { send(); } catch (e){ /* соединение уже оборвано — например, браузер закрыли */ } }, slow);
    else send();
  };
  const server = https.createServer(creds, handler);
  // тот же обработник по HTTP: помощник спрашивает архив из Node (fetch), а
  // самоподписанный сертификат Node не примет — тест подменяет адрес архива
  // на http://127.0.0.1:<httpPort>
  const httpServer = http.createServer(handler);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(opts.port || 0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => { httpServer.once("error", reject); httpServer.listen(0, "127.0.0.1", resolve); });
  const rules = hosts.map((h) => "MAP " + h + " 127.0.0.1:" + port).join(", ");
  return {
    port: port, httpPort: httpServer.address().port, rules: rules, hits: hits, dir: dir,
    browserArgs: ["--host-resolver-rules=" + rules, "--ignore-certificate-errors"],
    close: () => new Promise((resolve) => {
      server.close(() => {
        httpServer.close(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e){} resolve(); });
        httpServer.closeAllConnections && httpServer.closeAllConnections();
      });
      server.closeAllConnections && server.closeAllConnections();
    })
  };
}

// командная строка: node apps/helper/tests/fake_net.js — поднять сеть, напечатать
// строку JSON { port, browserArgs } и держать сервер до SIGTERM/SIGINT (так
// сквозная проверка страницы запускает сеть и настоящего помощника отдельно)
if (require.main === module){
  startFakeNet().then((net) => {
    process.stdout.write(JSON.stringify({ port: net.port, browserArgs: net.browserArgs }) + "\n");
    const bye = () => net.close().then(() => process.exit(0));
    process.on("SIGINT", bye);
    process.on("SIGTERM", bye);
  }).catch((e) => { console.error(String((e && e.message) || e)); process.exit(1); });
}

module.exports = { startFakeNet: startFakeNet, opensslAvailable: opensslAvailable, opensslPath: opensslPath,
                   HOSTS: HOSTS, SITE_HOST: SITE_HOST, SITE_PREFIX: SITE_PREFIX };
