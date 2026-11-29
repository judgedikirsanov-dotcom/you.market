package io.github.judgedikirsanovdotcom.youmarket;

import android.annotation.SuppressLint;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * WebCrawler — обход источников в системном WebView: мобильный аналог браузера
 * настольного помощника (тот же движок Chromium).
 *
 * Как и настольный, заходит по адресам из плана по одному и на каждой странице
 * запускает ту же функцию сбора, что работает в закладке и в расширении:
 * библиотеки страницы (filter-core.js, core.js, bridge-lib.js) — те же файлы,
 * что подключает сайт, — кладутся в assets приложения. Опрос идёт так же:
 * пока результатов мало — спрашиваем страницу; достаточно — даём договорить и
 * берём лучший отчёт.
 *
 * Один WebView на все поиски: куки и история живут в профиле приложения,
 * как у человека, который ищет не в первый раз. Никаких флагов автоматизации:
 * сайт видит обычный WebView пользователя.
 */
final class WebCrawler implements HelperCore.Crawler {

    // те же тайминги, что в настольном visitSource (apps/helper/helper.js)
    static final long NAV_MS = 15000;         // предельное время на один источник
    static final int POLL_MS = 350;           // как часто спрашиваем страницу
    static final int GOOD_ITEMS = 3;          // «достаточно» результатов у источника
    static final long SETTLE_MS = 600;        // результатов достаточно — даём договориться странице
    static final long STILL_MS = 1200;        // …но не дольше, чем страница стоит на месте без результатов
    static final long AFTER_LOAD_MS = 5000;   // после загрузки ждём появления результатов

    private final Context context;
    private final HelperCore.Logger log;
    private final String libsJs;      // «(function(){ …библиотеки… ;})();» из assets
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicBoolean creating = new AtomicBoolean(false);
    private final AtomicLong goneAt = new AtomicLong(0);

    private volatile WebView webView;
    private volatile boolean loaded;
    private volatile long loadedAt = 0;
    private volatile String navError = "";

    WebCrawler(Context context, HelperCore.Logger log, String libsJs) {
        this.context = context;
        this.log = log;
        this.libsJs = libsJs;
    }

    // ---- WebView ------------------------------------------------------------------

    private void ensureWebView() {
        if (webView != null) return;
        if (!creating.compareAndSet(false, true)) return;
        final CountDownLatch ready = new CountDownLatch(1);
        main.post(new Runnable() {
            public void run() {
                try { webView = createWebView(); }
                catch (Throwable t) { log.log("WebView не создался: " + t.getMessage(), true); }
                finally { ready.countDown(); }
            }
        });
        try { ready.await(20, TimeUnit.SECONDS); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    private WebView createWebView() {
        WebView view = new WebView(context);
        WebSettings s = view.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setSupportZoom(false);
        s.setTextZoom(100);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        view.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView v, String url) {
                loaded = true;
                loadedAt = System.currentTimeMillis();
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) navError = error.getDescription() == null ? "ошибка сети" : String.valueOf(error.getDescription());
            }

            // процесс WebView погиб (память, сбой движка) — окно пересоздаётся,
            // поиск продолжится со следующего источника
            @Override
            public boolean onRenderProcessGone(WebView v, android.webkit.RenderProcessGoneDetail detail) {
                goneAt.set(System.currentTimeMillis());
                log.log("процесс WebView погиб — пересоздаю окно", true);
                try {
                    v.destroy();
                } catch (Throwable ignored) { }
                if (webView == v) webView = null;
                loaded = false;
                return true;
            }
        });
        // окно фиксированного размера: страницам нужен вьюпорт
        view.setLayoutParams(new ViewGroup.LayoutParams(1280, 900));
        view.measure(View.MeasureSpec.makeMeasureSpec(1280, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(900, View.MeasureSpec.EXACTLY));
        view.layout(0, 0, 1280, 900);
        return view;
    }

    // ---- опрос страницы ------------------------------------------------------------

    /** выполнить JS в текущей странице и вернуть ответ WebView (JSON-кодированное значение) */
    private String evalJs(final String js) {
        final WebView view = webView;
        if (view == null) return null;
        final java.util.concurrent.SynchronousQueue<String> q = new java.util.concurrent.SynchronousQueue<String>();
        main.post(new Runnable() {
            public void run() {
                try {
                    view.evaluateJavascript(js, new ValueCallback<String>() {
                        public void onReceiveValue(String value) { q.offer(value == null ? "null" : value); }
                    });
                } catch (Throwable t) {
                    q.offer("null");
                }
            }
        });
        try {
            String got = q.poll(10, TimeUnit.SECONDS);
            return got == null ? null : got;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return null;
        }
    }

    /** конверт «библиотеки + сбор»: ставит FSBridge, если страницы его ещё не знают,
     *  собирает отчёт и возвращает свёртку: ok, url, wd (navigator.webdriver),
     *  n (товаров), ai (есть ИИ-ответ), hl (длина html, когда товаров нет),
     *  p — сам отчёт, строкой JSON. Один конверт — один опрос. */
    private String collectEnvelope() {
        return "(function(){ try {" +
                "if (typeof window.FSBridge === 'undefined') { " + libsJs + " }" +
                "var p = window.FSBridge.buildPayload(window.FSBridge.collect());" +
                "var n = (p.items || []).length;" +
                "return JSON.stringify({ ok: 1, url: location.href, wd: navigator.webdriver, n: n," +
                " ai: !!(p.ai && p.ai.text), hl: n ? -1 : String(p.html || '').length, p: JSON.stringify(p) });" +
                "} catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()";
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> collectOnce() {
        String cb = evalJs(collectEnvelope());
        if (cb == null) return null;
        try {
            Object outer = Json.parse(cb);
            if (!(outer instanceof String)) return null;    // страница не ответила
            Object env = Json.parse((String) outer);
            return env instanceof Map ? (Map<String, Object>) env : null;
        } catch (Json.JsonError ignored) {
            return null;
        }
    }

    private static double num(Object v, double dflt) {
        if (v instanceof Number) return ((Number) v).doubleValue();
        return dflt;
    }

    private static boolean truthyOk(Object v) {
        return v instanceof Boolean ? (Boolean) v : num(v, 0) != 0;
    }

    // ---- один источник: навигация → опрос → лучший отчёт (как visitSource) ----------

    @Override
    public HelperCore.Result visit(HelperCore.Source src, HelperCore.Job job) {
        long t0 = System.currentTimeMillis();
        ensureWebView();
        final WebView view = webView;
        if (view == null) return HelperCore.Result.err("не создалось окно WebView — перезапусти помощника", System.currentTimeMillis() - t0);
        loaded = false;
        loadedAt = 0;
        navError = "";
        final String url = src.url;
        main.post(new Runnable() {
            public void run() {
                try { view.loadUrl(url); }
                catch (Throwable t) { navError = "навигация: " + t.getMessage(); }
            }
        });
        String best = null, bestUrl = "", lastErr = "";
        int bestScore = 0, bestN = 0;
        long bestHl = -1;
        long goodSince = 0, stillSince = 0, prevLen = -1;
        Boolean wd = null;
        while (System.currentTimeMillis() - t0 < NAV_MS && !job.cancelled) {
            Map<String, Object> env = collectOnce();
            if (env != null) {
                if (truthyOk(env.get("ok"))) {
                    int n = (int) num(env.get("n"), 0);
                    boolean ai = Boolean.TRUE.equals(env.get("ai"));
                    String payload = String.valueOf(env.get("p"));
                    int score = n + (ai ? 2 : 0);
                    long len = n > 0 ? -1 : (long) num(env.get("hl"), -2);
                    // страница может дозревать: парсер стоял на скрипте в голове
                    // (медленная сеть, капча), первый опрос взял огрызок — при том
                    // же счёте берём более полный документ (как visitSource в
                    // apps/helper/helper.js; проверено его тестом с fsscriptslow)
                    if (best == null || score > bestScore || (score == bestScore && len > bestHl)) {
                        best = payload;
                        bestUrl = String.valueOf(env.get("url"));
                        bestScore = score;
                        bestN = n;
                        bestHl = len;
                    }
                    goodSince = bestScore >= GOOD_ITEMS ? (goodSince != 0 ? goodSince : System.currentTimeMillis()) : 0;
                    // после загрузки страница без результатов, которая не меняется (капча,
                    // согласие, пустая выдача), — ждать нечего
                    if (loaded && bestScore == 0 && len == prevLen) stillSince = stillSince != 0 ? stillSince : System.currentTimeMillis();
                    else stillSince = 0;
                    prevLen = len;
                    Object w = env.get("wd");
                    wd = w instanceof Boolean ? (Boolean) w : null;
                    lastErr = "";
                } else {
                    lastErr = String.valueOf(env.get("error"));
                }
            }
            if (stillSince != 0 && System.currentTimeMillis() - stillSince >= STILL_MS) break;
            if (goodSince != 0 && System.currentTimeMillis() - goodSince >= SETTLE_MS) break;
            if (loaded && System.currentTimeMillis() - loadedAt > AFTER_LOAD_MS) break;
            sleep(POLL_MS);
        }
        long ms = System.currentTimeMillis() - t0;
        long limit = Math.round(NAV_MS / 1000.0);
        if (job.cancelled) return HelperCore.Result.err("отменено", ms);
        if (!navError.isEmpty() && best == null) return HelperCore.Result.err("сеть: " + navError, ms);
        if (best == null) return HelperCore.Result.err(lastErr.isEmpty() ? "страница не загрузилась за " + limit + " с" : lastErr, ms);
        if (!loaded && bestScore == 0) return HelperCore.Result.err("страница не загрузилась за " + limit + " с", ms);
        return HelperCore.Result.ok(best, bestUrl, bestN, ms, loaded, wd);
    }

    private static void sleep(long ms) {
        try { Thread.sleep(ms); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }
}
