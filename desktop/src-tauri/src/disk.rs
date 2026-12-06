//! Прямой Яндекс Диск: OAuth и ключи остаются в native-части приложения.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::StreamExt;
use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::{HashMap, VecDeque}, sync::{Arc, Mutex}, time::{Duration, SystemTime, UNIX_EPOCH}};
use tauri::{AppHandle, Manager, State};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::{TcpListener, TcpStream}};

const API: &str = "https://cloud-api.yandex.net/v1/disk";
const REDIRECT: &str = "https://oauth.yandex.ru/verification_code";
type R<T> = Result<T, String>;
const NETWORK: &str = "Не удалось выполнить операцию Яндекс Диска. Проверьте сеть и повторите.";

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Credentials {
    access: String, refresh: String, expires: u64, client_id: String,
    account: String, name: String, pending: Option<Pending>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pending { client_id: String, verifier: String, until: u64 }
fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() }
fn encode(value: &str) -> String { url::form_urlencoded::byte_serialize(value.as_bytes()).collect() }
fn hex(bytes: &[u8]) -> String { bytes.iter().map(|b| format!("{b:02x}")).collect() }
fn sha(bytes: &[u8]) -> String { hex(&Sha256::digest(bytes)) }
fn text<'a>(value: &'a Value, key: &str) -> &'a str { value[key].as_str().unwrap_or("") }

fn entry() -> R<keyring::Entry> {
    keyring::Entry::new("app.musich.desktop", "direct-yandex-disk").map_err(|_| "Не удалось открыть системное хранилище паролей".into())
}
async fn load() -> R<Credentials> {
    tauri::async_runtime::spawn_blocking(|| match entry()?.get_password() {
        Ok(value) => serde_json::from_str(&value).map_err(|_| "Не удалось прочитать сохранённый вход Яндекса".into()),
        Err(keyring::Error::NoEntry) => Ok(Credentials::default()),
        Err(_) => Err("Откройте системное хранилище паролей и повторите подключение".into()),
    }).await.map_err(|_| NETWORK.to_string())?
}
async fn save(value: &Credentials) -> R<()> {
    let value = serde_json::to_string(value).map_err(|_| NETWORK.to_string())?;
    tauri::async_runtime::spawn_blocking(move || entry()?.set_password(&value)
        .map_err(|_| "Не удалось сохранить вход в системном хранилище паролей".into()))
        .await.map_err(|_| NETWORK.to_string())?
}
fn status(c: &Credentials) -> Value {
    json!({"connected": !c.access.is_empty(), "account": c.account, "name": c.name,
        "clientId": c.pending.as_ref().map(|p| p.client_id.as_str()).unwrap_or(&c.client_id),
        "pending": c.pending.as_ref().is_some_and(|p| p.until > now())})
}
fn pending(id: &str) -> R<(Pending, String)> {
    if !(8..=200).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
        return Err("Укажите Client ID приложения Яндекс OAuth".into());
    }
    let verifier = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let url = format!("https://oauth.yandex.ru/authorize?response_type=code&client_id={}&redirect_uri={}&scope={}&code_challenge_method=S256&code_challenge={challenge}",
        encode(id), encode(REDIRECT), encode("cloud_api:disk.app_folder cloud_api:disk.info"));
    Ok((Pending { client_id: id.into(), verifier, until: now() + 600 }, url))
}

struct Account { credentials: Option<Credentials>, client: Client }
impl Account {
    async fn credentials(&mut self) -> R<&mut Credentials> {
        if self.credentials.is_none() { self.credentials = Some(load().await?); }
        Ok(self.credentials.as_mut().unwrap())
    }
    async fn token(&self, fields: &[(&str, &str)]) -> R<Value> {
        let response = self.client.post("https://oauth.yandex.ru/token").form(fields).send().await.map_err(|_| NETWORK.to_string())?;
        if !response.status().is_success() { return Err("Яндекс не принял код или вход истёк. Начните подключение заново.".into()); }
        response.json().await.map_err(|_| NETWORK.to_string())
    }
    async fn access(&mut self) -> R<String> {
        let c = self.credentials().await?.clone();
        if c.access.is_empty() { return Err("Сначала подключите Яндекс Диск".into()); }
        if c.expires < now() + 60 {
            let tokens = self.token(&[("grant_type", "refresh_token"), ("client_id", &c.client_id), ("refresh_token", &c.refresh)]).await?;
            let mut next = c;
            next.access = required(&tokens, "access_token")?;
            next.refresh = tokens["refresh_token"].as_str().unwrap_or(&next.refresh).into();
            next.expires = now() + tokens["expires_in"].as_u64().unwrap_or(0);
            save(&next).await?;
            self.credentials = Some(next);
        }
        Ok(self.credentials.as_ref().unwrap().access.clone())
    }
    async fn api(&mut self, path: &str, method: Method, body: Option<Value>) -> R<Value> {
        for attempt in 0..2 {
            let token = self.access().await?;
            let mut request = self.client.request(method.clone(), format!("{API}{path}")).header("Authorization", format!("OAuth {token}"));
            if let Some(body) = &body { request = request.json(body); }
            let response = request.send().await.map_err(|_| NETWORK.to_string())?;
            let status = response.status().as_u16();
            if status == 401 && attempt == 0 { self.credentials.as_mut().unwrap().expires = 0; continue; }
            if (status == 409 && method == Method::PUT) || (status == 404 && method == Method::DELETE) { return Ok(json!({})); }
            if !(200..300).contains(&status) { return Err(format!("Яндекс Диск вернул HTTP {status}")); }
            let bytes = response.bytes().await.map_err(|_| NETWORK.to_string())?;
            return if bytes.is_empty() { Ok(json!({})) } else { serde_json::from_slice(&bytes).map_err(|_| NETWORK.to_string()) };
        }
        Err("Подключите Яндекс Диск заново".into())
    }
}
fn required(value: &Value, key: &str) -> R<String> {
    value[key].as_str().filter(|s| !s.is_empty()).map(String::from).ok_or_else(|| "Яндекс вернул неполные данные".into())
}
fn audio_format(name: &str) -> Option<String> {
    let ext = name.rsplit('.').next()?.to_ascii_lowercase();
    ["mp3", "flac", "m4a", "aac", "ogg", "oga", "opus", "wav", "aif", "aiff", "wma", "ape", "wv"].contains(&ext.as_str()).then_some(ext)
}
fn record(resource: &Value, account: &str) -> R<Value> {
    let path = required(resource, "path")?;
    let name = required(resource, "name")?;
    let props = &resource["custom_properties"];
    let prop = |key| props[key].as_str();
    let duration = props["musich_duration"].as_f64().or_else(|| prop("musich_duration").and_then(|s| s.parse().ok())).unwrap_or(0.0);
    let identity = resource["resource_id"].as_str().unwrap_or(&path);
    Ok(json!({"id": format!("yd-{account}-{}", &sha(identity.as_bytes())[..16]), "account": account, "path": path,
        "title": prop("musich_title").unwrap_or(&name), "artist": prop("musich_artist").unwrap_or(""),
        "album": prop("musich_album").unwrap_or("Яндекс Диск"), "duration": duration,
        "size": resource["size"], "format": audio_format(&name).unwrap_or_default(), "fileName": name,
        "hash": resource["sha256"].as_str().or(prop("musich_hash")).or(resource["md5"].as_str()).unwrap_or(""),
        "addedAt": resource["created"], "catalogSource": prop("musich_catalog").unwrap_or("")}))
}

#[derive(Clone)]
struct AudioFile { path: String, account: String, mime: String }
pub struct DirectDisk {
    account: Arc<tokio::sync::Mutex<Account>>,
    files: Arc<Mutex<HashMap<String, AudioFile>>>,
    address: String,
}
impl DirectDisk {
    pub fn new() -> R<Self> {
        let client = Client::builder().https_only(true).connect_timeout(Duration::from_secs(15)).timeout(Duration::from_secs(60)).build().map_err(|_| NETWORK.to_string())?;
        let account = Arc::new(tokio::sync::Mutex::new(Account { client, credentials: None }));
        let files = Arc::new(Mutex::new(HashMap::<String, AudioFile>::new()));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let address = format!("http://{}", listener.local_addr().map_err(|e| e.to_string())?);
        let registry = files.clone();
        let accounts = account.clone();
        tauri::async_runtime::spawn(async move {
            let Ok(listener) = TcpListener::from_std(listener) else { return };
            let Ok(client) = Client::builder().https_only(true).connect_timeout(Duration::from_secs(15)).read_timeout(Duration::from_secs(60)).build() else { return };
            while let Ok((socket, _)) = listener.accept().await {
                let (registry, accounts, client) = (registry.clone(), accounts.clone(), client.clone());
                tauri::async_runtime::spawn(async move {
                    let _ = serve(socket, registry, accounts, client).await;
                });
            }
        });
        Ok(Self { account, files, address })
    }
}

#[tauri::command]
pub async fn direct_disk_call(app: AppHandle, disk: State<'_, DirectDisk>, action: String, options: Value) -> R<Value> {
    if action == "upload" { return upload(&app, &disk.account, &options).await; }
    let mut account = disk.account.lock().await;
    match action.as_str() {
        "status" => Ok(status(account.credentials().await?)),
        "start" => {
            let (pending, url) = pending(text(&options, "clientId").trim())?;
            let mut next = account.credentials().await?.clone();
            next.pending = Some(pending);
            save(&next).await?;
            account.credentials = Some(next);
            Ok(json!({"url": url}))
        }
        "confirm" => {
            let p = account.credentials().await?.pending.clone().filter(|p| p.until > now()).ok_or("Начните подключение заново")?;
            let code = text(&options, "code").trim();
            if code.is_empty() { return Err("Введите код со страницы Яндекса".into()); }
            let tokens = account.token(&[("grant_type", "authorization_code"), ("client_id", &p.client_id), ("code", code), ("code_verifier", &p.verifier), ("redirect_uri", REDIRECT)]).await?;
            let access = required(&tokens, "access_token")?;
            let response = account.client.get(format!("{API}?fields=user")).header("Authorization", format!("OAuth {access}")).send().await.map_err(|_| NETWORK.to_string())?;
            if !response.status().is_success() { return Err("Не удалось получить аккаунт Яндекс Диска".into()); }
            let info: Value = response.json().await.map_err(|_| NETWORK.to_string())?;
            let next = Credentials { access, refresh: required(&tokens, "refresh_token")?, expires: now() + tokens["expires_in"].as_u64().unwrap_or(0),
                client_id: p.client_id, account: required(&info["user"], "uid")?, name: info["user"]["display_name"].as_str().unwrap_or("Яндекс Диск").into(), pending: None };
            save(&next).await?;
            account.credentials = Some(next.clone());
            disk.files.lock().unwrap().clear();
            Ok(status(&next))
        }
        "disconnect" => {
            tauri::async_runtime::spawn_blocking(|| match entry()?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(_) => Err("Не удалось удалить сохранённый вход".to_string()),
            }).await.map_err(|_| NETWORK.to_string())??;
            account.credentials = Some(Credentials::default());
            disk.files.lock().unwrap().clear();
            Ok(status(account.credentials.as_ref().unwrap()))
        }
        "list" => {
            account.api(&format!("/resources?path={}", encode("app:/MUSICH")), Method::PUT, None).await?;
            let uid = account.credentials().await?.account.clone();
            let mut tracks = Vec::new();
            let mut folders = VecDeque::from(["app:/".to_string()]);
            while let Some(folder) = folders.pop_front() {
                let mut offset = 0;
                loop {
                    let data = account.api(&format!("/resources?path={}&limit=200&offset={offset}", encode(&folder)), Method::GET, None).await?;
                    let items = data["_embedded"]["items"].as_array().ok_or("Яндекс вернул неполный список файлов")?;
                    for item in items {
                        if text(item, "type") == "dir" { folders.push_back(required(item, "path")?); }
                        else if audio_format(text(item, "name")).is_some() { tracks.push(record(item, &uid)?); }
                    }
                    offset += items.len();
                    if items.is_empty() || offset as u64 >= data["_embedded"]["total"].as_u64().unwrap_or(0) { break; }
                }
            }
            Ok(json!({"tracks": tracks}))
        }
        "stream" => {
            account.access().await?;
            let path = required(&options, "path")?;
            let mime = match text(&options, "format") { "flac" => "audio/flac", "m4a" => "audio/mp4", "wav" => "audio/wav", "aac" => "audio/aac", "ogg" | "oga" | "opus" => "audio/ogg", _ => "audio/mpeg" };
            let file = AudioFile { path, account: account.credentials().await?.account.clone(), mime: mime.into() };
            let key = uuid::Uuid::new_v4().simple().to_string();
            disk.files.lock().unwrap().insert(key.clone(), file);
            Ok(json!({"url": format!("{}/{key}", disk.address)}))
        }
        "remove" => {
            let path = required(&options, "path")?;
            let operation = account.api(&format!("/resources?path={}&permanently=true", encode(&path)), Method::DELETE, None).await?;
            if let Some(href) = operation["href"].as_str() {
                let url = url::Url::parse(href).map_err(|_| NETWORK.to_string())?;
                if url.scheme() != "https" || url.host_str() != Some("cloud-api.yandex.net") || !url.path().starts_with("/v1/disk/operations/") { return Err("Неизвестный адрес операции".into()); }
                let path = format!("{}{}", &url.path()["/v1/disk".len()..], url.query().map(|q| format!("?{q}")).unwrap_or_default());
                let mut done = false;
                for _ in 0..60 {
                    let result = account.api(&path, Method::GET, None).await?;
                    match text(&result, "status") { "success" => { done = true; break; }, "in-progress" => tokio::time::sleep(Duration::from_millis(500)).await, _ => break }
                }
                if !done { return Err("Облако ещё не подтвердило удаление. Повторите позже.".into()); }
            }
            Ok(json!({}))
        }
        _ => Err("Неизвестная операция Диска".into()),
    }
}

async fn file_hash(path: &std::path::Path) -> R<(String, u64)> {
    let mut file = tokio::fs::File::open(path).await.map_err(|_| "Файл недоступен")?;
    let mut hash = Sha256::new();
    let mut size = 0;
    let mut block = vec![0u8; 65536];
    loop {
        let n = file.read(&mut block).await.map_err(|_| "Не удалось прочитать файл")?;
        if n == 0 { break; }
        hash.update(&block[..n]); size += n as u64;
    }
    Ok((hex(&hash.finalize()), size))
}
async fn upload(app: &AppHandle, accounts: &Arc<tokio::sync::Mutex<Account>>, options: &Value) -> R<Value> {
    let uri = url::Url::parse(text(options, "uri")).map_err(|_| "Файл недоступен")?;
    let path = uri.to_file_path().map_err(|_| "Файл недоступен")?;
    let path = std::fs::canonicalize(path).map_err(|_| "Файл недоступен")?;
    if !app.asset_protocol_scope().is_allowed(&path) { return Err("Нет доступа к аудиофайлу".into()); }
    let meta = &options["metadata"];
    let format = text(meta, "format");
    if audio_format(&format!("file.{format}")).as_deref() != Some(format) { return Err("Неизвестный формат трека".into()); }
    let (hash, size) = file_hash(&path).await?;
    let mut account = accounts.lock().await;
    account.api(&format!("/resources?path={}", encode("app:/MUSICH")), Method::PUT, None).await?;
    let remote = format!("app:/MUSICH/{hash}.{format}");
    let result = account.api(&format!("/resources/upload?path={}&overwrite=true", encode(&remote)), Method::GET, None).await?;
    let href = required(&result, "href")?;
    let uid = account.credentials().await?.account.clone();
    // Поток загрузки не удерживает аккаунт: плеер может получать ссылки на другие треки.
    drop(account);
    let file = tokio::fs::File::open(&path).await.map_err(|_| "Файл недоступен")?;
    let stream = futures_util::stream::try_unfold(file, |mut file| async move {
        let mut block = vec![0u8; 65536];
        let n = file.read(&mut block).await?;
        block.truncate(n);
        Ok::<_, std::io::Error>((n != 0).then_some((block, file)))
    });
    // У загрузки нет общего тайм-аута: большие файлы передаются до конца.
    let client = Client::builder().https_only(true).connect_timeout(Duration::from_secs(15)).read_timeout(Duration::from_secs(60)).build().map_err(|_| NETWORK.to_string())?;
    let response = client.put(href).header("Content-Length", size).body(reqwest::Body::wrap_stream(stream)).send().await.map_err(|_| NETWORK.to_string())?;
    if !response.status().is_success() { return Err(format!("Не удалось загрузить трек. HTTP {}", response.status().as_u16())); }
    if file_hash(&path).await? != (hash.clone(), size) { return Err("Файл изменился во время передачи. Повторите сохранение.".into()); }
    let mut account = accounts.lock().await;
    if account.credentials().await?.account != uid { return Err("Аккаунт Диска изменился во время загрузки".into()); }
    let mut properties = json!({"musich_hash": hash});
    for field in ["title", "artist", "album", "duration", "catalog"] {
        let value = meta[field].as_str().map(String::from).unwrap_or_else(|| meta[field].to_string());
        properties[format!("musich_{field}")] = Value::String(value.chars().take(200).collect());
    }
    account.api(&format!("/resources?path={}", encode(&remote)), Method::PATCH, Some(json!({"custom_properties": properties}))).await?;
    let resource = account.api(&format!("/resources?path={}", encode(&remote)), Method::GET, None).await?;
    if resource["size"].as_u64() != Some(size) || resource["sha256"].as_str().is_some_and(|value| value != hash) { return Err("Не удалось проверить целостность облачной копии".into()); }
    Ok(json!({"track": record(&resource, &account.credentials().await?.account)?}))
}

async fn empty(socket: &mut TcpStream, status: &str) -> std::io::Result<()> {
    socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nConnection: close\r\n\r\n").as_bytes()).await
}
async fn serve(mut socket: TcpStream, files: Arc<Mutex<HashMap<String, AudioFile>>>, account: Arc<tokio::sync::Mutex<Account>>, client: Client) -> std::io::Result<()> {
    let mut bytes = Vec::new();
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut block = [0u8; 1024];
        while bytes.len() < 8192 {
            let n = socket.read(&mut block).await?;
            if n == 0 { break; }
            bytes.extend_from_slice(&block[..n]);
            if bytes.windows(4).any(|p| p == b"\r\n\r\n") { break; }
        }
        Ok::<_, std::io::Error>(())
    }).await??;
    if bytes.len() >= 8192 { return empty(&mut socket, "431 Request Header Fields Too Large").await; }
    let request = String::from_utf8_lossy(&bytes);
    let mut lines = request.split("\r\n");
    let mut first = lines.next().unwrap_or("").split_whitespace();
    let method = first.next().unwrap_or("");
    let key = first.next().unwrap_or("").trim_start_matches('/');
    let file = files.lock().unwrap().get(key).cloned();
    let Some(file) = file else { return empty(&mut socket, "404 Not Found").await; };
    if method == "OPTIONS" { return empty(&mut socket, "204 No Content").await; }
    if method != "GET" && method != "HEAD" { return empty(&mut socket, "405 Method Not Allowed").await; }
    let range = lines.filter_map(|line| line.split_once(':')).find(|(name, _)| name.eq_ignore_ascii_case("range")).map(|(_, value)| value.trim());
    let link = {
        let mut account = account.lock().await;
        if account.credentials().await.is_err() || account.credentials.as_ref().is_none_or(|c| c.account != file.account || c.access.is_empty()) {
            return empty(&mut socket, "403 Forbidden").await;
        }
        account.api(&format!("/resources/download?path={}", encode(&file.path)), Method::GET, None).await.and_then(|v| required(&v, "href"))
    };
    let Ok(link) = link else { return empty(&mut socket, "502 Bad Gateway").await; };
    forward(&mut socket, &client, &link, method, range, &file.mime).await
}
async fn forward(socket: &mut TcpStream, client: &Client, link: &str, method: &str, range: Option<&str>, mime: &str) -> std::io::Result<()> {
    let mut request = client.request(if method == "HEAD" { Method::HEAD } else { Method::GET }, link).header("Accept-Encoding", "identity");
    if let Some(range) = range { request = request.header("Range", range); }
    let response = match request.send().await { Ok(response) => response, Err(_) => return empty(socket, "502 Bad Gateway").await };
    let status = response.status().as_u16();
    if ![200, 206, 416].contains(&status) { return empty(socket, "502 Bad Gateway").await; }
    let mut headers = format!("HTTP/1.1 {status} Response\r\nContent-Type: {mime}\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n");
    for name in ["Content-Length", "Content-Range", "Accept-Ranges"] {
        if let Some(value) = response.headers().get(name).and_then(|v| v.to_str().ok()) { headers.push_str(&format!("{name}: {value}\r\n")); }
    }
    headers.push_str("\r\n");
    socket.write_all(headers.as_bytes()).await?;
    if method == "GET" && status != 416 {
        let mut stream = response.bytes_stream();
        while let Some(block) = stream.next().await { socket.write_all(&block.map_err(std::io::Error::other)?).await?; }
    }
    socket.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pkce_and_status_do_not_expose_secrets() {
        let (p, url) = pending("0123456789abcdef0123456789abcdef").unwrap();
        let url = url::Url::parse(&url).unwrap();
        let params: HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(params["code_challenge"], URL_SAFE_NO_PAD.encode(Sha256::digest(p.verifier.as_bytes())));
        assert_eq!(params["redirect_uri"], REDIRECT);
        let c = Credentials { pending: Some(p), access: "secret-access".into(), refresh: "secret-refresh".into(), ..Default::default() };
        let public = status(&c).to_string();
        assert!(!public.contains("secret"));
        assert!(!public.contains("verifier"));
        assert!(pending("bad").is_err());
    }
    #[test]
    fn metadata_matches_android_ids() {
        let item = json!({"path":"disk:/Apps/MUSICH/song.mp3", "resource_id":"abc:123", "name":"song.mp3", "size":4096,
            "custom_properties":{"musich_title":"Song", "musich_duration":"123.5"}, "sha256":"hash"});
        let record = record(&item, "123").unwrap();
        assert_eq!(record["id"], format!("yd-123-{}", &sha(b"abc:123")[..16]));
        assert_eq!(record["duration"], 123.5);
        assert_eq!(record["title"], "Song");
    }

    #[test]
    #[ignore = "requires an unlocked system credential store"]
    fn system_credentials_roundtrip() {
        let entry = keyring::Entry::new("app.musich.desktop.test", &uuid::Uuid::new_v4().to_string()).unwrap();
        entry.set_password("musich-test-secret").unwrap();
        let result = entry.get_password();
        entry.delete_credential().unwrap();
        assert_eq!(result.unwrap(), "musich-test-secret");
        assert!(matches!(entry.get_password(), Err(keyring::Error::NoEntry)));
    }

    #[test]
    fn streams_exact_audio_bytes_and_ranges() {
        tauri::async_runtime::block_on(async {
            let original: Vec<u8> = (0..100_000).map(|i| (i % 251) as u8).collect();
            // Independent upstream fixture returns bytes requested by the browser.
            let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = format!("http://{}", upstream.local_addr().unwrap());
            let source = original.clone();
            let worker = tauri::async_runtime::spawn(async move {
                for _ in 0..4 {
                    let (mut socket, _) = upstream.accept().await.unwrap();
                    let mut request = Vec::new();
                    loop {
                        let byte = socket.read_u8().await.unwrap();
                        request.push(byte);
                        if request.ends_with(b"\r\n\r\n") { break; }
                    }
                    let request = String::from_utf8(request).unwrap();
                    let range = request.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("range: bytes=").map(String::from));
                    let (start, end) = range.as_deref().map(|s| {
                        let (a, b) = s.split_once('-').unwrap(); (a.parse::<usize>().unwrap(), b.parse::<usize>().unwrap() + 1)
                    }).unwrap_or((0, source.len()));
                    let extra = if range.is_some() { format!("Content-Range: bytes {start}-{}/{size}\r\n", end - 1, size = source.len()) } else { String::new() };
                    socket.write_all(format!("HTTP/1.1 {} OK\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n{extra}\r\n", if range.is_some() {206} else {200}, end - start).as_bytes()).await.unwrap();
                    socket.write_all(&source[start..end]).await.unwrap();
                }
            });
            let client = Client::new();
            for selection in [None, Some((0, 1024)), Some((50000, 51024)), Some((99872, 100000))] {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let local = listener.local_addr().unwrap();
                let link = address.clone();
                let upstream_client = client.clone();
                let range = selection.map(|(a, b)| format!("bytes={a}-{}", b - 1));
                let expected_range = selection.map(|(a, b)| format!("bytes {a}-{}/100000", b - 1));
                let transfer = tauri::async_runtime::spawn(async move {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    forward(&mut socket, &upstream_client, &link, "GET", range.as_deref(), "audio/mpeg").await.unwrap();
                });
                let response = client.get(format!("http://{local}")).send().await.unwrap();
                assert_eq!(response.status().as_u16(), if selection.is_some() {206} else {200});
                if let Some(value) = expected_range { assert_eq!(response.headers()["content-range"], value); }
                let (start, end) = selection.unwrap_or((0, original.len()));
                assert_eq!(response.bytes().await.unwrap().as_ref(), &original[start..end]);
                transfer.await.unwrap();
            }
            worker.await.unwrap();
        });
    }
}
