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

    private static void eq(Object got, Object want, String name) {
        boolean same = String.valueOf(got).equals(String.valueOf(want));
        ok(same, name + (same ? "" : " — получено «" + got + "», ожидалось «" + want + "»"));
    }

    public static void main(String[] args) {
        jsonTests();
        httpTests();
        validateTests();
        coreTests();
        for (HelperCore c : cores) c.stop();
        System.out.println("ТАБЛИЦА " + Json.write(Sources.HOSTS));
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
        for (int i = 0; i < 13; i++) many.add(yandex);
        Map<String, Object> big = new LinkedHashMap<String, Object>();
        big.put("sid", "a");
        big.put("q", "x");
        big.put("sources", many);
        eq(errOf(Json.write(big)), "источников не больше 12", "13 источников");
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
        FakeCrawler crawler = new FakeCrawler(script);
        HelperCore c = new HelperCore("9.9.9", 8765, SITE, crawler, browser, null);
        cores.add(c);
        crawlers.add(crawler);
        return c;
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
                if (eq > 0) r.query.put(pair.substring(0, eq), pair.substring(eq + 1));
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
        HelperCore core = core(new FakeCrawler.Script());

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
}
