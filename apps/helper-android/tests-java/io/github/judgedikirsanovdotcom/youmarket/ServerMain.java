package io.github.judgedikirsanovdotcom.youmarket;

import java.net.InetAddress;
import java.net.ServerSocket;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * ServerMain — для сценария apps/helper-android/tests/android_tests.js: настоящий
 * HelperCore и настоящий ServerLoop, только обход — подделка с управлением по
 * адресу источника (как fake_net.js у настольного):
 *   &fsn=N        сколько товаров в отчёте (по умолчанию 2)
 *   &fsblank=1    отчёт с ошибкой «страница без результатов»
 *   &fsslow=N     обход тянется N мс — проверка отмены и замены
 *
 * За ценами открываются ссылки товаров отчёта: цена (4242 RUB) есть только у
 * первого товара, остальные страницы — «без цены». Папка данных — временная
 * (реестр и история цен живут, пока работает процесс).
 * Пишет «ПОРТ N» и работает до конца процесса.
 */
public final class ServerMain {

    public static void main(String[] args) throws Exception {
        ServerSocket probe = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
        int port = probe.getLocalPort();
        probe.close();
        // каталог страницы (apps/web) передаёт android_tests.js; version.json — в корне
        final java.io.File web = new java.io.File(args.length > 0 ? args[0] : "apps/web");
        HelperCore.UiFiles ui = new HelperCore.UiFiles() {
            public String get(String name) {
                try {
                    java.io.File f = "version.json".equals(name)
                            ? new java.io.File(web.getParentFile().getParentFile(), "version.json")
                            : new java.io.File(web, name);
                    if (!f.isFile()) return null;
                    return new String(java.nio.file.Files.readAllBytes(f.toPath()), "UTF-8");
                } catch (Exception e) { return null; }
            }
        };
        final Object stopFlag = new Object();
        HelperCore.Stopper stopper = new HelperCore.Stopper() {
            public void shutdown() {
                synchronized (stopFlag) { stopFlag.notifyAll(); }
            }
        };
        HelperCore.Browser browser = new HelperCore.Browser() {
            public boolean ok() { return true; }

            public String name() { return "Android WebView"; }

            public String version() { return "146.0.1"; }

            public String error() { return ""; }
        };
        HelperCore.DataStore store = new HelperCore.FileStore(
                new java.io.File(System.getProperty("java.io.tmpdir"), "fs-android-server-" + port));
        HelperCore core = new HelperCore("9.9.9", port, "https://judgedikirsanov-dotcom.github.io",
                crawler(), browser, null, ui, stopper, store, "https://archive.test", new PriceHistory.Fetcher() {
                    public String get(String url, long ms) throws java.io.IOException { throw new java.io.IOException("offline"); }
                });
        ServerLoop server = new ServerLoop(port, core);
        server.start();
        System.out.println("ПОРТ " + port);
        synchronized (stopFlag) {
            while (true) stopFlag.wait(60_000);
        }
    }

    private static HelperCore.Crawler crawler() {
        return new HelperCore.Crawler() {
            public HelperCore.Result visit(HelperCore.Source src, HelperCore.Job job) {
                long t0 = System.currentTimeMillis();
                long slow = param(src.url, "fsslow", 0);
                while (System.currentTimeMillis() - t0 < slow && !job.cancelled) {
                    try { Thread.sleep(20); }
                    catch (InterruptedException e) { Thread.currentThread().interrupt(); break; }
                }
                long ms = System.currentTimeMillis() - t0;
                if (job.cancelled) return HelperCore.Result.err("отменено", ms);
                if (src.url.contains("fsblank=1")) return HelperCore.Result.err("страница без результатов", ms);
                int n = (int) param(src.url, "fsn", 2);
                StringBuilder items = new StringBuilder();
                for (int i = 0; i < n; i++) {
                    if (items.length() > 0) items.append(',');
                    items.append("{\"t\":\"товар ").append(i + 1).append("\",\"price\":1000,\"url\":\"https://www.eldorado.ru/product/")
                            .append(i + 1).append("\"}");
                }
                String payload = "{\"q\":\"велосипед\",\"items\":[" + items + "]}";
                return HelperCore.Result.ok(payload, src.url, n, ms, true, false);
            }

            public List<String[]> targets(String payloadRaw, int limit, String q) {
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

            public HelperCore.Probe probe(String url, HelperCore.Job job) {
                // цена есть только у первого товара; на второй странице антибот, но
                // видна форма поиска магазина (реестр пополняется); третья не открылась
                if (url.endsWith("/product/1"))
                    return FakeCrawler.priced(url, "Товар 1", 4242, "RUB");
                if (url.endsWith("/product/2")) {
                    HelperCore.Probe p = new HelperCore.Probe();
                    p.url = url;
                    p.title = "Товар 2";
                    p.why = "антибот";
                    p.formUrl = "https://www.svyaznoy.ru/search/?q={q}";
                    p.formHost = "www.svyaznoy.ru";
                    return p;
                }
                return HelperCore.Probe.fail(url, "страница не загрузилась за 12 с");
            }

            // антибот в этом сценарии не встречается: показать страницу некому
            public HelperCore.Result unblock(HelperCore.Source src, HelperCore.Result blocked, HelperCore.Job job) {
                return HelperCore.Result.err(blocked.error, blocked.ms);
            }

            public boolean humanize(String url, HelperCore.Probe probe, HelperCore.Job job) {
                return false;
            }

            public boolean human() {
                return false;
            }
        };
    }

    private static long param(String url, String name, long dflt) {
        int at = url.indexOf(name + "=");
        if (at < 0) return dflt;
        int from = at + name.length() + 1;
        int to = from;
        while (to < url.length() && Character.isDigit(url.charAt(to))) to++;
        if (to == from) return dflt;
        return Long.parseLong(url.substring(from, to));
    }
}
