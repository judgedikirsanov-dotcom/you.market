package io.github.judgedikirsanovdotcom.youmarket;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Registry — реестр магазинов Android-помощника: те же записи и тот же файл
 * registry.json, что у настольного (apps/web/registry.js), слово в слово.
 *
 * Поисковики дают не все магазины. Реестр — список площадок, сетевых и
 * интернет-магазинов, которые помощник обходит напрямую, помимо выдачи:
 *   • встроенный список — Эльдорадо, Kaspi, Regard (адреса поиска проверены);
 *   • найденные при поиске — на странице товара помощник находит форму поиска
 *     магазина (bridge-lib detectSearchForm) и запоминает, как в нём ищут;
 *   • обновление при запуске — по последней теме поисков и региону поисковики
 *     показывают, кто продаёт рядом; новые магазины — в реестр.
 *
 * В реестре только адреса магазинов, ничего личного.
 */
public final class Registry {

    private Registry() {}

    public static final int VERSION = 1;
    public static final long REFRESH_DAYS = 7;      // как часто помощник обновляет реестр при запуске
    public static final int MAX_STORES = 300;

    /** запись реестра: магазин и адрес его поиска (шаблон с «{q}») */
    public static final class Store {
        public String host = "";
        public String name = "";
        public String search = "";
        public List<String> cats = new ArrayList<String>();
        public String kind = "online";   // market | chain | online
        public String src = "search";     // builtin | startup | search
        public String region = "";
        public long hits;
        public long seen;
        public String foundWith = "";

        public Store() {}

        public Store(String host, String name, String search, String kind) {
            this.host = host;
            this.name = name;
            this.search = search;
            this.kind = kind;
            this.src = "builtin";
        }

        public Store copy() {
            Store c = new Store();
            c.host = host;
            c.name = name;
            c.search = search;
            c.cats = new ArrayList<String>(cats);
            c.kind = kind;
            c.src = src;
            c.region = region;
            c.hits = hits;
            c.seen = seen;
            c.foundWith = foundWith;
            return c;
        }
    }

    public static final List<Store> BUILTIN;

    static {
        List<Store> b = new ArrayList<Store>();
        b.add(new Store("www.eldorado.ru", "Эльдорадо", "https://www.eldorado.ru/search/?q={q}", "chain"));
        b.add(new Store("kaspi.kz", "Kaspi", "https://kaspi.kz/shop/search/?text={q}", "market"));
        b.get(1).region = "KZ";
        b.add(new Store("www.regard.ru", "Regard", "https://www.regard.ru/catalog?search={q}", "online"));
        BUILTIN = java.util.Collections.unmodifiableList(b);
    }

    // поисковики, соцсети, энциклопедии и прочие не-магазины: в реестр не попадают
    private static final Pattern NOT_SHOP_RE = Pattern.compile(
            "(^|\\.)(google\\.[a-z.]+|yandex\\.[a-z.]+|ya\\.ru|bing\\.com|duckduckgo\\.com|brave\\.com|mojeek\\.com|"
            + "marginalia-search\\.com|wikipedia\\.org|youtube\\.com|youtu\\.be|vk\\.com|vk\\.ru|ok\\.ru|telegram\\.org|t\\.me|"
            + "dzen\\.ru|rambler\\.ru|mail\\.ru|habr\\.com|reddit\\.com|pinterest\\.[a-z.]+|instagram\\.com|facebook\\.com|x\\.com|"
            + "twitter\\.com|tiktok\\.com|github\\.com|apple\\.com|developer\\.|docs\\.|support\\.|help\\.|forum\\.[a-z0-9.-]+|"
            + "community\\.|answers\\.|quora\\.com|stackexchange\\.com|stackoverflow\\.com|avito\\.ru|aliexpress\\.ru|ozon\\.ru|"
            + "wildberries\\.ru|market\\.yandex\\.[a-z.]+|citilink\\.ru|dns-shop\\.ru|mvideo\\.ru|megamarket\\.ru|ebay\\.[a-z.]+|"
            + "amazon\\.[a-z.]+|web\\.archive\\.org|archive\\.org)$", Pattern.CASE_INSENSITIVE);
    private static final Pattern LOCAL_RE = Pattern.compile(
            "^(localhost|127\\.|10\\.|192\\.168\\.|172\\.(1[6-9]|2\\d|3[01])\\.|\\[?::1\\]?|0\\.0\\.0\\.0)$");
    private static final Pattern IPV4_RE = Pattern.compile("^(\\d{1,3}\\.){3}\\d{1,3}$");
    private static final Pattern TAIL_RE = Pattern.compile("\\.(local|internal|localhost|lan|home|test|invalid|example)$");
    private static final Pattern SEARCH_RE = Pattern.compile("^https?://[^\\s/]+/[^\\s]*\\{q\\}[^\\s]*$");

    private static final Pattern SCHEME_RE = Pattern.compile("^[a-z]+://");
    private static final Pattern CUT_RE = Pattern.compile("[/?#].*$");
    private static final Pattern PORT_RE = Pattern.compile(":\\d+$");
    private static final Pattern WWW_RE = Pattern.compile("^www\\.");

    public long updatedAt;
    public long refreshedAt;
    public String region = "";
    public final List<Store> stores = new ArrayList<Store>();

    public static String normHost(String h) {
        String s = h == null ? "" : h.trim().toLowerCase(Locale.ROOT);
        s = SCHEME_RE.matcher(s).replaceFirst("");
        s = CUT_RE.matcher(s).replaceFirst("");
        s = PORT_RE.matcher(s).replaceFirst("");
        return WWW_RE.matcher(s).replaceFirst("");
    }

    public static String keyOf(Store s) {
        return s == null ? "" : normHost(s.host);
    }

    public static boolean isShopHost(String host) {
        String h = normHost(host);
        return !h.isEmpty() && !NOT_SHOP_RE.matcher(h).find() && !LOCAL_RE.matcher(h).find()
                && !IPV4_RE.matcher(h).matches() && !TAIL_RE.matcher(h).find();
    }

    /** адрес поиска магазина по запросу (шаблон с «{q}») */
    public static String searchUrl(Store s, String q) {
        String t = s == null ? "" : s.search;
        if (t.isEmpty()) return "";
        return t.replace("{q}", Http.encode(String.valueOf(q == null ? "" : q).trim()));
    }

    public static boolean valid(Store s) {
        if (s == null || keyOf(s).isEmpty()) return false;
        if (!SEARCH_RE.matcher(s.search).matches()) return false;
        return !NOT_SHOP_RE.matcher(keyOf(s)).find();
    }

    /** пустой реестр: встроенные записи с адресами поиска + поля файла */
    public static Registry empty() {
        Registry r = new Registry();
        for (Store s : BUILTIN) r.stores.add(s.copy());
        return r;
    }

    /** реестр из текста файла (пустой или битый файл — встроенные записи) */
    @SuppressWarnings("unchecked")
    public static Registry load(String text) {
        Registry r = empty();
        List<Store> builtin = new ArrayList<Store>(r.stores);
        r.stores.clear();
        if (text != null && !text.trim().isEmpty()) {
            try {
                Object j = Json.parse(text);
                if (j instanceof Map) {
                    Map<String, Object> m = (Map<String, Object>) j;
                    r.updatedAt = (long) num(m.get("updatedAt"));
                    r.refreshedAt = (long) num(m.get("refreshedAt"));
                    r.region = cut(Json.str(m.get("region"), ""), 80);
                    Object list = m.get("stores");
                    if (list instanceof List)
                        for (Object o : (List<Object>) list) {
                            if (r.stores.size() >= MAX_STORES) break;
                            Store s = fromJson(o);
                            if (valid(s)) r.stores.add(clean(s));
                        }
                }
            } catch (Json.JsonError ignored) {
                // битый файл — реестр начинается заново
            }
        }
        mergeInto(r.stores, builtin);
        return r;
    }

    @SuppressWarnings("unchecked")
    private static Store fromJson(Object o) {
        Store s = new Store();
        if (!(o instanceof Map)) return s;
        Map<String, Object> m = (Map<String, Object>) o;
        s.host = Json.str(m.get("host"), "");
        s.name = Json.str(m.get("name"), "");
        s.search = Json.str(m.get("search"), "");
        s.kind = Json.str(m.get("kind"), "online");
        s.src = Json.str(m.get("src"), "search");
        s.region = Json.str(m.get("region"), "");
        s.foundWith = Json.str(m.get("foundWith"), "");
        s.hits = (long) num(m.get("hits"));
        s.seen = (long) num(m.get("seen"));
        Object cats = m.get("cats");
        if (cats instanceof List)
            for (Object c : (List<Object>) cats) {
                if (s.cats.size() >= 12) break;
                s.cats.add(String.valueOf(c));
            }
        return s;
    }

    private static double num(Object v) {
        return v instanceof Number ? ((Number) v).doubleValue() : 0;
    }

    /** запись в полях файла: длины полей ограничены, неизвестные значения — по умолчанию */
    private static Store clean(Store s) {
        Store c = new Store();
        c.host = cut(s.host, 120);
        c.name = cut(s.name, 80);
        c.search = cut(s.search, 300);
        for (String x : s.cats) {
            if (c.cats.size() >= 12) break;
            c.cats.add(x);
        }
        c.kind = "market".equals(s.kind) || "chain".equals(s.kind) || "online".equals(s.kind) ? s.kind : "online";
        c.src = "builtin".equals(s.src) || "startup".equals(s.src) || "search".equals(s.src) ? s.src : "search";
        c.region = cut(s.region, 40);
        c.hits = Math.max(0, s.hits);
        c.seen = s.seen;
        c.foundWith = cut(s.foundWith, 80);
        return c;
    }

    private static String cut(String s, int max) {
        if (s == null) return "";
        return s.length() > max ? s.substring(0, max) : s;
    }

    /** соединить два списка: общий ключ — хост без «www.»; hits складываются,
     *  cats объединяются, встроенная запись даёт имя и адрес поиска */
    private static void mergeInto(List<Store> out, List<Store> found) {
        Map<String, Store> idx = new LinkedHashMap<String, Store>();
        for (Store x : out) idx.put(keyOf(x), x);
        for (Store f : found) {
            if (!valid(f)) continue;
            Store c = clean(f);
            String k = keyOf(c);
            if (k.isEmpty()) continue;
            Store o = idx.get(k);
            if (o == null) {
                idx.put(k, c);
                out.add(c);
                continue;
            }
            o.hits = Math.min(100000, o.hits + c.hits);
            if (c.seen > o.seen) {
                o.seen = c.seen;
                if (o.name.isEmpty()) o.name = c.name;
            }
            if ("builtin".equals(c.src)) {
                o.src = "builtin";
                o.search = c.search;
                o.name = c.name;
                o.kind = c.kind;
            } else if (o.search.isEmpty()) o.search = c.search;
            for (String x : c.cats) {
                if (o.cats.size() >= 12) break;
                if (!o.cats.contains(x)) o.cats.add(x);
            }
            if (o.region.isEmpty()) o.region = c.region;
            if (o.foundWith.isEmpty()) o.foundWith = c.foundWith;
        }
        while (out.size() > MAX_STORES) out.remove(out.size() - 1);
    }

    /** новая находка: {host, name, search, cats} → обновлённая запись (или null) */
    public Store learn(Store found, long now) {
        if (!valid(found)) return null;
        found.src = "search";
        found.hits = 1;
        found.seen = now;
        Store f = clean(found);
        String k = keyOf(f);
        for (Store s : stores) {
            if (!keyOf(s).equals(k)) continue;
            s.hits = Math.min(100000, s.hits + 1);
            s.seen = f.seen;
            if (!"builtin".equals(s.src) && !f.search.isEmpty()) s.search = f.search;
            for (String x : f.cats) {
                if (s.cats.size() >= 12) break;
                if (!s.cats.contains(x)) s.cats.add(x);
            }
            if (s.name.isEmpty()) s.name = f.name;
            updatedAt = now;
            return s;
        }
        stores.add(f);
        // переполнение: уступают места давно не встречавшиеся не-встроенные записи
        while (stores.size() > MAX_STORES) {
            Store evict = null;
            for (Store s : stores) {
                if ("builtin".equals(s.src)) continue;
                if (evict == null || s.seen < evict.seen || (s.seen == evict.seen && s.hits < evict.hits)) evict = s;
            }
            if (evict == null) break;
            stores.remove(evict);
        }
        updatedAt = now;
        return f;
    }

    public String saveText() {
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("v", VERSION);
        m.put("updatedAt", updatedAt);
        m.put("region", region);
        m.put("refreshedAt", refreshedAt);
        List<Object> list = new ArrayList<Object>();
        for (Store s : stores) list.add(toJson(s));
        m.put("stores", list);
        return Json.write(m);
    }

    private static Map<String, Object> toJson(Store s) {
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("host", s.host);
        m.put("name", s.name);
        m.put("search", s.search);
        m.put("cats", new ArrayList<String>(s.cats));
        m.put("kind", s.kind);
        m.put("src", s.src);
        m.put("region", s.region);
        m.put("hits", s.hits);
        m.put("seen", s.seen);
        m.put("foundWith", s.foundWith);
        return m;
    }

    /** пора обновлять реестр при запуске (раз в REFRESH_DAYS) */
    public boolean stale(long now) {
        return refreshedAt <= 0 || now - refreshedAt > REFRESH_DAYS * 86400000L;
    }

    public Store find(String host) {
        String k = normHost(host);
        for (Store s : stores)
            if (keyOf(s).equals(k)) return s;
        return null;
    }

    /** сводка для страницы: сколько магазинов в реестре */
    public Map<String, Object> summary() {
        int builtin = 0;
        for (Store s : stores)
            if ("builtin".equals(s.src)) builtin++;
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("total", stores.size());
        m.put("builtin", builtin);
        m.put("discovered", stores.size() - builtin);
        m.put("updatedAt", updatedAt);
        m.put("refreshedAt", refreshedAt);
        return m;
    }

    /** запись для страницы: адрес поиска, категория, вид — без служебных полей */
    public static Map<String, Object> view(Store s) {
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        m.put("host", s.host);
        m.put("name", s.name.isEmpty() ? keyOf(s) : s.name);
        m.put("search", s.search);
        m.put("cats", new ArrayList<String>(s.cats));
        m.put("kind", s.kind);
        m.put("src", s.src);
        m.put("region", s.region);
        return m;
    }
}
