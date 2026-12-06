package app.musich;

import org.junit.Test;
import static org.junit.Assert.*;
import java.io.*;
import java.util.concurrent.*;
import java.net.*;
import java.util.Arrays;

public class DiskAudioProxyTest {
    @Test public void forwardsSequentialAudioRangesWithoutLocalCopies() throws Exception {
        byte[] source = new byte[100000];
        for (int i = 0; i < source.length; i++) source[i] = (byte) (i % 251);
        ServerSocket upstream = new ServerSocket(0, 20, InetAddress.getByName("127.0.0.1"));
        ExecutorService worker = Executors.newSingleThreadExecutor();
        worker.execute(() -> {
            while (!upstream.isClosed()) {
                try (Socket client = upstream.accept()) {
                    BufferedReader input = new BufferedReader(new InputStreamReader(client.getInputStream(), "UTF-8"));
                    String line = input.readLine();
                    String range = null;
                    while ((line = input.readLine()) != null && !line.isEmpty()) {
                        if (line.startsWith("Range:")) range = line.substring(6).trim();
                    }
                    int start = 0, end = source.length - 1;
                    if (range != null) {
                        String[] parts = range.substring(6).split("-", -1);
                        if (parts[0].isEmpty()) start = source.length - Integer.parseInt(parts[1]);
                        else {
                            start = Integer.parseInt(parts[0]);
                            if (!parts[1].isEmpty()) end = Integer.parseInt(parts[1]);
                        }
                    }
                    byte[] selected = Arrays.copyOfRange(source, start, end + 1);
                    String contentRange = range == null ? "" : "Content-Range: bytes " + start + "-" + end + "/" + source.length + "\r\n";
                    OutputStream output = client.getOutputStream();
                    output.write(("HTTP/1.1 " + (range == null ? 200 : 206) + " OK\r\nAccept-Ranges: bytes\r\nContent-Length: " + selected.length
                        + "\r\nConnection: close\r\n" + contentRange + "\r\n").getBytes("US-ASCII"));
                    output.write(selected);
                } catch (IOException ignored) { break; }
            }
        });
        try (DiskAudioProxy proxy = new DiskAudioProxy((path, account) -> {
            assertEquals("app:/track.mp3", path);
            assertEquals("account", account);
            return "http://127.0.0.1:" + upstream.getLocalPort() + "/music";
        })) {
            String url = proxy.url("app:/track.mp3", "account", "audio/mpeg");
            for (int offset : new int[]{0, 50000, 98976}) {
                HttpURLConnection request = (HttpURLConnection) new URL(url).openConnection();
                request.setRequestProperty("Range", "bytes=" + offset + "-" + (offset + 1023));
                assertEquals(206, request.getResponseCode());
                assertEquals("*", request.getHeaderField("Access-Control-Allow-Origin"));
                assertArrayEquals(Arrays.copyOfRange(source, offset, offset + 1024), request.getInputStream().readAllBytes());
                request.disconnect();
            }
            HttpURLConnection full = (HttpURLConnection) new URL(url).openConnection();
            assertArrayEquals(source, full.getInputStream().readAllBytes());
            full.disconnect();
            proxy.invalidate();
            HttpURLConnection invalid = (HttpURLConnection) new URL(url).openConnection();
            assertEquals(404, invalid.getResponseCode());
            invalid.disconnect();
        } finally { upstream.close(); worker.shutdownNow(); }
    }
}
