package app.musich;

import android.net.Uri;
import android.util.Base64;
import com.getcapacitor.*;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.*;
import java.io.*;
import java.net.*;
import java.security.*;
import java.util.*;
import java.util.concurrent.*;

@CapacitorPlugin(name = "DirectDisk")
public class DirectDiskPlugin extends Plugin {
    private static final String API = "https://cloud-api.yandex.net/v1/disk";
    private static final String OAUTH = "https://oauth.yandex.ru";
    private static final String REDIRECT = OAUTH + "/verification_code";
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private DirectDiskSecrets secrets;
    private JSONObject credentials = new JSONObject();
    private DiskAudioProxy proxy;

    interface Work { JSONObject run() throws Exception; }
    private void run(PluginCall call, Work work) {
        executor.execute(() -> {
            try { call.resolve(new JSObject(work.run().toString())); }
            catch (Exception e) {
                String message = e instanceof UserError ? e.getMessage() : "Не удалось выполнить операцию Яндекс Диска. Проверьте сеть и повторите.";
                call.reject(message);
            }
        });
    }
    private static class UserError extends IOException { UserError(String message) { super(message); } }

    @Override public void load() {
        secrets = new DirectDiskSecrets(getContext());
        try { credentials = secrets.read(); }
        catch (Exception e) { secrets.clear(); }
        try {
            proxy = new DiskAudioProxy((path, account) -> executor.submit(() -> {
                if (!account.equals(credentials.optString("account"))) throw new UserError("Аккаунт Диска отключён");
                return api("/resources/download?path=" + enc(path), "GET", null).getString("href");
            }).get());
        } catch (IOException ignored) {}
    }
    @Override protected void handleOnDestroy() {
        if (proxy != null) proxy.close();
        executor.shutdownNow();
    }
    private static String enc(String value) throws Exception { return URLEncoder.encode(value, "UTF-8"); }
    private static byte[] read(InputStream input) throws IOException {
        ByteArrayOutputStream data = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int count;
        while ((count = input.read(buffer)) != -1) data.write(buffer, 0, count);
        return data.toByteArray();
    }
    private static String digest(byte[] bytes) throws Exception {
        byte[] hash = MessageDigest.getInstance("SHA-256").digest(bytes);
        StringBuilder text = new StringBuilder();
        for (byte b : hash) text.append(String.format(Locale.ROOT, "%02x", b & 255));
        return text.toString();
    }

    private JSONObject statusValue() throws Exception {
        JSONObject pending = credentials.optJSONObject("pending");
        return new JSONObject().put("connected", credentials.has("access")).put("account", credentials.optString("account"))
            .put("name", credentials.optString("name")).put("clientId", pending != null ? pending.optString("clientId") : credentials.optString("clientId"))
            .put("pending", pending != null && pending.optLong("until") > System.currentTimeMillis());
    }
    @PluginMethod public void status(PluginCall call) { run(call, this::statusValue); }

    @PluginMethod public void start(PluginCall call) {
        run(call, () -> {
            String id = call.getString("clientId", "").trim();
            if (!id.matches("[A-Za-z0-9._-]{8,200}")) throw new UserError("Укажите Client ID приложения Яндекс OAuth");
            byte[] random = new byte[48]; new SecureRandom().nextBytes(random);
            String verifier = Base64.encodeToString(random, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
            byte[] hashed = MessageDigest.getInstance("SHA-256").digest(verifier.getBytes("UTF-8"));
            String challenge = Base64.encodeToString(hashed, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
            JSONObject pending = new JSONObject().put("clientId", id).put("verifier", verifier).put("until", System.currentTimeMillis() + 600000);
            credentials.put("pending", pending);
            secrets.write(credentials);
            String url = OAUTH + "/authorize?response_type=code&client_id=" + enc(id) + "&redirect_uri=" + enc(REDIRECT)
                + "&scope=" + enc("cloud_api:disk.app_folder cloud_api:disk.info") + "&code_challenge_method=S256&code_challenge=" + enc(challenge);
            return new JSONObject().put("url", url);
        });
    }

    private JSONObject token(Map<String, String> fields) throws Exception {
        StringBuilder body = new StringBuilder();
        for (Map.Entry<String, String> field : fields.entrySet()) {
            if (body.length() > 0) body.append('&');
            body.append(enc(field.getKey())).append('=').append(enc(field.getValue()));
        }
        HttpURLConnection connection = open(OAUTH + "/token");
        try {
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
            try (OutputStream output = connection.getOutputStream()) { output.write(body.toString().getBytes("UTF-8")); }
            if (connection.getResponseCode() != 200) throw new UserError("Яндекс не принял код или вход истёк. Начните подключение заново.");
            try (InputStream input = connection.getInputStream()) { return new JSONObject(new String(read(input), "UTF-8")); }
        } finally { connection.disconnect(); }
    }

    @PluginMethod public void confirm(PluginCall call) {
        run(call, () -> {
            JSONObject pending = credentials.optJSONObject("pending");
            if (pending == null || pending.optLong("until") < System.currentTimeMillis()) throw new UserError("Начните подключение заново");
            String code = call.getString("code", "").trim();
            if (code.isEmpty()) throw new UserError("Введите код со страницы Яндекса");
            Map<String, String> grant = new LinkedHashMap<>();
            grant.put("grant_type", "authorization_code"); grant.put("client_id", pending.getString("clientId"));
            grant.put("code", code); grant.put("code_verifier", pending.getString("verifier")); grant.put("redirect_uri", REDIRECT);
            JSONObject tokens = token(grant);
            JSONObject next = new JSONObject().put("clientId", pending.getString("clientId"))
                .put("access", tokens.getString("access_token")).put("refresh", tokens.getString("refresh_token"))
                .put("expires", System.currentTimeMillis() + tokens.getLong("expires_in") * 1000L);
            JSONObject info = request("?fields=user", "GET", null, next.getString("access"), false).getJSONObject("user");
            next.put("account", info.getString("uid")).put("name", info.optString("display_name", info.optString("login", "Яндекс Диск")));
            secrets.write(next);
            credentials = next;
            if (proxy != null) proxy.invalidate();
            return statusValue();
        });
    }

    @PluginMethod public void disconnect(PluginCall call) {
        run(call, () -> {
            secrets.clear(); credentials = new JSONObject();
            if (proxy != null) proxy.invalidate();
            return statusValue();
        });
    }

    private String access() throws Exception {
        if (!credentials.has("access")) throw new UserError("Сначала подключите Яндекс Диск");
        if (credentials.optLong("expires") < System.currentTimeMillis() + 60000) {
            Map<String, String> grant = new LinkedHashMap<>();
            grant.put("grant_type", "refresh_token"); grant.put("client_id", credentials.getString("clientId"));
            grant.put("refresh_token", credentials.getString("refresh"));
            JSONObject tokens = token(grant);
            credentials.put("access", tokens.getString("access_token"));
            credentials.put("refresh", tokens.optString("refresh_token", credentials.getString("refresh")));
            credentials.put("expires", System.currentTimeMillis() + tokens.getLong("expires_in") * 1000L);
            secrets.write(credentials);
        }
        return credentials.getString("access");
    }
    private static HttpURLConnection open(String address) throws Exception {
        URL url = new URL(address);
        if (!"https".equals(url.getProtocol())) throw new UserError("Облако вернуло небезопасный адрес");
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setConnectTimeout(15000); connection.setReadTimeout(60000);
        connection.setRequestProperty("Accept-Encoding", "identity");
        return connection;
    }
    private JSONObject api(String path, String method, JSONObject body) throws Exception { return request(path, method, body, access(), true); }
    private JSONObject request(String path, String method, JSONObject body, String access, boolean retry) throws Exception {
        HttpURLConnection connection = open(API + path);
        try {
            connection.setRequestMethod(method);
            connection.setRequestProperty("Authorization", "OAuth " + access);
            if (body != null) {
                connection.setDoOutput(true); connection.setRequestProperty("Content-Type", "application/json");
                try (OutputStream output = connection.getOutputStream()) { output.write(body.toString().getBytes("UTF-8")); }
            }
            int status = connection.getResponseCode();
            if (status == 401 && retry) { credentials.put("expires", 0); return request(path, method, body, access(), false); }
            if (status == 404 && method.equals("DELETE")) return new JSONObject();
            if (status == 409 && method.equals("PUT")) return new JSONObject();
            if (status < 200 || status >= 300) throw new UserError("Яндекс Диск вернул HTTP " + status);
            try (InputStream input = connection.getInputStream()) {
                byte[] bytes = read(input);
                return bytes.length == 0 ? new JSONObject() : new JSONObject(new String(bytes, "UTF-8"));
            }
        } finally { connection.disconnect(); }
    }

    private JSONObject track(JSONObject resource) throws Exception {
        JSONObject props = resource.optJSONObject("custom_properties");
        if (props == null) props = new JSONObject();
        String path = resource.getString("path");
        String name = resource.getString("name");
        String account = credentials.getString("account");
        String format = name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        String hash = resource.optString("sha256", props.optString("musich_hash", resource.optString("md5")));
        return new JSONObject().put("id", "yd-" + account + "-" + digest(resource.optString("resource_id", path).getBytes("UTF-8")).substring(0, 16))
            .put("path", path).put("account", account).put("title", props.optString("musich_title", name))
            .put("artist", props.optString("musich_artist", "")).put("album", props.optString("musich_album", "Яндекс Диск"))
            .put("duration", props.optDouble("musich_duration", 0)).put("size", resource.getLong("size"))
            .put("format", format).put("fileName", name).put("hash", hash).put("addedAt", resource.optString("created"))
            .put("catalogSource", props.optString("musich_catalog", ""));
    }

    @PluginMethod public void list(PluginCall call) {
        run(call, () -> {
            access();
            // Initialize the app folder before the first library scan on a new account.
            api("/resources?path=" + enc("app:/MUSICH"), "PUT", null);
            JSONArray tracks = new JSONArray();
            ArrayDeque<String> folders = new ArrayDeque<>();
            folders.add("app:/");
            while (!folders.isEmpty()) {
                String folder = folders.remove();
                int offset = 0;
                while (true) {
                    JSONObject embedded = api("/resources?path=" + enc(folder) + "&limit=200&offset=" + offset, "GET", null).getJSONObject("_embedded");
                    JSONArray items = embedded.getJSONArray("items");
                    for (int i = 0; i < items.length(); i++) {
                        JSONObject item = items.getJSONObject(i);
                        if ("dir".equals(item.getString("type"))) folders.add(item.getString("path"));
                        else if (item.getString("name").toLowerCase(Locale.ROOT).matches(".*\\.(mp3|flac|m4a|aac|ogg|oga|opus|wav|aif|aiff|wma|ape|wv)$")) tracks.put(track(item));
                    }
                    offset += items.length();
                    if (items.length() == 0 || offset >= embedded.getInt("total")) break;
                }
            }
            return new JSONObject().put("tracks", tracks);
        });
    }

    @PluginMethod public void stream(PluginCall call) {
        run(call, () -> {
            if (proxy == null) throw new UserError("Не удалось запустить потоковое воспроизведение");
            String account = credentials.getString("account");
            String path = call.getString("path", "");
            if (path.isEmpty()) throw new UserError("Не указан файл");
            String format = call.getString("format", "mp3");
            String mime = format.equals("flac") ? "audio/flac" : format.equals("m4a") ? "audio/mp4"
                : format.equals("wav") ? "audio/wav" : format.equals("aac") ? "audio/aac"
                : Arrays.asList("ogg", "oga", "opus").contains(format) ? "audio/ogg" : "audio/mpeg";
            return new JSONObject().put("url", proxy.url(path, account, mime));
        });
    }

    @PluginMethod public void upload(PluginCall call) {
        run(call, () -> {
            access();
            Uri uri = Uri.parse(call.getString("uri", ""));
            if (!Arrays.asList("file", "content").contains(uri.getScheme())) throw new UserError("Не удалось открыть локальный трек");
            JSONObject meta = call.getObject("metadata", new JSObject());
            String format = meta.optString("format", "mp3").toLowerCase(Locale.ROOT);
            if (!format.matches("mp3|flac|m4a|aac|ogg|oga|opus|wav|aif|aiff|wma|ape|wv")) throw new UserError("Неизвестный формат трека");
            MessageDigest hasher = MessageDigest.getInstance("SHA-256");
            long size = 0;
            byte[] buffer = new byte[65536];
            try (InputStream input = getContext().getContentResolver().openInputStream(uri)) {
                if (input == null) throw new UserError("Файл недоступен");
                int count;
                while ((count = input.read(buffer)) != -1) { hasher.update(buffer, 0, count); size += count; }
            }
            StringBuilder hex = new StringBuilder();
            for (byte value : hasher.digest()) hex.append(String.format(Locale.ROOT, "%02x", value & 255));
            String hash = hex.toString();
            api("/resources?path=" + enc("app:/MUSICH"), "PUT", null);
            String path = "app:/MUSICH/" + hash + "." + format;
            String href = api("/resources/upload?path=" + enc(path) + "&overwrite=true", "GET", null).getString("href");
            HttpURLConnection upload = open(href);
            try {
                upload.setRequestMethod("PUT"); upload.setDoOutput(true); upload.setFixedLengthStreamingMode(size);
                MessageDigest sent = MessageDigest.getInstance("SHA-256");
                try (InputStream input = getContext().getContentResolver().openInputStream(uri); OutputStream output = upload.getOutputStream()) {
                    if (input == null) throw new UserError("Файл недоступен");
                    int count;
                    while ((count = input.read(buffer)) != -1) { output.write(buffer, 0, count); sent.update(buffer, 0, count); }
                }
                int status = upload.getResponseCode();
                if (status < 200 || status >= 300) throw new UserError("Не удалось загрузить трек. HTTP " + status);
                StringBuilder check = new StringBuilder();
                for (byte value : sent.digest()) check.append(String.format(Locale.ROOT, "%02x", value & 255));
                if (!hash.equals(check.toString())) throw new UserError("Файл изменился во время передачи. Повторите сохранение.");
            } finally { upload.disconnect(); }
            JSONObject properties = new JSONObject().put("musich_hash", hash);
            for (String field : new String[]{"title", "artist", "album", "duration", "catalog"}) {
                String value = meta.optString(field);
                properties.put("musich_" + field, value.substring(0, Math.min(200, value.length())));
            }
            api("/resources?path=" + enc(path), "PATCH", new JSONObject().put("custom_properties", properties));
            JSONObject resource = api("/resources?path=" + enc(path), "GET", null);
            if (resource.getLong("size") != size || (resource.has("sha256") && !hash.equals(resource.getString("sha256")))) throw new UserError("Не удалось проверить целостность облачной копии");
            return new JSONObject().put("track", track(resource));
        });
    }

    @PluginMethod public void remove(PluginCall call) {
        run(call, () -> {
            String path = call.getString("path", "");
            if (path.isEmpty()) throw new UserError("Не указан файл");
            JSONObject operation = api("/resources?path=" + enc(path) + "&permanently=true", "DELETE", null);
            if (operation.has("href")) {
                URI href = new URI(operation.getString("href"));
                if (!href.getScheme().equals("https") || !href.getHost().equals("cloud-api.yandex.net") || !href.getPath().startsWith("/v1/disk/operations/")) throw new UserError("Неизвестный адрес операции");
                String status = "in-progress";
                for (int attempt = 0; attempt < 60 && status.equals("in-progress"); attempt++) {
                    if (attempt > 0) Thread.sleep(500);
                    status = api(href.getRawPath().substring("/v1/disk".length()) + (href.getRawQuery() == null ? "" : "?" + href.getRawQuery()), "GET", null).getString("status");
                }
                if (!status.equals("success")) throw new UserError("Облако ещё не подтвердило удаление. Повторите позже.");
            }
            return new JSONObject();
        });
    }
}
