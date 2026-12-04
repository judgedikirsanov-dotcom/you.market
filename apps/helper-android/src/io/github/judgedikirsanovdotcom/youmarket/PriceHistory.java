package io.github.judgedikirsanovdotcom.youmarket;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * PriceHistory — история цен Android-помощника (та же логика и те же файлы,
 * что в настольном, apps/helper/helper.js):
 *   • каждая цена, прочитанная на странице товара, запоминается с датой —
 *     при следующих поисках того же товара страница строит график изменения;
 *   • снимки той же страницы в Internet Archive за прошлые месяцы (CDX: по
 *     одному снимку в месяц) — архив спрашивается один раз и кэшируется.
 *
 * Файлы — в папке данных приложения (prices.json, archive.json). Архив
 * читается обычным HTTP (HttpURLConnection), цену из снимка достаёт та же
 * разметка JSON-LD / OG / микро-разметка, что читает живая страница товара.
 */
public final class PriceHistory {

    public static final String PRICES_FILE = "prices.json";
    public static final String ARCHIVE_FILE = "archive.json";
    public static final String ARCHIVE_BASE = "https://web.archive.org";
    public static final long ARCHIVE_MS = 20000;                 // предельное время одного ответа архива
    public static final int ARCHIVE_LIMIT = 24;                  // снимков: по одному за месяц, до двух лет
    public static final long ARCHIVE_TTL_MS = 7L * 86400000;
    public static final long ARCHIVE_RETRY_MS = 12L * 3600000;
    public static final int PRICE_KEEP = 40;                     // сколько цен помним на один товар
    public static final int PRICE_URLS = 4000;                   // и на сколько товаров

    /** как скачать текст по адресу (архив): заменяется в тестах подделкой */
    public interface Fetcher {
        String get(String url, long ms) throws Exception;
    }

    /** цена и валюта, прочитанные в разметке страницы товара */
    public static final class Offer {
        public double price;
        public String currency = "";
        public String title = "";

        public boolean has() { return price > 0; }
    }

    private final HelperCore.DataStore store;       // null — история только в памяти
    private final String archiveBase;
    private final Fetcher fetcher;
    private final HelperCore.Logger logger;
    private final Object lock = new Object();
    private final ExecutorService exec = archiveExecutor();
    private final Set<String> archiveJobs = new HashSet<String>();
    // ключ (хост + путь) → цены [{ts, price, cur, title, src}]
    private final Map<String, List<Map<String, Object>>> prices = new LinkedHashMap<String, List<Map<String, Object>>>();
    // ключ → { state: ready|error, at, points: [{ts, price, cur}], error }
    private final Map<String, Map<String, Object>> archive = new LinkedHashMap<String, Map<String, Object>>();
    private boolean pricesLoaded, archiveLoaded;

    // поток архива — вспомогательный: не держит процесс, если помощник уже остановился
    private static ExecutorService archiveExecutor() {
        return Executors.newSingleThreadExecutor(new java.util.concurrent.ThreadFactory() {
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, "you-market-archive");
                t.setDaemon(true);
                return t;
            }
        });
    }

    public PriceHistory(HelperCore.DataStore store, String archiveBase, Fetcher fetcher, HelperCore.Logger logger) {
        this.store = store;
        this.archiveBase = archiveBase == null || archiveBase.isEmpty() ? ARCHIVE_BASE : trimSlash(archiveBase);
        this.fetcher = fetcher == null ? new UrlFetcher() : fetcher;
        this.logger = logger;
    }

    // ---- ключ и разметка страницы --------------------------------------------------------

    /** тот же ключ, что у страницы (bridge-lib urlKey): хост без «www.» и путь без косой в конце */
    public static String priceKey(String url) {
        try {
            URL u = new URL(String.valueOf(url == null ? "" : url));
            if (!"http".equals(u.getProtocol()) && !"https".equals(u.getProtocol())) return "";
            String path = u.getPath();
            while (path.endsWith("/")) path = path.substring(0, path.length() - 1);
            String host = u.getHost().toLowerCase(Locale.ROOT);
            if (host.startsWith("www.")) host = host.substring(4);
            return host + path;
        } catch (IOException e) {
            return "";
        }
    }

    private static final Pattern LD_RE = Pattern.compile("<script[^>]*type\\s*=\\s*[\"']application/ld\\+json[\"'][^>]*>(.*?)</script>",
            Pattern.CASE_INSENSITIVE | Pattern.DOTALL);
    private static final Pattern META_RE = Pattern.compile("<meta\\s[^>]*>", Pattern.CASE_INSENSITIVE);
    private static final Pattern ITEMPROP_PRICE_RE = Pattern.compile("itemprop\\s*=\\s*[\"']price[\"'][^>]*content\\s*=\\s*[\"']([^\"']+)[\"']",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern NUM_RE = Pattern.compile("[^0-9.,]");

    /**
     * цена из html страницы товара — как core.js productHtmlToOffer: JSON-LD
     * (Product → offers → price), затем Open Graph (og:price:amount), затем
     * микро-разметка (itemprop="price"). Снимок архива — та же разметка.
     */
    public static Offer htmlOffer(String html) {
        Offer out = new Offer();
        if (html == null || html.isEmpty()) return out;
        Matcher ld = LD_RE.matcher(html);
        while (ld.find()) {
            try {
                Object j = Json.parse(ld.group(1).trim());
                Offer o = fromLd(j, 0);
                if (o != null && o.has()) return o;
            } catch (Json.JsonError ignored) {
                // блок не разбирается как JSON (комментарии, несколько объектов) — следующий
            }
        }
        String ogPrice = metaContent(html, "og:price:amount");
        out.price = parsePrice(ogPrice);
        out.currency = metaContent(html, "og:price:currency");
        out.title = metaContent(html, "og:title");
        if (out.has()) return out;
        Matcher ip = ITEMPROP_PRICE_RE.matcher(html);
        if (ip.find()) {
            out.price = parsePrice(ip.group(1));
            if (out.has()) {
                String cur = metaContent(html, "pricecurrency");
                out.currency = cur;
                return out;
            }
        }
        return out;
    }

    /** рекурсивно: объект с @type Product (или @graph/список) → offers[].price */
    @SuppressWarnings("unchecked")
    private static Offer fromLd(Object node, int depth) {
        if (depth > 6 || node == null) return null;
        if (node instanceof List) {
            for (Object x : (List<Object>) node) {
                Offer o = fromLd(x, depth + 1);
                if (o != null && o.has()) return o;
            }
            return null;
        }
        if (!(node instanceof Map)) return null;
        Map<String, Object> m = (Map<String, Object>) node;
        if (isProduct(m)) {
            Offer o = offerOf(m.get("offers"), 0);
            if (o == null) o = new Offer();
            if (o.has()) {
                o.title = Json.str(m.get("name"), "");
                return o;
            }
        }
        for (Object v : m.values()) {
            Offer o = fromLd(v, depth + 1);
            if (o != null && o.has()) return o;
        }
        return null;
    }

    @SuppressWarnings("unchecked")
    private static boolean isProduct(Map<String, Object> m) {
        Object t = m.get("@type");
        if (t instanceof String) return "Product".equalsIgnoreCase((String) t);
        if (t instanceof List)
            for (Object x : (List<Object>) t)
                if (x instanceof String && "Product".equalsIgnoreCase((String) x)) return true;
        return false;
    }

    @SuppressWarnings("unchecked")
    private static Offer offerOf(Object offers, int depth) {
        if (offers == null || depth > 3) return null;
        if (offers instanceof List) {
            for (Object x : (List<Object>) offers) {
                Offer o = offerOf(x, depth + 1);
                if (o != null && o.has()) return o;
            }
            return null;
        }
        if (!(offers instanceof Map)) return null;
        Map<String, Object> m = (Map<String, Object>) offers;
        Offer o = new Offer();
        Object p = m.get("price");
        if (p == null) p = m.get("lowPrice");
        o.price = p instanceof Number ? ((Number) p).doubleValue() : parsePrice(p == null ? "" : String.valueOf(p));
        o.currency = Json.str(m.get("priceCurrency"), "");
        if (!o.has()) {
            // вложенные офферы (AggregateOffer → offers)
            Object inner = m.get("offers");
            if (inner != null) return offerOf(inner, depth + 1);
        }
        return o;
    }

    /** значение content у метки с нужным свойством/именем (property, name или itemprop) */
    static String metaContent(String html, String key) {
        String k = key.toLowerCase(Locale.ROOT);
        Matcher m = META_RE.matcher(html);
        while (m.find()) {
            String tag = m.group();
            String low = tag.toLowerCase(Locale.ROOT);
            if (!(low.contains("property=\"" + k + "\"") || low.contains("property='" + k + "'")
                    || low.contains("name=\"" + k + "\"") || low.contains("name='" + k + "'")
                    || low.contains("itemprop=\"" + k + "\"") || low.contains("itemprop='" + k + "'"))) continue;
            Matcher c = Pattern.compile("content\\s*=\\s*(\"([^\"]*)\"|'([^']*)')", Pattern.CASE_INSENSITIVE).matcher(tag);
            if (c.find()) return c.group(2) != null ? c.group(2) : String.valueOf(c.group(3));
        }
        return "";
    }

    /** «1 299,00 ₽» → 1299.0; пусто/мусор — 0 */
    public static double parsePrice(String s) {
        if (s == null) return 0;
        String t = s.trim().replace('\u00a0', ' ').replace(",", ".").replaceAll("\\s+", "");
        // «1.299.00» → разделители тысяч: остаётся только последняя точка (десятичная)
        int last = t.lastIndexOf('.');
        if (last >= 0 && t.indexOf('.') < last) t = t.substring(0, last).replace(".", "") + t.substring(last);
        t = NUM_RE.matcher(t).replaceAll("");
        try { return Double.parseDouble(t); }
        catch (NumberFormatException e) { return 0; }
    }

    // ---- цены со страниц товаров ----------------------------------------------------------

    /** цена со страницы товара → в историю (ключ — хост и путь адреса, без меток) */
    public void append(String url, String title, double price, String currency, String srcId) {
        String key = priceKey(url);
        if (key.isEmpty() || !(price > 0)) return;
        synchronized (lock) {
            loadPrices();
            long now = System.currentTimeMillis();
            List<Map<String, Object>> list = prices.get(key);
            if (list == null) {
                list = new ArrayList<Map<String, Object>>();
                prices.put(key, list);
            }
            Map<String, Object> last = list.isEmpty() ? null : list.get(list.size() - 1);
            if (last != null && num(last.get("price")) == price && now - (long) num(last.get("ts")) < 10 * 60 * 1000)
                return;   // тот же поиск — без дублей
            Map<String, Object> p = new LinkedHashMap<String, Object>();
            p.put("ts", now);
            p.put("price", price);
            p.put("cur", cut(String.valueOf(currency == null ? "" : currency), 8));
            p.put("title", cut(String.valueOf(title == null ? "" : title), 160));
            p.put("src", cut(String.valueOf(srcId == null ? "" : srcId), 20));
            list.add(p);
            while (list.size() > PRICE_KEEP) list.remove(0);
            if (prices.size() > PRICE_URLS) {
                // переполнение: уступают товары, которые давно не встречались
                String oldest = null;
                long oldestTs = Long.MAX_VALUE;
                for (Map.Entry<String, List<Map<String, Object>>> e : prices.entrySet()) {
                    List<Map<String, Object>> l = e.getValue();
                    long ts = l.isEmpty() ? 0 : (long) num(l.get(l.size() - 1).get("ts"));
                    if (ts < oldestTs) {
                        oldestTs = ts;
                        oldest = e.getKey();
                    }
                }
                if (oldest != null) prices.remove(oldest);
            }
            savePrices();
        }
    }

    /** история одного товара: локальные цены (сразу) и архив (готовится в фоне) */
    public Map<String, Object> view(String url) {
        Map<String, Object> out = new LinkedHashMap<String, Object>();
        out.put("url", cut(String.valueOf(url == null ? "" : url), 4000));
        String key = priceKey(url);
        out.put("key", key);
        List<Object> local = new ArrayList<Object>();
        out.put("local", local);
        out.put("archive", new ArrayList<Object>());
        out.put("archiveState", "none");
        out.put("error", "");
        if (key.isEmpty()) {
            out.put("error", "адрес товара не разбирается");
            return out;
        }
        synchronized (lock) {
            loadPrices();
            List<Map<String, Object>> list = prices.get(key);
            if (list != null)
                for (Map<String, Object> p : list) {
                    Map<String, Object> row = new LinkedHashMap<String, Object>();
                    row.put("ts", p.get("ts"));
                    row.put("price", p.get("price"));
                    row.put("cur", p.get("cur"));
                    local.add(row);
                }
            loadArchive();
            long now = System.currentTimeMillis();
            Map<String, Object> a = archive.get(key);
            String state = "none";
            if (a == null) {
                startArchiveLocked(key);
                state = "pending";
            } else if ("pending".equals(a.get("state"))) {
                boolean again = !archiveJobs.contains(key) && now - (long) num(a.get("at")) > 3 * 60 * 1000;
                if (again) startArchiveLocked(key);
                state = "pending";
            } else if ("ready".equals(a.get("state"))) {
                if (now - (long) num(a.get("at")) < ARCHIVE_TTL_MS) {
                    state = "ready";
                    out.put("archive", a.get("points") == null ? new ArrayList<Object>() : a.get("points"));
                } else {
                    startArchiveLocked(key);
                    state = "pending";
                }
            } else if (now - (long) num(a.get("at")) < ARCHIVE_RETRY_MS) {
                state = "error";
                out.put("error", String.valueOf(a.get("error") == null || String.valueOf(a.get("error")).isEmpty()
                        ? "архив не ответил" : a.get("error")));
            } else {
                startArchiveLocked(key);
                state = "pending";
            }
            out.put("archiveState", state);
        }
        return out;
    }

    /** остановка помощника: незавершённые вопросы к архиву будут заданы в следующий раз */
    public void stop() {
        synchronized (lock) {
            Iterator<Map<String, Object>> it = archive.values().iterator();
            while (it.hasNext())
                if ("pending".equals(it.next().get("state"))) it.remove();
            saveArchive();
            archiveJobs.clear();
        }
        exec.shutdownNow();
        try { exec.awaitTermination(1500, TimeUnit.MILLISECONDS); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    private void startArchiveLocked(String key) {
        Map<String, Object> a = new LinkedHashMap<String, Object>();
        a.put("state", "pending");
        a.put("at", System.currentTimeMillis());
        archive.put(key, a);
        archiveJobs.add(key);
        saveArchive();
        final String k = key;
        try {
            exec.submit(new Runnable() {
                public void run() { fetchArchive(k); }
            });
        } catch (java.util.concurrent.RejectedExecutionException ignored) {
            archiveJobs.remove(k);
        }
    }

    /** снимки страницы за прошлые месяцы: архив отдаёт список (CDX) — по одному
     *  снимку в месяц; каждый снимок разбирается как исходная страница (id_) */
    private void fetchArchive(String key) {
        List<Object> points = new ArrayList<Object>();
        String state = "ready", error = "";
        try {
            Calendar cal = Calendar.getInstance(TimeZone.getTimeZone("UTC"), Locale.US);
            cal.add(Calendar.DAY_OF_MONTH, -(int) (ARCHIVE_LIMIT * 30.5));
            String from = String.format(Locale.US, "%1$tY%1$tm%1$td", cal);
            String list = archiveBase + "/cdx/search/cdx?url=" + Http.encode(key) + "&matchType=prefix&output=json"
                    + "&from=" + from + "&filter=statuscode:200&fl=timestamp,original&collapse=timestamp:6&limit=" + ARCHIVE_LIMIT;
            Object rows = Json.parse(fetcher.get(list, ARCHIVE_MS));
            if (rows instanceof List) {
                List<?> all = (List<?>) rows;
                for (int i = 1; i < all.size() && !Thread.currentThread().isInterrupted(); i++) {
                    Object row = all.get(i);
                    if (!(row instanceof List) || ((List<?>) row).size() < 2) continue;
                    String ts = String.valueOf(((List<?>) row).get(0));
                    String original = String.valueOf(((List<?>) row).get(1));
                    if (!ts.matches("\\d{14}") || !original.matches("(?i)^https?:.*")) continue;
                    String html = fetcher.get(archiveBase + "/web/" + ts + "id_/" + original, ARCHIVE_MS);
                    Offer off = htmlOffer(html);
                    if (off.has()) {
                        Map<String, Object> p = new LinkedHashMap<String, Object>();
                        p.put("ts", utc(ts));
                        p.put("price", off.price);
                        p.put("cur", cut(off.currency, 8));
                        points.add(p);
                    }
                    try { Thread.sleep(300); }   // архив не любит частых запросов
                    catch (InterruptedException e) { Thread.currentThread().interrupt(); break; }
                }
            }
            sortPoints(points);
        } catch (Exception e) {
            if (Thread.currentThread().isInterrupted()) {
                state = "pending";   // помощник останавливался — спросим в другой раз
            } else {
                state = "error";
                String message = e instanceof IOException ? "архив не ответил: " + e.getMessage() : String.valueOf(e.getMessage() == null ? e : e.getMessage());
                error = cut(message, 160);
            }
        }
        synchronized (lock) {
            archiveJobs.remove(key);
            if ("pending".equals(state)) {
                archive.remove(key);   // помощник останавливался — спросим в другой раз
            } else {
                Map<String, Object> a = new LinkedHashMap<String, Object>();
                a.put("state", state);
                a.put("at", System.currentTimeMillis());
                a.put("points", points);
                a.put("error", error);
                archive.put(key, a);
            }
            saveArchive();
        }
    }

    private static long utc(String ts) {
        Calendar c = Calendar.getInstance(TimeZone.getTimeZone("UTC"), Locale.US);
        c.clear();
        c.set(Integer.parseInt(ts.substring(0, 4)), Integer.parseInt(ts.substring(4, 6)) - 1, Integer.parseInt(ts.substring(6, 8)));
        return c.getTimeInMillis();
    }

    @SuppressWarnings("unchecked")
    private static void sortPoints(List<Object> points) {
        for (int i = 1; i < points.size(); i++) {
            Object x = points.get(i);
            int j = i - 1;
            while (j >= 0 && num(((Map<String, Object>) points.get(j)).get("ts")) > num(((Map<String, Object>) x).get("ts"))) {
                points.set(j + 1, points.get(j));
                j--;
            }
            points.set(j + 1, x);
        }
    }

    // ---- файлы ----------------------------------------------------------------------------

    private void loadPrices() {
        if (pricesLoaded) return;
        pricesLoaded = true;
        Object j = readJson(PRICES_FILE);
        if (j instanceof Map && ((Map<?, ?>) j).get("items") instanceof Map)
            copyItems(((Map<?, ?>) j).get("items"), prices);
    }

    private void loadArchive() {
        if (archiveLoaded) return;
        archiveLoaded = true;
        Object j = readJson(ARCHIVE_FILE);
        if (j instanceof Map && ((Map<?, ?>) j).get("items") instanceof Map)
            copyItems(((Map<?, ?>) j).get("items"), archive);
    }

    /** ключ → значение-объект (список цен или запись архива), как записал savePrices / saveArchive */
    @SuppressWarnings({"unchecked", "rawtypes"})
    private void copyItems(Object from, Map to) {
        for (Map.Entry<?, ?> e : ((Map<?, ?>) from).entrySet())
            if (e.getValue() instanceof Map || e.getValue() instanceof List) to.put(String.valueOf(e.getKey()), e.getValue());
    }

    private Object readJson(String name) {
        if (store == null) return null;
        String text = store.read(name);
        if (text == null || text.trim().isEmpty()) return null;
        try { return Json.parse(text); }
        catch (Json.JsonError e) { return null; }
    }

    private void savePrices() {
        if (store == null) return;
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("v", 1);
        m.put("items", prices);
        store.write(PRICES_FILE, Json.write(m));
    }

    private void saveArchive() {
        if (store == null) return;
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("v", 1);
        m.put("items", archive);
        store.write(ARCHIVE_FILE, Json.write(m));
    }

    private static double num(Object v) {
        return v instanceof Number ? ((Number) v).doubleValue() : 0;
    }

    private static String cut(String s, int max) {
        if (s == null) return "";
        return s.length() > max ? s.substring(0, max) : s;
    }

    private static String trimSlash(String s) {
        String t = s;
        while (t.endsWith("/")) t = t.substring(0, t.length() - 1);
        return t;
    }

    // ---- HTTP-клиент архива (без внешних библиотек) -----------------------------------------

    /** обычный запрос GET: текст ответа, лимит времени, перенаправления — как fetch в настольном */
    public static final class UrlFetcher implements Fetcher {
        public String get(String url, long ms) throws IOException {
            HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
            c.setInstanceFollowRedirects(true);
            c.setConnectTimeout((int) Math.min(ms, Integer.MAX_VALUE));
            c.setReadTimeout((int) Math.min(ms, Integer.MAX_VALUE));
            c.setRequestProperty("User-Agent", "you.market-helper/android");
            c.setRequestProperty("Accept", "application/json,text/html");
            try {
                int code = c.getResponseCode();
                if (code < 200 || code >= 300) throw new IOException("HTTP " + code);
                InputStream in = c.getInputStream();
                try {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    return new String(out.toByteArray(), Http.UTF8);
                } finally {
                    in.close();
                }
            } finally {
                c.disconnect();
            }
        }
    }
}
