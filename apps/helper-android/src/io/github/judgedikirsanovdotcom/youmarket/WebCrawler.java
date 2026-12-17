package io.github.judgedikirsanovdotcom.youmarket;

import android.annotation.SuppressLint;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.ValueCallback;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * WebCrawler — обход источников в системном WebView: мобильный аналог браузера
 * настольного помощника (тот же движок Chromium). Логика обхода — в CrawlLoop
 * (она проверяется на JVM); здесь только окно: навигация и выполнение JS.
 *
 * Один WebView на все поиски: куки и история живут в профиле приложения,
 * как у человека, который ищет не в первый раз. Никаких флагов автоматизации:
 * сайт видит обычный WebView пользователя.
 *
 * Окно обхода по возможности стоит в окне приложения (MainActivity) — страница
 * видит видимое окно, как у человека: отрисовка и ленивая подгрузка скриптами
 * работают. При капче то же окно показывается поверх (Human → MainActivity),
 * и обход ждёт, пока человек пройдёт проверку.
 */
final class WebCrawler implements HelperCore.Crawler {

    static final int VIEW_W = 1280;      // «безголовому» окну нужен вьюпорт
    static final int VIEW_H = 900;
    private static final long EVAL_WAIT_MS = 10000;

    private final Context context;
    private final HelperCore.Logger log;
    private final CrawlLoop loop;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicBoolean creating = new AtomicBoolean(false);
    private final AtomicLong stamps = new AtomicLong(0);

    private volatile WebView webView;
    private volatile boolean loaded;
    private volatile long loadedAt = 0;
    private volatile String navError = "";

    WebCrawler(Context context, HelperCore.Logger log, String libsJs, CrawlLoop.Human human) {
        this.context = context;
        this.log = log;
        this.loop = new CrawlLoop(libsJs, human);
    }

    // ---- окно обхода для CrawlLoop -------------------------------------------------------

    private final CrawlLoop.Page page = new CrawlLoop.Page() {
        public long open(String url) {
            final WebView view = webView;
            if (view == null || url == null) return 0;
            final long stamp = stamps.incrementAndGet();
            // всё уходит в главный поток по очереди: незавершённая навигация
            // останавливается (иначе её страница может появиться уже после метки —
            // без метки, и сойти за новую), в прежний документ ставится метка, и
            // только потом начинается загрузка: пока не загрузилась новая страница,
            // ответами прежней не пользуемся
            main.post(new Runnable() {
                public void run() {
                    try { view.stopLoading(); }
                    catch (Throwable ignored) { }
                }
            });
            evalJs("window." + CrawlLoop.STAMP + " = " + stamp + "; 0");
            loaded = false;
            loadedAt = 0;
            navError = "";
            main.post(new Runnable() {
                public void run() {
                    try { view.loadUrl(url); }
                    catch (Throwable t) { navError = "навигация: " + t.getMessage(); }
                }
            });
            return stamp;
        }

        public String eval(String js) {
            return evalJs(js);
        }

        public boolean loaded() { return loaded; }

        public long loadedAt() { return loadedAt; }

        public String navError() { return navError; }
    };

    /** окно обхода целиком — его показывает приложение при капче */
    public WebView view() {
        return webView;
    }

    /** окно обхода без окна приложения (приложение закрыто, служба ещё жива):
     *  страницу кладут фиксированным вьюпортом — она загружается, но сайт видит
     *  скрытое окно (document.hidden), поэтому полное окно — в MainActivity */
    static void detach(View view) {
        if (view == null) return;
        if (view.getParent() instanceof ViewGroup) ((ViewGroup) view.getParent()).removeView(view);
        view.setLayoutParams(new ViewGroup.LayoutParams(VIEW_W, VIEW_H));
        view.measure(View.MeasureSpec.makeMeasureSpec(VIEW_W, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(VIEW_H, View.MeasureSpec.EXACTLY));
        view.layout(0, 0, VIEW_W, VIEW_H);
    }

    // ---- WebView --------------------------------------------------------------------------

    /** окно готово (создаётся при первом поиске; после сбоя процесса — заново) */
    private boolean ready() {
        ensureWebView();
        return webView != null;
    }

    private void ensureWebView() {
        if (webView != null) return;
        if (!creating.compareAndSet(false, true)) {
            // окно создаёт другой поток (поиск и обновление реестра) — ждём его
            long t0 = System.currentTimeMillis();
            while (webView == null && creating.get() && System.currentTimeMillis() - t0 < 20000) {
                try { Thread.sleep(50); }
                catch (InterruptedException e) { Thread.currentThread().interrupt(); break; }
            }
            return;
        }
        final CountDownLatch latch = new CountDownLatch(1);
        main.post(new Runnable() {
            public void run() {
                try { webView = createWebView(); }
                catch (Throwable t) { log.log("WebView не создался: " + t.getMessage(), true); }
                finally { latch.countDown(); }
            }
        });
        try { latch.await(20, TimeUnit.SECONDS); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        creating.set(false);
    }

    @SuppressLint("SetJavaScriptEnabled")   // без JS поиск не работает: страницы собирают выдачу скриптами
    private WebView createWebView() {
        WebView view = new WebView(context);
        // согласие Google (кука SOCS): «принять все» заранее — как настольный
        // помощник; без неё выдача Google/Youtube просит согласие и не грузится
        try {
            android.webkit.CookieManager cm = android.webkit.CookieManager.getInstance();
            cm.setAcceptCookie(true);
            cm.setCookie("https://google.com", "SOCS=CAISHAgBEhJnd3NfMjAyMzA4MTAtMF9SQzIaAmRlIAEaBgiAo_CXBg");
            cm.setCookie("https://youtube.com", "SOCS=CAISHAgBEhJnd3NfMjAyMzA4MTAtMF9SQzIaAmRlIAEaBgiAo_CXBg");
            cm.flush();
        } catch (Throwable ignored) { }
        WebSettings s = view.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setSupportZoom(false);
        s.setTextZoom(100);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        // всплывающие окна не открываются: новое окно просит WebChromeClient, а его
        // нет — window.open возвращает null, и страница не уводит окно обхода в сторону
        s.setSupportMultipleWindows(true);
        view.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView v, String url) {
                loaded = true;
                loadedAt = System.currentTimeMillis();
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame()) return;
                navError = error.getDescription() == null ? "ошибка сети" : String.valueOf(error.getDescription());
            }

            // процесс WebView погиб (память, сбой движка) — окно пересоздаётся,
            // поиск продолжится со следующего источника
            @Override
            public boolean onRenderProcessGone(WebView v, android.webkit.RenderProcessGoneDetail detail) {
                log.log("процесс WebView погиб — пересоздаю окно", true);
                navError = "процесс WebView погиб";
                if (webView == v) webView = null;
                try { v.destroy(); }
                catch (Throwable ignored) { }
                loaded = false;
                return true;
            }
        });
        detach(view);
        return view;
    }

    /** выполнить JS в текущей странице; ответ WebView (JSON-значение) или null */
    private String evalJs(final String js) {
        final WebView view = webView;
        if (view == null) return null;
        final SynchronousQueue<String> q = new SynchronousQueue<String>();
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
            String got = q.poll(EVAL_WAIT_MS, TimeUnit.MILLISECONDS);
            return got == null ? null : got;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return null;
        }
    }

    // ---- HelperCore.Crawler ---------------------------------------------------------------

    @Override
    public HelperCore.Result visit(HelperCore.Source src, HelperCore.Job job) {
        if (!ready()) return HelperCore.Result.err("не создалось окно WebView — перезапусти помощника", 0);
        return loop.visit(page, src, job);
    }

    @Override
    public List<String[]> targets(String payloadRaw, int limit, String q) {
        if (!ready()) return new ArrayList<String[]>();
        return loop.targets(page, payloadRaw, limit, q);
    }

    @Override
    public HelperCore.Probe probe(String url, HelperCore.Job job) {
        if (!ready()) return HelperCore.Probe.fail(url, "не создалось окно WebView — перезапусти помощника");
        return loop.probe(page, url, job);
    }

    @Override
    public HelperCore.Result unblock(HelperCore.Source src, HelperCore.Result blocked, HelperCore.Job job) {
        return loop.unblock(page, src, blocked, job);
    }

    @Override
    public boolean humanize(String url, HelperCore.Probe probe, HelperCore.Job job) {
        return loop.humanize(page, url, probe, job);
    }

    @Override
    public boolean human() {
        return loop.hasHuman();
    }

    /** пользователь закрыл окно проверки — обход больше не ждёт человека */
    void skipHuman() {
        loop.skipHuman();
    }
}
