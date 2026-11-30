package io.github.judgedikirsanovdotcom.youmarket;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/**
 * HelperCore — вся логика помощника, кроме обхода источников: та же, что в
 * настольном apps/helper/helper.js, слово в слово по ответам и смыслу.
 *
 * Что делает:
 *   • раздаёт страницу приложения — те же поиск и карточки, что на сайте
 *     (файлы из assets, UiFiles): «/» — index.html, файлы страницы — по именам,
 *     страница состояния — «/status»;
 *   • проверяет запрос /search (sid, запрос, адреса источников — адрес обязан
 *     принадлежать своему источнику по таблице хостов);
 *   • держит поиски: по одному за раз, новый поиск заменяет текущий, тот же sid
 *     повторно не перезапускается; отчёты отдаются по GET /job/<sid>?after=N;
 *   • отвечает на /ping, /cancel, /shutdown (кнопка «закрыть» в приложении);
 *   • защиту — как в настольном: имя хоста только петля (127.0.0.1, localhost),
 *     CORS для сайта и страницы приложения (тот же адрес), тело только JSON
 *     и не больше 64 КБ.
 *
 * Обход источников — отдельно (Crawler): настольный помощник водит браузер по
 * CDP, Android — системный WebView. Обход запускается на одном рабочем потоке,
 * поэтому HTTP-сервер отвечает сразу (202), а страница опрашивает /job.
 */
public final class HelperCore {

    // ---- модель -----------------------------------------------------------------------

    public static final class Source {
        public final String id;
        public final String url;

        public Source(String id, String url) { this.id = id; this.url = url; }
    }

    public static final class Result {
        public final String state;      // "ok" | "err"
        public int seq;                 // назначается при добавлении в поиск
        public String id;              // источник (id), назначается вместе с seq
        public final long ms;
        public final String error;      // err
        public final String payloadRaw; // ok: JSON отчёта страницы, как есть
        public final String url;        // ok: адрес лучшей страницы
        public final int items;         // ok: сколько товаров в отчёте
        public final boolean loaded;    // ok: дождались события загрузки
        public final Boolean webdriver; // ok: navigator.webdriver на странице

        private Result(String state, long ms, String error, String payloadRaw, String url, int items, boolean loaded, Boolean webdriver) {
            this.state = state;
            this.ms = ms;
            this.error = error;
            this.payloadRaw = payloadRaw;
            this.url = url;
            this.items = items;
            this.loaded = loaded;
            this.webdriver = webdriver;
        }

        public static Result ok(String payloadRaw, String url, int items, long ms, boolean loaded, Boolean webdriver) {
            return new Result("ok", ms, null, payloadRaw, url, items, loaded, webdriver);
        }

        public static Result err(String error, long ms) {
            return new Result("err", ms, error == null ? "" : error, null, null, 0, false, null);
        }
    }

    public static final class Job {
        public final String sid;
        public final String q;
        public final List<Source> sources;
        public int seq;
        public final List<Result> results = new ArrayList<Result>();
        public int done, failed;
        public volatile boolean running = true;
        public volatile boolean cancelled;
        public volatile String current = "";
        public volatile String why = "";
        public volatile String error = "";
        public volatile long finishedAt = 0;

        Job(String sid, String q, List<Source> sources) {
            this.sid = sid;
            this.q = q;
            this.sources = sources;
        }
    }

    /** один источник: вернуть отчёт. Вызывается на рабочем потоке, по очереди. */
    public interface Crawler {
        Result visit(Source src, Job job);
    }

    /** браузер для /ping: Android — системный WebView, настольный — Chrome/Edge/Brave */
    public interface Browser {
        boolean ok();

        String name();

        String version();

        String error();
    }

    public interface Logger {
        void log(String message, boolean warn);
    }

    /** файлы страницы приложения (assets): по имени — текст или null. */
    public interface UiFiles {
        String get(String name);
    }

    /** остановка помощника изнутри: кнопка «закрыть» в приложении (POST /shutdown). */
    public interface Stopper {
        void shutdown();
    }

    // ---- настройки, как в настольном помощнике -----------------------------------------

    public static final int DEFAULT_PORT = 8765;
    public static final int MAX_SOURCES = 12;
    public static final int JOBS_KEEP = 4;                // сколько последних поисков помнит помощник
    public static final long JOB_TTL_MS = 10L * 60 * 1000;// и как долго страницу ещё ждут отчёты
    public static final int PAUSE_MS = 1500;              // пауза между источниками
    public static final int PAUSE_JITTER = 600;           // …с небольшой непостоянной добавкой
    public static final long STOP_WAIT_MS = 8000;

    static final Pattern SID_RE = Pattern.compile("^[A-Za-z0-9_-]{1,64}$");

    // файлы страницы приложения — те же, что раздаёт настольный помощник (apps/web)
    public static final String[] UI_FILES = { "index.html", "app.js", "bridge-lib.js", "filter-core.js",
                                              "core.js", "planner.js", "shuttle.js", "channels.js", "version.json" };

    private final String version;
    private final int port;
    private final String site;
    private final Crawler crawler;
    private final Browser browser;
    private final Logger logger;
    private final UiFiles ui;          // null — страницы приложения нет (только API)
    private final Stopper stopper;     // null — кнопку «закрыть» некому обслужить
    private final Object lock = new Object();
    private final Map<String, Job> jobs = new LinkedHashMap<String, Job>();
    private final List<String> order = new ArrayList<String>();
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final List<String[]> lines = new ArrayList<String[]>(); // {текст, класс} — для страницы человека
    private final Random random = new Random();
    private volatile Job current = null;

    public HelperCore(String version, int port, String siteOrigin, Crawler crawler, Browser browser, Logger logger) {
        this(version, port, siteOrigin, crawler, browser, logger, null, null);
    }

    public HelperCore(String version, int port, String siteOrigin, Crawler crawler, Browser browser, Logger logger,
                      UiFiles ui, Stopper stopper) {
        this.version = version == null ? "" : version;
        this.port = port;
        this.site = siteOrigin;
        this.crawler = crawler;
        this.browser = browser;
        this.logger = logger;
        this.ui = ui;
        this.stopper = stopper;
    }

    // ---- журнал -----------------------------------------------------------------------

    void log(String message, boolean warn) {
        String line = "[" + time() + "] " + message;
        synchronized (lines) {
            lines.add(new String[]{line, warn ? "warn" : ""});
            while (lines.size() > 40) lines.remove(0);
        }
        if (logger != null) logger.log(message, warn);
    }

    private static String time() {
        return String.format(Locale.US, "%1$tH:%1$tM:%1$tS", System.currentTimeMillis());
    }

    // ---- проверка запроса /search ------------------------------------------------------

    /** ошибку возвращает сообщением, успех — null; готовый поиск — в out[0]. */
    public String validateSearch(Map<String, Object> body, List<Source> out) {
        if (body == null) return "тело запроса — объект JSON";
        String sid = body.get("sid") == null ? "" : String.valueOf(body.get("sid"));
        if (!SID_RE.matcher(sid).matches()) return "sid — 1–64 знака [A-Za-z0-9_-]";
        String q = body.get("q") == null ? "" : String.valueOf(body.get("q"));
        if (q.length() > 500) q = q.substring(0, 500);
        Object raw = body.get("sources");
        if (!(raw instanceof List) || ((List<?>) raw).isEmpty()) return "sources — непустой массив";
        List<?> list = (List<?>) raw;
        if (list.size() > MAX_SOURCES) return "источников не больше " + MAX_SOURCES;
        List<String> seen = new ArrayList<String>();
        for (Object o : list) {
            String id = "", url = "";
            if (o instanceof Map) {
                Map<?, ?> s = (Map<?, ?>) o;
                id = s.get("id") == null ? "" : String.valueOf(s.get("id"));
                url = s.get("url") == null ? "" : String.valueOf(s.get("url"));
            }
            if (!Sources.known(id)) return "источник «" + id + "» помощнику не известен";
            if (seen.contains(id)) continue;        // тот же источник дважды — один раз
            seen.add(id);
            java.net.URL u;
            try { u = new java.net.URL(url); }
            catch (java.net.MalformedURLException e) { return id + ": адрес не разбирается"; }
            String proto = u.getProtocol();
            if (!"http".equals(proto) && !"https".equals(proto)) return id + ": адрес не http(s)";
            if (u.getUserInfo() != null) return id + ": адрес с логином и паролем не принимается";
            String host = u.getHost();
            if (!id.equals(Sources.byHost(host))) return id + ": адрес не принадлежит этому источнику (" + host + ")";
            String href = u.toString();
            out.add(new Source(id, href.length() > 4000 ? href.substring(0, 4000) : href));
        }
        if (out.isEmpty()) return "sources — непустой массив";
        return null;
    }

    // ---- поиски ------------------------------------------------------------------------

    /** новый поиск: тот же sid уже есть — он и возвращается; чужой текущий — заменяется. */
    Job startJob(String sid, String q, List<Source> sources) {
        synchronized (lock) {
            sweep();
            Job old = jobs.get(sid);
            if (old != null) return old;
            Job job = new Job(sid, q, sources);
            jobs.put(sid, job);
            order.add(sid);
            if (current != null && current.running) cancelJob(current, "заменён новым поиском");
            current = job;
            final Job f = job;
            worker.submit(new Runnable() {
                public void run() { runJob(f); }
            });
            while (order.size() > JOBS_KEEP) {
                String gone = order.remove(0);
                jobs.remove(gone);
            }
            return job;
        }
    }

    void cancelJob(Job job, String why) {
        if (job == null || job.cancelled) return;
        job.cancelled = true;
        job.why = why == null ? "" : why;
    }

    private void runJob(Job job) {
        long t0 = System.currentTimeMillis();
        try {
            StringBuilder names = new StringBuilder();
            for (Source s : job.sources) {
                if (names.length() > 0) names.append(" → ");
                names.append(Sources.name(s.id));
            }
            log("поиск " + job.sid + ": обхожу " + names, false);
            for (int i = 0; i < job.sources.size(); i++) {
                if (job.cancelled) break;
                Source src = job.sources.get(i);
                job.current = src.id;
                Result r;
                try { r = crawler.visit(src, job); }
                catch (Exception e) { r = Result.err("помощник: " + e.getMessage(), System.currentTimeMillis() - t0); }
                log("  " + Sources.name(src.id) + ": " + describeResult(r), "err".equals(r.state));
                // самопроверка: поисковики не должны видеть в помощнике автоматику
                if (i == 0 && r.webdriver != null)
                    log(r.webdriver ? "браузер для сайтов выглядит как автоматизация (navigator.webdriver = true)"
                                    : "браузер для сайтов выглядит как обычный (navigator.webdriver = false)", r.webdriver);
                if (r.error != null && r.error.length() > 200) r = Result.err(r.error.substring(0, 200), r.ms);
                pushResult(job, src.id, r);
                if (i < job.sources.size() - 1 && !job.cancelled) pause(job);
            }
        } finally {
            failRest(job);
            job.running = false;
            job.finishedAt = System.currentTimeMillis();
            log("поиск " + job.sid + " завершён за " + String.format(Locale.US, "%.1f", (job.finishedAt - t0) / 1000.0) + " с: " + summarize(job), false);
        }
    }

    void pushResult(Job job, String id, Result r) {
        synchronized (lock) {
            job.seq++;
            r.seq = job.seq;
            r.id = id;
            job.results.add(r);
            if ("ok".equals(r.state)) job.done++;
            else job.failed++;
        }
    }

    /** отчёты источников, до которых поиск не дошёл (отмена, сбой обхода) */
    private void failRest(Job job) {
        synchronized (lock) {
            for (Source s : job.sources) {
                boolean have = false;
                for (Result r : job.results) if (r.id != null && r.id.equals(s.id)) { have = true; break; }
                if (!have) {
                    job.seq++;
                    Result err = Result.err(job.cancelled ? "отменено" : (job.error.isEmpty() ? "источник не обработан" : "помощник: " + job.error), 0);
                    err.seq = job.seq;
                    err.id = s.id;
                    job.results.add(err);
                    job.failed++;
                }
            }
        }
    }

    // пауза между источниками — с добавкой, чтобы заходы не шли строго по расписанию
    private void pause(Job job) {
        long left = PAUSE_MS + (long) (random.nextDouble() * PAUSE_JITTER);
        while (left > 0 && !job.cancelled) {
            long step = Math.min(200, left);
            sleep(step);
            left -= step;
        }
    }

    private static void sleep(long ms) {
        try { Thread.sleep(ms); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    // старые завершённые поиски никто уже не читает
    private void sweep() {
        long now = System.currentTimeMillis();
        synchronized (lock) {
            Iterator<Map.Entry<String, Job>> it = jobs.entrySet().iterator();
            while (it.hasNext()) {
                Job j = it.next().getValue();
                if (!j.running && j.finishedAt > 0 && now - j.finishedAt > JOB_TTL_MS) {
                    order.remove(j.sid);
                    it.remove();
                }
            }
        }
    }

    /** ответ GET /job/<sid>: вид поиска для страницы */
    public Map<String, Object> jobView(Job job, long after) {
        synchronized (lock) {
            Map<String, Object> m = new LinkedHashMap<String, Object>();
            m.put("sid", job.sid);
            m.put("running", job.running);
            m.put("total", job.sources.size());
            m.put("done", job.done);
            m.put("failed", job.failed);
            m.put("finished", job.finishedAt > 0);
            m.put("current", job.current);
            List<Object> rows = new ArrayList<Object>();
            for (Result r : job.results) {
                if (r.seq <= after) continue;
                Map<String, Object> row = new LinkedHashMap<String, Object>();
                row.put("seq", r.seq);
                row.put("id", r.id);
                row.put("state", r.state);
                if ("ok".equals(r.state)) {
                    row.put("payload", r.payloadRaw == null ? null : new Json.Raw(r.payloadRaw));
                    row.put("url", r.url);
                    row.put("items", r.items);
                    row.put("loaded", r.loaded);
                    row.put("webdriver", r.webdriver);
                } else {
                    row.put("error", r.error);
                }
                row.put("ms", r.ms);
                rows.add(row);
            }
            m.put("results", rows);
            return m;
        }
    }

    public Map<String, Object> ping() {
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("fsHelper", true);
        m.put("v", version);
        m.put("port", port);
        m.put("app", uiAvailable());   // страница приложения раздаётся с этого же адреса
        Map<String, Object> b = new LinkedHashMap<String, Object>();
        if (browser != null && browser.ok()) {
            b.put("ok", true);
            b.put("name", browser.name());
            String v = browser.version();
            b.put("version", v == null || v.isEmpty() ? null : v);
        } else {
            b.put("ok", false);
            b.put("error", browser == null ? "не найден браузер" : (browser.error() == null ? "не найден браузер" : browser.error()));
        }
        m.put("browser", b);
        m.put("running", current != null && current.running);
        m.put("update", null);
        return m;
    }

    // ---- HTTP -------------------------------------------------------------------------

    /** Разрешён ли origin: сайт, страница приложения (тот же адрес) или адрес из настроек. */
    boolean originAllowed(String origin) {
        if (origin == null || origin.isEmpty()) return false;
        if (origin.equals(site)) return true;
        // страница приложения, которую этот же сервер и раздаёт (WebView)
        return origin.equals("http://127.0.0.1:" + port) || origin.equals("http://localhost:" + port)
                || origin.equals("http://[::1]:" + port);
    }

    /** есть ли страница приложения (assets): если есть, «/» отдаёт её, статус — «/status» */
    public boolean uiAvailable() {
        return ui != null && ui.get("index.html") != null;
    }

    private String uiFile(String name) {
        if (ui == null) return null;
        for (String u : UI_FILES) if (u.equals(name)) return ui.get(name);   // только известные файлы
        return null;
    }

    private static String uiType(String name) {
        if (name.endsWith(".html")) return "text/html; charset=utf-8";
        if (name.endsWith(".js")) return "text/javascript; charset=utf-8";
        return "application/json; charset=utf-8";
    }

    private boolean hostOk(String host) {
        return ("127.0.0.1:" + port).equals(host) || ("localhost:" + port).equals(host) || ("[::1]:" + port).equals(host);
    }

    /** один HTTP-запрос → один ответ. Здесь все коды и тексты настольного помощника. */
    public Http.Response handle(Http.Request r) {
        String origin = r.header("origin");
        boolean cors = originAllowed(origin);
        // имя хоста — только петля: защита от подмены DNS
        if (!hostOk(r.header("host"))) return jsonReply(403, "{\"error\":\"Host должен быть 127.0.0.1 или localhost\"}", origin);
        if ("OPTIONS".equals(r.method)) {
            if (!cors) return jsonReply(403, "{\"error\":\"origin не разрешён\"}", origin);
            Http.Response o = new Http.Response(204, null, new byte[0]);
            o.headers.put("Access-Control-Allow-Origin", origin);
            o.headers.put("Vary", "Origin");
            o.headers.put("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
            o.headers.put("Access-Control-Allow-Headers", "Content-Type");
            o.headers.put("Access-Control-Max-Age", "600");
            return o;
        }
        if ("GET".equals(r.method)) {
            if (origin != null && !origin.isEmpty() && !cors) return jsonReply(403, "{\"error\":\"origin не разрешён\"}", origin);
            if ("/ping".equals(r.path)) return jsonReply(200, Json.write(ping()), origin);
            if ("/".equals(r.path)) {
                // «/» — страница приложения (те же поиск и карточки, что на сайте);
                // страница состояния переехала на /status
                String page = uiFile("index.html");
                if (page == null) page = humanPage();
                Http.Response resp = Http.html(200, page);
                if (cors) {
                    resp.headers.put("Access-Control-Allow-Origin", origin);
                    resp.headers.put("Vary", "Origin");
                }
                return resp;
            }
            if ("/status".equals(r.path)) {
                Http.Response page = Http.html(200, humanPage());
                if (cors) {
                    page.headers.put("Access-Control-Allow-Origin", origin);
                    page.headers.put("Vary", "Origin");
                }
                return page;
            }
            String file = r.path.length() > 1 ? uiFile(r.path.substring(1)) : null;
            if (file != null) {
                Http.Response page = new Http.Response(200, uiType(r.path.substring(1)), file.getBytes(Http.UTF8));
                if (cors) {
                    page.headers.put("Access-Control-Allow-Origin", origin);
                    page.headers.put("Vary", "Origin");
                }
                return page;
            }
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("^/job/([A-Za-z0-9_-]{1,64})$").matcher(r.path);
            if (m.matches()) {
                Job job;
                synchronized (lock) { job = jobs.get(m.group(1)); }
                if (job == null) return jsonReply(404, "{\"error\":\"поиск не найден — помощник, возможно, перезапускался\"}", origin);
                long after = 0;
                try { after = Long.parseLong(r.query.containsKey("after") ? r.query.get("after") : "0"); }
                catch (NumberFormatException ignored) { after = 0; }
                return jsonReply(200, Json.write(jobView(job, after)), origin);
            }
            return jsonReply(404, "{\"error\":\"нет такого адреса\"}", origin);
        }
        if ("POST".equals(r.method)) {
            if (!cors) return jsonReply(403, "{\"error\":\"origin не разрешён\"}", origin);
            // только JSON: «простой» запрос из чужой вкладки без предзапроса не пройдёт
            String type = r.header("content-type");
            if (type == null || !type.toLowerCase(Locale.ROOT).startsWith("application/json"))
                return jsonReply(415, "{\"error\":\"нужен Content-Type: application/json\"}", origin);
            if (r.bodyOver) return jsonReply(413, "{\"error\":\"тело запроса больше 64 КБ\"}", origin);
            Object parsed;
            try { parsed = Json.parse(r.bodyText()); }
            catch (Json.JsonError e) { return jsonReply(400, "{\"error\":\"тело — не JSON\"}", origin); }
            if (!(parsed instanceof Map)) return jsonReply(400, errJson("тело запроса — объект JSON"), origin);
            @SuppressWarnings("unchecked") Map<String, Object> body = (Map<String, Object>) parsed;
            if ("/search".equals(r.path)) {
                List<Source> sources = new ArrayList<Source>();
                String err = validateSearch(body, sources);
                if (err != null) return jsonReply(400, errJson(err), origin);
                String sid = String.valueOf(body.get("sid"));
                String q = String.valueOf(body.get("q") == null ? "" : body.get("q"));
                Job job = startJob(sid, q, sources);
                return jsonReply(202, "{\"sid\":" + Json.write(job.sid) + ",\"accepted\":true,\"total\":" + job.sources.size() + "}", origin);
            }
            if ("/cancel".equals(r.path)) {
                String sid = body.get("sid") == null ? "" : String.valueOf(body.get("sid"));
                Job job;
                synchronized (lock) { job = jobs.get(sid); }
                boolean had = job != null;
                if (job != null) cancelJob(job, "отменён страницей");
                return jsonReply(200, "{\"cancelled\":" + had + "}", origin);
            }
            if ("/shutdown".equals(r.path)) {
                // кнопка «закрыть» в приложении: останавливаемся после ответа
                final Stopper s = stopper;
                if (s != null) new Thread(new Runnable() {
                    public void run() {
                        try { Thread.sleep(150); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                        s.shutdown();
                    }
                }, "you-market-shutdown").start();
                return jsonReply(200, "{\"stopping\":true}", origin);
            }
            return jsonReply(404, "{\"error\":\"нет такого адреса\"}", origin);
        }
        return jsonReply(405, "{\"error\":\"метод не поддерживается\"}", origin);
    }

    private static Http.Response jsonReply(int status, String json, String origin) {
        Http.Response r = Http.json(status, json);
        if (origin != null && !origin.isEmpty()) {
            r.headers.put("Access-Control-Allow-Origin", origin);
            r.headers.put("Vary", "Origin");
        }
        return r;
    }

    private static String errJson(String message) {
        return "{\"error\":" + Json.write(message) + "}";
    }

    /** страница человека: то же, что в настольном помощнике, только остановка — кнопкой в приложении */
    String humanPage() {
        Map<String, Object> p = ping();
        StringBuilder rows = new StringBuilder();
        synchronized (lines) {
            for (int i = Math.max(0, lines.size() - 12); i < lines.size(); i++) {
                String[] l = lines.get(i);
                rows.append("<div class='").append(l[1]).append("'>").append(esc(l[0])).append("</div>");
            }
        }
        @SuppressWarnings("unchecked") Map<String, Object> browserMap = (Map<String, Object>) p.get("browser");
        String browserLine;
        if (Boolean.TRUE.equals(browserMap.get("ok"))) {
            browserLine = esc(String.valueOf(browserMap.get("name"))) +
                    (browserMap.get("version") == null ? "" : " " + esc(String.valueOf(browserMap.get("version"))));
        } else browserLine = "<span class='warn'>" + esc(String.valueOf(browserMap.get("error"))) + "</span>";
        String runningText = Boolean.TRUE.equals(p.get("running")) && current != null
                ? "идёт поиск (" + esc(current.current) + ")" : "ожидаю запрос со страницы";
        return "<!doctype html><html lang='ru'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width, initial-scale=1'>" +
                "<meta http-equiv='refresh' content='5'><title>you.market — локальный помощник</title><style>" +
                "body{font:16px/1.5 system-ui,sans-serif;color:#222;background:#f3f3f3;margin:0;padding:24px;max-width:640px}" +
                "h1{font-size:20px;margin:0 0 8px}.card{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px 18px;margin-bottom:12px}" +
                ".warn{color:#a60}.muted{color:#777}code{background:#eee;padding:1px 5px;border-radius:4px}</style></head><body>" +
                "<h1>you.market — локальный помощник работает</h1>" +
                "<div class='card'>Версия <b>" + esc(String.valueOf(p.get("v"))) + "</b> · адрес <code>http://127.0.0.1:" + port + "</code><br>" +
                "Браузер: " + browserLine + "<br>" +
                "Сейчас: " + runningText + "<br>" +
                "<span class='muted'>Приложение — окно you.market на этом телефоне: поиск и карточки работают целиком на устройстве. " +
                "Сайт you.market — запасной путь. Остановка — выйти из приложения.</span></div>" +
                "<div class='card muted' style='font-size:13px;line-height:1.45'>" + (rows.length() > 0 ? rows : "журнал пуст") + "</div>" +
                "</body></html>";
    }

    private static String esc(String s) {
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }

    // ---- служебное --------------------------------------------------------------------

    private String describeResult(Result r) {
        if ("ok".equals(r.state)) return "ok: " + r.items + " за " + String.format(Locale.US, "%.1f", r.ms / 1000.0) + " с";
        return "ошибка: " + (r.error == null ? "" : r.error);
    }

    private String summarize(Job job) {
        return "отчётов " + job.done + ", ошибок " + job.failed + " из " + job.sources.size();
    }

    /** остановка: текущий поиск отменяется, рабочий поток заканчивается */
    public void stop() {
        synchronized (lock) {
            if (current != null && current.running) cancelJob(current, "помощник останавливается");
        }
        worker.shutdown();
        try { worker.awaitTermination(STOP_WAIT_MS, TimeUnit.MILLISECONDS); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    public Job currentJob() {
        synchronized (lock) { return current; }
    }

    public Job job(String sid) {
        synchronized (lock) { return jobs.get(sid); }
    }
}
