package io.github.judgedikirsanovdotcom.youmarket;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Sources — таблица источников поиска: те же десять источников, что знает
 * страница, и те же адреса (таблица хостов из bridge-lib.js — её сверяют тесты
 * против живой библиотеки страницы, apps/helper-android/tests/android_tests.js).
 */
public final class Sources {

    private Sources() {}

    public static final List<String> IDS = Collections.unmodifiableList(Arrays.asList(
            "google", "yandex", "bing", "ddg", "brave", "mojeek", "marginalia", "ozon", "avito", "ali"));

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
        NAMES = Collections.unmodifiableMap(names);

        Map<String, List<String>> hosts = new HashMap<String, List<String>>();
        hosts.put("google", Collections.unmodifiableList(Arrays.asList("google.com", "www.google.com")));
        hosts.put("yandex", Collections.unmodifiableList(Arrays.asList("ya.ru", "yandex.ru")));
        hosts.put("bing", Collections.unmodifiableList(Arrays.asList("bing.com", "www.bing.com")));
        hosts.put("ddg", Collections.unmodifiableList(Arrays.asList("duckduckgo.com", "html.duckduckgo.com", "lite.duckduckgo.com")));
        hosts.put("brave", Collections.unmodifiableList(Collections.singletonList("search.brave.com")));
        hosts.put("mojeek", Collections.unmodifiableList(Arrays.asList("mojeek.com", "www.mojeek.com")));
        hosts.put("marginalia", Collections.unmodifiableList(Collections.singletonList("marginalia-search.com")));
        hosts.put("ozon", Collections.unmodifiableList(Arrays.asList("ozon.ru", "www.ozon.ru")));
        hosts.put("avito", Collections.unmodifiableList(Arrays.asList("avito.ru", "www.avito.ru")));
        hosts.put("ali", Collections.unmodifiableList(Arrays.asList("aliexpress.ru", "www.aliexpress.ru")));
        HOSTS = Collections.unmodifiableMap(hosts);
    }

    private static final Map<String, String> BY_HOST;

    static {
        Map<String, String> m = new HashMap<String, String>();
        for (Map.Entry<String, List<String>> e : HOSTS.entrySet())
            for (String host : e.getValue()) m.put(host, e.getKey());
        BY_HOST = Collections.unmodifiableMap(m);
    }

    /** id источника по хосту или null — как FSBridge.detectSrcFromHost на странице */
    public static String byHost(String host) {
        if (host == null) return null;
        return BY_HOST.get(host.toLowerCase(java.util.Locale.ROOT));
    }

    /** человекочитаемое имя источника */
    public static String name(String id) {
        String n = NAMES.get(id);
        return n == null ? id : n;
    }

    public static boolean known(String id) {
        return IDS.contains(id);
    }
}
