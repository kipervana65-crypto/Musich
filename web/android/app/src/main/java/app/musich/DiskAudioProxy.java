package app.musich;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;

/** Передаёт аудио из Диска в WebView потоком с Range, без записи на устройство. */
final class DiskAudioProxy implements Closeable {
    interface Links { String get(String path, String account) throws Exception; }
    private final ServerSocket server;
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private final Map<String, String[]> files = new ConcurrentHashMap<>();
    private final Links links;

    DiskAudioProxy(Links links) throws IOException {
        this.links = links;
        server = new ServerSocket(0, 20, InetAddress.getByName("127.0.0.1"));
        workers.execute(() -> {
            while (!server.isClosed()) {
                try {
                    Socket socket = server.accept();
                    workers.execute(() -> serve(socket));
                } catch (IOException ignored) { break; }
            }
        });
    }

    String url(String path, String account, String type) {
        String token = UUID.randomUUID().toString();
        files.put(token, new String[]{path, account, type});
        return "http://127.0.0.1:" + server.getLocalPort() + "/" + token;
    }

    void invalidate() { files.clear(); }

    private void serve(Socket socket) {
        HttpURLConnection upstream = null;
        try (Socket client = socket) {
            client.setSoTimeout(10000);
            InputStream input = client.getInputStream();
            ByteArrayOutputStream header = new ByteArrayOutputStream();
            int tail = 0;
            while (header.size() < 8192) {
                int value = input.read();
                if (value < 0) return;
                header.write(value);
                tail = (tail << 8) | value;
                if (tail == 0x0d0a0d0a) break;
            }
            String request = header.toString("UTF-8");
            String[] lines = request.split("\r\n");
            String[] first = lines[0].split(" ");
            String[] file = first.length > 1 ? files.get(first[1].replaceFirst("^/", "")) : null;
            OutputStream output = client.getOutputStream();
            if (file == null) { empty(output, 404); return; }
            if ("OPTIONS".equals(first[0])) { empty(output, 204); return; }
            if (!"GET".equals(first[0]) && !"HEAD".equals(first[0])) { empty(output, 405); return; }
            upstream = (HttpURLConnection) new URL(links.get(file[0], file[1])).openConnection();
            upstream.setConnectTimeout(15000);
            upstream.setReadTimeout(60000);
            upstream.setRequestMethod(first[0]);
            upstream.setRequestProperty("Accept-Encoding", "identity");
            for (String line : lines) if (line.toLowerCase(Locale.ROOT).startsWith("range:")) upstream.setRequestProperty("Range", line.substring(6).trim());
            int status = upstream.getResponseCode();
            if (status != 200 && status != 206 && status != 416) { empty(output, 502); return; }
            StringBuilder response = new StringBuilder("HTTP/1.1 ").append(status).append(" Response\r\n");
            response.append("Content-Type: ").append(file[2]).append("\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n");
            for (String name : new String[]{"Content-Length", "Content-Range", "Accept-Ranges"}) {
                String value = upstream.getHeaderField(name);
                if (value != null) response.append(name).append(": ").append(value).append("\r\n");
            }
            response.append("\r\n");
            output.write(response.toString().getBytes(StandardCharsets.US_ASCII));
            if (!"HEAD".equals(first[0]) && status != 416) {
                try (InputStream body = upstream.getInputStream()) {
                    byte[] buffer = new byte[65536];
                    int count;
                    while ((count = body.read(buffer)) != -1) output.write(buffer, 0, count);
                }
            }
            output.flush();
        } catch (Exception ignored) {
            // Закрытие плеера или потеря сети завершает только этот поток.
        } finally {
            if (upstream != null) upstream.disconnect();
        }
    }

    private void empty(OutputStream output, int status) throws IOException {
        output.write(("HTTP/1.1 " + status + " Response\r\nContent-Length: 0\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
    }

    @Override public void close() {
        invalidate();
        try { server.close(); } catch (IOException ignored) {}
        workers.shutdownNow();
    }
}
