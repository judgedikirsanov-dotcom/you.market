package io.github.judgedikirsanovdotcom.youmarket;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * FakePage — окно-подделка для тестов CrawlLoop на JVM: отвечает на конверты
 * тем, что задано в сценарии, без WebView. Умеет главное свойство настоящего
 * окна: после навигации ещё несколько опросов отвечает прежний документ —
 * с прежней меткой (как WebView, пока не загрузилась новая страница).
 *
 * Сценарий: collect / product — ответы новой страницы по опросам (последний
 * повторяется); oldCollect / oldProduct — прежнего документа; mark — конверт
 * «почему нет цены и форма поиска»; targets — ссылки за ценами. Ответ null —
 * страница не отвечает вовсе.
 */
public final class FakePage implements CrawlLoop.Page {

    public static final class Script {
        public Map<String, Object> oldCollect;
        public List<Map<String, Object>> collect = new ArrayList<Map<String, Object>>();
        public Map<String, Object> oldProduct;
        public List<Map<String, Object>> product = new ArrayList<Map<String, Object>>();
        public Map<String, Object> mark;
        public Map<String, Object> targets;
        public int staleEvals = 0;         // сколько опросов после навигации отвечает прежний документ
        public boolean loaded = true;      // новая страница загрузилась (событие загрузки)
        public String navError = "";
    }

    public final Script script;
    public int opens = 0;
    public int evals = 0;
    public int scrolls = 0;
    public long stamp = 0;

    private int sinceOpen = 0;
    private int collectAsks = 0;
    private int productAsks = 0;
    private long openedAt = 0;

    public FakePage(Script script) {
        this.script = script;
    }

    // ---- конверты сценария ----------------------------------------------------------------

    /** конверт «сбор выдачи»: n товаров, адрес страницы; block / empty / diag — когда товаров нет */
    public static Map<String, Object> collect(int n, String url) {
        return collect(n, url, "", "", null);
    }

    public static Map<String, Object> collect(int n, String url, String block, String empty, Map<String, Object> diag) {
        List<Object> items = new ArrayList<Object>();
        for (int i = 0; i < n; i++) {
            Map<String, Object> it = new LinkedHashMap<String, Object>();
            it.put("t", "товар " + (i + 1));
            it.put("url", "https://www.eldorado.ru/product/" + (i + 1));
            items.add(it);
        }
        Map<String, Object> m = env("ok", 1, "url", url, "wd", false, "n", n, "ai", false, "hl", 500 + n * 40,
                "p", Json.write(env("q", "велосипед", "items", items, "html", "<html>" + url + "</html>")));
        if (n == 0) {
            m.put("b", block);
            m.put("e", empty);
            m.put("d", diag);
        }
        return m;
    }

    /** конверт «страница товара» */
    public static Map<String, Object> product(String url, String title, Object price) {
        Map<String, Object> p = new LinkedHashMap<String, Object>();
        p.put("url", url);
        p.put("title", title);
        p.put("price", price);
        p.put("currency", price == null ? null : "RUB");
        p.put("img", null);
        p.put("via", price == null ? "" : "jsonld");
        return env("ok", 1, "url", url, "p", p);
    }

    public static Map<String, Object> env(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put(String.valueOf(kv[i]), kv[i + 1]);
        return m;
    }

    public static Map<String, Object> map(Object... kv) {
        return env(kv);
    }

    // ---- окно -------------------------------------------------------------------------------

    public long open(String url) {
        opens++;
        stamp = opens;
        sinceOpen = 0;
        collectAsks = 0;
        productAsks = 0;
        openedAt = System.currentTimeMillis();
        return stamp;
    }

    public String eval(String js) {
        evals++;
        sinceOpen++;
        boolean stale = sinceOpen <= script.staleEvals;
        Map<String, Object> reply;
        if (js.indexOf("window.scrollTo") >= 0) {
            scrolls++;
            return "1";
        } else if (js.indexOf("pickProductTargets(") >= 0) {
            reply = script.targets;
        } else if (js.indexOf("detectSearchForm") >= 0) {
            reply = script.mark;
        } else if (js.indexOf("productCollect()") >= 0) {
            reply = stale ? script.oldProduct : pick(script.product, productAsks++);
        } else {
            reply = stale ? script.oldCollect : pick(script.collect, collectAsks++);
        }
        if (reply == null) return null;
        Map<String, Object> copy = new LinkedHashMap<String, Object>(reply);
        if (stale) copy.put("st", stamp);   // прежний документ отвечает со своей меткой
        return Json.write(Json.write(copy)); // WebView возвращает JSON-значение: строка в строке
    }

    private static Map<String, Object> pick(List<Map<String, Object>> list, int index) {
        if (list.isEmpty()) return null;
        return list.get(Math.min(index, list.size() - 1));
    }

    public boolean loaded() {
        return script.loaded;
    }

    public long loadedAt() {
        return script.loaded ? openedAt : 0;   // как WebView: время события загрузки
    }

    public String navError() {
        return script.navError;
    }
}
