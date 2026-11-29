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
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * MainActivity — окно помощника: кнопка «запустить», короткая инструкция и адрес
 * сайта. Поиск проходит на странице you.market в Chrome; помощник работает в
 * фоне и сам обходит источники. Экран серый, как вся страница проекта.
 */
public final class MainActivity extends Activity {

    private static final Uri SITE_URL = Uri.parse(HelperService.SITE + "/you.market/");
    private static final int ASK_NOTIF = 7;

    private TextView status;
    private Button toggle;
    private Button openSite;
    private final Handler refresh = new Handler(Looper.getMainLooper());
    private final Runnable tick = new Runnable() {
        public void run() {
            drawState();
            refresh.postDelayed(this, 1000);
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
    }

    @Override
    protected void onResume() {
        super.onResume();
        drawState();
        refresh.postDelayed(tick, 1000);
    }

    @Override
    protected void onPause() {
        super.onPause();
        refresh.removeCallbacks(tick);
    }

    // ---- состояние ----------------------------------------------------------------

    private void drawState() {
        boolean on = HelperService.running;
        status.setText(on ? "Работает · " + HelperService.lastStatus : "Остановлен");
        toggle.setText(on ? "Остановить помощника" : "Запустить помощника");
        toggle.setBackgroundColor(on ? 0xff8a8a8a : 0xff3d3d3f);
        openSite.setEnabled(true);
    }

    // ---- интерфейс ------------------------------------------------------------------

    private View buildUi() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(0xfff3f3f3);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(20);
        root.setPadding(pad, pad, pad, pad);
        scroll.addView(root, new ScrollView.LayoutParams(
                ScrollView.LayoutParams.MATCH_PARENT, ScrollView.LayoutParams.WRAP_CONTENT));

        TextView title = new TextView(this);
        title.setText("you.market");
        title.setTextSize(30);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(0xff2b2b2d);
        root.addView(title);
        root.addView(spacer(dp(6)));

        TextView tagline = new TextView(this);
        tagline.setText("локальный помощник поиска товаров");
        tagline.setTextSize(15);
        tagline.setTextColor(0xff6f6f72);
        root.addView(tagline);
        root.addView(spacer(dp(18)));

        status = new TextView(this);
        status.setTextSize(16);
        status.setTypeface(Typeface.DEFAULT_BOLD);
        status.setTextColor(0xff2b2b2d);
        root.addView(status);
        root.addView(spacer(dp(14)));

        toggle = new Button(this);
        toggle.setTextColor(Color.WHITE);
        toggle.setTextSize(17);
        toggle.setPadding(dp(18), dp(14), dp(18), dp(14));
        GradientDrawable btn = new GradientDrawable();
        btn.setColor(0xff3d3d3f);
        btn.setCornerRadius(dp(12));
        toggle.setBackground(btn);
        toggle.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                if (HelperService.running) stopService(new Intent(MainActivity.this, HelperService.class));
                else startIt();
            }
        });
        root.addView(toggle, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        root.addView(spacer(dp(10)));

        openSite = new Button(this);
        openSite.setText("Открыть you.market");
        openSite.setTextSize(16);
        openSite.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                try { startActivity(new Intent(Intent.ACTION_VIEW, SITE_URL)); }
                catch (Exception ignored) { }
            }
        });
        root.addView(openSite, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        root.addView(spacer(dp(18)));

        TextView how = new TextView(this);
        how.setText("Как пользоваться\n\n" +
                "1. Нажми «Запустить помощника» — появится постоянное уведомление.\n\n" +
                "2. Открой сайт you.market в Chrome на этом же телефоне и нажми «искать».\n\n" +
                "3. Помощник сам обойдёт источники — карточки соберутся сами, " +
                "вводить выдачу вручную не нужно.\n\n" +
                "Пока идёт поиск, не закрывай уведомление. Остановка — кнопка " +
                "«Остановить» здесь или в уведомлении.\n\n" +
                "Помощник работает только с этого устройства: страница зовёт его " +
                "по адресу http://127.0.0.1:8765, наружу он не виден.");
        how.setTextSize(15);
        how.setTextColor(0xff3d3d40);
        how.setLineSpacing(dp(2), 1f);
        root.addView(how);

        LinearLayout.LayoutParams full = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        full.gravity = Gravity.CENTER_HORIZONTAL;
        root.setLayoutParams(full);
        return scroll;
    }

    private void startIt() {
        Intent service = new Intent(this, HelperService.class).setAction(HelperService.ACTION_START);
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(service);
        else startService(service);
        status.postDelayed(new Runnable() {
            public void run() { drawState(); }
        }, 400);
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
