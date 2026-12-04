// ============================================================================
// serp_allow.js — какие адреса расширение-мост открывает по просьбе страницы
// сайта. Открывать вкладки его просит только страница агрегатора, но проверка
// адреса — в фоне: страница не может заставить расширение открыть личный
// кабинет, почту или произвольный сайт. Список — данные (хосты + путь + параметр
// запроса), а не регулярки: tools/check_versions.js сверяет его с шаблонами
// манифеста, чтобы расширение нигде не могло открыть то, что не умеет читать.
//
// Chrome разрешает в шаблоне host только «*» целиком или «*.» в начале —
// «https://www.google.*/search*» не загружается вовсе (Invalid host wildcard),
// поэтому национальные домены перечислены явно. Скрипт-мост (filter-search.user.js)
// работает через менеджер скриптов, ему шаблоны вида google.* доступны.
//
// Файл грузится первым в background.scripts (Firefox) или через importScripts
// (service worker Chrome) и require'ом в тестах (guard по typeof module).
// ============================================================================
"use strict";

var SITE_ORIGIN = "https://judgedikirsanov-dotcom.github.io";
var SITE_PATH = "/you.market/";
// страница сайта (агрегатор, релей, вкладка-анимация #fsWorker) — вкладка
// расширения открывается только сюда
var SITE_PREFIX = SITE_ORIGIN + SITE_PATH;
// тот же шаблон для tabs.query: живые вкладки сайта ищутся в момент отчёта
var SITE_MATCH = SITE_PREFIX + "*";

// страницы выдач: host → путь → параметр, в котором едет запрос пользователя
var SERP_SITES = [
  { hosts: ["www.google.com", "www.google.ru", "www.google.by", "www.google.kz", "www.google.com.ua",
            "www.google.co.uk", "www.google.de", "www.google.fr", "www.google.com.tr", "www.google.uz"],
    path: "/search", param: "q" },
  { hosts: ["yandex.ru", "yandex.by", "yandex.kz", "yandex.com", "yandex.com.tr", "yandex.uz"],
    path: "/search", param: "text" },
  { hosts: ["www.bing.com"], path: "/search", param: "q" },
  // lite./html. — серверный HTML; основной домен — выдача с тем же параметром q
  { hosts: ["duckduckgo.com"], path: "/", param: "q" },
  { hosts: ["html.duckduckgo.com"], path: "/html", param: "q" },
  { hosts: ["lite.duckduckgo.com"], path: "/lite", param: "q" },
  { hosts: ["search.brave.com"], path: "/search", param: "q" },
  { hosts: ["www.mojeek.com"], path: "/search", param: "q" },
  { hosts: ["marginalia-search.com"], path: "/search", param: "query" },
  // маркетплейсы: скрипт-мост разбирает и их — цены летят сами
  { hosts: ["www.ozon.ru", "ozon.ru"], path: "/search", param: "text" },
  { hosts: ["www.avito.ru", "avito.ru"], path: "/all", param: "q" },
  { hosts: ["aliexpress.ru"], path: "/wholesale", param: "SearchText" },
  // новые площадки (3.11): парсера вёрстки нет — ссылки берёт generic-парсер,
  // цены с карточек товаров приносит кликовый проход помощника
  { hosts: ["www.wildberries.ru", "wildberries.ru"], path: "/search", param: "query" },
  { hosts: ["market.yandex.ru"], path: "/search", param: "text" },
  { hosts: ["www.citilink.ru", "citilink.ru"], path: "/search", param: "text" },
  { hosts: ["www.dns-shop.ru", "dns-shop.ru"], path: "/search", param: "q" },
  { hosts: ["www.mvideo.ru", "mvideo.ru"], path: "/product-list-page", param: "q" },
  { hosts: ["megamarket.ru"], path: "/catalog", param: "q" },
  { hosts: ["www.ebay.com", "ebay.com"], path: "/sch", param: "_nkw" },
  { hosts: ["www.amazon.com"], path: "/s", param: "k" }
];

// URL или null (неразборчивый адрес — не из списка)
function parseUrl(url){
  if (typeof URL !== "function") return null;
  try { return new URL(String(url || "")); } catch(e){ return null; }
}

// адрес — страница выдачи из списка: https, точный хост, путь и параметр запроса
function serpAllowed(url){
  var u = parseUrl(url);
  if (!u || u.protocol !== "https:") return false;
  for (var i = 0; i < SERP_SITES.length; i++){
    var r = SERP_SITES[i];
    if (r.hosts.indexOf(u.hostname) < 0) continue;
    // путь правила «/» — только корень; «/search» — сам и вложенные («/search/»)
    if (r.path === "/"){ if (u.pathname !== "/") continue; }
    else if (u.pathname !== r.path && u.pathname.indexOf(r.path + "/") !== 0) continue;
    return u.searchParams.has(r.param);
  }
  return false;
}

// адрес — страница сайта-агрегатора (любая её страница: агрегатор, релей, анимация)
function siteAllowed(url){
  return String(url || "").indexOf(SITE_PREFIX) === 0;
}

// всё, что расширению разрешено открывать по просьбе страницы
function openAllowed(url){ return serpAllowed(url) || siteAllowed(url); }

if (typeof module !== "undefined" && module.exports)
  module.exports = { serpAllowed: serpAllowed, siteAllowed: siteAllowed, openAllowed: openAllowed,
                     SERP_SITES: SERP_SITES, SITE_ORIGIN: SITE_ORIGIN, SITE_PATH: SITE_PATH,
                     SITE_PREFIX: SITE_PREFIX, SITE_MATCH: SITE_MATCH };
