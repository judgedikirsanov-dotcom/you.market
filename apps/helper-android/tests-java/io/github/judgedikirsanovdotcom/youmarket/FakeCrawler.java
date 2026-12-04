package io.github.judgedikirsanovdotcom.youmarket;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * FakeCrawler — обход-подделка для тестов HelperCore на обычной JVM: отвечает
 * тем, что написали в сценарии, без браузера. Как fake_net.js в тестах настольного
 * помощника. Если результат в сценарии не задан — отвечает успехом с одним товаром.
 *
 * Сценарий задаёт и «как человек» часть обхода (3.12): какие ссылки выдачи
 * открыть за ценами (targets; по умолчанию — первые ссылки товаров отчёта) и
 * что прочитано на каждой странице товара (probes: адрес → цена и форма поиска).
 */
public final class FakeCrawler implements HelperCore.Crawler {

    public static final class Script {
        public HelperCore.Result result;   // что вернуть (null — успех с товарами)
        public long sleepMs = 0;            // сколько «обходить» (для отмены и замены)
        public int items = 1;               // сколько товаров в отчёте
        public String linkHost = "www.eldorado.ru";   // на каком магазине ведут ссылки отчёта
        public List<String[]> targets;      // ссылки за ценами (null — товары отчёта, до limit)
        public Map<String, HelperCore.Probe> probes = new HashMap<String, HelperCore.Probe>();   // адрес → страница
        public HelperCore.Probe anyProbe;   // страница, если адреса нет в probes (null — «не загрузилась»)
        public boolean human;               // страницу с капчей есть кому показать
        public HelperCore.Result unblocked;  // что выдадут после проверки человека (null — выдача «после вашей проверки»)
        public boolean humanPrice = true;   // человек прошёл проверку на странице товара — цена получена
    }

    public final Script script;
    public int visits = 0;
    public int probes = 0;
    public int unblocks = 0;
    public int humanizes = 0;
    public final List<String> probed = new ArrayList<String>();

    public FakeCrawler(Script script) {
        this.script = script;
    }

    /** отчёт страницы: товары со ссылками (по числу script.items) */
    public String payload() {
        StringBuilder items = new StringBuilder();
        for (int i = 0; i < Math.max(1, script.items); i++) {
            if (items.length() > 0) items.append(',');
            items.append("{\"t\":\"товар ").append(i + 1).append("\",\"url\":\"https://").append(script.linkHost).append("/product/").append(i + 1).append("\"}");
        }
        return "{\"q\":\"велосипед\",\"items\":[" + items + "]}";
    }

    @Override
    public HelperCore.Result visit(HelperCore.Source src, HelperCore.Job job) {
        visits++;
        long until = System.currentTimeMillis() + script.sleepMs;
        while (System.currentTimeMillis() < until && !job.cancelled) {
            try { Thread.sleep(20); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); break; }
        }
        if (script.result != null) return script.result;
        int n = Math.max(1, script.items);
        return HelperCore.Result.ok(payload(), src.url, n, 5, true, false);
    }

    @Override
    public List<String[]> targets(String payloadRaw, int limit, String q) {
        if (script.targets != null) return script.targets;
        List<String[]> out = new ArrayList<String[]>();
        try {
            Object items = Json.parseObject(payloadRaw).get("items");
            if (items instanceof List)
                for (Object it : (List<?>) items) {
                    if (out.size() >= limit) break;
                    Object u = it instanceof Map ? ((Map<?, ?>) it).get("url") : null;
                    if (u != null) out.add(new String[]{String.valueOf(u), String.valueOf(((Map<?, ?>) it).get("t"))});
                }
        } catch (Json.JsonError ignored) { }
        return out;
    }

    @Override
    public HelperCore.Probe probe(String url, HelperCore.Job job) {
        probes++;
        probed.add(url);
        HelperCore.Probe p = script.probes.get(url);
        if (p != null) return p;
        if (script.anyProbe != null) return script.anyProbe;
        return HelperCore.Probe.fail(url, "страница не загрузилась за 12 с");
    }

    /** страница товара с ценой (как productCollect: JSON-LD) */
    public static HelperCore.Probe priced(String url, String title, double price, String currency) {
        HelperCore.Probe p = new HelperCore.Probe();
        p.url = url;
        p.title = title;
        p.price = price;
        p.currency = currency;
        p.via = "jsonld";
        p.ms = 1200;
        return p;
    }

    /** страница товара с капчей: цены нет, видна причина проверки */
    public static HelperCore.Probe blocked(String url, String title, String why) {
        HelperCore.Probe p = new HelperCore.Probe();
        p.url = url;
        p.title = title;
        p.why = why;
        p.ms = 1500;
        return p;
    }

    @Override
    public HelperCore.Result unblock(HelperCore.Source src, HelperCore.Result blocked, HelperCore.Job job) {
        unblocks++;
        if (script.unblocked != null) return script.unblocked;
        HelperCore.Result r = HelperCore.Result.ok(payload(), blocked.url, Math.max(1, script.items), blocked.ms + 3000, true, false);
        r.note = "после вашей проверки";
        return r;
    }

    @Override
    public boolean humanize(String url, HelperCore.Probe probe, HelperCore.Job job) {
        humanizes++;
        if (!script.humanPrice || job.cancelled) return false;
        probe.price = 9999;
        probe.title = "Товар после проверки";
        probe.currency = "RUB";
        probe.via = "jsonld";
        return true;
    }

    @Override
    public boolean human() {
        return script.human;
    }
}
