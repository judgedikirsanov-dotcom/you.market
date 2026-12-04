package io.github.judgedikirsanovdotcom.youmarket;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * MainActivity — окно приложения: WebView с той же страницей, что на сайте
 * (её раздаёт сам помощник с http://127.0.0.1:8765 — файлы лежат в assets).
 * Поиск и карточки работают целиком на телефоне, ничего скачивать не нужно.
 * Ссылки на магазины (карточки) открываются в браузере по умолчанию — покупка
 * проходит там, приложение остаётся целым. Сайт you.market — запасной путь.
 *
 * Окно обхода (WebView помощника, в котором открываются поисковики и магазины)
 * стоит в этом же окне под страницей приложения: сайт видит обычное видимое
 * окно, как у человека, — отрисовка и подгрузка карточек скриптами работают.
 *
 * Антибот: когда поисковик или магазин просит проверку «вы человек», то самое
 * окно обхода появляется поверх страницы приложения — проверку проходят прямо
 * в нём, и поиск продолжается сам.
 */
public final class MainActivity extends Activity {

    private static final String APP_URL = "http://127.0.0.1:" + HelperService.PORT + "/";
    private static final int ASK_NOTIF = 7;
    private static final long CHECK_POLL_MS = 400;   // как часто смотрим, не просит ли кто-нибудь проверку

    private FrameLayout shell;         // окно обхода (снизу) + страница приложения + окно проверки
    private LinearLayout checkBox;     // окно проверки: окно обхода и подсказка
    private FrameLayout checkSlot;
    private TextView checkText;
    private View checkShown;           // окно обхода, пока оно в окне проверки
    private int checkSkipped;          // какую просьбу о проверке пользователь закрыл («продолжить поиск»)
    private WebView web;
    private LinearLayout errorBox;
    private TextView errorText;
    private final Runnable startCheck = new Runnable() {
        public void run() {
            // служба не поднялась (порт занят) — честный экран с причиной и повтором
            if (!HelperService.running) showError();
        }
    };
    private final Runnable checkWatch = new Runnable() {
        public void run() {
            watchCheck();
            if (shell != null) shell.postDelayed(this, CHECK_POLL_MS);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(buildUi());
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, ASK_NOTIF);
        }
        startApp();
    }

    @Override
    protected void onResume() {
        super.onResume();
        // старт мог не удаться (порт занят): через полсекунды проверяем и показываем причину
        if (errorBox != null) errorBox.postDelayed(startCheck, 500);
        // пока приложение на экране — следим за проверкой «вы человек»
        if (shell != null) shell.post(checkWatch);
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (errorBox != null) errorBox.removeCallbacks(startCheck);
        if (shell != null) shell.removeCallbacks(checkWatch);
        hideCheck();   // окно проверки закрыто; окно обхода остаётся под страницей
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        // пользователь вышел из приложения (не поворот экрана) — помощник больше не нужен;
        // смахнули из «недавних» — то же самое делает HelperService.onTaskRemoved
        if (isFinishing()) stopService(new Intent(this, HelperService.class));
    }

    @Override
    public void onBackPressed() {
        // окно проверки можно закрыть и без проверки — поиск продолжится сам
        if (checkBox != null && checkBox.getVisibility() == View.VISIBLE) {
            skipCheck();
            return;
        }
        if (web != null && web.canGoBack()) {
            web.goBack();
            return;
        }
        super.onBackPressed();
    }

    private void startApp() {
        Intent service = new Intent(this, HelperService.class).setAction(HelperService.ACTION_START);
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(service);
        else startService(service);
        if (errorBox != null) errorBox.postDelayed(startCheck, 600);
        if (web != null) web.loadUrl(APP_URL);
    }

    private void showError() {
        if (errorBox == null) return;
        String why = HelperService.lastStatus == null ? "" : HelperService.lastStatus;
        errorText.setText("Не удалось запустить помощника.\n" + why +
                "\nПроверьте, что приложение you.market не открыто в другом окне, и нажмите «повторить».");
        errorBox.setVisibility(View.VISIBLE);
    }

    // ---- интерфейс ----------------------------------------------------------------------

    private View buildUi() {
        shell = new FrameLayout(this);
        shell.addView(buildPage(), new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        buildCheck();
        return shell;
    }

    private ScrollView buildPage() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(0xfff3f3f3);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(20);
        root.setPadding(pad, pad, pad, pad);
        scroll.addView(root, new ScrollView.LayoutParams(
                ScrollView.LayoutParams.MATCH_PARENT, ScrollView.LayoutParams.WRAP_CONTENT));

        // страница приложения: её раздаёт сам помощник с петли
        web = new WebView(this);
        WebSettings ws = web.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setAllowFileAccess(false);
        ws.setTextZoom(100);
        web.setBackgroundColor(0xfff6f7f9);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return openOutside(view, url);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return openOutside(view, request.getUrl().toString());
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.MATCH_PARENT));

        // экран ошибки: показывается поверх, когда помощник не поднялся
        errorBox = new LinearLayout(this);
        errorBox.setOrientation(LinearLayout.VERTICAL);
        errorBox.setGravity(Gravity.CENTER);
        errorBox.setBackgroundColor(0xfff3f3f3);
        errorBox.setVisibility(View.GONE);

        TextView title = new TextView(this);
        title.setText("you.market");
        title.setTextSize(30);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(0xff2b2b2d);
        title.setGravity(Gravity.CENTER);
        errorBox.addView(title);

        TextView tagline = new TextView(this);
        tagline.setText("поиск товаров на этом устройстве");
        tagline.setTextSize(15);
        tagline.setTextColor(0xff6f6f72);
        tagline.setGravity(Gravity.CENTER);
        errorBox.addView(tagline);
        errorBox.addView(spacer(dp(18)));

        errorText = new TextView(this);
        errorText.setTextSize(15);
        errorText.setTextColor(0xff2b2b2d);
        errorText.setLineSpacing(dp(2), 1f);
        errorText.setGravity(Gravity.CENTER);
        errorBox.addView(errorText);
        errorBox.addView(spacer(dp(14)));

        Button retry = new Button(this);
        retry.setTextColor(Color.WHITE);
        retry.setTextSize(17);
        retry.setPadding(dp(18), dp(14), dp(18), dp(14));
        GradientDrawable btn = new GradientDrawable();
        btn.setColor(0xff3d3d3f);
        btn.setCornerRadius(dp(12));
        retry.setBackground(btn);
        retry.setText("Повторить");
        retry.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                errorBox.setVisibility(View.GONE);
                startApp();
            }
        });
        errorBox.addView(retry, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        LinearLayout.LayoutParams full = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        full.gravity = Gravity.CENTER_HORIZONTAL;
        errorBox.setLayoutParams(full);
        root.addView(errorBox, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.MATCH_PARENT));
        return scroll;
    }

    // ---- окно проверки «вы человек» --------------------------------------------------------

    /** поверх страницы: подсказка, окно обхода помощника и кнопка «продолжить поиск» */
    private void buildCheck() {
        checkBox = new LinearLayout(this);
        checkBox.setOrientation(LinearLayout.VERTICAL);
        checkBox.setBackgroundColor(0xfff3f3f3);
        checkBox.setVisibility(View.GONE);

        checkText = new TextView(this);
        checkText.setTextSize(15);
        checkText.setTextColor(0xff2b2b2d);
        int pad = dp(16);
        checkText.setPadding(pad, pad, pad, pad);
        checkBox.addView(checkText, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        // сюда кладётся само окно обхода (WebView помощника): страница в нём та, что просит проверку
        checkSlot = new FrameLayout(this);
        checkBox.addView(checkSlot, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));

        Button skip = new Button(this);
        skip.setText("Продолжить поиск");
        skip.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) { skipCheck(); }
        });
        checkBox.addView(skip, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        shell.addView(checkBox, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
    }

    /**
     * окно обхода живёт в окне приложения. Обычно — снизу, под страницей приложения
     * (она непрозрачна, окна не видно): для сайта окно как у человека — видимое,
     * поэтому отрисовка и ленивая подгрузка карточек скриптами работают. Когда
     * поисковик или магазин просит проверку «вы человек» — то же окно поверх страницы.
     */
    private void watchCheck() {
        WebView view = HelperService.crawlerView();
        if (view == null || !HelperService.running) {
            hideCheck();
            return;
        }
        if (!HelperService.checkWhy.isEmpty() && HelperService.checkId() != checkSkipped) {
            if (checkShown != view) {
                hideCheck();
                try {
                    WebCrawler.detach(view);   // было под страницей — теперь займёт окно проверки
                    checkSlot.addView(view, new FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
                    checkShown = view;
                } catch (Exception e) {
                    checkShown = null;
                    return;
                }
            }
            checkText.setText("Поисковик или магазин просит подтверждение, что вы человек.\n" + HelperService.checkWhy
                    + "\nПройдите проверку в этом окне — поиск продолжится сам.");
            if (checkBox.getVisibility() != View.VISIBLE) checkBox.setVisibility(View.VISIBLE);
            return;
        }
        hideCheck();
        if (shell != null && view.getParent() != shell) parkCrawler(view);
    }

    /** «продолжить поиск»: помощник перестаёт ждать проверки и идёт дальше —
     *  источник с капчей получит честную «проверка пропущена», окно больше не вернётся */
    private void skipCheck() {
        HelperService.skipCheck();
        checkSkipped = HelperService.checkId();
        hideCheck();
    }

    /** окно обхода — под страницей приложения: сайт видит обычное видимое окно */
    private void parkCrawler(View view) {
        try {
            if (view.getParent() != null) WebCrawler.detach(view);
            shell.addView(view, 0, new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        } catch (Exception ignored) { }
    }

    /** убрать окно проверки; окно обхода возвращается под страницу приложения */
    private void hideCheck() {
        if (checkBox != null) checkBox.setVisibility(View.GONE);
        View view = checkShown;
        checkShown = null;
        if (view != null && shell != null) parkCrawler(view);
    }

    /**
     * Адреса приложения (петля) остаются в WebView; всё остальное — магазины,
     * поисковики — открываются в браузере по умолчанию: покупка проходит в нём,
     * приложение остаётся целым.
     */
    private boolean openOutside(WebView view, String url) {
        String u = url == null ? "" : url;
        if (u.startsWith("http://127.0.0.1:") || u.startsWith("http://localhost:")
                || u.startsWith("http://[::1]:")) return false;
        if (!u.startsWith("http://") && !u.startsWith("https://")) return false;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(u)));
        } catch (Exception ignored) { }
        return true;
    }

    private View spacer(int h) {
        View v = new View(this);
        v.setLayoutParams(new LinearLayout.LayoutParams(1, h));
        return v;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
