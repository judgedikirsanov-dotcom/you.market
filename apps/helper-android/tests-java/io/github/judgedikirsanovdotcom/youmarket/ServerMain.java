package io.github.judgedikirsanovdotcom.youmarket;

import java.net.InetAddress;
import java.net.ServerSocket;

/**
 * ServerMain — для сценария apps/helper-android/tests/android_tests.js: настоящий
 * HelperCore и настоящий ServerLoop, только обход — подделка с управлением по
 * адресу источника (как fake_net.js у настольного):
 *   &fsn=N      сколько товаров в отчёте (по умолчанию 2)
 *   &fsblank=1  отчёт с ошибкой «страница без результатов»
 *   &fsslow=N   обход тянется N мс — проверка отмены и замены
 *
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
        HelperCore core = new HelperCore("9.9.9", port, "https://judgedikirsanov-dotcom.github.io",
                crawler(), browser, null, ui, stopper);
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
                    items.append("{\"t\":\"товар ").append(i + 1).append("\",\"price\":1000}");
                }
                String payload = "{\"q\":\"велосипед\",\"items\":[" + items + "]}";
                return HelperCore.Result.ok(payload, src.url, n, ms, true, false);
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
