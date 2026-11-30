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
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * MainActivity — окно приложения: WebView с той же страницей, что на сайте
 * (её раздаёт сам помощник с http://127.0.0.1:8765 — файлы лежат в assets).
 * Поиск и карточки работают целиком на телефоне, ничего скачивать не нужно.
 * Ссылки на магазины (карточки) открываются в браузере по умолчанию — покупка
 * проходит там, приложение остаётся целым. Сайт you.market — запасной путь.
 */
public final class MainActivity extends Activity {

    private static final String APP_URL = "http://127.0.0.1:" + HelperService.PORT + "/";
    private static final int ASK_NOTIF = 7;

    private WebView web;
    private LinearLayout errorBox;
    private TextView errorText;
    private final Runnable startCheck = new Runnable() {
        public void run() {
            // служба не поднялась (порт занят) — честный экран с причиной и повтором
            if (!HelperService.running) showError();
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
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (errorBox != null) errorBox.removeCallbacks(startCheck);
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
