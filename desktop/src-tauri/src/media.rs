use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// WebKitGTK ошибается при перемотке MP3 через Blob. Обычный HTTP позволяет
/// читать локальный файл последовательно и запрашивать точные диапазоны.
pub struct LocalMedia {
    address: String,
    files: Arc<Mutex<HashMap<String, PathBuf>>>,
}

impl LocalMedia {
    pub fn new() -> Result<Self, String> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let address = format!("http://{}", listener.local_addr().map_err(|e| e.to_string())?);
        let files = Arc::new(Mutex::new(HashMap::new()));
        let registry = files.clone();
        tauri::async_runtime::spawn(async move {
            let Ok(listener) = TcpListener::from_std(listener) else { return };
            while let Ok((socket, _)) = listener.accept().await {
                let files = registry.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = serve(socket, files).await;
                });
            }
        });
        Ok(Self { address, files })
    }
}

/// Доступ выдаётся только файлам из разрешённых папок. В адресе — случайный
/// ключ, который действует до завершения приложения.
#[tauri::command]
pub fn local_media_url(app: AppHandle, media: State<LocalMedia>, path: String) -> Result<String, String> {
    let path = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !path.is_file() || !app.asset_protocol_scope().is_allowed(&path) {
        return Err("нет доступа к аудиофайлу".into());
    }
    let mut files = media.files.lock().map_err(|e| e.to_string())?;
    if let Some((key, _)) = files.iter().find(|(_, value)| **value == path) {
        return Ok(format!("{}/{key}", media.address));
    }
    let key = uuid::Uuid::new_v4().simple().to_string();
    files.insert(key.clone(), path);
    Ok(format!("{}/{key}", media.address))
}

fn range(header: Option<&str>, size: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(value) = header.and_then(|s| s.strip_prefix("bytes=")) else { return Ok(None) };
    if value.contains(',') { return Ok(None) }
    let Some((start, end)) = value.split_once('-') else { return Ok(None) };
    if start.is_empty() {
        let Ok(count) = end.parse::<u64>() else { return Ok(None) };
        if count == 0 || size == 0 { return Err(()) }
        return Ok(Some((size.saturating_sub(count), size - 1)));
    }
    let Ok(start) = start.parse::<u64>() else { return Ok(None) };
    let end = if end.is_empty() { size.saturating_sub(1) } else {
        let Ok(end) = end.parse::<u64>() else { return Ok(None) };
        if end < start { return Ok(None) }
        end.min(size.saturating_sub(1))
    };
    if start >= size { return Err(()) }
    Ok(Some((start, end)))
}

async fn empty(socket: &mut TcpStream, status: &str, extra: &str) -> std::io::Result<()> {
    socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Range\r\nConnection: close\r\n{extra}\r\n").as_bytes()).await
}

async fn serve(mut socket: TcpStream, files: Arc<Mutex<HashMap<String, PathBuf>>>) -> std::io::Result<()> {
    let mut request = Vec::new();
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut block = [0u8; 1024];
        while request.len() < 8192 {
            let count = socket.read(&mut block).await?;
            if count == 0 { break }
            request.extend_from_slice(&block[..count]);
            if request.windows(4).any(|p| p == b"\r\n\r\n") { break }
        }
        Ok::<(), std::io::Error>(())
    }).await??;
    if request.len() >= 8192 { return empty(&mut socket, "431 Request Header Fields Too Large", "").await }
    let text = String::from_utf8_lossy(&request);
    let mut lines = text.split("\r\n");
    let mut first = lines.next().unwrap_or("").split_whitespace();
    let method = first.next().unwrap_or("");
    let key = first.next().unwrap_or("").trim_start_matches('/');
    let path = files.lock().ok().and_then(|registry| registry.get(key).cloned());
    let Some(path) = path else { return empty(&mut socket, "404 Not Found", "").await };
    if method == "OPTIONS" { return empty(&mut socket, "204 No Content", "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n").await }
    if method != "GET" && method != "HEAD" { return empty(&mut socket, "405 Method Not Allowed", "Allow: GET, HEAD, OPTIONS\r\n").await }
    let header = lines.filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("range")).map(|(_, value)| value.trim());
    let mut file = match tokio::fs::File::open(&path).await {
        Ok(file) => file,
        Err(_) => return empty(&mut socket, "404 Not Found", "").await,
    };
    let size = file.metadata().await?.len();
    let selected = match range(header, size) {
        Ok(selected) => selected,
        Err(_) => return empty(&mut socket, "416 Range Not Satisfiable", &format!("Content-Range: bytes */{size}\r\n")).await,
    };
    let (status, start, length, content_range) = match selected {
        Some((start, end)) => ("206 Partial Content", start, end - start + 1, format!("Content-Range: bytes {start}-{end}/{size}\r\n")),
        None => ("200 OK", 0, size, String::new()),
    };
    let mime = match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "m4a" | "mp4" => "audio/mp4",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "aac" => "audio/aac",
        "aif" | "aiff" => "audio/aiff",
        _ => "application/octet-stream",
    };
    socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {length}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n{content_range}\r\n").as_bytes()).await?;
    if method == "GET" {
        file.seek(std::io::SeekFrom::Start(start)).await?;
        tokio::io::copy(&mut file.take(length), &mut socket).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_ranges() {
        assert_eq!(range(Some("bytes=0-3"), 16), Ok(Some((0, 3))));
        assert_eq!(range(Some("bytes=8-"), 16), Ok(Some((8, 15))));
        assert_eq!(range(Some("bytes=-4"), 16), Ok(Some((12, 15))));
        assert_eq!(range(Some("bytes=12-99"), 16), Ok(Some((12, 15))));
        assert_eq!(range(Some("bytes=16-"), 16), Err(()));
        assert_eq!(range(Some("bytes=-0"), 16), Err(()));
        assert_eq!(range(None, 16), Ok(None));
    }

    #[test]
    fn serves_original_bytes_and_seeks_without_reordering() {
        tauri::async_runtime::block_on(async {
            let media = LocalMedia::new().unwrap();
            let path = std::env::temp_dir().join(format!("musich-media-{}.mp3", uuid::Uuid::new_v4()));
            let original: Vec<u8> = (0..100_000).map(|i| (i % 251) as u8).collect();
            std::fs::write(&path, &original).unwrap();
            media.files.lock().unwrap().insert("test-file".into(), path.clone());
            let client = reqwest::Client::new();
            for (header, start, end) in [("bytes=0-1023", 0, 1024), ("bytes=50000-51023", 50000, 51024), ("bytes=-128", 99872, 100000)] {
                let response = client.get(format!("{}/test-file", media.address)).header("Range", header).send().await.unwrap();
                assert_eq!(response.status(), 206);
                assert_eq!(response.bytes().await.unwrap().as_ref(), &original[start..end]);
            }
            let response = client.get(format!("{}/test-file", media.address)).send().await.unwrap();
            assert_eq!(response.bytes().await.unwrap().as_ref(), original.as_slice());
            let response = client.get(format!("{}/unknown", media.address)).send().await.unwrap();
            assert_eq!(response.status(), 404);
            std::fs::remove_file(path).unwrap();
        });
    }
}
