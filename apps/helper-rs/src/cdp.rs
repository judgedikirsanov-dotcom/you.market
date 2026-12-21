//! CDP: собственный Chrome помощника — запуск, DevTools-протокол, вкладки.
//! Порт launchBrowser/browserArgs/Cdp из helper.js. Браузер всегда безголовый
//! (4.0: невидимый обход) — окна нет в принципе; единственное исключение —
//! окно проверок (антибот), его поднимает crawl::verify.

use crate::{BrowserInfo, Log};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::{client::IntoClientRequest, Message, WebSocket};

/// Аргументы запуска браузера — те же, что browserArgs() в helper.js.
pub fn browser_args(port: u16, profile: &Path, headless: bool, extra: &[String]) -> Vec<String> {
    let mut a = vec![
        format!("--remote-debugging-port={}", port),
        format!("--user-data-dir={}", profile.display()),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
    ];
    if headless {
        a.push("--headless=new".into());
        a.push("--disable-gpu".into());
        a.push("--window-size=1280,900".into());
    }
    if crate::cdp::is_root() {
        a.push("--no-sandbox".into());
    }
    if cfg!(target_os = "linux") {
        a.push("--disable-dev-shm-usage".into());
    }
    if cfg!(target_os = "macos") {
        a.push("--use-mock-keychain".into());
    }
    for x in extra {
        if !x.is_empty() {
            a.push(x.clone());
        }
    }
    a.push("about:blank".into());   // безголовый обход стартует с пустой страницы
    a
}

/// Работаем ли из-под root (контейнер) — нужен --no-sandbox.
pub fn is_root() -> bool {
    #[cfg(unix)]
    { unsafe { libc_uid() == 0 } }
    #[cfg(not(unix))]
    { false }
}
#[cfg(unix)]
fn libc_uid() -> u32 { unsafe { std::mem::transmute(extern_uid()) } }
#[cfg(unix)]
extern "C" { fn getuid() -> u32; }
#[cfg(unix)]
unsafe fn extern_uid() -> u32 { getuid() }

/// Найти свободный порт на петле.
pub fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(0)
}

/// Номер версии браузера по папке версий (Windows: chrome.exe --version молчит)
/// или по выводу `--version` (Linux/macOS) — как versionOfString/dirVersion.
pub fn browser_version(exe: &Path) -> Option<String> {
    if cfg!(target_os = "windows") {
        // папка версии рядом с бинарником: …\Application\158.0.8127.89\
        let dir = exe.parent()?;
        let mut vers: Vec<Vec<u32>> = vec![];
        for e in std::fs::read_dir(dir).ok()? {
            let name = e.ok()?.file_name().into_string().ok()?;
            let parts: Vec<&str> = name.split('.').collect();
            if parts.len() == 4 {
                let nums: Vec<u32> = parts.iter().filter_map(|p| p.parse().ok()).collect();
                if nums.len() == 4 {
                    vers.push(nums);
                }
            }
        }
        vers.sort();
        vers.last().map(|v| v.iter().map(|n| n.to_string()).collect::<Vec<_>>().join("."))
    } else {
        let out = Command::new(exe).arg("--version").output().ok()?;
        let s = String::from_utf8_lossy(&out.stdout).to_string();
        let m = regex::Regex::new(r"(\d+\.\d+\.\d+\.\d+)").ok()?.captures(&s)?;
        Some(m[1].to_string())
    }
}

/// Живой браузер: процесс + WebSocket-канал DevTools.
pub struct Browser {
    pub proc: Child,
    pub port: u16,
    pub cdp: Arc<Cdp>,
    pub version: String,
    /// это сессия обхода (живёт между поисками)
    pub session: bool,
    pub dead: Mutex<bool>,
}

impl Browser {
    pub fn is_dead(&self) -> bool {
        *self.dead.lock().unwrap()
    }

    /// Пометить браузер мёртвым (окно проверок закрыто / сессия оборвана):
    /// потоки обхода перестают ждать вкладки.
    pub fn mark_dead(&self) {
        *self.dead.lock().unwrap() = true;
    }

    /// Остановить браузер (SIGTERM, потом добить) — как close() в helper.js.
    pub fn close(mut self) {
        let _ = self.proc.kill();
        let _ = self.proc.wait();
        *self.dead.lock().unwrap() = true;
    }
}

/// Запустить браузер и дождаться порта отладки (launchBrowser в helper.js).
/// headless — всегда true для обхода; false — окно проверок.
pub fn launch_browser_sync(
    info: &BrowserInfo,
    profile: &Path,
    headless: bool,
    extra: &[String],
    log: &Log,
) -> Result<Browser, String> {
    let mut no_sandbox = false;
    for attempt in 1..=3u32 {
        let port = free_port();
        // повторная попытка — с чистым профилем: предыдущий запуск мог умереть
        // посреди инициализации и оставить.SingletonLock, из-за которого Chrome
        // выйдет молча. Первая попытка хранит профиль как есть (сессии обхода)
        let profile = if attempt == 1 {
            profile.to_path_buf()
        } else {
            profile.join(format!(".retry{}", attempt))
        };
        std::fs::create_dir_all(&profile).map_err(|e| format!("профиль {}: {}", profile.display(), e))?;
        let args = {
            let mut a = browser_args(port, &profile, headless, extra);
            if no_sandbox {
                a.retain(|x| x != "--no-sandbox");
                a.push("--no-sandbox".into());
            }
            a
        };
        let mut cmd = Command::new(&info.path);
        cmd.args(&args);
        // stderr — не пайп: его никто не читает, и Chrome, забив буфер 64 КБ
        // (dbus-шум в контейнерах), блокируется на записи и не открывает порт.
        // FS_DEBUG_LAUNCH=1 — stderr в файл рядом с профилем: видно, что Chrome говорил
        let debug = std::env::var_os("FS_DEBUG_LAUNCH").is_some();
        if debug {
            let err_path = profile.join("chrome-stderr.log");
            if let Ok(f) = std::fs::File::create(&err_path) {
                // enable-logging: Chrome печатает разобранную командную строку
                cmd.arg("--enable-logging=stderr").arg("--v=0").stderr(Stdio::from(f));
            } else {
                cmd.stderr(Stdio::null());
            }
            cmd.stdout(Stdio::null());
        } else {
            cmd.stdout(Stdio::null()).stderr(Stdio::null());
        }
        // свой Chrome самодостаточен: чужой LD_LIBRARY_PATH/LD_PRELOAD (cargo,
        // пользовательские окружения) подсовывает браузеру несовместимые
        // библиотеки — вплоть до падения на инициализации ozone/X11
        cmd.env_remove("LD_LIBRARY_PATH").env_remove("LD_PRELOAD");
        let mut proc = cmd.spawn().map_err(|e| format!("не удалось запустить {}: {}", info.path.display(), e))?;
        if debug {
            eprintln!("[launch] порт {}, профиль {}, аргументы: {:?}", port, profile.display(), args);
        }
        // ждём порт отладки (20 с)
        let t0 = Instant::now();
        let mut ws_url = None;
        let mut died: Option<std::process::ExitStatus> = None;
        while t0.elapsed() < Duration::from_secs(20) {
            if let Ok(Some(status)) = proc.try_wait() {
                died = Some(status);
                break;
            }
            if let Ok(url) = devtools_ws(port) {
                ws_url = Some(url);
                break;
            }
            std::thread::sleep(Duration::from_millis(120));
        }
        if debug && ws_url.is_none() {
            eprintln!("[launch] не дождались порт за 20 с; процесс умер: {:?}; слушатели порта: {:?}",
                      died, port_listeners(port));
        }
        let ws_url = match ws_url {
            Some(u) => u,
            None => {
                // мгновенная смерть: возможно, песочница недоступна — повтор без неё
                let mut p = proc;
                let _ = p.kill();
                if !no_sandbox && attempt == 1 {
                    no_sandbox = true;
                    log.warn("песочница браузера недоступна в этом окружении — запускаю без неё (--no-sandbox)");
                    continue;
                }
                return Err("браузер не открыл порт отладки за 20 с".into());
            }
        };
        let cdp = Cdp::connect(&ws_url)?;
        let version = cdp.version();
        return Ok(Browser { proc, port, cdp: Arc::new(cdp), version, session: false, dead: Mutex::new(false) });
    }
    Err("браузер не запустился за три попытки".into())
}

/// Кто слушает порт (для отладки запуска): чтение /proc/net/tcp.
fn port_listeners(port: u16) -> Vec<String> {
    let mut out = Vec::new();
    let Ok(text) = std::fs::read_to_string("/proc/net/tcp") else { return out };
    let want = format!("{:04X}", port);
    for line in text.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() > 3 {
            let local = cols[1].split(':').next_back().unwrap_or("");
            if local == want {
                out.push(format!("state={}", cols[3]));
            }
        }
    }
    out
}

/// Адрес WebSocket браузера: GET /json/version → webSocketDebuggerUrl.
/// Читаем до появления адреса в ответе — Chrome держит keep-alive и EOF
/// может не прийти вовсе (read_to_string висел бы до таймаута).
fn devtools_ws(port: u16) -> Result<String, String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    stream.set_read_timeout(Some(Duration::from_millis(400))).ok();
    let req = format!("GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n", port);
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let mut chunk = [0u8; 4096];
        match stream.read(&mut chunk) {
            Ok(0) => break,   // EOF — ответ целиком
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock
                   || e.kind() == std::io::ErrorKind::TimedOut => {}
            Err(e) => return Err(e.to_string()),
        }
        if std::str::from_utf8(&buf).map(|s| s.contains("webSocketDebuggerUrl")).unwrap_or(false) {
            break;
        }
        if Instant::now() > deadline { break; }
    }
    let text = String::from_utf8_lossy(&buf);
    let body = text.split("\r\n\r\n").nth(1).ok_or("нет тела ответа")?;
    let v: Value = serde_json::from_str(body.trim()).map_err(|e| e.to_string())?;
    v.get("webSocketDebuggerUrl").and_then(|u| u.as_str()).map(|s| s.to_string()).ok_or_else(|| "нет webSocketDebuggerUrl".into())
}

/// Канал DevTools: команды — запрос/ответ по id, события — подписки.
pub struct Cdp {
    ws: Mutex<WebSocket<TcpStream>>,
    next_id: AtomicU64,
    /// подписки на события: (метод, sessionId) → callback
    hooks: Mutex<Vec<(String, Option<String>, Box<dyn Fn(&Value) + Send + 'static>)>>,
}

impl Cdp {
    pub fn connect(url: &str) -> Result<Cdp, String> {
        let req = url.into_client_request().map_err(|e| e.to_string())?;
        let uri = req.uri().clone();
        let host = uri.host().ok_or("нет хоста в адресе отладки")?.to_string();
        let port = uri.port_u16().unwrap_or(80);
        let stream = std::net::TcpStream::connect((host.as_str(), port))
            .map_err(|e| format!("не удалось подключиться к браузеру по отладочному каналу: {}", e))?;
        stream.set_nodelay(true).ok();
        // рукопожатие — с таймаутом: без него зависший браузер подвесит и нас
        stream.set_read_timeout(Some(Duration::from_secs(10))).ok();
        stream.set_write_timeout(Some(Duration::from_secs(10))).ok();
        let (ws, _resp) = tungstenite::client(req, stream)
            .map_err(|e| format!("не удалось подключиться к браузеру по отладочному каналу: {}", e))?;
        Ok(Cdp { ws: Mutex::new(ws), next_id: AtomicU64::new(1), hooks: Mutex::new(vec![]) })
    }

    /// Версия браузера (Browser.getVersion, краткая форма).
    pub fn version(&self) -> String {
        self.send("Browser.getVersion", json!({}), None, 5000)
            .ok()
            .and_then(|v| v.get("product").and_then(|p| p.as_str()).map(String::from))
            .unwrap_or_default()
    }

    /// Команда с таймаутом: ответ по id; события по пути уходят подписчикам.
    pub fn send(&self, method: &str, params: Value, session_id: Option<&str>, timeout_ms: u64) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let mut msg = json!({ "id": id, "method": method, "params": params });
        if let Some(sid) = session_id {
            msg["sessionId"] = json!(sid);
        }
        let text = serde_json::to_string(&msg).unwrap();
        {
            let mut ws = self.ws.lock().unwrap();
            ws.write(Message::text(text)).map_err(|e| format!("cdp write: {}", e))?;
        }
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            if Instant::now() > deadline {
                return Err(format!("cdp timeout: {}", method));
            }
            let raw = {
                let mut ws = self.ws.lock().unwrap();
                match ws.read() {
                    Ok(Message::Text(t)) => t,
                    Ok(Message::Ping(p)) => { let _ = ws.write(Message::Pong(p)); continue; }
                    Ok(_) => continue,
                    Err(e) => return Err(format!("cdp read: {}", e)),
                }
            };
            let m: Value = match serde_json::from_str(&raw) { Ok(v) => v, Err(_) => continue };
            if m.get("id").and_then(|i| i.as_u64()) == Some(id) {
                if let Some(e) = m.get("error") {
                    return Err(format!("cdp {}: {}", method, e.get("message").and_then(|x| x.as_str()).unwrap_or("?")));
                }
                return Ok(m.get("result").cloned().unwrap_or(Value::Null));
            }
            // событие: метод есть — раздать подписчикам
            if let Some(method) = m.get("method").and_then(|x| x.as_str()) {
                let sid = m.get("sessionId").and_then(|x| x.as_str()).map(String::from);
                let hooks = self.hooks.lock().unwrap();
                for (hm, hs, cb) in hooks.iter() {
                    if hm == method && (hs.is_none() || hs.as_deref() == sid.as_deref()) {
                        cb(&m.get("params").cloned().unwrap_or(Value::Null));
                    }
                }
            }
        }
    }

    /// Разовое ожидание события (метод + sessionId) с таймаутом — None, если
    /// не дождались. Как cdp.once() в helper.js, но синхронно: используется
    /// для Page.loadEventFired (только пометка loaded — опрос выдачи и так
    /// идёт отдельно, поэтому разовая подписка не нужна: loaded ставит опрос).
    pub fn once(&self, method: &str, session_id: Option<&str>, timeout_ms: u64) -> Option<Value> {
        let (tx, rx) = flume::bounded(1);
        let sid = session_id.map(String::from);
        self.hooks.lock().unwrap().push((
            method.to_string(), sid,
            Box::new(move |p| { let _ = tx.try_send(p.clone()); }),
        ));
        let out = rx.recv_timeout(Duration::from_millis(timeout_ms)).ok();
        // снять подписку
        self.hooks.lock().unwrap().retain(|(m, _, _)| m != method);
        out
    }
}

/// Открыть вкладку (Target.createTarget + attach + inject). Вкладки безголовой
/// сессии — просто target'ы; окна на экране нет.
pub fn open_tab_sync(b: &Browser, inject: &str) -> Result<Tab, String> {
    let t = b.cdp.send("Target.createTarget", json!({ "url": "about:blank" }), None, 15000)?;
    let target_id = t.get("targetId").and_then(|x| x.as_str()).ok_or("нет targetId")?.to_string();
    let a = b.cdp.send("Target.attachToTarget", json!({ "targetId": target_id, "flatten": true }), None, 15000)?;
    let session_id = a.get("sessionId").and_then(|x| x.as_str()).ok_or("нет sessionId")?.to_string();
    b.cdp.send("Page.enable", json!({}), Some(&session_id), 8000)?;
    b.cdp.send("Page.addScriptToEvaluateOnNewDocument", json!({ "source": inject }), Some(&session_id), 8000)?;
    Ok(Tab { target_id, session_id })
}

/// Вкладка обхода: идентификаторы DevTools.
#[derive(Clone)]
pub struct Tab {
    pub target_id: String,
    pub session_id: String,
}

impl Tab {
    /// Выполнить выражение, вернуть JSON-строку (Runtime.evaluate).
    pub fn eval(&self, cdp: &Cdp, expr: &str) -> Result<String, String> {
        let r = cdp.send("Runtime.evaluate",
            json!({ "expression": expr, "returnByValue": true }),
            Some(&self.session_id), 15000)?;
        if r.get("exceptionDetails").is_some() {
            return Err("страница не ответила на сбор данных".into());
        }
        r.get("result").and_then(|x| x.get("value")).and_then(|v| v.as_str()).map(String::from)
            .ok_or_else(|| "страница не ответила на сбор данных".into())
    }

    /// Навигация вкладки.
    pub fn navigate(&self, cdp: &Cdp, url: &str) -> Result<(), String> {
        cdp.send("Page.navigate", json!({ "url": url }), Some(&self.session_id), 20000)?;
        Ok(())
    }

    /// Закрыть вкладку.
    pub fn close(&self, cdp: &Cdp) {
        let _ = cdp.send("Target.closeTarget", json!({ "targetId": self.target_id }), None, 5000);
    }
}
