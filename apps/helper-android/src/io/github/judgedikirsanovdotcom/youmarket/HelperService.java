package io.github.judgedikirsanovdotcom.youmarket;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.webkit.WebView;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.Charset;

/**
 * HelperService — фоновый режим помощника. Пока запущен:
 *   • слушает http://127.0.0.1:8765 (ServerLoop) — страницу сайта находит сам;
 *   • обходит источники (WebCrawler) по плану, который прислала страница.
 *
 * Постоянное уведомление — честный способ остаться в памяти Android и не дать
 * системе прибить процесс посреди поиска. «Остановить» — прямо в уведомлении.
 */
public final class HelperService extends Service {

    public static final String ACTION_START = "io.github.judgedikirsanovdotcom.youmarket.START";
    public static final String ACTION_STOP = "io.github.judgedikirsanovdotcom.youmarket.STOP";

    public static final int PORT = HelperCore.DEFAULT_PORT;
    public static final String SITE = "https://judgedikirsanov-dotcom.github.io";

    /** состояние для окна приложения; текст последней строки статуса */
    public static volatile boolean running = false;
    public static volatile String lastStatus = "ожидание";

    private static final String CHANNEL = "helper";
    private static final int NOTIF_ID = 42;

    private HelperCore core;
    private ServerLoop server;

    @Override
    public void onCreate() {
        super.onCreate();
        makeChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null || intent.getAction() == null ? ACTION_START : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopHelper();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (core == null) startHelper();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopHelper();
        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // приложение смахнули из «недавних» — помощник больше никому не нужен
        stopHelper();
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    // ---- запуск и остановка --------------------------------------------------------

    private void startHelper() {
        String version = "разработка";
        String libs = "";
        try {
            version = assetText("version.json").isEmpty() ? version : versionFromJson(assetText("version.json"));
            StringBuilder b = new StringBuilder();
            b.append("(function(){");
            b.append(assetText("filter-core.js")).append("\n;\n");
            b.append(assetText("core.js")).append("\n;\n");
            b.append(assetText("bridge-lib.js")).append("\n;})();");
            libs = b.toString();
        } catch (Exception e) {
            lastStatus = "не прочитались файлы приложения: " + e.getMessage();
            log(lastStatus, true);
        }
        final String fVersion = version;
        HelperCore.Logger logger = new HelperCore.Logger() {
            public void log(String message, boolean warn) { HelperService.this.log(message, warn); }
        };
        WebCrawler crawler = new WebCrawler(this, logger, libs);
        HelperCore.Browser browser = new HelperCore.Browser() {
            public boolean ok() { return true; }

            public String name() { return "Android WebView"; }

            public String version() {
                if (Build.VERSION.SDK_INT >= 26 && WebView.getCurrentWebViewPackage() != null)
                    return WebView.getCurrentWebViewPackage().versionName;
                return "";
            }

            public String error() { return ""; }
        };
        // страница приложения — те же файлы, что на сайте (assets); раздаёт её сам
        // помощник с 127.0.0.1, и WebView в MainActivity показывает её как приложение
        HelperCore.UiFiles uiFiles = new HelperCore.UiFiles() {
            public String get(String name) {
                try { return assetText(name); } catch (Exception e) { return null; }
            }
        };
        // «закрыть» в приложении останавливает помощника — служба уходит сама
        HelperCore.Stopper stopper = new HelperCore.Stopper() {
            public void shutdown() { stopHelper(); stopSelf(); }
        };
        core = new HelperCore(fVersion, PORT, SITE, crawler, browser, logger, uiFiles, stopper);
        try {
            server = new ServerLoop(PORT, core);
            server.start();
        } catch (Exception e) {
            lastStatus = "не удалось слушать 127.0.0.1:" + PORT + " — " + e.getMessage() + " (помощник уже запущен?)";
            log(lastStatus, true);
            core = null;
            stopSelf();
            return;
        }
        running = true;
        lastStatus = "слушает http://127.0.0.1:" + PORT;
        log("помощник you.market " + fVersion + " работает — поиск и карточки в приложении, с этого устройства", false);
        startInForeground();
    }

    private void stopHelper() {
        running = false;
        lastStatus = "остановлен";
        if (server != null) {
            server.stop();
            server = null;
        }
        if (core != null) {
            core.stop();
            core = null;
        }
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.cancel(NOTIF_ID);
    }

    // ---- уведомление -----------------------------------------------------------------

    private void makeChannel() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null && Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "you.market — поиск", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Пока приложение открыто, поиск работает в фоне — карточки собираются сами");
            nm.createNotificationChannel(ch);
        }
    }

    private void startInForeground() {
        Notification n = buildNotification("Приложение работает · версия " + coreVersion());
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        else startForeground(NOTIF_ID, n);
    }

    private String coreVersion() {
        return core == null ? "" : String.valueOf(core.ping().get("v"));
    }

    @SuppressWarnings("deprecation")   // Notification.Builder(Context) — вариант для Android до 10
    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent content = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stop = new Intent(this, HelperService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        b.setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("you.market — помощник")
                .setContentText(text)
                .setOngoing(true)
                .setContentIntent(content)
                .setOnlyAlertOnce(true)
                .addAction(new Notification.Action.Builder(null, "Остановить", stopPi).build());
        return b.build();
    }

    private void log(String message, boolean warn) {
        lastStatus = message;
        if (core == null || !running) return;   // до старта уведомления нет
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIF_ID, buildNotification(message));
    }

    // ---- assets ----------------------------------------------------------------------

    private String assetText(String name) throws Exception {
        InputStream in = getAssets().open(name);
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return new String(out.toByteArray(), Charset.forName("UTF-8"));
        } finally {
            in.close();
        }
    }

    private static String versionFromJson(String json) {
        try {
            Object v = Json.parseObject(json).get("version");
            return v == null ? "разработка" : String.valueOf(v);
        } catch (Json.JsonError e) {
            return "разработка";
        }
    }
}
