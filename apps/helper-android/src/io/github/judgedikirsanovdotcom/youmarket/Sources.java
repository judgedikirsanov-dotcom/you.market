package io.github.judgedikirsanovdotcom.youmarket;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Sources — таблица источников поиска: те же адреса, что знает страница
 * (таблица хостов SRC_HOSTS из bridge-lib.js — её сверяют тесты против живой
 * библиотеки страницы, apps/helper-android/tests/android_tests.js).
 *
 * Помимо поисковиков и площадок помощник обходит магазины из реестра
 * (id «shop»: адрес поиска присылает страница, хост обязан быть магазином).
 */
public final class Sources {

    private Sources() {}

    /** id источника «магазин из реестра» */
    public static final String SHOP = "shop";

    public static final List<String> IDS = Collections.unmodifiableList(Arrays.asList(
            "google", "yandex", "bing", "ddg", "brave", "mojeek", "marginalia",
            "ozon", "avito", "ali", "wb", "yamarket", "citilink", "dns", "mvideo", "megamarket", "ebay", "amazon"));

    /** витрины: карточки подгружаются по мере прокрутки — помощник листает ленту */
    public static final List<String> FEED_IDS = Collections.unmodifiableList(Arrays.asList(
            "ozon", "avito", "ali", "wb", "yamarket", "citilink", "dns", "mvideo", "megamarket", "ebay", "amazon"));

    public static final Map<String, String> NAMES;
    /** id → хосты, на которых живёт выдача этого источника */
    public static final Map<String, List<String>> HOSTS;

    static {
        Map<String, String> names = new HashMap<String, String>();
        names.put("google", "Google");
        names.put("yandex", "Яндекс");
        names.put("bing", "Bing");
        names.put("ddg", "DuckDuckGo");
        names.put("brave", "Brave");
        names.put("mojeek", "Mojeek");
        names.put("marginalia", "Marginalia");
        names.put("ozon", "Ozon");
        names.put("avito", "Avito");
        names.put("ali", "AliExpress");
        names.put("wb", "Wildberries");
        names.put("yamarket", "Яндекс Маркет");
        names.put("citilink", "Ситилинк");
        names.put("dns", "DNS");
        names.put("mvideo", "М-Видео");
        names.put("megamarket", "Мегамаркет");
        names.put("ebay", "eBay");
        names.put("amazon", "Amazon");
        NAMES = Collections.unmodifiableMap(names);

        Map<String, List<String>> hosts = new HashMap<String, List<String>>();
        hosts.put("google", Collections.unmodifiableList(Arrays.asList("google.com", "www.google.com")));
        hosts.put("yandex", Collections.unmodifiableList(Arrays.asList("ya.ru", "yandex.ru", "www.yandex.ru")));
        hosts.put("bing", Collections.unmodifiableList(Arrays.asList("bing.com", "www.bing.com")));
        hosts.put("ddg", Collections.unmodifiableList(Arrays.asList("duckduckgo.com", "html.duckduckgo.com", "lite.duckduckgo.com")));
        hosts.put("brave", Collections.unmodifiableList(Collections.singletonList("search.brave.com")));
        hosts.put("mojeek", Collections.unmodifiableList(Arrays.asList("mojeek.com", "www.mojeek.com")));
        hosts.put("marginalia", Collections.unmodifiableList(Collections.singletonList("marginalia-search.com")));
        hosts.put("ozon", Collections.unmodifiableList(Arrays.asList("ozon.ru", "www.ozon.ru")));
        hosts.put("avito", Collections.unmodifiableList(Arrays.asList("avito.ru", "www.avito.ru")));
        hosts.put("ali", Collections.unmodifiableList(Arrays.asList("aliexpress.ru", "www.aliexpress.ru")));
        hosts.put("wb", Collections.unmodifiableList(Arrays.asList("wildberries.ru", "www.wildberries.ru")));
        // до «yandex»: это отдельный источник
        hosts.put("yamarket", Collections.unmodifiableList(Arrays.asList("market.yandex.ru", "market.yandex.by", "market.yandex.kz")));
        hosts.put("citilink", Collections.unmodifiableList(Arrays.asList("citilink.ru", "www.citilink.ru")));
        hosts.put("dns", Collections.unmodifiableList(Arrays.asList("dns-shop.ru", "www.dns-shop.ru")));
        hosts.put("mvideo", Collections.unmodifiableList(Arrays.asList("mvideo.ru", "www.mvideo.ru")));
        hosts.put("megamarket", Collections.unmodifiableList(Arrays.asList("megamarket.ru", "www.megamarket.ru")));
        hosts.put("ebay", Collections.unmodifiableList(Arrays.asList("ebay.com", "www.ebay.com")));
        hosts.put("amazon", Collections.unmodifiableList(Arrays.asList("amazon.com", "www.amazon.com")));
        HOSTS = Collections.unmodifiableMap(hosts);
    }

    private static final Map<String, String> BY_HOST;

    static {
        Map<String, String> m = new HashMap<String, String>();
        for (Map.Entry<String, List<String>> e : HOSTS.entrySet())
            for (String host : e.getValue()) m.put(host, e.getKey());
        BY_HOST = Collections.unmodifiableMap(m);
    }

    /** семьи хостов — те же правила, что в bridge-lib.js (порядок важен: Маркет раньше Яндекса) */
    private static final Object[][] RULES = {
            { "(^|\\.)google\\.[a-z.]+$", "google" },
            { "^market\\.yandex\\.[a-z.]+$", "yamarket" },
            { "(^|\\.)yandex\\.[a-z.]+$|(^|\\.)ya\\.ru$", "yandex" },
            { "(^|\\.)bing\\.com$", "bing" },
            { "(^|\\.)duckduckgo\\.com$", "ddg" },
            { "(^|\\.)brave\\.com$", "brave" },
            { "(^|\\.)mojeek\\.com$", "mojeek" },
            { "(^|\\.)marginalia-search\\.com$", "marginalia" },
            { "(^|\\.)ozon\\.ru$", "ozon" },
            { "(^|\\.)avito\\.ru$", "avito" },
            { "(^|\\.)aliexpress\\.ru$", "ali" },
            { "(^|\\.)wildberries\\.ru$", "wb" },
            { "(^|\\.)citilink\\.ru$", "citilink" },
            { "(^|\\.)dns-shop\\.ru$", "dns" },
            { "(^|\\.)mvideo\\.ru$", "mvideo" },
            { "(^|\\.)megamarket\\.ru$", "megamarket" },
            { "(^|\\.)ebay\\.[a-z.]+$", "ebay" },
            { "(^|\\.)amazon\\.[a-z.]+$", "amazon" }
    };

    /** id источника по хосту или null — как FSBridge.detectSrcFromHost на странице */
    public static String byHost(String host) {
        if (host == null) return null;
        String h = host.toLowerCase(Locale.ROOT);
        String exact = BY_HOST.get(h);
        if (exact != null) return exact;
        for (Object[] rule : RULES)
            if (Pattern.matches((String) rule[0], h)) return (String) rule[1];
        return null;
    }

    /** человекочитаемое имя источника */
    public static String name(String id) {
        String n = NAMES.get(id);
        return n == null ? id : n;
    }

    public static boolean known(String id) {
        return IDS.contains(id);
    }

    /** витрина: карточки подгружаются по мере прокрутки */
    public static boolean feed(String id) {
        return FEED_IDS.contains(id);
    }
}
