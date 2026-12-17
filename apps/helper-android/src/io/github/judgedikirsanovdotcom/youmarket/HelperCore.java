package io.github.judgedikirsanovdotcom.youmarket;

import java.io.File;
import java.io.IOException;
import java.nio.charset.Charset;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * HelperCore — вся логика помощника, кроме обхода источников: та же, что в
 * настольном apps/helper/helper.js, слово в слово по ответам и смыслу.
 *
 * Что делает:
 *   • раздаёт страницу приложения — те же поиск и карточки, что на сайте
 *     (файлы из assets, UiFiles): «/» — index.html, файлы страницы — по именам,
 *     страница состояния — «/status»;
 *   • проверяет запрос /search (sid, запрос, регион, адреса источников — адрес
 *     обязан принадлежать своему источнику по таблице хостов; магазину из
 *     реестра — его собственный хост);
 *   • держит поиски: по одному за раз, новый поиск заменяет текущий, тот же sid
 *     повторно не перезапускается; отчёты отдаются по GET /job/<sid>?after=N;
 *   • проверяет цены (3.12): по ссылкам выдачи открывает страницы товаров и
 *     берёт цену с самой страницы — карточка получает цену той страницы, на
 *     которую ссылается; каждая цена — отдельный отчёт (state:"product");
 *   • листает выдачу на две страницы (page2) и помнит магазины, у которых
 *     нашёл форму поиска, — в реестре (Registry, /registry); при запуске
 *     раз в неделю реестр обновляется по последней теме поисков и региону;
 *   • ведёт историю цен (PriceHistory, /history?url=): цены со страниц
 *     товаров и снимки Internet Archive;
 *   • отвечает на /ping (features — что умеет этот помощник), /cancel,
 *     /shutdown (кнопка «закрыть» в приложении);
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

    /** один адрес обхода: источник (страница выдачи) или магазин из реестра */
    public static final class Source {
        public final String id;
        public final String url;
        public final String host;    // магазин из реестра
        public final String name;    // …его название
        public final int page;       // страница выдачи (1 или 2)
        public final String page2;   // адрес второй страницы — зайдём, когда на первой достаточно результатов
        public final boolean feed;   // витрина: листать прокруткой

        public Source(String id, String url) { this(id, url, "", "", 1, null, false); }

        Source(String id, String url, String host, String name, int page, String page2, boolean feed) {
            this.id = id;
            this.url = url;
            this.host = host == null ? "" : host;
            this.name = name == null ? "" : name;
            this.page = page;
            this.page2 = page2 == null ? "" : page2;
            this.feed = feed;
        }
    }

    public static final class Result {
        public final String state;      // "ok" | "err" | "product" | "checked" | "verify"
        public int seq;                 // назначается при добавлении в поиск
        public String id;               // источник (id), назначается вместе с seq
        public int page = 1;            // страница выдачи
        public String host = "";        // магазин из реестра
        public String name = "";        // …его название
        public final long ms;
        public final String error;      // err / verify
        public final String payloadRaw; // ok: JSON отчёта страницы, как есть
        public final String url;        // ok: адрес лучшей страницы; product/checked: страница товара
        public final int items;         // ok: сколько товаров в отчёте
        public final boolean loaded;    // ok: дождались события загрузки
        public final Boolean webdriver; // ok: navigator.webdriver на странице
        // product / checked: товар и цена со страницы товара
        public String of = "";          // ссылка выдачи, по которой открыли страницу
        public String title = "";
        public String currency = "";
        public String img = "";
        public String via = "";         // откуда цена: jsonld | micro | og | text
        public String block = "";       // checked: почему на странице нет цены
        public double price;
        public long ts;
        public boolean available = true; // product: товар в наличии (со страницы товара)
        public long verifiedAt;          // product: когда цена подтверждена (мс)
        public long cachedMin;           // ok: выдача из кэша — возраст в минутах
        // ok без товаров: empty — «поисковик ничего не нашёл» (это не сбой разбора),
        // note — что помощник увидел на странице (для журнала)
        public String empty = "";
        public String note = "";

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

        /** цена со страницы товара */
        public static Result product(String of, String url, String title, double price, String currency, String img, String via, long ms) {
            Result r = new Result("product", ms, null, null, url, 0, true, null);
            r.of = of == null ? "" : of;
            r.title = title == null ? "" : title;
            r.price = price;
            r.currency = currency == null ? "" : currency;
            r.img = img == null ? "" : img;
            r.via = via == null ? "" : via;
            r.ts = System.currentTimeMillis();
            return r;
        }

        /** страница товара открыта, но цены в разметке не дала */
        public static Result checked(String of, String url, String title, String block, long ms) {
            Result r = new Result("checked", ms, null, null, url, 0, true, null);
            r.of = of == null ? "" : of;
            r.title = title == null ? "" : title;
            r.block = block == null ? "" : block;
            return r;
        }

        /** пустая выдача с маркерами капчи: не «0 результатов», а честная причина */
        public static Result blocked(String why, String payloadRaw, String url, long ms, boolean loaded, Boolean webdriver) {
            Result r = new Result("blocked", ms, why, payloadRaw, url, 0, loaded, webdriver);
            return r;
        }

        /** антибот: страница показана человеку, обход ждёт проверки */
        public static Result verify(String error, String of, String url, long ms) {
            Result r = new Result("verify", ms, error, null, url, 0, true, null);
            r.of = of == null ? "" : of;
            return r;
        }
    }

    public static final class Job {
        public final String sid;
        public final String q;
        public final String region;
        public final List<Source> sources;
        public int seq;
        public final List<Result> results = new ArrayList<Result>();
        public int done, failed, products, checked;
        public volatile boolean running = true;
        public volatile boolean cancelled;
        public volatile String current = "";
        public volatile String why = "";
        public volatile String error = "";
        public volatile long finishedAt = 0;
        public long verifySpent = 0;                         // сколько времени ушло на страницы товаров
        public final List<String> learned = new ArrayList<String>();   // магазины, уже записанные в реестр за этот поиск
        public boolean humanWaited;                         // страницу товара с капчей уже показывали человеку (один раз за поиск)
        public final List<String> pageClaims = new ArrayList<String>(); // какие страницы товара уже проверяли (дедуп)
        public volatile boolean pricedEnough;               // подтверждённых цен достаточно — остальное не открываем
        public boolean noEarlyStop;                         // страница просила не останавливаться рано (кнопка «ещё»)

        Job(String sid, String q, String region, List<Source> sources) {
            this.sid = sid;
            this.q = q;
            this.region = region == null ? "" : region;
            this.sources = sources;
        }
    }

    /** страница товара или главная магазина: что прочитано на странице */
    public static final class Probe {
        public String url = "";
        public String title = "";
        public double price;
        public String currency = "";
        public String img = "";
        public String via = "";          // откуда цена (jsonld | micro | og | text)
        public String why = "";          // антибот: почему на странице нет цены
        public String error = "";        // страница не открылась
        public String formUrl = "";      // форма поиска магазина
        public String formHost = "";
        public Boolean available;       // товар в наличии (null = страница не сказала)
        public long ms;

        public String block() { return why.isEmpty() ? error : why; }

        public static Probe fail(String url, String error) {
            Probe p = new Probe();
            p.url = url == null ? "" : url;
            p.error = error == null ? "" : error;
            return p;
        }
    }

    /** обход источников. Вызывается на рабочем потоке, по очереди. */
    public interface Crawler {
        /** выдача: ok, blocked (антибот — тогда помощник зовёт unblock) или err */
        Result visit(Source src, Job job);

        /** какие ссылки выдачи открыть за ценами (как человек): пары {url, title} */
        List<String[]> targets(String payloadRaw, int limit, String q) throws Exception;

        /** страница товара (цена) или главная магазина (форма поиска) */
        Probe probe(String url, Job job) throws Exception;

        /** капча на странице выдачи: показать страницу человеку и ждать выдачу
         *  (ok с пометкой «после вашей проверки»); err — показать некому или не дождались */
        Result unblock(Source src, Result blocked, Job job);

        /** капча на странице товара: показать страницу человеку и дождаться цены;
         *  true — цена получена (probe заполнен заново) */
        boolean humanize(String url, Probe probe, Job job);

        /** страницу с капчей есть кому показать (на настольном — своё окно браузера) */
        boolean human();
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

    /** папка данных помощника (реестр, история цен, последний запрос): по имени — текст или null. */
    public interface DataStore {
        String read(String name);

        void write(String name, String text);
    }

    /** остановка помощника изнутри: кнопка «закрыть» в приложении (POST /shutdown). */
    public interface Stopper {
        void shutdown();
    }

    /** папка данных на диске; пишет через временный файл — файл не остаётся наполовину записанным */
    public static final class FileStore implements DataStore {
        private final File dir;

        public FileStore(File dir) { this.dir = dir; }

        public String read(String name) {
            try {
                File f = new File(dir, name);
                return f.isFile() ? new String(Files.readAllBytes(f.toPath()), Charset.forName("UTF-8")) : null;
            } catch (IOException e) { return null; }
        }

        public void write(String name, String text) {
            try {
                if (!dir.isDirectory() && !dir.mkdirs()) return;
                File tmp = new File(dir, name + ".tmp");
                Files.write(tmp.toPath(), text.getBytes(Charset.forName("UTF-8")));
                if (!tmp.renameTo(new File(dir, name))) tmp.delete();
            } catch (IOException ignored) {
                // папка данных недоступна — реестр и история остаются в памяти
            }
        }
    }

    // ---- настройки, как в настольном помощнике -----------------------------------------

    public static final int DEFAULT_PORT = 8765;
    public static final int MAX_SOURCES = 28;              // источников и магазинов в одном поиске (как настольный помощник)
    public static final int JOBS_KEEP = 4;                 // сколько последних поисков помнит помощник
    public static final long JOB_TTL_MS = 10L * 60 * 1000; // и как долго страницу ещё ждут отчёты
    public static final int PAUSE_MS = 1500;               // пауза между источниками
    public static final int PAUSE_JITTER = 600;            // …с небольшой непостоянной добавкой
    public static final long STOP_WAIT_MS = 8000;
    public static final int PAGE2_MIN_ITEMS = 8;           // вторая страница выдачи — если на первой столько же или больше
    public static final int VERIFY_PER_SOURCE = 10;        // сколько ссылок выдачи открыть за ценами (как настольный помощник)
    public static final long VERIFY_SOURCE_MS = 30000;     // …и не дольше на один источник
    public static final long VERIFY_TOTAL_MS = 150000;     // общий лимит на страницы товаров за поиск
    public static final int REFRESH_HOSTS = 12;            // сколько новых магазинов проверяем за одно обновление реестра

    static final Pattern SID_RE = Pattern.compile("^[A-Za-z0-9_-]{1,64}$");

    // файлы страницы приложения — те же, что раздаёт настольный помощник (apps/web)
    public static final String[] UI_FILES = { "index.html", "privacy.html", "app.js", "bridge-lib.js", "filter-core.js",
                                              "core.js", "planner.js", "registry.js", "shuttle.js", "channels.js", "version.json" };

    static final String REGISTRY_FILE = "registry.json";
    static final String LAST_FILE = "last-search.json";
    static final String HISTORY_FILE = "history.json";
    static final String CACHE_FILE = "cache.json";
    static final String GEO_FILE = "geo.json";
    static final String RATES_FILE = "rates.json";
    static final String LOG_FILE = "helper.log";

    private static final Pattern HOST_RE = Pattern.compile("^https?://([^/\"'?#]+)", Pattern.CASE_INSENSITIVE);
    private static final Pattern WS_RE = Pattern.compile("\\s+");

    private final String version;
    private final int port;
    private final String site;
    private final Crawler crawler;
    private final Browser browser;
    private final Logger logger;
    private final UiFiles ui;          // null — страницы приложения нет (только API)
    private final Stopper stopper;     // null — кнопку «закрыть» некому обслужить
    private final DataStore store;     // null — без папки данных: реестр встроенный, история в памяти
    private final PriceHistory.Fetcher web;   // сетевой канал (архив, курсы, Nominatim)
    private final Object lock = new Object();
    private final Map<String, Job> jobs = new LinkedHashMap<String, Job>();
    private final List<String> order = new ArrayList<String>();
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final List<String[]> lines = new ArrayList<String[]>(); // {текст, класс} — для страницы человека
    private final Random random = new Random();
    private volatile Job current = null;
    private volatile Job registryJob = null;   // обновление реестра при запуске (поиск пользователя его прерывает)
    private Registry registry;                 // реестр магазинов (guard by lock)
    private final PriceHistory history;

    public HelperCore(String version, int port, String siteOrigin, Crawler crawler, Browser browser, Logger logger) {
        this(version, port, siteOrigin, crawler, browser, logger, null, null);
    }

    public HelperCore(String version, int port, String siteOrigin, Crawler crawler, Browser browser, Logger logger,
                      UiFiles ui, Stopper stopper) {
        this(version, port, siteOrigin, crawler, browser, logger, ui, stopper, null, null, null);
    }

    /**
     * Полный вариант: папка данных (реестр и история цен между запусками), адрес
     * архива и способ скачивания (в тестах — подделка; null — настоящий архив).
     */
    public HelperCore(String version, int port, String siteOrigin, Crawler crawler, Browser browser, Logger logger,
                      UiFiles ui, Stopper stopper, DataStore store, String archiveBase, PriceHistory.Fetcher fetcher) {
        this.version = version == null ? "" : version;
        this.port = port;
        this.site = siteOrigin;
        this.crawler = crawler;
        this.browser = browser;
        this.logger = logger;
        this.ui = ui;
        this.stopper = stopper;
        this.store = store;
        if (fetcher == null && store == null) {
            // без папки данных архив не кэшировать — история только из этого запуска
            fetcher = new PriceHistory.Fetcher() {
                public String get(String url, long ms) throws IOException { throw new IOException("архив недоступен: нет папки данных"); }
            };
        }
        this.web = fetcher;
        this.history = new PriceHistory(store, archiveBase, fetcher, logger);
        loadHistory();
        loadCache();
    }

    // ---- история запросов и статистика источников (history.json, как настольный) --------

    /** [{ts, text}] — последние 30 запросов; engines: id → {ok, err, block}. */
    private final List<Object[]> historyQ = new ArrayList<Object[]>();       // {ts, текст}
    private final Map<String, int[]> engines = new LinkedHashMap<String, int[]>(); // id → {ok, err, block}

    @SuppressWarnings("unchecked")
    private void loadHistory() {
        try {
            Object parsed = Json.parse(store == null ? null : store.read(HISTORY_FILE));
            if (parsed instanceof Map) {
                Map<String, Object> h = (Map<String, Object>) parsed;
                Object q = h.get("q");
                if (q instanceof List) {
                    for (Object e : (List<Object>) q) {
                        if (e instanceof Map) {
                            Object ts = ((Map<String, Object>) e).get("ts");
                            Object text = ((Map<String, Object>) e).get("text");
                            if (ts instanceof Number && text instanceof String)
                                historyQ.add(new Object[]{((Number) ts).longValue(), text});
                        }
                    }
                }
                Object eng = h.get("eng");
                if (eng instanceof Map) {
                    for (Map.Entry<String, Object> en : ((Map<String, Object>) eng).entrySet()) {
                        Object st = en.getValue();
                        if (st instanceof Map) {
                            int[] c = new int[3];
                            Object ok = ((Map<String, Object>) st).get("ok");
                            Object er = ((Map<String, Object>) st).get("err");
                            Object bl = ((Map<String, Object>) st).get("block");
                            if (ok instanceof Number) c[0] = ((Number) ok).intValue();
                            if (er instanceof Number) c[1] = ((Number) er).intValue();
                            if (bl instanceof Number) c[2] = ((Number) bl).intValue();
                            engines.put(en.getKey(), c);
                        }
                    }
                }
            }
        } catch (Exception ignored) { }
    }

    private void saveHistory() {
        if (store == null) return;
        List<Object> q = new ArrayList<Object>();
        for (Object[] e : historyQ) {
            Map<String, Object> row = new LinkedHashMap<String, Object>();
            row.put("ts", e[0]);
            row.put("text", e[1]);
            q.add(row);
        }
        Map<String, Object> eng = new LinkedHashMap<String, Object>();
        for (Map.Entry<String, int[]> e : engines.entrySet()) {
            Map<String, Object> st = new LinkedHashMap<String, Object>();
            st.put("ok", e.getValue()[0]);
            st.put("err", e.getValue()[1]);
            st.put("block", e.getValue()[2]);
            eng.put(e.getKey(), st);
        }
        Map<String, Object> out = new LinkedHashMap<String, Object>();
        out.put("q", q);
        out.put("eng", eng);
        store.write(HISTORY_FILE, Json.write(out));
    }

    /** записать поиск: текст наверх (дубли — один), максимум 30; статистика — по отчётам. */
    void recordSearch(String q) {
        synchronized (historyQ) {
            for (Iterator<Object[]> it = historyQ.iterator(); it.hasNext(); ) {
                if (it.next()[1].equals(q)) it.remove();
            }
            historyQ.add(0, new Object[]{System.currentTimeMillis(), q});
            while (historyQ.size() > 30) historyQ.remove(historyQ.size() - 1);
        }
        saveHistory();
    }

    /** засчитать отчёт источника (verify = капча — прошла живой человек). */
    void countEngine(String id, String state) {
        if (id == null || id.isEmpty() || "shop".equals(id)) return;
        synchronized (engines) {
            int[] c = engines.get(id);
            if (c == null) { c = new int[3]; engines.put(id, c); }
            if ("ok".equals(state)) c[0]++;
            else if ("verify".equals(state)) c[2]++;
            else c[1]++;
        }
    }

    private void saveEngines() { saveHistory(); }

    // ---- кэш конвейера (cache.json — формат настольного помощника: {feed, pages}) -------

    /** feed: «источник|запрос|страница» → {ts, r} (отчёт ok, 20 минут);
     *  pages: адрес страницы товара → {ts, r} (payload productCollect, 24 часа). */
    private final Map<String, Object> cacheFeed = new LinkedHashMap<String, Object>();
    private final Map<String, Object> cachePages = new LinkedHashMap<String, Object>();
    private static final long FEED_TTL_MS = 20L * 60 * 1000;
    private static final long PAGE_TTL_MS = 24L * 60 * 60 * 1000;

    @SuppressWarnings("unchecked")
    private void loadCache() {
        try {
            Object parsed = Json.parse(store == null ? null : store.read(CACHE_FILE));
            if (parsed instanceof Map) {
                Map<String, Object> c = (Map<String, Object>) parsed;
                long now = System.currentTimeMillis();
                Object feed = c.get("feed");
                if (feed instanceof Map) {
                    for (Map.Entry<String, Object> e : ((Map<String, Object>) feed).entrySet()) {
                        if (e.getValue() instanceof Map) {
                            Object ts = ((Map<String, Object>) e.getValue()).get("ts");
                            if (ts instanceof Number && now - ((Number) ts).longValue() < FEED_TTL_MS)
                                cacheFeed.put(e.getKey(), e.getValue());
                        }
                    }
                }
                Object pages = c.get("pages");
                if (pages instanceof Map) {
                    for (Map.Entry<String, Object> e : ((Map<String, Object>) pages).entrySet()) {
                        if (e.getValue() instanceof Map) {
                            Object ts = ((Map<String, Object>) e.getValue()).get("ts");
                            if (ts instanceof Number && now - ((Number) ts).longValue() < PAGE_TTL_MS)
                                cachePages.put(e.getKey(), e.getValue());
                        }
                    }
                }
            }
        } catch (Exception ignored) { }
    }

    private void saveCache() {
        if (store == null) return;
        Map<String, Object> out = new LinkedHashMap<String, Object>();
        out.put("feed", cacheFeed);
        out.put("pages", cachePages);
        store.write(CACHE_FILE, Json.write(out));
    }

    // ---- журнал -----------------------------------------------------------------------

    void log(String message, boolean warn) {
        String line = "[" + time() + "] " + (warn ? "⚠ " : "") + message;
        synchronized (lines) {
            lines.add(new String[]{line, warn ? "warn" : ""});
            while (lines.size() > 40) lines.remove(0);
        }
        if (logger != null) logger.log(message, warn);
        // журнал между запусками (как настольный): файл в папке данных,
        // обрезка — хвост 96 КБ, когда файл вырос за 256 КБ
        if (store != null) {
            try {
                String prev = store.read(LOG_FILE);
                StringBuilder out = new StringBuilder(prev == null ? "" : prev);
                if (out.length() > 256 * 1024) out.delete(0, out.length() - 96 * 1024);
                out.append(line).append('\n');
                store.write(LOG_FILE, out.toString());
            } catch (Exception ignored) { }
        }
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
        Object raw = body.get("sources");
        if (!(raw instanceof List) || ((List<?>) raw).isEmpty()) return "sources — непустой массив";
        List<?> list = (List<?>) raw;
        if (list.size() > MAX_SOURCES) return "источников не больше " + MAX_SOURCES;
        List<String> seen = new ArrayList<String>();
        for (Object o : list) {
            String id = "", url = "";
            Map<?, ?> s = o instanceof Map ? (Map<?, ?>) o : null;
            if (s != null) {
                id = s.get("id") == null ? "" : String.valueOf(s.get("id"));
                url = s.get("url") == null ? "" : String.valueOf(s.get("url"));
            }
            if (Sources.SHOP.equals(id)) {
                // магазин из реестра: ищем по его собственному адресу поиска. Хост —
                // только магазин (не поисковик, не локальная сеть), адрес — на нём же
                String rawHost = s == null || s.get("host") == null ? "" : String.valueOf(s.get("host"));
                String host = Registry.normHost(rawHost);
                String label = "магазин " + (host.isEmpty() ? cut(rawHost, 60) : host);
                if (!Registry.isShopHost(host)) return label + ": хост не подходит";
                java.net.URL u = parseUrl(url);
                if (u == null) return label + ": адрес не разбирается";
                String bad = urlOk(u, label);
                if (!bad.isEmpty()) return bad;
                if (!Registry.normHost(u.getHost()).equals(host)) return label + ": адрес не на этом хосте (" + u.getHost() + ")";
                if (seen.contains("shop:" + host)) continue;
                seen.add("shop:" + host);
                // метка страницы магазина: по ней сбор на странице (bridge-lib collect)
                // разбирает витрину как каталог, а не как выдачу поисковика
                String name = normSpaces(s.get("name") == null ? "" : String.valueOf(s.get("name")));
                if (name.isEmpty()) name = host;
                out.add(new Source(Sources.SHOP, cut(withFsx(u.toString()), 4000), host, cut(name, 80), 1, "", true));
                continue;
            }
            if (!Sources.known(id)) return "источник «" + id + "» помощнику не известен";
            int page = 1;   // Json.parse читает числа как Double («2.0») — поэтому через Double
            try { page = Math.max(1, Math.min(2, (int) Double.parseDouble(String.valueOf(s == null ? "" : s.get("page")).trim()))); }
            catch (NumberFormatException ignored) { page = 1; }
            if (seen.contains(id + "|" + page)) continue;        // тот же источник и страница дважды — один раз
            java.net.URL u = parseUrl(url);
            if (u == null) return id + ": адрес не разбирается";
            String bad = urlOk(u, id);
            if (!bad.isEmpty()) return bad;
            if (!id.equals(Sources.byHost(u.getHost()))) return id + ": адрес не принадлежит этому источнику (" + u.getHost() + ")";
            // вторая страница выдачи — по тому же источнику; помощник зайдёт на неё,
            // когда на первой достаточно результатов
            String page2 = "";
            if (s != null && s.get("page2") != null) {
                java.net.URL u2 = parseUrl(String.valueOf(s.get("page2")));
                if (u2 == null || !urlOk(u2, id).isEmpty() || !id.equals(Sources.byHost(u2.getHost())))
                    return id + ": адрес второй страницы не принадлежит этому источнику";
                page2 = cut(u2.toString(), 4000);
            }
            seen.add(id + "|" + page);
            out.add(new Source(id, cut(u.toString(), 4000), "", "", page, page2, Sources.feed(id)));
        }
        if (out.isEmpty()) return "sources — непустой массив";
        return null;
    }

    /** регион пользователя («город, область») — реестр обновляется по нему */
    static String regionOf(Map<String, Object> body) {
        return cut(normSpaces(body.get("region") == null ? "" : String.valueOf(body.get("region"))), 60);
    }

    private static java.net.URL parseUrl(String s) {
        try { return new java.net.URL(s); }
        catch (java.net.MalformedURLException e) { return null; }
    }

    private static String urlOk(java.net.URL u, String what) {
        if (!"http".equals(u.getProtocol()) && !"https".equals(u.getProtocol())) return what + ": адрес не http(s)";
        if (u.getUserInfo() != null) return what + ": адрес с логином и паролем не принимается";
        return "";
    }

    private static String withFsx(String href) {
        return href + (href.indexOf('?') >= 0 ? "&" : "?") + "fsx=1";
    }

    private static String normSpaces(String s) {
        return WS_RE.matcher(s == null ? "" : s).replaceAll(" ").trim();
    }

    private static String cut(String s, int max) {
        if (s == null) return "";
        return s.length() > max ? s.substring(0, max) : s;
    }

    // ---- поиски ------------------------------------------------------------------------

    /** новый поиск: тот же sid уже есть — он и возвращается; чужой текущий — заменяется. */
    Job startJob(String sid, String q, String region, List<Source> sources) {
        synchronized (lock) {
            sweep();
            Job old = jobs.get(sid);
            if (old != null) return old;
            Job job = new Job(sid, q, region, sources);
            jobs.put(sid, job);
            order.add(sid);
            if (current != null && current.running) cancelJob(current, "заменён новым поиском");
            // поиск пользователя прерывает обновление реестра — ждать он никого не заставляет
            if (registryJob != null && registryJob.running) registryJob.cancelled = true;
            current = job;
            rememberQuery(job);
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
                names.append(srcLabel(s));
            }
            log("поиск " + job.sid + ": обхожу " + names, false);
            recordSearch(job.q);
            boolean first = true;
            for (int i = 0; i < job.sources.size(); i++) {
                if (job.cancelled) break;
                if (job.pricedEnough && !job.noEarlyStop) {
                    log("  подтверждённых цен достаточно — остальные источники не обхожу", false);
                    break;
                }
                Source src = job.sources.get(i);
                Result r = null;
                // кэш конвейера: свежая выдача — страницу не открываем (M1, как настольный)
                String key = feedKey(src, job.q);
                Object cached = feedCacheGet(key);
                if (cached != null) {
                    r = resultFromFeedCache(cached, src);
                    log("  " + srcLabel(src) + ": из кэша (" + r.cachedMin + " мин назад) — " + r.items + " результатов", false);
                }
                if (r == null) {
                    r = visit(job, src, first);
                    first = false;
                    if ("ok".equals(r.state) && r.payloadRaw != null && r.items > 0) {
                        feedCacheStore(key, r);
                    } else if ("ok".equals(r.state) && r.items == 0) {
                        saveSnapshot(job, src, r);   // слепок для разбора вёрстки
                    }
                }
                if ("blocked".equals(r.state)) r = unblock(job, src, r);
                pushResult(job, src, r);
                if ("ok".equals(r.state) && !job.cancelled) {
                    // проверка цен: по ссылкам выдачи открываем страницы товаров
                    // и берём цены с самих страниц
                    verifyPrices(job, src, r);
                    // вторая страница выдачи: на первой достаточно результатов — идём глубже
                    if (!src.page2.isEmpty() && r.items >= PAGE2_MIN_ITEMS && !job.cancelled) {
                        pause(job);
                        Source two = new Source(src.id, src.page2, src.host, src.name, 2, "", src.feed);
                        Result r2 = visit(job, two, false);
                        if ("blocked".equals(r2.state)) r2 = unblock(job, two, r2);
                        pushResult(job, two, r2);
                        if ("ok".equals(r2.state) && !job.cancelled) verifyPrices(job, two, r2);
                    }
                }
                if (i < job.sources.size() - 1 && !job.cancelled) pause(job);
            }
        } finally {
            failRest(job);
            job.running = false;
            job.finishedAt = System.currentTimeMillis();
            // статистика источников (ok/err/капча) — самообучение страницы;
            // цены со страниц товаров и витрины магазинов — не про поисковики
            for (Result r : job.results) {
                if ("product".equals(r.state) || "checked".equals(r.state)) continue;
                countEngine(r.id, r.state);
            }
            saveEngines();
            saveCache();
            log("поиск " + job.sid + " завершён за " + String.format(Locale.US, "%.1f", (job.finishedAt - t0) / 1000.0) + " с: " + summarize(job), false);
        }
    }

    /** ключ кэша выдачи: адрес страницы (+номер): один адрес — одна выдача;
     *  в реальной работе адрес содержит запрос, так что ключ точен и для
     *  регионов, и для тестовых адресов с параметрами */
    static String feedKey(Source src, String q) {
        return src.url + "|" + src.page;
    }

    @SuppressWarnings("unchecked")
    private Object feedCacheGet(String key) {
        synchronized (cacheFeed) {
            Object e = cacheFeed.get(key);
            if (e instanceof Map) {
                Object ts = ((Map<String, Object>) e).get("ts");
                if (ts instanceof Number && System.currentTimeMillis() - ((Number) ts).longValue() < FEED_TTL_MS)
                    return e;
            }
            return null;
        }
    }

    @SuppressWarnings("unchecked")
    private Result resultFromFeedCache(Object entry, Source src) {
        try {
            Map<String, Object> e = (Map<String, Object>) entry;
            long ts = ((Number) e.get("ts")).longValue();
            Map<String, Object> row = (Map<String, Object>) e.get("r");
            Result r = Result.ok((String) row.get("payloadRaw"), (String) row.get("url"),
                    ((Number) row.get("items")).intValue(), 0, true, null);
            r.cachedMin = Math.max(1, (System.currentTimeMillis() - ts) / 60000L);
            r.host = src.host;
            r.name = src.name;
            return r;
        } catch (Exception ex) {
            return null;
        }
    }

    private void feedCacheStore(String key, Result r) {
        synchronized (cacheFeed) {
            Map<String, Object> row = new LinkedHashMap<String, Object>();
            row.put("payloadRaw", r.payloadRaw);
            row.put("url", r.url);
            row.put("items", r.items);
            Map<String, Object> e = new LinkedHashMap<String, Object>();
            e.put("ts", System.currentTimeMillis());
            e.put("r", row);
            cacheFeed.put(key, e);
            // держим последние 80 выдач
            while (cacheFeed.size() > 80) {
                String first = cacheFeed.keySet().iterator().next();
                cacheFeed.remove(first);
            }
        }
    }

    /** слепок выдачи без товаров (как настольный): последние 10 —
     *  snapshots/snapshot-<время>.json; чинить разбор по живой странице */
    private void saveSnapshot(Job job, Source src, Result r) {
        if (store == null || r.payloadRaw == null) return;
        // кольцо из 10 файлов snapshot-N.json через DataStore (без подпапок):
        // перезаписывается старейший
        try {
            java.util.List<String> names = new ArrayList<String>();
            for (int i = 0; i < 10; i++) names.add("snapshot-" + i + ".json");
            // кольцо: сдвиг не делаем — просто перезаписываем старейший по времени
            long oldest = Long.MAX_VALUE;
            String target = names.get(0);
            for (String n : names) {
                String text = store.read(n);
                if (text == null) { target = n; oldest = -1; break; }
                int cut = text.indexOf(10);   // перевод строки
                try {
                    long ts = Long.parseLong(text.substring(0, cut > 0 ? cut : text.length()).trim());
                    if (ts < oldest) { oldest = ts; target = n; }
                } catch (NumberFormatException ignored) { target = n; break; }
            }
            Map<String, Object> snap = new LinkedHashMap<String, Object>();
            snap.put("ts", System.currentTimeMillis());
            snap.put("q", job.q);
            snap.put("id", src.id);
            snap.put("url", r.url);
            snap.put("items", r.items);
            snap.put("note", r.note);
            snap.put("payload", r.payloadRaw);
            store.write(target, System.currentTimeMillis() + (char) 10 + Json.write(snap));
        } catch (Exception ignored) { }
    }

    /** один адрес: обход → отчёт (сбой обхода — отчёт с ошибкой, поиск продолжается) */
    private Result visit(Job job, Source src, boolean first) {
        long t0 = System.currentTimeMillis();
        job.current = srcLabel(src);
        Result r;
        try { r = crawler.visit(src, job); }
        catch (Exception e) { r = Result.err("помощник: " + e.getMessage(), System.currentTimeMillis() - t0); }
        if (r == null) r = Result.err("источник не обработан", System.currentTimeMillis() - t0);
        if ("blocked".equals(r.state)) return r;     // журнал — в unblock
        log("  " + srcLabel(src) + ": " + describeResult(r), !"ok".equals(r.state));
        // самопроверка: поисковики не должны видеть в помощнике автоматику
        if (first && r.webdriver != null)
            log(r.webdriver ? "браузер для сайтов выглядит как автоматизация (navigator.webdriver = true)"
                            : "браузер для сайтов выглядит как обычный (navigator.webdriver = false)", r.webdriver);
        if (r.error != null && r.error.length() > 200) r = Result.err(r.error.substring(0, 200), r.ms);
        return r;
    }

    /** капча на странице источника: страница показана человеку, обход ждёт
     *  выдачу (как unblock на настольном); показать некому — честная причина */
    private Result unblock(Job job, Source src, Result blocked) {
        boolean human;
        try { human = crawler.human(); }
        catch (Exception e) { human = false; }
        if (!human || job.cancelled)
            return Result.err(blocked.error + " — выдайте выдачу руками (кнопкой в чипах) или пройдите проверку в браузере", blocked.ms);
        log("  " + srcLabel(src) + ": " + blocked.error + " — открыл окно, пройдите проверку на нём", true);
        pushResult(job, src, Result.verify(blocked.error, "", blocked.url, blocked.ms));
        Result r;
        try { r = crawler.unblock(src, blocked, job); }
        catch (Exception e) { r = Result.err(blocked.error + " — помощник: " + e.getMessage(), blocked.ms); }
        if (r == null) r = Result.err(blocked.error + " — проверка не пройдена", blocked.ms);
        log("  " + srcLabel(src) + ": " + describeResult(r) + (r.note.isEmpty() ? "" : " (" + r.note + ")"), !"ok".equals(r.state));
        if (r.error != null && r.error.length() > 200) r = Result.err(r.error.substring(0, 200), r.ms);
        return r;
    }

    void pushResult(Job job, Source src, Result r) {
        synchronized (lock) {
            job.seq++;
            r.seq = job.seq;
            r.id = src.id;
            r.page = src.page;
            if (!src.host.isEmpty()) {
                r.host = src.host;
                r.name = src.name;
            }
            job.results.add(r);
            if ("ok".equals(r.state)) job.done++;
            else if ("product".equals(r.state)) job.products++;   // цена со страницы товара
            else if ("checked".equals(r.state)) job.checked++;   // страница без цены — не сбой источника
            else if (!"verify".equals(r.state)) job.failed++;
        }
    }

    // ранняя остановка: подтверждённых цен достаточно, когда их дали хотя бы
    // три источника и не меньше шести штук — остальные ссылки не открываем
    // (как pricedEnough в настольном помощнике)
    private void maybePricedEnough(Job job) {
        if (job.pricedEnough) return;
        java.util.Map<String, Integer> bySrc = new java.util.HashMap<String, Integer>();
        int total = 0;
        synchronized (job.results) {
            for (Result r : job.results) {
                if ("product".equals(r.state) && r.price > 0) {
                    Integer n = bySrc.get(r.id);
                    bySrc.put(r.id, n == null ? 1 : n + 1);
                    total++;
                }
            }
        }
        if (bySrc.size() >= 3 && total >= 6) {
            job.pricedEnough = true;
            log("  подтверждённых цен достаточно (" + total + " от " + bySrc.size() + " источников) — остальные ссылки не открываю", false);
        }
    }

    // какие ссылки выдачи открыть за ценами: до VERIFY_PER_SOURCE ссылок на
    // источник, по очереди (одно окно), не дольше VERIFY_SOURCE_MS на источник
    // и VERIFY_TOTAL_MS на поиск
    private void verifyPrices(Job job, Source src, Result r) {
        if (job.cancelled || r.payloadRaw == null || r.items <= 0) return;
        List<String[]> targets;
        try { targets = crawler.targets(r.payloadRaw, VERIFY_PER_SOURCE, job.q); }
        catch (Exception e) { return; }
        if (targets == null || targets.isEmpty()) return;
        long t0 = System.currentTimeMillis();
        for (String[] t : targets) {
            long spent = System.currentTimeMillis() - t0;
            if (job.cancelled || spent >= VERIFY_SOURCE_MS || job.verifySpent + spent >= VERIFY_TOTAL_MS) break;
            if (job.pricedEnough) break;   // ранняя остановка: подтверждённых цен достаточно
            if (t == null || t.length < 1 || t[0] == null || t[0].isEmpty()) continue;
            String link = t[0];
            String linkTitle = t.length > 1 && t[1] != null ? t[1] : "";
            // дедуп: одна страница товара — одна проверка за поиск
            synchronized (job.pageClaims) {
                if (job.pageClaims.contains(link)) continue;
                job.pageClaims.add(link);
            }
            Probe p;
            try { p = crawler.probe(link, job); }
            catch (Exception e) { p = Probe.fail(link, "помощник: " + e.getMessage()); }
            if (p == null) p = Probe.fail(link, "страница не ответила");
            reportProduct(job, src, link, linkTitle, p);
        }
        job.verifySpent += System.currentTimeMillis() - t0;
    }

    // отчёт о странице товара: цена — state:"product" (и запись в историю цен),
    // без цены — state:"checked"; форма поиска магазина — в реестр (один раз на
    // магазин за поиск). Страница с капчей один раз за поиск показывается
    // человеку — после проверки цена читается с той же страницы
    private void reportProduct(Job job, Source src, String link, String linkTitle, Probe p) {
        String label = srcLabel(src);
        if (p.price <= 0 && !p.why.isEmpty() && !job.humanWaited && !job.cancelled) {
            boolean human = false;
            try { human = crawler.human(); }
            catch (Exception e) { human = false; }
            if (human) {
                job.humanWaited = true;
                log("  " + label + ": страница товара просит проверку (" + p.why + ") — открыл окно, пройдите её", true);
                pushResult(job, src, Result.verify(p.why + " — страница товара", link, p.url, p.ms));
                boolean again = false;
                try { again = crawler.humanize(link, p, job); }
                catch (Exception e) { again = false; }
                if (again) log("  " + label + ": проверка пройдена — цена прочитана со страницы товара", false);
            }
        }
        String url = p.url.isEmpty() ? link : p.url;
        String title = p.title.isEmpty() ? linkTitle : p.title;
        if (p.price > 0) {
            log("  " + label + ": страница товара → «" + cut(title, 50) + "» — " + fmtPrice(p.price) + " " + p.currency
                    + " (" + p.via + ", " + String.format(Locale.US, "%.1f", p.ms / 1000.0) + " с)", false);
            history.append(url, title, p.price, p.currency, src.id);
            Result prod = Result.product(link, url, title, p.price, p.currency, p.img, p.via, p.ms);
            prod.available = p.available == null ? true : p.available;
            prod.verifiedAt = System.currentTimeMillis();
            pushResult(job, src, prod);
            maybePricedEnough(job);
        } else {
            log("  " + label + ": страница товара без цены" + (title.isEmpty() ? "" : " («" + cut(title, 40) + "»)")
                    + (p.block().isEmpty() ? "" : " — " + p.block()), true);
            pushResult(job, src, Result.checked(link, url, title, p.block(), p.ms));
        }
        if (!p.formHost.isEmpty()) {
            String host = Registry.normHost(p.formHost);
            if (!host.isEmpty() && !job.learned.contains(host)) {
                job.learned.add(host);
                learnStore(p.formUrl, p.formHost, job.q, job.region);
            }
        }
    }

    /** находка со страницы товара: магазин с формой поиска → в реестр */
    private boolean learnStore(String formUrl, String formHost, String q, String region) {
        if (formUrl == null || formUrl.isEmpty() || !Registry.isShopHost(formHost)) return false;
        synchronized (lock) {
            Registry reg = registry();
            if (!region.isEmpty()) reg.region = region;
            Registry.Store found = new Registry.Store();
            found.host = formHost;
            found.search = formUrl;
            found.kind = "online";
            found.src = "search";
            found.foundWith = cut(q, 80);
            Registry.Store hit = reg.learn(found, System.currentTimeMillis());
            if (hit == null) return false;
            saveRegistryLocked(reg);
            log("реестр магазинов: новый магазин — " + Registry.keyOf(hit) + " (" + hit.search + ")", false);
            return true;
        }
    }

    /** отчёты источников, до которых поиск не дошёл (отмена, сбой обхода) */
    private void failRest(Job job) {
        synchronized (lock) {
            for (Source s : job.sources) {
                boolean have = false;
                for (Result r : job.results)
                    if (r.id != null && r.id.equals(s.id) && r.page == s.page && (s.host.isEmpty() || s.host.equals(r.host))) { have = true; break; }
                if (!have) {
                    job.seq++;
                    Result err = Result.err(job.cancelled ? "отменено" : (job.error.isEmpty() ? "источник не обработан" : "помощник: " + job.error), 0);
                    err.seq = job.seq;
                    err.id = s.id;
                    err.page = s.page;
                    err.host = s.host;
                    err.name = s.name;
                    job.results.add(err);
                    job.failed++;
                }
            }
        }
    }

    private static String srcLabel(Source src) {
        if (Sources.SHOP.equals(src.id)) return src.name.isEmpty() ? src.host : src.name;
        return Sources.name(src.id) + (src.page > 1 ? " (страница " + src.page + ")" : "");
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
            m.put("products", job.products);
            m.put("checked", job.checked);
            m.put("finished", job.finishedAt > 0);
            m.put("current", job.current);
            List<Object> rows = new ArrayList<Object>();
            for (Result r : job.results) {
                if (r.seq <= after) continue;
                rows.add(resultView(r));
            }
            m.put("results", rows);
            return m;
        }
    }

    /** отчёт для страницы: поля — как у настольного помощника */
    private static Map<String, Object> resultView(Result r) {
        Map<String, Object> row = new LinkedHashMap<String, Object>();
        row.put("seq", r.seq);
        row.put("id", r.id);
        row.put("state", r.state);
        row.put("page", r.page);
        if (!r.host.isEmpty()) {
            row.put("host", r.host);
            row.put("name", r.name);
        }
        if ("ok".equals(r.state)) {
            row.put("payload", r.payloadRaw == null ? null : new Json.Raw(r.payloadRaw));
            row.put("url", r.url);
            row.put("items", r.items);
            row.put("loaded", r.loaded);
            row.put("webdriver", r.webdriver);
            if (r.cachedMin > 0) row.put("cached", r.cachedMin);
        } else if ("product".equals(r.state)) {
            row.put("of", r.of);
            row.put("url", r.url);
            row.put("title", r.title);
            row.put("price", r.price);
            row.put("currency", r.currency.isEmpty() ? null : r.currency);
            row.put("img", r.img.isEmpty() ? null : r.img);
            row.put("via", r.via);
            row.put("available", r.available);
            row.put("verifiedAt", r.verifiedAt > 0 ? r.verifiedAt : r.ts);
            row.put("ts", r.ts);
            if (r.cachedMin > 0) row.put("cached", r.cachedMin);   // цена из кэша: сколько минут назад
        } else if ("checked".equals(r.state)) {
            row.put("of", r.of);
            row.put("url", r.url);
            row.put("title", r.title);
            row.put("block", r.block);
        } else {
            row.put("error", r.error == null ? "" : r.error);
            if (r.state != null && r.state.startsWith("verify")) {   // какая страница ждёт проверки
                row.put("of", r.of);
                row.put("url", r.url);
            }
        }
        row.put("ms", r.ms);
        return row;
    }

    public Map<String, Object> ping() {
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("fsHelper", true);
        m.put("v", version);
        m.put("port", port);
        m.put("app", uiAvailable());   // страница приложения раздаётся с этого же адреса
        // что умеет этот помощник: страница включает то, что он поддерживает
        m.put("features", new ArrayList<String>(FEATURES));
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
        // история запросов — подсказки-чипы на странице (последние 8)
        List<Object> hints = new ArrayList<Object>();
        synchronized (historyQ) {
            for (int i = 0; i < historyQ.size() && i < 8; i++) {
                Map<String, Object> row = new LinkedHashMap<String, Object>();
                row.put("ts", historyQ.get(i)[0]);
                row.put("text", historyQ.get(i)[1]);
                hints.add(row);
            }
        }
        m.put("history", hints);
        // статистика источников: страница переставляет капченные в конец очереди
        Map<String, Object> eng = new LinkedHashMap<String, Object>();
        synchronized (engines) {
            for (Map.Entry<String, int[]> e : engines.entrySet()) {
                Map<String, Object> st = new LinkedHashMap<String, Object>();
                st.put("ok", e.getValue()[0]);
                st.put("err", e.getValue()[1]);
                st.put("block", e.getValue()[2]);
                eng.put(e.getKey(), st);
            }
        }
        m.put("engines", eng);
        // курсы валют ЦБ РФ (свежие или из кэша недели) — пересчёт цен на странице
        try { m.put("rates", rates()); } catch (Exception e) { m.put("rates", null); }
        // реестр магазинов: сводка (весь список — в /registry)
        m.put("registry", registryView());
        m.put("update", null);
        return m;
    }

    /** возможности помощника — согласованы со страницей (app.js helperHas) */
    static final List<String> FEATURES = Collections.unmodifiableList(Arrays.asList("verify", "pages", "registry", "history"));

    // ---- реестр магазинов ----------------------------------------------------------------

    private Registry registry() {
        if (registry == null) {
            String text = store == null ? null : store.read(REGISTRY_FILE);
            registry = Registry.load(text);
        }
        return registry;
    }

    private void saveRegistryLocked(Registry reg) {
        if (store != null) store.write(REGISTRY_FILE, reg.saveText());
    }

    /** сводка реестра для страницы */
    public Map<String, Object> registryView() {
        synchronized (lock) {
            Registry reg = registry();
            Map<String, Object> m = new LinkedHashMap<String, Object>(reg.summary());
            Job j = registryJob;
            m.put("refreshing", j != null && j.running);
            m.put("region", reg.region);
            return m;
        }
    }

    /** весь реестр: сводка + магазины (адрес поиска, категории, вид) */
    public Map<String, Object> registryFull() {
        synchronized (lock) {
            Registry reg = registry();
            Map<String, Object> m = registryView();
            List<Object> stores = new ArrayList<Object>();
            for (Registry.Store s : reg.stores) stores.add(Registry.view(s));
            m.put("stores", stores);
            return m;
        }
    }

    // последний запрос — тема, по которой обновляется реестр при запуске
    private void rememberQuery(Job job) {
        if (store == null || job.q == null || job.q.trim().isEmpty()) return;
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("q", cut(job.q.trim(), 200));
        m.put("region", job.region);
        m.put("ts", System.currentTimeMillis());
        store.write(LAST_FILE, Json.write(m));
    }

    /** последний запрос страницы: {q, region} — тема и регион для обновления реестра */
    private Map<String, String> lastSearch() {
        Map<String, String> out = new LinkedHashMap<String, String>();
        out.put("q", "");
        out.put("region", "");
        if (store == null) return out;
        String text = store.read(LAST_FILE);
        if (text == null || text.trim().isEmpty()) return out;
        try {
            Map<String, Object> m = Json.parseObject(text);
            out.put("q", m.get("q") == null ? "" : cut(normSpaces(String.valueOf(m.get("q"))), 200));
            out.put("region", m.get("region") == null ? "" : cut(normSpaces(String.valueOf(m.get("region"))), 60));
        } catch (Json.JsonError ignored) {
            // файл битый — берём запасную тему
        }
        return out;
    }

    /**
     * Обновление реестра при запуске (раз в REFRESH_DAYS): по последней теме
     * поисков пользователя (плюс регион) поисковики показывают, кто продаёт;
     * новые магазины помощник заносит в реестр, найдя форму поиска на их
     * главной странице. Идёт на рабочем потоке; поиск пользователя его прерывает.
     */
    public void refreshRegistry() {
        synchronized (lock) {
            if (registryJob != null || store == null) return;
            Registry reg = registry();
            long now = System.currentTimeMillis();
            if (!reg.stale(now)) return;
            // время отметили сразу: неудачная попытка не повторяется при каждом запуске
            reg.refreshedAt = now;
            saveRegistryLocked(reg);
            Map<String, String> last = lastSearch();
            // регион берём из реестра, а пока его там нет — из последнего запроса страницы
            if (reg.region.isEmpty() && !last.get("region").isEmpty()) {
                reg.region = last.get("region");
                saveRegistryLocked(reg);
            }
            String theme = last.get("q").isEmpty() ? "купить смартфон" : last.get("q") + " купить";
            String query = cut(normSpaces(theme + (reg.region.isEmpty() ? "" : " " + reg.region)), 200);
            final Job job = new Job("registry", query, reg.region, new ArrayList<Source>());
            final Registry fReg = reg;
            registryJob = job;
            worker.submit(new Runnable() {
                public void run() { refreshRegistryRun(job, fReg); }
            });
        }
    }

    private void refreshRegistryRun(Job job, Registry reg) {
        long t0 = System.currentTimeMillis();
        try {
            log("реестр магазинов: обновляю при запуске — «" + job.q + "»" + (reg.region.isEmpty() ? "" : ", регион: " + reg.region), false);
            // кто продаёт: host → сколько раз попался в выдаче
            Map<String, Integer> found = new LinkedHashMap<String, Integer>();
            for (String id : new String[]{"yandex", "bing"}) {
                if (job.cancelled) break;
                String url = "yandex".equals(id) ? "https://yandex.ru/search/?text=" + Http.encode(job.q)
                        : "https://www.bing.com/search?q=" + Http.encode(job.q) + "&count=30";
                Result r = visit(job, new Source(id, url), false);
                if (!"ok".equals(r.state) || r.payloadRaw == null) continue;
                for (String link : payloadLinks(r.payloadRaw)) {
                    String host = Registry.normHost(hostOf(link));
                    if (Registry.isShopHost(host)) found.put(host, (found.containsKey(host) ? found.get(host) : 0) + 1);
                }
            }
            // свежие магазины: чей хост ещё не в реестре — на главную за формой поиска
            List<String> fresh = new ArrayList<String>();
            for (String host : found.keySet())
                if (reg.find(host) == null) fresh.add(host);
            // чаще попадавшиеся — вперёд
            Collections.sort(fresh, new java.util.Comparator<String>() {
                public int compare(String a, String b) { return found.get(b) - found.get(a); }
            });
            if (fresh.size() > REFRESH_HOSTS) fresh = new ArrayList<String>(fresh.subList(0, REFRESH_HOSTS));
            log("реестр магазинов: поисковики показали " + found.size() + " магазинов, новых — " + fresh.size(), false);
            int added = 0;
            for (String host : fresh) {
                if (job.cancelled) break;
                Probe p;
                try { p = crawler.probe("https://" + host + "/", job); }
                catch (Exception e) { p = Probe.fail("", "помощник: " + e.getMessage()); }
                if (p != null && host.equals(Registry.normHost(p.formHost)) && learnStore(p.formUrl, p.formHost, job.q, reg.region)) added++;
            }
            log("реестр магазинов: добавлено магазинов — " + added + (job.cancelled ? " (обновление прервано поиском)" : ""), false);
        } catch (Exception e) {
            log("реестр магазинов: обновить не вышло (" + cut(String.valueOf(e.getMessage() == null ? e : e.getMessage()), 120) + ") — попробую через неделю", true);
        } finally {
            synchronized (lock) { registryJob = null; }
            log("реестр магазинов: всего " + registryView().get("total") + " магазинов (" + String.format(Locale.US, "%.1f", (System.currentTimeMillis() - t0) / 1000.0) + " с)", false);
        }
    }

    /** ссылки товаров из отчёта страницы (payload.items[].url) */
    private static List<String> payloadLinks(String payloadRaw) {
        List<String> out = new ArrayList<String>();
        try {
            Object items = Json.parseObject(payloadRaw).get("items");
            if (items instanceof List)
                for (Object it : (List<?>) items) {
                    if (!(it instanceof Map)) continue;
                    Object u = ((Map<?, ?>) it).get("url");
                    if (u != null && !String.valueOf(u).isEmpty()) out.add(String.valueOf(u));
                }
        } catch (Json.JsonError ignored) {
            // отчёт не разобрался — магазинов из него не взять
        }
        return out;
    }

    private static String hostOf(String url) {
        if (url == null) return "";
        Matcher m = HOST_RE.matcher(url);
        return m.find() ? m.group(1) : "";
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
            if ("/log".equals(r.path)) {
                // журнал для панели страницы — как /log настольного помощника:
                // строки, версия; файл журнала между запусками — helper.log;
                // ?lines=N ограничивает выдачу (1..500)
                int want = 150;
                String lp = r.query.containsKey("lines") ? r.query.get("lines") : null;
                if (lp != null) { try { want = Integer.parseInt(lp); } catch (NumberFormatException e) { want = 150; } }
                want = Math.max(1, Math.min(500, want));
                List<String> logLines = new ArrayList<String>();
                synchronized (lines) {
                    for (int i = Math.max(0, lines.size() - want); i < lines.size(); i++) logLines.add(lines.get(i)[0]);
                }
                java.util.Map<String, Object> logJson = new java.util.LinkedHashMap<String, Object>();
                logJson.put("v", version);
                logJson.put("lines", logLines);
                logJson.put("file", store == null ? null : "helper.log");
                return jsonReply(200, Json.write(logJson), origin);
            }
            if ("/registry".equals(r.path)) return jsonReply(200, Json.write(registryFull()), origin);
            if ("/history".equals(r.path)) {
                // история цен одного товара: ?url=адрес страницы товара
                String url = r.query.containsKey("url") ? r.query.get("url") : "";
                return jsonReply(200, Json.write(history.view(url)), origin);
            }
            if ("/".equals(r.path)) {
                // «/» — страница приложения (те же поиск и карточки, что на сайте);
                // страница состояния переехала на /status
                String page = uiFile("index.html");
                if (page == null) page = humanPage();
                return htmlReply(page, origin);
            }
            if ("/status".equals(r.path)) return htmlReply(humanPage(), origin);
            String file = r.path.length() > 1 ? uiFile(r.path.substring(1)) : null;
            if (file != null) {
                Http.Response page = new Http.Response(200, uiType(r.path.substring(1)), file.getBytes(Http.UTF8));
                addCors(page, origin);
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
                Job job = startJob(sid, q, regionOf(body), sources);
                job.noEarlyStop = Boolean.TRUE.equals(body.get("noEarlyStop"));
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
            if ("/log".equals(r.path)) {
                // жалоба страницы (как настольный помощник): строчка в журнал
                String msg = body.get("msg") == null ? "" : String.valueOf(body.get("msg"));
                msg = msg.replaceAll("\\s+", " ").trim();
                if (msg.isEmpty()) return jsonReply(400, "{\"error\":\"пустое сообщение\"}", origin);
                if (msg.length() > 500) msg = msg.substring(0, 500);
                log("страница: " + msg, true);
                return jsonReply(200, "{\"ok\":true}", origin);
            }
            if ("/geo".equals(r.path)) {
                // город по координатам (Nominatim, кэш geo.json) — для витрин
                // магазинов реестра в регионе пользователя
                double lat = num(body.get("lat")), lon = num(body.get("lon"));
                if (lat == 0 && lon == 0 && body.get("lat") == null) return jsonReply(400, errJson("нужны lat и lon"), origin);
                if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return jsonReply(400, errJson("нужны lat и lon"), origin);
                try {
                    String city = geoCity(lat, lon);
                    return jsonReply(200, "{\"city\":" + Json.write(city) + "}", origin);
                } catch (Exception e) {
                    return jsonReply(502, errJson("не определился город: " + e.getMessage()), origin);
                }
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

    private static double num(Object v) {
        if (v instanceof Number) return ((Number) v).doubleValue();
        try { return Double.parseDouble(String.valueOf(v)); } catch (Exception e) { return 0; }
    }

    /** Город по координатам: Nominatim (кэш в geo.json — как настольный помощник). */
    String geoCity(double lat, double lon) throws Exception {
        if (web == null) throw new IllegalStateException("нет сетевого канала");
        String key = String.format(Locale.US, "%.2f,%.2f", lat, lon);
        java.util.Map<String, Object> cache = new java.util.LinkedHashMap<String, Object>();
        try {
            Object parsed = Json.parse(store == null ? null : store.read(GEO_FILE));
            if (parsed instanceof Map) cache = (Map<String, Object>) parsed;
            Object hit = cache.get(key);
            if (hit instanceof String) return (String) hit;
        } catch (Exception ignored) { }
        String url = "https://nominatim.openstreetmap.org/reverse?format=json&lat=" + key.split(",")[0]
                + "&lon=" + key.split(",")[1] + "&zoom=10&accept-language=ru";
        String body = web.get(url, 15000);
        Object parsed = Json.parse(body);
        Object city = null;
        if (parsed instanceof Map) {
            Object a = ((Map<String, Object>) parsed).get("address");
            if (a instanceof Map) {
                Map<String, Object> addr = (Map<String, Object>) a;
                city = addr.get("city");
                if (city == null) city = addr.get("town");
                if (city == null) city = addr.get("state");
            }
        }
        if (!(city instanceof String) || ((String) city).isEmpty()) throw new IllegalStateException("город не найден");
        cache.put(key, city);
        if (store != null) store.write(GEO_FILE, Json.write(cache));
        return (String) city;
    }

    /** Курсы валют ЦБ РФ (обновляются раз в неделю, кэш rates.json — как настольный). */
    java.util.Map<String, Object> rates() {
        if (web == null) return null;
        long now = System.currentTimeMillis();
        try {
            Object parsed = Json.parse(store == null ? null : store.read(RATES_FILE));
            if (parsed instanceof Map) {
                Map<String, Object> m = (Map<String, Object>) parsed;
                Object ts = m.get("ts");
                if (ts instanceof Number && now - ((Number) ts).longValue() < 7L * 24 * 3600 * 1000) {
                    Map<String, Object> fresh = new java.util.LinkedHashMap<String, Object>();
                    fresh.put("usd", m.get("usd"));
                    fresh.put("eur", m.get("eur"));
                    fresh.put("kzt", m.get("kzt"));
                    fresh.put("fresh", true);
                    return fresh;
                }
            }
        } catch (Exception ignored) { }
        try {
            String body = web.get("https://www.cbr-xml-daily.ru/daily_json.js", 8000);
            Object parsed = Json.parse(body);
            if (parsed instanceof Map) {
                Object v = ((Map<String, Object>) parsed).get("Valute");
                Map<String, Object> out = new java.util.LinkedHashMap<String, Object>();
                Map<String, Object> save = new java.util.LinkedHashMap<String, Object>();
                if (v instanceof Map) {
                    Map<String, Object> val = (Map<String, Object>) v;
                    Object usd = val.get("USD") instanceof Map ? ((Map<String, Object>) val.get("USD")).get("Value") : null;
                    Object eur = val.get("EUR") instanceof Map ? ((Map<String, Object>) val.get("EUR")).get("Value") : null;
                    Object kzt = val.get("KZT") instanceof Map ? ((Map<String, Object>) val.get("KZT")).get("Value") : null;
                    if (usd instanceof Number) { out.put("usd", usd); save.put("usd", usd); }
                    if (eur instanceof Number) { out.put("eur", eur); save.put("eur", eur); }
                    if (kzt instanceof Number) { out.put("kzt", ((Number) kzt).doubleValue() / 100.0); save.put("kzt", ((Number) kzt).doubleValue() / 100.0); }
                }
                if (!save.isEmpty()) {
                    save.put("ts", now);
                    if (store != null) store.write(RATES_FILE, Json.write(save));
                    out.put("fresh", true);
                    return out;
                }
            }
        } catch (Exception ignored) { }
        return null;   // не вышло — страница считает «оценкой» по своей таблице
    }

    private static Http.Response htmlReply(String html, String origin) {
        Http.Response page = Http.html(200, html);
        addCors(page, origin);
        return page;
    }

    private static void addCors(Http.Response resp, String origin) {
        if (origin != null && !origin.isEmpty()) {
            resp.headers.put("Access-Control-Allow-Origin", origin);
            resp.headers.put("Vary", "Origin");
        }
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
        Job reg = registryJob;
        String runningText = reg != null && reg.running ? "обновляю реестр магазинов (" + esc(reg.current) + ")"
                : Boolean.TRUE.equals(p.get("running")) && current != null
                ? "идёт поиск (" + esc(current.current) + ")" : "ожидаю запрос со страницы";
        @SuppressWarnings("unchecked") Map<String, Object> regView = (Map<String, Object>) p.get("registry");
        return "<!doctype html><html lang='ru'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width, initial-scale=1'>" +
                "<meta http-equiv='refresh' content='5'><title>you.market — локальный помощник</title><style>" +
                "body{font:16px/1.5 system-ui,sans-serif;color:#222;background:#f3f3f3;margin:0;padding:24px;max-width:640px}" +
                "h1{font-size:20px;margin:0 0 8px}.card{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px 18px;margin-bottom:12px}" +
                ".warn{color:#a60}.muted{color:#777}code{background:#eee;padding:1px 5px;border-radius:4px}</style></head><body>" +
                "<h1>you.market — локальный помощник работает</h1>" +
                "<div class='card'>Версия <b>" + esc(String.valueOf(p.get("v"))) + "</b> · адрес <code>http://127.0.0.1:" + port + "</code><br>" +
                "Браузер: " + browserLine + "<br>" +
                "Сейчас: " + runningText + "<br>" +
                "Магазинов в реестре: " + esc(String.valueOf(regView.get("total"))) +
                " (найдено помощником: " + esc(String.valueOf(regView.get("discovered"))) + ")<br>" +
                "<span class='muted'>Приложение — окно you.market на этом телефоне: поиск и карточки работают целиком на устройстве. " +
                "Сайт you.market — запасной путь. Остановка — выйти из приложения.</span></div>" +
                "<div class='card muted' style='font-size:13px;line-height:1.45'>" + (rows.length() > 0 ? rows : "журнал пуст") + "</div>" +
                "</body></html>";
    }

    private static String esc(String s) {
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }

    // ---- служебное --------------------------------------------------------------------

    /** строка журнала об отчёте источника — как describeResult на настольном */
    private static String describeResult(Result r) {
        String sec = String.format(Locale.US, "%.1f", r.ms / 1000.0);
        if ("ok".equals(r.state))
            return r.items + " результатов за " + sec + " с" + (r.items > 0 ? "" : " — " + describeEmpty(r));
        if ("product".equals(r.state)) return "цена со страницы товара";
        if ("checked".equals(r.state)) return "страница товара без цены";
        return "не вышло (" + sec + " с) — " + (r.error == null ? "" : r.error);
    }

    /** пустая выдача: «поисковик ничего не нашёл» либо что видно на странице */
    private static String describeEmpty(Result r) {
        if (!r.empty.isEmpty()) return r.empty;
        return "вёрстка выдачи не распознана (" + (r.note.isEmpty() ? "страница без результатов" : r.note) + ")";
    }

    private static String fmtPrice(double price) {
        return price == Math.rint(price) ? String.valueOf((long) price) : String.valueOf(price);
    }

    private String summarize(Job job) {
        String s = "отчётов " + job.done + ", ошибок " + job.failed + " из " + job.sources.size();
        if (job.products > 0) s += ", цен с товаров " + job.products;
        if (job.checked > 0) s += ", страниц без цены " + job.checked;
        return s;
    }

    /** остановка: текущий поиск и обновление реестра отменяются, рабочий поток заканчивается */
    public void stop() {
        synchronized (lock) {
            if (current != null && current.running) cancelJob(current, "помощник останавливается");
            if (registryJob != null && registryJob.running) registryJob.cancelled = true;
        }
        worker.shutdown();
        try { worker.awaitTermination(STOP_WAIT_MS, TimeUnit.MILLISECONDS); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        history.stop();
    }

    public Job currentJob() {
        synchronized (lock) { return current; }
    }

    public Job job(String sid) {
        synchronized (lock) { return jobs.get(sid); }
    }
}
