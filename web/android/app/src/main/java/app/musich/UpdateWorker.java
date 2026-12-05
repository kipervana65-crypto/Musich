package app.musich;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;

import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

/**
 * Новая версия MUSICH — даже когда приложение закрыто. Раз в сутки (WorkManager, только при сети) спрашиваем у GitHub
 * номер последнего релиза — больше ничего не уходит. Новее установленного — уведомление «Вышла MUSICH X», нажатие
 * скачивает APK. Про одну версию — один раз. Выключается в приложении: «Настройки → Устройство → Обновления»
 * (запись musich-upd-app-off, которую приложение дублирует в Preferences — CapacitorStorage)
 */
public class UpdateWorker extends Worker {
    private static final String WORK = "musich-update-check";
    private static final String CHANNEL = "updates";
    private static final String REPO = "rozev-and/Musich";
    private static final int NOTIFICATION_ID = 2201;

    public UpdateWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    /** Поставить проверку раз в сутки (повторный вызов ничего не меняет — та же задача остаётся) */
    public static void schedule(Context context) {
        Constraints c = new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
        PeriodicWorkRequest req = new PeriodicWorkRequest.Builder(UpdateWorker.class, 24, TimeUnit.HOURS)
            .setConstraints(c)
            .setInitialDelay(1, TimeUnit.HOURS)
            .build();
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(WORK, ExistingPeriodicWorkPolicy.KEEP, req);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context ctx = getApplicationContext();
        try {
            SharedPreferences cap = ctx.getSharedPreferences("CapacitorStorage", Context.MODE_PRIVATE);
            if ("1".equals(cap.getString("musich-upd-app-off", null))) return Result.success();

            String latest = latestVersion();
            if (latest == null) return Result.success();
            String current = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName;
            if (current == null || !newer(latest, current)) return Result.success();

            // про эту версию уже говорили — не повторяем каждый день
            SharedPreferences own = ctx.getSharedPreferences("musich-updates", Context.MODE_PRIVATE);
            if (latest.equals(own.getString("notified", null))) return Result.success();
            if (notifyUpdate(ctx, latest)) own.edit().putString("notified", latest).apply();
        } catch (Exception ignored) {
            // нет сети, GitHub не ответил — попробуем завтра
        }
        return Result.success();
    }

    private static String latestVersion() throws Exception {
        HttpURLConnection con = (HttpURLConnection) new URL("https://api.github.com/repos/" + REPO + "/releases/latest").openConnection();
        con.setRequestProperty("Accept", "application/vnd.github+json");
        con.setRequestProperty("User-Agent", "MUSICH");
        con.setConnectTimeout(10000);
        con.setReadTimeout(10000);
        try {
            if (con.getResponseCode() != 200) return null;
            StringBuilder sb = new StringBuilder();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(con.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = r.readLine()) != null) sb.append(line);
            }
            String tag = new JSONObject(sb.toString()).optString("tag_name", "");
            tag = tag.startsWith("v") ? tag.substring(1) : tag;
            return tag.isEmpty() ? null : tag;
        } finally {
            con.disconnect();
        }
    }

    /** a новее b? Версии вида 0.2.1 */
    static boolean newer(String a, String b) {
        String[] pa = a.split("\\.");
        String[] pb = b.split("\\.");
        for (int i = 0; i < 3; i++) {
            int x = i < pa.length ? num(pa[i]) : 0;
            int y = i < pb.length ? num(pb[i]) : 0;
            if (x != y) return x > y;
        }
        return false;
    }

    private static int num(String s) {
        try {
            return Integer.parseInt(s.replaceAll("[^0-9].*$", ""));
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    private static boolean notifyUpdate(Context ctx, String version) {
        // Android 13+: без разрешения на уведомления показать нельзя — приложение спрашивает его при запуске
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, ctx.getString(R.string.update_channel), NotificationManager.IMPORTANCE_DEFAULT);
            ctx.getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }
        // нажатие — сразу файл последнего релиза: браузер скачает, Android предложит установить поверх
        Intent open = new Intent(Intent.ACTION_VIEW, Uri.parse("https://github.com/" + REPO + "/releases/latest/download/MUSICH.apk"));
        PendingIntent pi = PendingIntent.getActivity(ctx, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_musich)
            .setContentTitle(ctx.getString(R.string.update_title, version))
            .setContentText(ctx.getString(R.string.update_text))
            .setContentIntent(pi)
            .setAutoCancel(true);
        try {
            NotificationManagerCompat.from(ctx).notify(NOTIFICATION_ID, b.build());
            return true;
        } catch (SecurityException e) {
            return false;
        }
    }
}
