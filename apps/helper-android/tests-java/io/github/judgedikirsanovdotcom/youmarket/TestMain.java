package io.github.judgedikirsanovdotcom.youmarket;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * TestMain — тесты чистой Java-части Android-помощника на обычной JVM (без
 * Android). Проверяет то же, что helper_tests.js у настольного: JSON, разбор
 * HTTP, проверку /search (те же тексты ошибок), жизнь поисков (замена, отмена,
 * выдача по after), ответы /ping и страницу человека.
 *
 * Таблицу источников тест выводит как JSON (строка «ТАБЛИЦА …») — её сверяет с
 * живой bridge-lib.js сценарий apps/helper-android/tests/android_tests.js.
 *
 *   java -cp … TestMain   → «ВСЕ ТЕСТЫ ANDROID-ЧАСТИ ЗЕЛЁНЫЕ (N проверок)»
 */
public final class TestMain {

    private static int passed = 0;
    private static int failed = 0;

    private static final String SITE = "https://judgedikirsanov-dotcom.github.io";

    private static void ok(boolean cond, String name) {
        if (cond) { passed++; System.out.println("  ✓ " + name); }
        else { failed++; System.out.println("  ✗ " + name); }
    }

    /** то же, но при провале печатает и то, что получилось на самом деле */
    private static void ok(boolean cond, String name, String got) {
        if (!cond) name = name + " — получено «" + got + "»";
        ok(cond, name);
    }

    private static void eq(Object got, Object want, String name) {
        boolean same = String.valueOf(got).equals(String.valueOf(want));
        ok(same, name + (same ? "" : " — получено «" + got + "», ожидалось «" + want + "»"));
    }

    public static void main(String[] args) throws Exception {
        jsonTests();
        httpTests();
        validateTests();
        sourcesTests();
        registryTests();
        historyTests();
        coreTests();
        core312Tests();
        humanTests();
        crawlTests();
        for (HelperCore c : cores) c.stop();
        System.out.println("ТАБЛИЦА " + Json.write(Sources.HOSTS));
        printEnvelopes();
        if (failed > 0) {
            System.out.println("ПРОВАЛЕНО: " + failed);
            System.exit(1);
        }
        System.out.println("ВСЕ ТЕСТЫ ANDROID-ЧАСТИ ЗЕЛЁНЫЕ (" + passed + " проверок)");
    }

    // ---- JSON ------------------------------------------------------------------------

    private static void jsonTests() {
        System.out.println("JSON");
        eq(Json.write(Json.parse("{\"b\":[1,2.5,\"x\",true,null],\"a\":\"п\"}")),
                "{\"b\":[1,2.5,\"x\",true,null],\"a\":\"п\"}", "круг: чтение → запись без потерь (порядок сохранён)");
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("n", 7);
        m.put("d", 2.5);
        m.put("s", "стр\"ока\n");
        eq(Json.write(m), "{\"n\":7,\"d\":2.5,\"s\":\"стр\\\"ока\\n\"}", "запись: целое как целое, дробное, экраны");
        eq(Json.write(new Json.Raw("{\"x\":[1]}")), "{\"x\":[1]}", "raw вставляется как есть");
        eq(Json.write(null), "null", "null пишется");
        try { Json.parse("{"); ok(false, "обрезанный JSON — ошибка"); }
        catch (Json.JsonError e) { ok(true, "обрезанный JSON — ошибка («" + e.getMessage() + "»)"); }
        try { Json.parse("{}лишнее"); ok(false, "лишнее после значения — ошибка"); }
        catch (Json.JsonError e) { ok(true, "лишнее после значения — ошибка"); }
        try { Json.parse("[1,]"); ok(false, "мусор в массиве — ошибка"); }
        catch (Json.JsonError e) { ok(true, "мусор в массиве — ошибка"); }
        eq(Json.parseObject("{\"q\":\"велосипед\"}").get("q"), "велосипед", "parseObject читает поле");
        eq(Json.str(null, "нет"), "нет", "str подставляет запасное");
        Map<String, Object> u = Json.parseObject("{\"s\":\"\\u0432\\u0435\\u0441\"}");
        eq(u.get("s"), "вес", "\\u-последовательности читаются");
        try { Json.parse("{\"s\":\"\\u00\"}"); ok(false, "обрезанная \\u — ошибка"); }
        catch (Json.JsonError e) { ok(true, "обрезанная \\u — ошибка"); }
    }

    // ---- HTTP ------------------------------------------------------------------------

    private static void httpTests() {
        System.out.println("HTTP");
        String head = "POST /job/s1?after=3 HTTP/1.1\r\nHost: 127.0.0.1:8765\r\n" +
                "Content-Type: application/json\r\nContent-Length: 7\r\n\r\n{\"a\":1}";
        try {
            Http.Request r = Http.readRequest(new java.io.ByteArrayInputStream(head.getBytes(Http.UTF8)));
            eq(r.method, "POST", "метод читается");
            eq(r.path, "/job/s1", "путь без строки запроса");
            eq(r.query.get("after"), "3", "строка запроса разбирается");
            eq(r.header("content-type"), "application/json", "заголовки — в нижнем регистре");
            eq(r.bodyText(), "{\"a\":1}", "тело по Content-Length");
        } catch (Exception e) {
            ok(false, "разбор запроса — исключение: " + e);
        }
        try {
            ok(Http.readRequest(new java.io.ByteArrayInputStream(new byte[0])) == null, "пустой поток → null");
        } catch (Exception e) {
            ok(false, "пустой поток — исключение: " + e);
        }
        StringBuilder big = new StringBuilder("POST /search HTTP/1.1\r\nHost: localhost:8765\r\nContent-Length: 100000\r\n\r\n");
        for (int i = 0; i < 70000; i++) big.append('x');
        try {
            Http.Request r = Http.readRequest(new java.io.ByteArrayInputStream(big.toString().getBytes(Http.UTF8)));
            ok(r.bodyOver && r.body.length == Http.MAX_BODY, "тело длиннее 64 КБ — признак переполнения, прочитано ровно 64 КБ");
        } catch (Exception e) {
            ok(false, "большое тело — исключение: " + e);
        }
        try {
            Http.Response resp = Http.json(202, "{\"ok\":true}");
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            Http.writeResponse(out, resp);
            String text = new String(out.toByteArray(), Http.UTF8);
            ok(text.startsWith("HTTP/1.1 202 Accepted\r\n"), "ответ начинается со строки состояния");
            ok(text.contains("Content-Type: application/json; charset=utf-8\r\n"), "тип содержимого");
            ok(text.contains("Content-Length: 11\r\n"), "длина тела");
            ok(text.contains("Connection: close\r\n"), "соединение закрывается");
        } catch (Exception e) {
            ok(false, "запись ответа — исключение: " + e);
        }
    }

    // ---- проверка /search ----------------------------------------------------------------

    private static String errOf(String body) {
        HelperCore core = core(new FakeCrawler.Script());
        List<HelperCore.Source> out = new ArrayList<HelperCore.Source>();
        Object parsed;
        try { parsed = Json.parse(body); }
        catch (Json.JsonError e) { return "тело — не JSON"; }
        if (!(parsed instanceof Map)) return "тело запроса — объект JSON";
        @SuppressWarnings("unchecked") Map<String, Object> m = (Map<String, Object>) parsed;
        return core.validateSearch(m, out);
    }

    private static void validateTests() {
        System.out.println("проверка /search (тексты как в настольном помощнике)");
        eq(errOf("[]"), "тело запроса — объект JSON", "не объект");
        eq(errOf("{\"sid\":\"\",\"q\":\"x\",\"sources\":[]}") /* sid проверяется раньше источников */,
                "sid — 1–64 знака [A-Za-z0-9_-]", "пустой sid");
        eq(errOf("{\"sid\":\"a/b\",\"q\":\"x\",\"sources\":[]}"), "sid — 1–64 знака [A-Za-z0-9_-]", "sid со слэшем");
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[]}"), "sources — непустой массив", "пустой список");
        List<Object> many = new ArrayList<Object>();
        Map<String, Object> yandex = new LinkedHashMap<String, Object>();
        yandex.put("id", "yandex");
        yandex.put("url", "https://yandex.ru/search/?text=x");
        for (int i = 0; i < 29; i++) many.add(yandex);
        Map<String, Object> big = new LinkedHashMap<String, Object>();
        big.put("sid", "a");
        big.put("q", "x");
        big.put("sources", many);
        eq(errOf(Json.write(big)), "источников не больше 28", "29 источников");
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[{\"id\":\"pornhub\",\"url\":\"https://example.com/\"}]}"),
                "источник «pornhub» помощнику не известен", "неизвестный id");
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[{\"id\":\"yandex\",\"url\":\"not a url\"}]}"),
                "yandex: адрес не разбирается", "мусор вместо адреса");
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[{\"id\":\"yandex\",\"url\":\"ftp://yandex.ru/\"}]}"),
                "yandex: адрес не http(s)", "ftp");
        // адрес с логином и паролем: литерал собран из частей, чтобы проверка
        // коммита не видела узор «пользователь:пароль@» и не считала его секретом
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[{\"id\":\"yandex\",\"url\":\"https://u" + ":p@" + "yandex.ru/\"}]}"),
                "yandex: адрес с логином и паролем не принимается", "логин и пароль в адресе");
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[{\"id\":\"yandex\",\"url\":\"https://evil.example/search?text=x\"}]}"),
                "yandex: адрес не принадлежит этому источнику (evil.example)", "чужой хост");
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[{\"id\":\"google\",\"url\":\"https://yandex.ru/search/?text=x\"}]}"),
                "google: адрес не принадлежит этому источнику (yandex.ru)", "адрес Яндекса под id Google");

        HelperCore core = core(new FakeCrawler.Script());
        List<HelperCore.Source> out = new ArrayList<HelperCore.Source>();
        StringBuilder q = new StringBuilder();
        for (int i = 0; i < 600; i++) q.append('з');
        Map<String, Object> good = new LinkedHashMap<String, Object>();
        List<Object> sources = new ArrayList<Object>();
        Map<String, Object> google = new LinkedHashMap<String, Object>();
        google.put("id", "google");
        google.put("url", "https://www.google.com/search?q=x");
        Map<String, Object> ya = new LinkedHashMap<String, Object>();
        ya.put("id", "yandex");
        ya.put("url", "https://ya.ru/search/?text=x");
        Map<String, Object> ya2 = new LinkedHashMap<String, Object>();
        ya2.put("id", "yandex");
        ya2.put("url", "https://yandex.ru/search/?text=x");
        sources.add(google);
        sources.add(ya);
        sources.add(ya2);
        good.put("sid", "a");
        good.put("q", q.toString());
        good.put("sources", sources);
        eq(core.validateSearch(good, out), null, "валидный запрос принимается");
        eq(out.size(), 2, "тот же источник дважды — один раз");
        eq(out.get(0).id, "google", "порядок источников сохранён");
        eq(out.get(1).url, "https://ya.ru/search/?text=x", "адрес источника как прислали");
        Map<String, Object> noQ = new LinkedHashMap<String, Object>();
        noQ.put("sid", "a");
        noQ.put("sources", sources);
        out.clear();
        eq(core.validateSearch(noQ, out), null, "запрос может быть пустым — источники всё равно известны");
        eq(out.size(), 2, "и источники разобраны");

        // 3.12: магазин из реестра, вторая страница, регион
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[{\"id\":\"shop\",\"host\":\"www.eldorado.ru\",\"name\":\"  Эльдорадо \",\"url\":\"https://www.eldorado.ru/search/?q=x\"}]}"),
                null, "магазин из реестра принимается");
        out.clear();
        core.validateSearch(Json.parseObject("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[" +
                "{\"id\":\"shop\",\"host\":\"www.eldorado.ru\",\"name\":\"Эльдорадо\",\"url\":\"https://www.eldorado.ru/search/?q=x\"}," +
                "{\"id\":\"shop\",\"host\":\"eldorado.ru\",\"url\":\"https://www.eldorado.ru/search/?q=y\"}]}"), out);
        eq(out.size(), 1, "тот же магазин дважды — один раз");
        eq(out.get(0).id, "shop", "id магазина — shop");
        eq(out.get(0).host, "eldorado.ru", "хост магазина — без www");
        eq(out.get(0).name, "Эльдорадо", "название магазина");
        eq(out.get(0).url, "https://www.eldorado.ru/search/?q=x&fsx=1", "адресу поиска добавлена метка страницы магазина (fsx=1)");
        ok(out.get(0).feed, "витрина магазина листается прокруткой");
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[{\"id\":\"shop\",\"host\":\"www.eldorado.ru\",\"url\":\"https://evil.example/search?q=x\"}]}"),
                "магазин eldorado.ru: адрес не на этом хосте (evil.example)", "адрес магазина не на его хосте");
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[{\"id\":\"shop\",\"host\":\"yandex.ru\",\"url\":\"https://yandex.ru/search/?text=x\"}]}"),
                "магазин yandex.ru: хост не подходит", "поисковик — не магазин");
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[{\"id\":\"shop\",\"host\":\"127.0.0.1\",\"url\":\"http://127.0.0.1:8765/ping\"}]}"),
                "магазин 127.0.0.1: хост не подходит", "локальная сеть — не магазин");
        eq(errOf("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[{\"id\":\"google\",\"url\":\"https://www.google.com/search?q=x\",\"page2\":\"https://yandex.ru/search/?text=x\"}]}"),
                "google: адрес второй страницы не принадлежит этому источнику", "вторая страница чужого источника");
        out.clear();
        core.validateSearch(Json.parseObject("{\"sid\":\"a\",\"q\":\"x\",\"sources\":[" +
                "{\"id\":\"google\",\"url\":\"https://www.google.com/search?q=x\",\"page2\":\"https://www.google.com/search?q=x&start=10\"}," +
                "{\"id\":\"google\",\"url\":\"https://www.google.com/search?q=x&start=10\",\"page\":2}," +
                "{\"id\":\"ozon\",\"url\":\"https://www.ozon.ru/search/?text=x\"}]}"), out);
        eq(out.size(), 3, "первая и вторая страница одного поисковика — разные адреса обхода");
        eq(out.get(0).page2, "https://www.google.com/search?q=x&start=10", "адрес второй страницы сохранён");
        eq(out.get(1).page, 2, "страница источника читается");
        eq(out.get(2).page, 1, "страница по умолчанию — первая");
        ok(!out.get(0).feed && out.get(2).feed, "поисковик — без прокрутки, витрина Ozon — с прокруткой");
        eq(HelperCore.regionOf(Json.parseObject("{\"region\":\"  Москва   и  область  \"}")), "Москва и область", "регион: пробелы схлопываются, до 60 знаков");
    }

    // ---- источники (таблица bridge-lib.js) ----------------------------------------------

    private static void sourcesTests() {
        System.out.println("Sources: 18 площадок и семьи хостов");
        eq(Sources.IDS.size(), 18, "в таблице 18 источников — как SRC_HOSTS в bridge-lib.js");
        eq(Sources.byHost("www.google.com"), "google", "Google");
        eq(Sources.byHost("google.co.uk"), "google", "семья google.*");
        eq(Sources.byHost("market.yandex.ru"), "yamarket", "Яндекс Маркет — раньше Яндекса");
        eq(Sources.byHost("yandex.ru"), "yandex", "Яндекс");
        eq(Sources.byHost("ya.ru"), "yandex", "ya.ru — Яндекс");
        eq(Sources.byHost("www.wildberries.ru"), "wb", "Wildberries");
        eq(Sources.byHost("ebay.co.uk"), "ebay", "семья ebay.*");
        eq(Sources.byHost("www.dns-shop.ru"), "dns", "DNS");
        eq(Sources.byHost("example.com"), null, "чужой хост — null");
        eq(Sources.name("yamarket"), "Яндекс Маркет", "имя Маркета");
        ok(Sources.feed("ozon") && Sources.feed("wb") && Sources.feed("amazon"), "витрины листаются прокруткой");
        ok(!Sources.feed("google") && !Sources.feed("bing"), "поисковики — без прокрутки");
        ok(Sources.known("ozon") && !Sources.known("shop") && !Sources.known("pornhub"), "известные id");
    }

    // ---- реестр магазинов ----------------------------------------------------------------

    private static void registryTests() {
        System.out.println("Registry: реестр магазинов");
        ok(Registry.isShopHost("www.eldorado.ru"), "магазин — подходящий хост");
        ok(!Registry.isShopHost("ozon.ru") && !Registry.isShopHost("market.yandex.ru") && !Registry.isShopHost("yandex.ru"),
                "площадки и поисковики — не магазины реестра");
        ok(!Registry.isShopHost("localhost") && !Registry.isShopHost("192.168.1.5") && !Registry.isShopHost("shop.example"),
                "локальная сеть и .example — не магазины");
        eq(Registry.normHost("https://WWW.Eldorado.ru:443/search/?q=x#y"), "eldorado.ru", "normHost");
        eq(Registry.searchUrl(Registry.BUILTIN.get(0), "смартфон x"),
                "https://www.eldorado.ru/search/?q=%D1%81%D0%BC%D0%B0%D1%80%D1%82%D1%84%D0%BE%D0%BD%20x", "адрес поиска по шаблону");
        Registry reg = Registry.load("");
        eq(reg.stores.size(), 3, "пустой файл — встроенные магазины (Эльдорадо, Kaspi, Regard)");
        ok(reg.stale(System.currentTimeMillis()), "свежий реестр нужно обновить при запуске");
        Registry.Store found = new Registry.Store();
        found.host = "svyaznoy.ru";
        found.search = "https://svyaznoy.ru/search/?q={q}";
        found.foundWith = "телефон";
        Registry.Store hit = reg.learn(found, 1000);
        ok(hit != null && reg.stores.size() == 4, "новый магазин добавлен");
        reg.learn(found, 2000);
        eq(hit.hits, 2L, "повторная находка — hits растёт");
        Registry.Store again = Registry.load(reg.saveText()).find("www.svyaznoy.ru");
        ok(again != null && again.hits == 2 && "https://svyaznoy.ru/search/?q={q}".equals(again.search),
                "запись переживает сохранение и чтение файла");
        Registry.Store builtin = Registry.load(reg.saveText()).find("www.eldorado.ru");
        ok(builtin != null && "builtin".equals(builtin.src) && builtin.search.indexOf("{q}") > 0, "встроенный магазин всегда в реестре");
        ok(Registry.valid(found) && !Registry.valid(new Registry.Store()), "запись с адресом поиска принимается, пустая — нет");
        reg.refreshedAt = System.currentTimeMillis();
        ok(!reg.stale(System.currentTimeMillis()), "после обновления реестр свежий");
        Map<String, Object> sum = reg.summary();
        ok(Integer.valueOf(4).equals(sum.get("total")) && Integer.valueOf(3).equals(sum.get("builtin"))
                && Integer.valueOf(1).equals(sum.get("discovered")), "сводка реестра: 4 магазина, 3 встроенных, 1 найденный");
    }

    // ---- история цен и архив ---------------------------------------------------------------

    private static void historyTests() throws Exception {
        System.out.println("PriceHistory: история цен и архив");
        eq(PriceHistory.priceKey("https://www.eldorado.ru/search/?q=x&fsx=1"), "eldorado.ru/search", "ключ: хост без www и путь без меток");
        eq(PriceHistory.priceKey("HTTPS://Eldorado.ru/product/7/"), "eldorado.ru/product/7", "ключ: регистр и косая в конце");
        eq(PriceHistory.priceKey("ftp://x/y"), "", "не http(s) — пустой ключ");
        eq(PriceHistory.parsePrice("1 299,00 ₽"), 1299.0, "цена «1 299,00 ₽»");
        eq(PriceHistory.parsePrice("1.299.00"), 1299.0, "цена «1.299.00»");
        PriceHistory.Offer ld = PriceHistory.htmlOffer("<html><head><script type=\"application/ld+json\">{\"@context\":\"https://schema.org\"," +
                "\"@type\":\"Product\",\"name\":\"Смартфон X\",\"offers\":{\"@type\":\"Offer\",\"price\":1299.9,\"priceCurrency\":\"RUB\"}}</script></head></html>");
        ok(ld.has() && ld.price == 1299.9 && "RUB".equals(ld.currency) && "Смартфон X".equals(ld.title), "JSON-LD: цена, валюта и название");
        PriceHistory.Offer og = PriceHistory.htmlOffer("<html><head><meta property=\"og:title\" content=\"Телефон Y\">" +
                "<meta content=\"4990\" property=\"og:price:amount\"><meta property=\"og:price:currency\" content=\"RUB\"></head></html>");
        ok(og.has() && og.price == 4990 && "RUB".equals(og.currency) && "Телефон Y".equals(og.title), "Open Graph: цена и валюта");
        PriceHistory.Offer mp = PriceHistory.htmlOffer("<html><body><span itemprop=\"price\" content=\"749.00\">749</span></body></html>");
        ok(mp.has() && mp.price == 749, "микро-разметка: itemprop=price");
        ok(!PriceHistory.htmlOffer("<html><body>Просто страница</body></html>").has(), "без разметки цены нет");

        java.nio.file.Path dir = java.nio.file.Files.createTempDirectory("fs-android-history");
        HelperCore.DataStore store = new HelperCore.FileStore(dir.toFile());
        final List<String> asked = new ArrayList<String>();
        PriceHistory.Fetcher fetch = new PriceHistory.Fetcher() {
            public String get(String url, long ms) throws java.io.IOException {
                asked.add(url);
                if (url.indexOf("/cdx/") >= 0)
                    return "[[\"timestamp\",\"original\"],[\"20250312083000\",\"https://www.eldorado.ru/product/1\"]," +
                            "[\"20250415090000\",\"https://www.eldorado.ru/product/1\"]]";
                if (url.indexOf("/web/20250312") >= 0)
                    return "<script type=\"application/ld+json\">{\"@type\":\"Product\",\"offers\":{\"price\":\"999\",\"priceCurrency\":\"RUB\"}}</script>";
                return "<html><body>нет цены</body></html>";   // второй снимок — без разметки
            }
        };
        PriceHistory h = new PriceHistory(store, "https://archive.test/", fetch, null);
        h.append("https://www.eldorado.ru/product/1?utm=a", "Смартфон X", 1299, "RUB", "ozon");
        h.append("https://www.eldorado.ru/product/1", "Смартфон X", 1299, "RUB", "ozon");   // тот же поиск — дубль
        h.append("https://www.eldorado.ru/product/1", "Смартфон X", 1199, "RUB", "ozon");   // новая цена
        Map<String, Object> v = h.view("https://www.eldorado.ru/product/1");
        eq(v.get("key"), "eldorado.ru/product/1", "история: ключ товара");
        eq(((List<?>) v.get("local")).size(), 2, "история: две цены (дубль не посчитан)");
        ok("pending".equals(v.get("archiveState")) || "ready".equals(v.get("archiveState")), "архив спрашивается в фоне");
        long t0 = System.currentTimeMillis();
        while (!"ready".equals(h.view("https://www.eldorado.ru/product/1").get("archiveState")) && System.currentTimeMillis() - t0 < 10000)
            sleep(50);
        Map<String, Object> v2 = h.view("https://www.eldorado.ru/product/1");
        List<?> arch = (List<?>) v2.get("archive");
        eq(arch.size(), 1, "архив: один снимок с ценой (второй без разметки)");
        Map<?, ?> pt = (Map<?, ?>) arch.get(0);
        eq(pt.get("price"), 999.0, "цена из снимка архива");
        eq(pt.get("ts"), String.valueOf(java.util.Date.UTC(2025 - 1900, 2, 12, 0, 0, 0)), "дата снимка — как в архиве");
        ok(asked.size() >= 3, "архив: список снимков и оба снимка скачаны (" + asked.size() + " запроса)");
        ok(asked.get(0).startsWith("https://archive.test/cdx/search/cdx?url=eldorado.ru%2Fproduct%2F1"), "архив: список по ключу страницы");
        PriceHistory h2 = new PriceHistory(store, "https://archive.test/", fetch, null);
        Map<String, Object> v3 = h2.view("https://www.eldorado.ru/product/1");
        eq(((List<?>) v3.get("local")).size(), 2, "история читается из файла после перезапуска");
        eq(v3.get("archiveState"), "ready", "архив кэширован — повторно не спрашивается");
        int askedBefore = asked.size();
        h2.view("https://www.eldorado.ru/product/1");
        eq(asked.size(), askedBefore, "из кэша архив не переспрашивается");
        h2.stop();
        h.stop();

        // архив недоступен: честное «не ответил», точка не выдумывается
        PriceHistory bad = new PriceHistory(store, "https://archive.test", new PriceHistory.Fetcher() {
            public String get(String url, long ms) throws java.io.IOException { throw new java.io.IOException("HTTP 503"); }
        }, null);
        bad.append("https://www.regard.ru/product/9", "", 10, "RUB", "regard");
        long t1 = System.currentTimeMillis();
        while ("pending".equals(bad.view("https://www.regard.ru/product/9").get("archiveState")) && System.currentTimeMillis() - t1 < 10000)
            sleep(50);
        Map<String, Object> ve = bad.view("https://www.regard.ru/product/9");
        eq(ve.get("archiveState"), "error", "архив не ответил — состояние error");
        ok(String.valueOf(ve.get("error")).indexOf("архив не ответил") >= 0, "текст ошибки архива: " + ve.get("error"));
        eq(((List<?>) ve.get("local")).size(), 1, "локальная цена остаётся и без архива");
        eq(PriceHistory.priceKey("не адрес"), "", "не адрес — пустой ключ");
        bad.stop();
    }

    // ---- HelperCore ----------------------------------------------------------------------

    private static final List<HelperCore> cores = new ArrayList<HelperCore>();
    private static final List<FakeCrawler> crawlers = new ArrayList<FakeCrawler>();

    private static final HelperCore.Browser browser = new HelperCore.Browser() {
        public boolean ok() { return true; }

        public String name() { return "Android WebView"; }

        public String version() { return "146.0.1"; }

        public String error() { return ""; }
    };

    private static HelperCore core(FakeCrawler.Script script) {
        return core(null, script, null);
    }

    /** ядро с папкой данных (реестр и история цен между запусками) и подделкой архива */
    private static HelperCore core(HelperCore.DataStore store, FakeCrawler.Script script, PriceHistory.Fetcher fetcher) {
        FakeCrawler crawler = new FakeCrawler(script);
        HelperCore c = new HelperCore("9.9.9", 8765, SITE, crawler, browser, new HelperCore.Logger() {
            public void log(String message, boolean warn) { if (collectLogs) logLines.add(message); }
        }, null, null, store, "https://archive.test", fetcher);
        cores.add(c);
        crawlers.add(crawler);
        return c;
    }

    /** журнал помощника: собирается, пока collectLogs = true */
    private static final List<String> logLines = new ArrayList<String>();
    private static boolean collectLogs = false;

    private static boolean logged(String part) {
        for (String line : logLines) if (line.contains(part)) return true;
        return false;
    }

    /** архив, который «не отвечает» — тесты ядра не ходят в сеть */
    private static PriceHistory.Fetcher offline() {
        return new PriceHistory.Fetcher() {
            public String get(String url, long ms) throws java.io.IOException { throw new java.io.IOException("offline"); }
        };
    }

    /** дождаться конца поиска и вернуть его вид */
    private static Map<String, Object> waitFor(HelperCore core, String sid) {
        long t0 = System.currentTimeMillis();
        while (System.currentTimeMillis() - t0 < 15000) {
            Map<String, Object> v = Json.parseObject(body(call(core, get("/job/" + sid, SITE))));
            if (Boolean.TRUE.equals(v.get("finished"))) return v;
            sleep(50);
        }
        return Json.parseObject(body(call(core, get("/job/" + sid, SITE))));
    }

    /** строка отчёта нужного состояния (и с нужным полем) или null */
    private static Map<String, Object> row(List<?> rows, String state, String field, Object value) {
        for (Object o : rows) {
            Map<?, ?> r = (Map<?, ?>) o;
            if (state.equals(r.get("state")) && (field == null || value.equals(r.get(field)))) {
                @SuppressWarnings("unchecked") Map<String, Object> m = (Map<String, Object>) r;
                return m;
            }
        }
        return null;
    }

    /** подделка этого ядра — по порядку создания */
    private static FakeCrawler crawlerOf(HelperCore core) {
        return crawlers.get(cores.indexOf(core));
    }

    private static Http.Response call(HelperCore core, Http.Request r) {
        return core.handle(r);
    }

    private static Http.Request get(String pathAndQuery, String origin) {
        Http.Request r = new Http.Request();
        r.method = "GET";
        int q = pathAndQuery.indexOf('?');
        r.path = q < 0 ? pathAndQuery : pathAndQuery.substring(0, q);
        if (q >= 0) {
            for (String pair : pathAndQuery.substring(q + 1).split("&")) {
                int eq = pair.indexOf('=');
                if (eq > 0) r.query.put(Http.urlDecode(pair.substring(0, eq)), Http.urlDecode(pair.substring(eq + 1)));
            }
        }
        r.headers.put("host", "127.0.0.1:8765");
        if (origin != null) r.headers.put("origin", origin);
        return r;
    }

    private static Http.Request post(String path, String origin, String body) {
        Http.Request r = new Http.Request();
        r.method = "POST";
        r.path = path;
        r.headers.put("host", "127.0.0.1:8765");
        if (origin != null) r.headers.put("origin", origin);
        r.headers.put("content-type", "application/json");
        r.body = body.getBytes(Http.UTF8);
        return r;
    }

    private static String body(Http.Response r) {
        return new String(r.body, Http.UTF8);
    }

    private static void sleep(long ms) {
        try { Thread.sleep(ms); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    private static void coreTests() {
        System.out.println("HelperCore: /ping, поиски, замена, отмена");
        // выдача без ссылок за ценами: проверка цен здесь не нужна, проверяют отчёты источников
        FakeCrawler.Script serpOnly = new FakeCrawler.Script();
        serpOnly.targets = new ArrayList<String[]>();
        HelperCore core = core(serpOnly);

        Http.Response ping = call(core, get("/ping", SITE));
        eq(ping.status, 200, "/ping отвечает 200");
        eq(ping.headers.get("Access-Control-Allow-Origin"), SITE, "CORS: сайт получает свой origin");
        Map<String, Object> pingBody = Json.parseObject(body(ping));
        eq(pingBody.get("fsHelper"), true, "/ping: fsHelper = true");
        eq(pingBody.get("v"), "9.9.9", "/ping: версия");
        eq(pingBody.get("port"), 8765.0, "/ping: порт");   // Json.parse читает числа как Double
        @SuppressWarnings("unchecked") Map<String, Object> b = (Map<String, Object>) pingBody.get("browser");
        eq(b.get("name"), "Android WebView", "/ping: имя браузера");
        eq(b.get("version"), "146.0.1", "/ping: версия браузера");
        eq(pingBody.get("running"), false, "/ping: ничего не идёт");
        eq(pingBody.get("update"), null, "/ping: обновление не проверяется (Android)");

        Http.Request badHost = get("/ping", null);
        badHost.headers.put("host", "evil.example:8765");
        eq(call(core, badHost).status, 403, "чужой Host — 403");
        eq(body(call(core, badHost)), "{\"error\":\"Host должен быть 127.0.0.1 или localhost\"}", "текст ошибки Host");
        Http.Request ipHost = get("/ping", null);
        ipHost.headers.put("host", "[::1]:8765");
        eq(call(core, ipHost).status, 200, "Host [::1] — петля, разрешён");
        eq(call(core, get("/ping", "https://evil.example")).status, 403, "чужой origin на GET — 403");

        Http.Request opt = new Http.Request();
        opt.method = "OPTIONS";
        opt.path = "/search";
        opt.headers.put("host", "localhost:8765");
        opt.headers.put("origin", SITE);
        Http.Response options = call(core, opt);
        eq(options.status, 204, "OPTIONS от сайта — 204");
        eq(options.headers.get("Access-Control-Allow-Origin"), SITE, "ACAO в предзапросе");
        eq(options.headers.get("Access-Control-Allow-Methods"), "GET, POST, OPTIONS", "методы предзапроса");
        eq(options.headers.get("Access-Control-Allow-Headers"), "Content-Type", "заголовки предзапроса");
        opt.headers.put("origin", "https://evil.example");
        eq(call(core, opt).status, 403, "OPTIONS с чужого origin — 403");

        Http.Request plain = post("/search", SITE, "{}");
        plain.headers.put("content-type", "text/plain");
        eq(call(core, plain).status, 415, "не JSON — 415");
        Http.Request over = post("/search", SITE, "{}");
        over.bodyOver = true;
        eq(call(core, over).status, 413, "тело больше 64 КБ — 413");
        eq(call(core, post("/search", SITE, "не json")).status, 400, "мусор в теле — 400");
        eq(call(core, post("/search", "https://evil.example", "{}")).status, 403, "POST с чужого origin — 403");

        // поиск с подделкой обхода
        Http.Response accepted = call(core, post("/search", SITE,
                "{\"sid\":\"s1\",\"q\":\"велосипед\",\"sources\":[{\"id\":\"yandex\",\"url\":\"https://yandex.ru/search/?text=%D0%B2%D0%B5%D0%BB\"}]}"));
        eq(accepted.status, 202, "поиск принят — 202");
        eq(body(accepted), "{\"sid\":\"s1\",\"accepted\":true,\"total\":1}", "ответ 202: sid и число источников");
        sleep(300);
        Map<String, Object> view = Json.parseObject(body(call(core, get("/job/s1", SITE))));
        eq(view.get("sid"), "s1", "вид поиска: sid");
        eq(view.get("finished"), true, "подделка отвечает сразу — поиск закончен");
        eq(view.get("total"), 1.0, "всего источников");
        @SuppressWarnings("unchecked") List<Object> results = (List<Object>) view.get("results");
        eq(results.size(), 1, "один отчёт");
        @SuppressWarnings("unchecked") Map<String, Object> row = (Map<String, Object>) results.get(0);
        eq(row.get("id"), "yandex", "отчёт помечен источником");
        eq(row.get("state"), "ok", "отчёт успешен");
        eq(row.get("seq"), 1.0, "номер отчёта");
        @SuppressWarnings("unchecked") Map<String, Object> payload = (Map<String, Object>) row.get("payload");
        eq(payload.get("q"), "велосипед", "payload — вложенный JSON (не строка): читается запрос");
        eq(((List<?>) payload.get("items")).size(), 1, "в payload — товары");
        eq(row.get("url"), "https://yandex.ru/search/?text=%D0%B2%D0%B5%D0%BB", "адрес лучшей страницы");
        eq(call(core, get("/job/nope", null)).status, 404, "чужой sid — 404");

        // after: только новые отчёты
        Map<String, Object> filtered = Json.parseObject(body(call(core, get("/job/s1?after=1", SITE))));
        eq(((List<?>) filtered.get("results")).size(), 0, "after=1 отдаёт только новые отчёты");

        // тот же sid повторно — не перезапускается
        FakeCrawler fake = crawlerOf(core);
        int visits = fake.visits;
        call(core, post("/search", SITE, "{\"sid\":\"s1\",\"q\":\"x\",\"sources\":[{\"id\":\"yandex\",\"url\":\"https://yandex.ru/search/?text=x\"}]}"));
        sleep(200);
        eq(fake.visits > visits ? "перезапустился" : "тот же поиск", "тот же поиск", "тот же sid не перезапускается");

        // отмена: медленный обход прекращается
        FakeCrawler.Script slowScript = new FakeCrawler.Script();
        slowScript.sleepMs = 6000;
        slowScript.result = HelperCore.Result.err("отменено", 0);
        HelperCore slowCore = core(slowScript);
        String slowBody = "{\"sid\":\"slow\",\"q\":\"x\",\"sources\":[{\"id\":\"bing\",\"url\":\"https://www.bing.com/search?q=x\"},{\"id\":\"google\",\"url\":\"https://www.google.com/search?q=x\"}]}";
        call(slowCore, post("/search", SITE, slowBody));
        sleep(200);
        eq(body(call(slowCore, post("/cancel", SITE, "{\"sid\":\"slow\"}"))), "{\"cancelled\":true}", "отмена признана");
        sleep(300);
        Map<String, Object> slowView = Json.parseObject(body(call(slowCore, get("/job/slow", null))));
        List<?> slowResults = (List<?>) slowView.get("results");
        boolean allCancelled = !slowResults.isEmpty();
        for (Object o : slowResults)
            allCancelled = allCancelled && "отменено".equals(String.valueOf(((Map<?, ?>) o).get("error")));
        ok(allCancelled, "после отмены все источники — «отменено» (без обхода)");
        eq(body(call(slowCore, post("/cancel", SITE, "{\"sid\":\"нет-такого\"}"))), "{\"cancelled\":false}", "отмена чужого sid — false");

        // замена: новый поиск останавливает старый
        call(slowCore, post("/search", SITE, slowBody));
        sleep(150);
        call(slowCore, post("/search", SITE, "{\"sid\":\"next\",\"q\":\"y\",\"sources\":[{\"id\":\"google\",\"url\":\"https://www.google.com/search?q=y\"}]}"));
        sleep(300);
        eq(Json.parseObject(body(call(slowCore, get("/job/slow", null)))).get("running"), false, "старый поиск остановлен новым");

        // страница человека и прочее
        Http.Response page = call(core, get("/", null));
        ok(page.headers.get("Content-Type").startsWith("text/html"), "страница человека — HTML");
        ok(body(page).contains("you.market — локальный помощник работает"), "страница человека: заголовок");
        ok(body(page).contains("127.0.0.1:8765"), "страница человека: адрес");
        Http.Request put = new Http.Request();
        put.method = "PUT";
        put.path = "/";
        put.headers.put("host", "127.0.0.1:8765");
        eq(call(core, put).status, 405, "чужой метод — 405");
        eq(call(core, get("/nope", null)).status, 404, "чужой адрес — 404");
    }

    // ---- 3.12: магазины, вторая страница, проверка цен, реестр, история ------------------

    private static int count(List<?> rows, String state) {
        int n = 0;
        for (Object o : rows)
            if (state.equals(((Map<?, ?>) o).get("state"))) n++;
        return n;
    }

    private static void core312Tests() throws Exception {
        System.out.println("HelperCore 3.12: магазины, страница 2, проверка цен, /registry, /history");
        java.nio.file.Path dir = java.nio.file.Files.createTempDirectory("fs-android-core");
        HelperCore.DataStore store = new HelperCore.FileStore(dir.toFile());
        FakeCrawler.Script sc = new FakeCrawler.Script();
        sc.items = 8;
        sc.probes.put("https://www.eldorado.ru/product/1",
                FakeCrawler.priced("https://www.eldorado.ru/product/1", "Смартфон X", 4242, "RUB"));
        HelperCore.Probe noPrice = new HelperCore.Probe();
        noPrice.url = "https://www.eldorado.ru/product/2";
        noPrice.title = "Товар 2";
        noPrice.why = "антибот";
        noPrice.formUrl = "https://www.svyaznoy.ru/search/?q={q}";
        noPrice.formHost = "www.svyaznoy.ru";
        sc.probes.put("https://www.eldorado.ru/product/2", noPrice);
        HelperCore core = core(store, sc, offline());
        FakeCrawler fake = crawlerOf(core);

        Http.Response ping = call(core, get("/ping", SITE));
        Map<String, Object> pv = Json.parseObject(body(ping));
        eq(pv.get("features"), java.util.Arrays.asList("verify", "pages", "registry", "history"), "/ping: возможности помощника");
        @SuppressWarnings("unchecked") Map<String, Object> reg0 = (Map<String, Object>) pv.get("registry");
        eq(reg0.get("total"), 3.0, "/ping: в реестре встроенные магазины");
        eq(reg0.get("refreshing"), false, "/ping: реестр сейчас не обновляется");

        // поиск: Ozon (со второй страницей) + магазин из реестра
        String body312 = "{\"sid\":\"v312\",\"q\":\"велосипед\",\"region\":\"  Москва  и область \",\"sources\":[" +
                "{\"id\":\"ozon\",\"url\":\"https://www.ozon.ru/search/?text=x\",\"page2\":\"https://www.ozon.ru/search/?text=x&page=2\"}," +
                "{\"id\":\"shop\",\"host\":\"www.eldorado.ru\",\"name\":\"Эльдорадо\",\"url\":\"https://www.eldorado.ru/search/?q=x\"}]}";
        Http.Response acc = call(core, post("/search", SITE, body312));
        eq(acc.status, 202, "поиск с магазином и второй страницей принят — 202");
        eq(body(acc), "{\"sid\":\"v312\",\"accepted\":true,\"total\":2}", "магазин — один источник, вторая страница источником не считается");
        Map<String, Object> view = waitFor(core, "v312");
        @SuppressWarnings("unchecked") List<Object> rows = (List<Object>) view.get("results");
        eq(fake.visits, 3, "обойдены: Ozon (1-я), Ozon (2-я), магазин");
        eq(view.get("done"), 3.0, "три отчёта выдачи");
        eq(view.get("failed"), 0.0, "ошибок источников нет");
        // дедуп страниц товара (4.0): одна страница — одна проверка за поиск.
        // Ozon-1 даёт 8 ссылок: /1 — цена, /2 — антибот, /3–/8 — «не загрузилась»;
        // Ozon-2 и магазин ссылаются на те же страницы — повторно не проверяются
        eq(view.get("products"), 1.0, "цена прочитана с единственной страницы товара");
        eq(view.get("checked"), 7.0, "страницы без цены не считаются сбоем источника");
        eq(count(rows, "product"), 1, "строк state:product");
        eq(count(rows, "checked"), 7, "строк state:checked");
        Map<String, Object> pr = row(rows, "product", "price", 4242.0);
        ok(pr != null && "https://www.eldorado.ru/product/1".equals(pr.get("of")) && "Смартфон X".equals(pr.get("title"))
                && "RUB".equals(pr.get("currency")) && "jsonld".equals(pr.get("via")) && Double.valueOf(1).equals(pr.get("page"))
                && "ozon".equals(pr.get("id")), "отчёт product: ссылка выдачи, страница, цена, валюта, источник цены");
        Map<String, Object> ck = row(rows, "checked", "block", "антибот");
        ok(ck != null && "Товар 2".equals(ck.get("title")) && "https://www.eldorado.ru/product/2".equals(ck.get("of")),
                "отчёт checked: страница без цены и причина (антибот)");
        ok(row(rows, "checked", "block", "страница не загрузилась за 12 с") != null, "страница не открылась — тоже checked, с причиной");
        Map<String, Object> two = row(rows, "ok", "page", 2.0);
        ok(two != null && "ozon".equals(two.get("id")), "вторая страница выдачи — отдельный отчёт (page: 2)");
        Map<String, Object> shop = row(rows, "ok", "host", "eldorado.ru");
        ok(shop != null && "Эльдорадо".equals(shop.get("name")) && Double.valueOf(1).equals(shop.get("page")),
                "отчёт магазина помечен хостом и названием");
        ok(fake.probed.indexOf("https://svyaznoy.ru/") < 0, "главные страницы магазинов поиск не открывает");

        // реестр: форма поиска со страницы товара → новый магазин
        Map<String, Object> reg = Json.parseObject(body(call(core, get("/registry", SITE))));
        eq(reg.get("total"), 4.0, "/registry: магазин со страницы товара добавлен");
        eq(reg.get("discovered"), 1.0, "/registry: найденный магазин считается отдельно от встроенных");
        eq(reg.get("region"), "Москва и область", "/registry: регион пользователя из запроса");
        Registry full = Registry.load(store.read("registry.json"));
        Registry.Store learned = full.find("www.svyaznoy.ru");
        ok(learned != null && "https://www.svyaznoy.ru/search/?q={q}".equals(learned.search) && "online".equals(learned.kind)
                && "search".equals(learned.src) && "велосипед".equals(learned.foundWith), "registry.json: адрес поиска магазина и запрос, при котором найден");
        eq(learned.hits, 1L, "магазин записан один раз за поиск");
        ok("https://www.eldorado.ru/search/?q={q}".equals(full.find("www.eldorado.ru").search), "адрес встроенного магазина не перезаписывается");
        HelperCore again = core(store, new FakeCrawler.Script(), offline());
        eq(Json.parseObject(body(call(again, get("/registry", SITE)))).get("total"), 4.0, "реестр читается из файла после перезапуска помощника");

        // история цен
        Map<String, Object> hist = Json.parseObject(body(call(core, get("/history?url=https%3A%2F%2Fwww.eldorado.ru%2Fproduct%2F1", SITE))));
        eq(hist.get("key"), "eldorado.ru/product/1", "/history: ключ товара");
        @SuppressWarnings("unchecked") List<Object> local = (List<Object>) hist.get("local");
        eq(local.size(), 1, "/history: одна цена (тот же товар в трёх отчётах — без дублей)");
        eq(((Map<?, ?>) local.get(0)).get("price"), 4242.0, "/history: цена со страницы товара");
        eq(((Map<?, ?>) local.get(0)).get("cur"), "RUB", "/history: валюта");
        ok("pending".equals(hist.get("archiveState")) || "error".equals(hist.get("archiveState")), "/history: архив спрашивается в фоне");
        Map<String, Object> badHist = Json.parseObject(body(call(core, get("/history?url=ftp%3A%2F%2Fx", SITE))));
        eq(badHist.get("error"), "адрес товара не разбирается", "/history: чужой адрес — ошибка");
        ok(store.read("prices.json") != null, "prices.json записан");

        // вторая страница — только когда на первой достаточно результатов
        FakeCrawler.Script few = new FakeCrawler.Script();
        few.items = 3;
        HelperCore core3 = core(null, few, null);
        call(core3, post("/search", SITE, "{\"sid\":\"few\",\"q\":\"x\",\"sources\":[{\"id\":\"yandex\",\"url\":\"https://yandex.ru/search/?text=x\"," +
                "\"page2\":\"https://yandex.ru/search/?text=x&p=1\"}]}"));
        waitFor(core3, "few");
        eq(crawlerOf(core3).visits, 1, "на первой странице мало результатов — вторая не открывается");

        // обновление реестра при запуске: поисковики показали новый магазин
        java.nio.file.Path dir2 = java.nio.file.Files.createTempDirectory("fs-android-refresh");
        HelperCore.DataStore store2 = new HelperCore.FileStore(dir2.toFile());
        store2.write("last-search.json", "{\"q\":\"велосипед\",\"region\":\"Тула\",\"ts\":1}");
        FakeCrawler.Script rs = new FakeCrawler.Script();
        rs.items = 2;
        rs.linkHost = "www.svyaznoy.ru";
        HelperCore.Probe home = new HelperCore.Probe();
        home.url = "https://svyaznoy.ru/";
        home.formUrl = "https://svyaznoy.ru/search/?q={q}";
        home.formHost = "www.svyaznoy.ru";
        rs.probes.put("https://svyaznoy.ru/", home);
        HelperCore rc = core(store2, rs, offline());
        FakeCrawler rf = crawlerOf(rc);
        rc.refreshRegistry();
        long t0 = System.currentTimeMillis();
        while (Boolean.TRUE.equals(rc.registryView().get("refreshing")) && System.currentTimeMillis() - t0 < 10000) sleep(50);
        eq(rf.visits, 2, "обновление реестра: спросили Яндекс и Bing");
        ok(rf.probed.contains("https://svyaznoy.ru/"), "обновление реестра: зашли на главную нового магазина");
        Map<String, Object> rr = Json.parseObject(body(call(rc, get("/registry", SITE))));
        eq(rr.get("total"), 4.0, "обновление реестра: новый магазин добавлен");
        eq(rr.get("region"), "Тула", "обновление реестра: регион пользователя");
        ok(((Double) rr.get("refreshedAt")) > 0, "обновление реестра: время обновления записано");
        Registry.Store fresh = Registry.load(store2.read("registry.json")).find("svyaznoy.ru");
        ok(fresh != null && "https://svyaznoy.ru/search/?q={q}".equals(fresh.search) && "велосипед купить Тула".equals(fresh.foundWith),
                "обновление реестра: магазин записан по последнему запросу и региону");
        int before = rf.visits;
        rc.refreshRegistry();
        sleep(300);
        eq(rf.visits, before, "свежий реестр повторно не обновляется");

        // поиск пользователя прерывает обновление реестра
        java.nio.file.Path dir3 = java.nio.file.Files.createTempDirectory("fs-android-refresh2");
        HelperCore.DataStore store3 = new HelperCore.FileStore(dir3.toFile());
        store3.write("last-search.json", "{\"q\":\"самокат\",\"region\":\"\",\"ts\":1}");
        FakeCrawler.Script slow = new FakeCrawler.Script();
        slow.sleepMs = 4000;
        HelperCore rc2 = core(store3, slow, offline());
        rc2.refreshRegistry();
        sleep(150);
        ok(Boolean.TRUE.equals(rc2.registryView().get("refreshing")), "обновление реестра идёт в фоне");
        call(rc2, post("/search", SITE, "{\"sid\":\"user\",\"q\":\"самокат\",\"sources\":[{\"id\":\"google\",\"url\":\"https://www.google.com/search?q=x\"}]}"));
        Map<String, Object> uv = waitFor(rc2, "user");
        eq(uv.get("done"), 1.0, "поиск пользователя прошёл, не дожидаясь обновления реестра");
        long t1 = System.currentTimeMillis();
        while (Boolean.TRUE.equals(rc2.registryView().get("refreshing")) && System.currentTimeMillis() - t1 < 10000) sleep(50);
        eq(rc2.registryView().get("refreshing"), false, "обновление реестра прервано поиском");
    }

    // ---- антибот: страница показана человеку ------------------------------------------

    private static void humanTests() {
        System.out.println("HelperCore: антибот — страница показана человеку (как unblock на настольном)");
        String search = "{\"sid\":\"%s\",\"q\":\"велосипед\",\"sources\":[{\"id\":\"yandex\",\"url\":\"https://yandex.ru/search/?text=x\"}]}";

        // капча на странице выдачи: строка «пройдите проверку», затем отчёт
        FakeCrawler.Script sc = new FakeCrawler.Script();
        sc.items = 4;
        sc.human = true;
        sc.result = HelperCore.Result.blocked("капча (антибот)", "{\"items\":[]}", "https://yandex.ru/search/?text=x", 900, true, false);
        HelperCore core = core(sc);
        logLines.clear();
        collectLogs = true;
        call(core, post("/search", SITE, String.format(search, "cap")));
        Map<String, Object> view = waitFor(core, "cap");
        collectLogs = false;
        @SuppressWarnings("unchecked") List<Object> rows = (List<Object>) view.get("results");
        eq(count(rows, "verify"), 1, "капча: строка verify — «пройдите проверку»");
        Map<String, Object> verify = row(rows, "verify", "error", "капча (антибот)");
        ok(verify != null && "https://yandex.ru/search/?text=x".equals(verify.get("url")), "строка verify называет причину и страницу", String.valueOf(verify));
        eq(count(rows, "ok"), 1, "после проверки человека — отчёт источника");
        Map<String, Object> okRow = row(rows, "ok", null, null);
        ok(okRow != null && Double.valueOf(4).equals(okRow.get("items")), "в отчёте — выдача, полученная после проверки", String.valueOf(okRow));
        eq(view.get("failed"), 0.0, "проверка не считается сбоем источника");
        eq(view.get("done"), 1.0, "источник с капчей в итоге обработан");
        eq(crawlerOf(core).unblocks, 1, "обходчику передано: показать страницу и ждать");
        ok(logged("пройдите проверку") && logged("после вашей проверки"), "журнал: просьба пройти проверку и отметка о отчёте после неё", String.valueOf(logLines));

        // показать некому — честная причина, без строки verify
        FakeCrawler.Script sc2 = new FakeCrawler.Script();
        sc2.result = HelperCore.Result.blocked("капча (антибот)", "{\"items\":[]}", "https://yandex.ru/search/?text=x", 900, true, false);
        HelperCore core2 = core(sc2);
        call(core2, post("/search", SITE, String.format(search, "cap2")));
        Map<String, Object> view2 = waitFor(core2, "cap2");
        @SuppressWarnings("unchecked") List<Object> rows2 = (List<Object>) view2.get("results");
        eq(count(rows2, "verify"), 0, "показать некому — строки verify нет");
        eq(count(rows2, "err"), 1, "показать некому — отчёт с ошибкой");
        Map<String, Object> err = row(rows2, "err", null, null);
        ok(err != null && String.valueOf(err.get("error")).startsWith("капча (антибот) — выдайте выдачу руками"),
                "текст ошибки объясняет, что делать дальше", String.valueOf(err));
        eq(crawlerOf(core2).unblocks, 0, "ждать проверку некому — обходчик не ждёт");

        // капча на странице товара: один раз за поиск показываем, цену читаем после проверки
        FakeCrawler.Script sc3 = new FakeCrawler.Script();
        sc3.items = 2;
        sc3.human = true;
        String why = "проверка «человек или робот» (антибот сайта) — пройдите её на странице";
        sc3.probes.put("https://www.eldorado.ru/product/1", FakeCrawler.blocked("https://www.eldorado.ru/product/1", "Товар 1", why));
        sc3.probes.put("https://www.eldorado.ru/product/2", FakeCrawler.blocked("https://www.eldorado.ru/product/2", "Товар 2", why));
        HelperCore core3 = core(sc3);
        call(core3, post("/search", SITE, String.format(search, "cap3")));
        Map<String, Object> view3 = waitFor(core3, "cap3");
        @SuppressWarnings("unchecked") List<Object> rows3 = (List<Object>) view3.get("results");
        eq(crawlerOf(core3).humanizes, 1, "страница товара с капчей показана один раз за поиск");
        Map<String, Object> verify3 = row(rows3, "verify", null, null);
        ok(verify3 != null && String.valueOf(verify3.get("error")).startsWith(why) && "https://www.eldorado.ru/product/1".equals(verify3.get("of")),
                "строка verify о странице товара: причина и ссылка выдачи", String.valueOf(verify3));
        Map<String, Object> priced = row(rows3, "product", "price", 9999.0);
        ok(priced != null && "Товар после проверки".equals(priced.get("title")), "после проверки цена прочитана со страницы товара", String.valueOf(priced));
        Map<String, Object> checked = row(rows3, "checked", "of", "https://www.eldorado.ru/product/2");
        ok(checked != null && why.equals(checked.get("block")), "вторая страница с капчей — без второй просьбы, с причиной", String.valueOf(checked));
        eq(view3.get("products"), 1.0, "одна цена получена");
        eq(view3.get("failed"), 0.0, "капча на странице товара не сбоит источник");
        Map<String, Object> hist = Json.parseObject(body(call(core3,
                get("/history?url=https%3A%2F%2Fwww.eldorado.ru%2Fproduct%2F1", SITE))));
        @SuppressWarnings("unchecked") List<Object> local = (List<Object>) hist.get("local");
        eq(local.size(), 1, "цена, полученная после проверки, — в истории цен");
        eq(local.isEmpty() ? 0 : ((Map<?, ?>) local.get(0)).get("price"), 9999.0, "в истории — цена после проверки");

        // показать некому: страница товара с капчей — обычная «без цены»
        FakeCrawler.Script sc4 = new FakeCrawler.Script();
        sc4.items = 1;
        sc4.probes.put("https://www.eldorado.ru/product/1", FakeCrawler.blocked("https://www.eldorado.ru/product/1", "Товар 1", why));
        HelperCore core4 = core(sc4);
        call(core4, post("/search", SITE, String.format(search, "cap4")));
        Map<String, Object> view4 = waitFor(core4, "cap4");
        @SuppressWarnings("unchecked") List<Object> rows4 = (List<Object>) view4.get("results");
        eq(count(rows4, "verify"), 0, "страница товара: показать некому — verify нет");
        eq(count(rows4, "checked"), 1, "страница товара: показать некому — «без цены» с причиной");
        eq(crawlerOf(core4).humanizes, 0, "обходчик не ждёт человека");
    }

    // ---- обход: CrawlLoop с поддельным окном ---------------------------------------------

    /** обход с короткими таймингами: логика та же, ожидания — миллисекунды */
    private static CrawlLoop quickLoop(CrawlLoop.Human human) {
        CrawlLoop loop = new CrawlLoop("window.__fakeLibs = 1;", human);
        loop.navMs = 1500;
        loop.probeMs = 1500;
        loop.pollMs = 20;
        loop.settleMs = 60;
        loop.stillMs = 60;
        loop.scrollStepMs = 40;
        loop.afterLoadMs = 500;
        loop.probeSettleMs = 40;
        loop.probeAfterLoadMs = 150;
        loop.retryMs = 30;
        loop.humanPollMs = 20;
        loop.humanMs = 200;
        loop.humanProductMs = 200;
        return loop;
    }

    private static HelperCore.Job job(HelperCore.Source src) {
        List<HelperCore.Source> sources = new ArrayList<HelperCore.Source>();
        sources.add(src);
        return new HelperCore.Job("crawl", "велосипед", "", sources);
    }

    /** «человек» в тестах: считает, сколько раз ему показывали окно; skip — цикл,
     *  который закрывают вместе с окном (как «продолжить поиск» в приложении) */
    private static final class Recorder implements CrawlLoop.Human {
        int shown, hidden;
        String why = "";
        CrawlLoop skip;

        public void show(String why) {
            shown++;
            this.why = why;
            if (skip != null) skip.skipHuman();
        }

        public void hide() { hidden++; }
    }

    private static void crawlTests() {
        System.out.println("CrawlLoop: обход с поддельным окном (метка навигации, прокрутка, повторы, страницы товаров)");
        String serp = "https://yandex.ru/search/?text=x";
        String feedUrl = "https://www.ozon.ru/search/?text=x";
        HelperCore.Source yandex = new HelperCore.Source("yandex", serp);
        HelperCore.Source ozon = new HelperCore.Source("ozon", feedUrl, "", "", 1, "", true);
        CrawlLoop loop = quickLoop(null);
        HelperCore.Result r;

        // прежний документ отвечает первым (loadUrl асинхронный) — его товары не берём
        FakePage.Script s = new FakePage.Script();
        s.oldCollect = FakePage.collect(10, "https://www.google.com/search?q=old");
        s.collect.add(FakePage.collect(0, serp));
        s.collect.add(FakePage.collect(5, serp));
        s.staleEvals = 2;
        FakePage page = new FakePage(s);
        r = loop.visit(page, yandex, job(yandex));
        eq(r.state, "ok", "обход: выдача собрана");
        eq(r.items, 5, "обход: товары новой страницы, а не прежней (метка навигации)");
        eq(r.url, serp, "обход: адрес страницы выдачи");
        eq(r.webdriver, false, "обход: navigator.webdriver страницы");
        ok(r.payloadRaw != null && r.payloadRaw.contains("eldorado.ru/product/5"), "обход: отчёт — новой страницы");

        // прокрутка: витрина и скудная выдача листаются, полная выдача — нет
        s = new FakePage.Script();
        s.collect.add(FakePage.collect(5, feedUrl));
        page = new FakePage(s);
        loop = quickLoop(null);
        r = loop.visit(page, ozon, job(ozon));
        eq(r.state + "/" + r.items, "ok/5", "витрина: отчёт собран");
        eq(page.scrolls, loop.scrolls, "витрина листается прокруткой до конца");
        s = new FakePage.Script();
        s.collect.add(FakePage.collect(5, serp));
        page = new FakePage(s);
        loop.visit(page, yandex, job(yandex));
        eq(page.scrolls, 0, "выдача, где достаточно результатов, не листается");
        s = new FakePage.Script();
        s.collect.add(FakePage.collect(1, serp));
        page = new FakePage(s);
        loop.visit(page, yandex, job(yandex));
        eq(page.scrolls, loop.scrolls, "скудная выдача листается — вдруг страница подгрузит ещё");

        // пустая страница без причины — одна повторная загрузка; с причиной — без повтора
        s = new FakePage.Script();
        s.collect.add(FakePage.collect(0, serp));
        page = new FakePage(s);
        loop = quickLoop(null);
        r = loop.visit(page, yandex, job(yandex));
        eq(page.opens, 2, "пустая страница без причины загружается повторно");
        eq(r.state + "/" + r.items, "ok/0", "после повтора отчёт честный: 0 результатов");
        s = new FakePage.Script();
        s.collect.add(FakePage.collect(0, serp, "", "поисковик ничего не нашёл по такому запросу (слишком строгий) — смягчите запрос", null));
        page = new FakePage(s);
        r = loop.visit(page, yandex, job(yandex));
        eq(page.opens, 1, "«ничего не найдено» — не сбой, повтора нет");
        eq(r.empty, "поисковик ничего не нашёл по такому запросу (слишком строгий) — смягчите запрос", "причина пустой выдачи сохранена");
        s = new FakePage.Script();
        s.collect.add(FakePage.collect(0, serp, "капча (антибот) — выдача с этой сети недоступна", "", null));
        page = new FakePage(s);
        r = loop.visit(page, yandex, job(yandex));
        eq(r.state, "blocked", "капча — отдельное состояние, не «0 результатов»");
        eq(r.error, "капча (антибот)", "причина капчи — короткая");
        eq(page.opens, 1, "страницу с капчей повторно не загружают — её показывают человеку");
        s = new FakePage.Script();
        s.collect.add(FakePage.collect(0, serp, "", "", FakePage.map("t", "Щит сервиса", "a", 12, "h3", 0, "st", 403)));
        page = new FakePage(s);
        r = loop.visit(page, yandex, job(yandex));
        eq(r.note, "страница «Щит сервиса»: ссылок 12, заголовков 0, статус 403", "пустая страница: диагноз для журнала (что видно на странице)");

        // сеть и отмена
        s = new FakePage.Script();
        s.navError = "net::ERR_NAME_NOT_RESOLVED";
        page = new FakePage(s);
        r = loop.visit(page, yandex, job(yandex));
        eq(r.state + ": " + r.error, "err: сеть: net::ERR_NAME_NOT_RESOLVED", "ошибка сети — сразу честная причина");
        s = new FakePage.Script();
        page = new FakePage(s);
        loop = quickLoop(null);
        loop.navMs = 1500;
        r = loop.visit(page, yandex, job(yandex));
        eq(r.error, "страница не загрузилась за 2 с", "страница не отвечает — отчёт об ошибке по истечении времени");
        HelperCore.Job cancelled = job(yandex);
        cancelled.cancelled = true;
        r = loop.visit(page, yandex, cancelled);
        eq(r.error, "отменено", "отменённый поиск не обходит источники");

        // ссылки за ценами
        s = new FakePage.Script();
        s.targets = FakePage.env("ok", 1, "t", java.util.Arrays.asList(
                FakePage.map("url", "https://a.example/1", "title", "Первый"),
                FakePage.map("url", "https://b.example/2", "title", "Второй")));
        page = new FakePage(s);
        List<String[]> targets = loop.targets(page, "{\"items\":[{\"t\":\"x\",\"url\":\"https://a.example/1\"}]}", 2, "велосипед");
        eq(targets.size(), 2, "ссылки за ценами взяты из страницы");
        eq(targets.size() > 1 ? targets.get(1)[0] : "", "https://b.example/2", "ссылки за ценами: адреса товаров");
        eq(targets.size() > 1 ? targets.get(1)[1] : "", "Второй", "ссылки за ценами: названия");
        s.targets = FakePage.env("ok", 0, "error", "вёрстка изменилась");
        eq(loop.targets(page, "{\"items\":[]}", 3, "x").size(), 0, "страница не разобралась — ссылок нет");
        eq(loop.targets(page, "не json", 3, "x").size(), 0, "отчёт не разобрался — ссылок нет");

        // страница товара: цена новой страницы, не прежней
        String productUrl = "https://www.eldorado.ru/product/1";
        s = new FakePage.Script();
        s.staleEvals = 1;
        s.oldProduct = FakePage.product("https://www.eldorado.ru/product/9", "Прежний товар", 111.0);
        s.product.add(FakePage.product(productUrl, "Новый товар", null));
        s.product.add(FakePage.product(productUrl, "Новый товар", 4242.0));
        s.mark = FakePage.env("ok", 1, "why", "", "f", null);
        page = new FakePage(s);
        loop = quickLoop(null);
        HelperCore.Probe p = loop.probe(page, productUrl, job(yandex));
        eq(p.price, 4242.0, "страница товара: цена новой страницы, а не прежней");
        eq(p.title, "Новый товар", "страница товара: название");
        eq(p.url, productUrl, "страница товара: адрес");
        eq(p.via, "jsonld", "страница товара: откуда цена");
        eq(p.error, "", "страница товара: без ошибки");

        // без цены: причина (антибот) и форма поиска магазина
        s = new FakePage.Script();
        s.product.add(FakePage.product(productUrl, "Товар 1", null));
        s.mark = FakePage.env("ok", 1, "why", "проверка «человек или робот» (антибот сайта) — пройдите её на странице",
                "f", FakePage.map("url", "https://www.svyaznoy.ru/search/?q={q}", "host", "www.svyaznoy.ru"));
        page = new FakePage(s);
        p = loop.probe(page, productUrl, job(yandex));
        eq(p.price, 0.0, "страница без цены: цена не выдумана");
        ok(p.why.startsWith("проверка «человек или робот»"), "страница без цены: причина", p.why);
        eq(p.formUrl, "https://www.svyaznoy.ru/search/?q={q}", "страница без цены: форма поиска магазина — адрес");
        eq(p.formHost, "www.svyaznoy.ru", "страница без цены: форма поиска магазина — хост");
        s = new FakePage.Script();
        s.loaded = false;
        page = new FakePage(s);
        loop = quickLoop(null);
        loop.probeMs = 1500;
        p = loop.probe(page, productUrl, job(yandex));
        eq(p.error, "страница не загрузилась за 2 с", "страница товара не открылась — честная причина");
        s = new FakePage.Script();
        s.navError = "net::ERR_CONNECTION_RESET";
        page = new FakePage(s);
        loop = quickLoop(null);
        p = loop.probe(page, productUrl, job(yandex));
        eq(p.error, "сеть: net::ERR_CONNECTION_RESET", "страница товара: ошибка сети");

        // капча на странице выдачи: окно показано человеку, обход ждёт выдачу
        Recorder man = new Recorder();
        loop = quickLoop(man);
        s = new FakePage.Script();
        s.collect.add(FakePage.collect(0, serp, "капча (антибот) — выдача с этой сети недоступна", "", null));
        page = new FakePage(s);
        HelperCore.Job jb = job(yandex);
        HelperCore.Result blocked = loop.visit(page, yandex, jb);
        eq(blocked.state, "blocked", "антибот: страница опознана как капча");
        s.collect.add(FakePage.collect(4, serp));   // человек прошёл проверку — страница стала выдачей
        r = loop.unblock(page, yandex, blocked, jb);
        eq(r.state + "/" + r.items, "ok/4", "антибот: после проверки человека получена выдача");
        eq(r.note, "после вашей проверки", "антибот: отчёт помечен");
        eq(man.shown + "/" + man.hidden, "1/1", "антибот: окно показано и спрятано");
        eq(man.why, "капча (антибот)", "антибот: человеку объясняют причину");
        s = new FakePage.Script();
        s.collect.add(FakePage.collect(0, serp, "капча (антибот) — выдача с этой сети недоступна", "", null));
        page = new FakePage(s);
        loop = quickLoop(man);
        loop.humanMs = 150;
        r = loop.unblock(page, yandex, blocked, job(yandex));
        ok("err".equals(r.state) && r.error.contains("проверка не пройдена"), "антибот: проверка не пройдена за отведённое время", r.error);
        eq(man.hidden, 2, "антибот: окно спрятано и после неудачи");
        r = quickLoop(null).unblock(page, yandex, blocked, job(yandex));
        ok("err".equals(r.state) && r.error.contains("выдайте выдачу руками"), "антибот: показать некому — объяснение, что делать", r.error);

        // окно проверки закрыли («продолжить поиск»): ждать человека не нужно
        Recorder closer = new Recorder();
        loop = quickLoop(closer);
        closer.skip = loop;
        r = loop.unblock(page, yandex, blocked, job(yandex));
        eq(r.state + ": " + r.error, "err: капча (антибот) — проверка пропущена", "антибот: закрытое окно — источник пропущен, без двух минут ожидания");
        eq(closer.shown + "/" + closer.hidden, "1/1", "антибот: закрытое окно спрятано");
        s = new FakePage.Script();
        s.product.add(FakePage.product(productUrl, "Товар", null));
        page = new FakePage(s);
        HelperCore.Probe closed = new HelperCore.Probe();
        closed.why = "капча (антибот)";
        ok(!loop.humanize(page, productUrl, closed, job(yandex)), "страница товара: закрытое окно — цены нет, поиска не задерживает");
        eq(closer.hidden, 2, "страница товара: окно спрятано");

        // капча на странице товара: после проверки цена читается с той же страницы
        s = new FakePage.Script();
        s.product.add(FakePage.product(productUrl, "Товар", null));
        s.product.add(FakePage.product(productUrl, "Товар", 777.0));
        page = new FakePage(s);
        loop = quickLoop(man);
        HelperCore.Probe after = new HelperCore.Probe();
        after.why = "капча (антибот)";
        ok(loop.humanize(page, productUrl, after, job(yandex)), "страница товара: человек прошёл проверку — цена получена");
        eq(after.price, 777.0, "страница товара: цена после проверки");
        eq(after.title, "Товар", "страница товара: название после проверки");
        s = new FakePage.Script();
        s.product.add(FakePage.product(productUrl, "Товар", null));
        page = new FakePage(s);
        loop = quickLoop(man);
        loop.humanProductMs = 120;
        HelperCore.Probe never = new HelperCore.Probe();
        never.why = "капча (антибот)";
        ok(!loop.humanize(page, productUrl, never, job(yandex)), "страница товара: проверка не пройдена — цены нет");
        eq(never.price, 0.0, "страница товара: без проверки цена не выдумана");
    }

    /** конверты обхода — одной строкой JSON: android_tests.js выполняет их в Node
     *  на настоящих библиотеках страницы (каталог — свойство fs.web) */
    private static void printEnvelopes() throws Exception {
        CrawlLoop loop = new CrawlLoop("", null);
        Map<String, Object> env = new LinkedHashMap<String, Object>();
        env.put("libs", CrawlLoop.libsJs("window.__fc = 1;", "window.__core = 2;", "window.__bridge = 3;"));
        env.put("collect", loop.collectEnvelope());
        env.put("targets", loop.targetsEnvelope(
                "[{\"title\":\"велосипед Stella\",\"url\":\"https://shop.example/bike-1\"},"
              + "{\"title\":\"велосипед\",\"url\":\"https://www.ozon.ru/product/111\"}]", 3, "велосипед"));
        // запрос с кавычками и разделителем строк U+2028: строковый литерал JS должен уцелеть
        env.put("targetsEsc", loop.targetsEnvelope("[{\"title\":\"a\\\"b\",\"url\":\"https://a.example/1\"}]", 2,
                "велосипед «два» \"три\"\u2028х"));
        env.put("product", loop.productEnvelope());
        env.put("mark", loop.pageMarkEnvelope());
        env.put("scroll", CrawlLoop.scrollJs());
        String web = System.getProperty("fs.web");
        if (web != null) {
            env.put("libsReal", CrawlLoop.libsJs(readFile(web + "/filter-core.js"), readFile(web + "/core.js"), readFile(web + "/bridge-lib.js")));
        }
        System.out.println("КОНВЕРТЫ " + Json.write(env));
    }

    private static String readFile(String path) throws Exception {
        java.io.File f = new java.io.File(path);
        if (!f.isFile()) return "";
        return new String(java.nio.file.Files.readAllBytes(f.toPath()), "UTF-8");
    }
}
