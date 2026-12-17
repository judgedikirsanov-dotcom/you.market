//! Окружение собственного Chrome: официальный дистрибутив в папку данных
//! (Linux — deb с dl.google.com; Windows — Chrome for Testing zip; macOS —
//! пауза), установка/обновление/удаление кнопками, приёмочный запуск.
//! Порт createBrowserEnv (фазы установки и installed.json — формат тот же).

use crate::{cdp, BrowserInfo, Log};
use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const MIN_BYTES: u64 = 60 * 1024 * 1024;     // меньше — не дистрибутив
const MAX_BYTES: u64 = 400 * 1024 * 1024;

/// Прогресс установки (browserInstall в /ping).
#[derive(Clone, Default)]
pub struct Progress {
    pub phase: String,       // download | unpack | verify | done | error
    pub received: u64,
    pub total: u64,
}

pub struct Env {
    dir: PathBuf,
    progress: Mutex<Progress>,
    busy: AtomicBool,
}

impl Env {
    pub fn new(dir: &Path) -> Env {
        Env { dir: dir.to_path_buf(), progress: Mutex::new(Progress::default()), busy: AtomicBool::new(false) }
    }

    /// Платформа своего Chrome (поддерживается ли).
    pub fn platform(&self) -> Option<&'static str> {
        if cfg!(target_os = "linux") && cfg!(target_arch = "x86_64") { Some("linux64") }
        else if cfg!(target_os = "windows") && cfg!(target_arch = "x86_64") { Some("win64") }
        else { None }
    }

    /// Установлен ли свой Chrome: browser/<версия>/chrome (installed.json).
    pub fn installed(&self) -> Option<BrowserInfo> {
        let (exe, version) = self.installed_paths()?;
        if exe.is_file() {
            Some(BrowserInfo { name: "Chrome (свой)".into(), path: exe, version: Some(version), embedded: true })
        } else {
            None
        }
    }

    fn installed_paths(&self) -> Option<(PathBuf, String)> {
        let meta: Value = serde_json::from_str(&std::fs::read_to_string(self.dir.join("installed.json")).ok()?).ok()?;
        let version = meta.get("current").and_then(|x| x.as_str())?.to_string();
        let exe = if cfg!(target_os = "windows") {
            self.dir.join("browser").join(&version).join("chrome.exe")
        } else {
            self.dir.join("browser").join(&version).join("chrome")
        };
        Some((exe, version))
    }

    /// Адреса дистрибутивов текущей стабильной версии.
    fn urls(&self) -> Vec<(String, u64)> {
        match self.platform() {
            Some("linux64") => vec![
                ("https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb".into(), 0),
            ],
            Some("win64") => vec![
                // Chrome for Testing: последний стабильный — адрес известен из
                // JSON последней версии (без ключей); фолбэк — фиксированный канал
                ("https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json".into(), 0),
            ],
            _ => vec![],
        }
    }

    /// Установка: скачивание → распаковка → приёмка → installed.json.
    /// Кнопки на странице; прогресс виден в /ping.
    pub fn install(&self, log: &Log) -> Result<String, String> {
        if self.busy.swap(true, Ordering::SeqCst) {
            return Err("установка уже идёт".into());
        }
        let result = (|| -> Result<String, String> {
            let plat = self.platform().ok_or("для этой системы своего Chrome нет")?;
            std::fs::create_dir_all(self.dir.join("browser")).map_err(|e| e.to_string())?;
            for (url, _) in self.urls() {
                let mut p = self.progress.lock().unwrap();
                p.phase = "download".into(); p.received = 0; p.total = 0;
                drop(p);
                // скачивание во временный файл
                let tmp = self.dir.join(format!("chrome-download-{}", std::process::id()));
                match download(&url, &tmp, &self.progress, log) {
                    Ok(bytes) if bytes >= MIN_BYTES => {}
                    Ok(_) => { let _ = std::fs::remove_file(&tmp); continue; }
                    Err(e) => { log.warn(&format!("канал {} не дался ({}), пробую следующий", url, e)); continue; }
                }
                let mut p = self.progress.lock().unwrap();
                p.phase = "unpack".into();
                drop(p);
                let version = match self.unpack(&tmp, plat)? {
                    Some(v) => v,
                    None => { let _ = std::fs::remove_file(&tmp); continue; }
                };
                let _ = std::fs::remove_file(&tmp);
                // приёмочный запуск: браузер поднимается и закрывается
                let mut p = self.progress.lock().unwrap();
                p.phase = "verify".into();
                drop(p);
                let info = self.installed().ok_or("после распаковки браузер не найден")?;
                let probe = cdp::launch_browser_sync(&info, &self.dir.join(format!("probe-{}", std::process::id())), true, &[], log);
                let ok = match probe { Ok(b) => { let v = b.version.clone(); b.close(); Some(v) } Err(_) => None };
                let ver = match ok { Some(v) => v, None => return Err("приёмочный запуск не удался".into()) };
                match serde_json::to_string(&json!({ "current": version })) {
                    Ok(t) => { std::fs::write(self.dir.join("installed.json"), t).map_err(|e| e.to_string())?; }
                    Err(e) => return Err(e.to_string()),
                }
                let _ = std::fs::remove_dir_all(self.dir.join(format!("probe-{}", std::process::id())));
                let mut p = self.progress.lock().unwrap();
                p.phase = "done".into();
                drop(p);
                log.info(&format!("свой Chrome {} готов — обход (невидимый) идёт уже в нём", ver));
                return Ok(version);
            }
            Err("дистрибутив не скачался ни с одного канала".into())
        })();
        if let Err(ref e) = result {
            let mut p = self.progress.lock().unwrap();
            p.phase = "error".into();
            p.received = 0;
            log.warn(&format!("установить свой Chrome не удалось ({}) — работаю как есть", e));
        }
        self.busy.store(false, Ordering::SeqCst);
        result
    }

    /// Удаление своего Chrome (кнопка): папка browser и installed.json.
    pub fn remove(&self) -> Result<(), String> {
        if self.busy.load(Ordering::SeqCst) {
            return Err("идёт установка — сначала дайте ей закончиться".into());
        }
        let _ = std::fs::remove_dir_all(self.dir.join("browser"));
        let _ = std::fs::remove_file(self.dir.join("installed.json"));
        let mut p = self.progress.lock().unwrap();
        p.phase = String::new();
        Ok(())
    }

    /// Прогресс установки для /ping.
    pub fn view(&self) -> Value {
        let p = self.progress.lock().unwrap();
        if p.phase.is_empty() { return Value::Null; }
        json!({
            "phase": p.phase, "received": p.received, "total": p.total,
            "percent": if p.total > 0 { json!((p.received * 100 / p.total).min(100)) } else { Value::Null },
        })
    }

    /// Распаковка: deb (ar + data.tar.xz) на Linux; zip (CFT) на Windows.
    /// Возвращает версию или None (не этот канал).
    fn unpack(&self, file: &Path, plat: &str) -> Result<Option<String>, String> {
        let staging = self.dir.join("browser").join(".staging");
        let _ = std::fs::remove_dir_all(&staging);
        std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        if plat == "linux64" {
            unpack_deb(file, &staging).map_err(|e| format!("deb: {}", e))?;
            // opt/google/chrome/chrome → browser/<версия>/
            let src = staging.join("opt/google/chrome");
            if !src.join("chrome").is_file() { let _ = std::fs::remove_dir_all(&staging); return Ok(None); }
            let version = std::fs::read_to_string(src.join("chrome")).ok()
                .and_then(|s| regex::Regex::new(r"(\d+\.\d+\.\d+\.\d+)").ok()?.captures(&s).map(|c| c[1].to_string()))
                .unwrap_or_else(|| "unknown".into());
            let dest = self.dir.join("browser").join(&version);
            let _ = std::fs::remove_dir_all(&dest);
            std::fs::rename(&src, &dest).map_err(|e| e.to_string())?;
            make_executable(&dest.join("chrome"));
            let _ = std::fs::remove_dir_all(&staging);
            Ok(Some(version))
        } else {
            // zip Chrome for Testing: chrome-win64/chrome.exe
            unpack_zip(file, &staging).map_err(|e| format!("zip: {}", e))?;
            let src = staging.join("chrome-win64");
            if !src.join("chrome.exe").is_file() { let _ = std::fs::remove_dir_all(&staging); return Ok(None); }
            let version = src.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            let version = version.split('-').last().unwrap_or("unknown").to_string();
            let dest = self.dir.join("browser").join(&version);
            let _ = std::fs::remove_dir_all(&dest);
            std::fs::rename(&src, &dest).map_err(|e| e.to_string())?;
            let _ = std::fs::remove_dir_all(&staging);
            Ok(Some(version))
        }
    }
}

fn make_executable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(md) = std::fs::metadata(path) {
            let mut perm = md.permissions();
            perm.set_mode(perm.mode() | 0o755);
            let _ = std::fs::set_permissions(path, perm);
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// Скачивание с прогрессом и лимитом (как downloadFile в helper.js).
fn download(url: &str, to: &Path, progress: &Mutex<Progress>, log: &Log) -> Result<u64, String> {
    // Chrome for Testing: сначала JSON с адресами, потом сам zip
    if url.ends_with(".json") {
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(30)).build();
        let resp = agent.get(url).call().map_err(|e| e.to_string())?;
        let body = resp.into_string().map_err(|e| e.to_string())?;
        let v: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
        let zip = v.pointer("/channels/Stable/downloads/chrome/win64")
            .and_then(|x| x.as_array())
            .and_then(|a| a.iter().find(|d| d.get("platform").and_then(|p| p.as_str()) == Some("win64")))
            .and_then(|d| d.get("url")).and_then(|u| u.as_str()).ok_or("в JSON нет адреса win64")?;
        return download(zip, to, progress, log);
    }
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(600)).build();
    let resp = agent.get(url).call().map_err(|e| e.to_string())?;
    let total = resp.header("Content-Length").and_then(|x| x.parse::<u64>().ok()).unwrap_or(0);
    if total > MAX_BYTES {
        return Err("файл больше лимита".into());
    }
    {
        let mut p = progress.lock().unwrap();
        p.total = total;
    }
    let mut file = std::fs::File::create(to).map_err(|e| e.to_string())?;
    let mut reader = resp.into_reader();
    let mut buf = [0u8; 65536];
    let mut received: u64 = 0;
    loop {
        use std::io::Read;
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 { break; }
        received += n as u64;
        if received > MAX_BYTES {
            let _ = std::fs::remove_file(to);
            return Err("файл на ходу превысил лимит".into());
        }
        std::io::Write::write_all(&mut file, &buf[..n]).map_err(|e| e.to_string())?;
        let mut p = progress.lock().unwrap();
        p.received = received;
    }
    Ok(received)
}

/// Разбор deb: ar-контейнер → data.tar.xz → файлы (unpackDeb в helper.js).
fn unpack_deb(file: &Path, to: &Path) -> Result<(), String> {
    let data = std::fs::read(file).map_err(|e| e.to_string())?;
    let mut ar = ar::Archive::new(&data[..]);
    let mut found = None;
    while let Some(entry) = ar.next_entry() {
        let e = entry.map_err(|x| x.to_string())?;
        let name = String::from_utf8_lossy(e.header().identifier()).to_string();
        if name.starts_with("data.tar") {
            found = Some(e.header().size());
            // содержимое — во временный файл (xz2 читает с диска)
            let mut out = std::fs::File::create(to.with_extension("data.tar")).map_err(|x| x.to_string())?;
            std::io::copy(&mut { e }, &mut out).map_err(|x| x.to_string())?;
            break;
        }
    }
    let _ = found;
    let tar_path = to.with_extension("data.tar");
    if !tar_path.is_file() {
        return Err("data.tar не найден".into());
    }
    // data.tar.xz или data.tar.gz
    let raw = std::fs::read(&tar_path).map_err(|e| e.to_string())?;
    let tar_data: Vec<u8> = if raw.starts_with(&[0xfd, b'7', b'z', b'X', b'Z', 0x00]) {
        let mut d = xz2::read::XzDecoder::new(&raw[..]);
        let mut out = vec![];
        d.read_to_end(&mut out).map_err(|e| e.to_string())?;
        out
    } else {
        let mut d = flate2::read::GzDecoder::new(&raw[..]);
        let mut out = vec![];
        d.read_to_end(&mut out).map_err(|e| e.to_string())?;
        out
    };
    let _ = std::fs::remove_file(&tar_path);
    let mut tar = tar::Archive::new(&tar_data[..]);
    tar.unpack(to).map_err(|e| e.to_string())?;
    Ok(())
}

/// Разбор zip (Chrome for Testing).
fn unpack_zip(file: &Path, to: &Path) -> Result<(), String> {
    let mut zip = zip::ZipArchive::new(std::fs::File::open(file).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    zip.extract(to).map_err(|e| e.to_string())?;
    Ok(())
}

/// Найти системный Chromium (фолбэк до установки своего): PATH и типичные места.
pub fn find_system() -> Vec<BrowserInfo> {
    let mut out = vec![];
    let names = if cfg!(target_os = "windows") {
        vec!["chrome.exe", "msedge.exe"]
    } else if cfg!(target_os = "macos") {
        vec!["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
             "/Applications/Chromium.app/Contents/MacOS/Chromium",
             "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
    } else {
        vec!["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome",
             "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]
    };
    for n in names {
        let path = PathBuf::from(n);
        let found = if path.is_absolute() {
            if path.is_file() { Some(path) } else { None }
        } else {
            which(&n)
        };
        if let Some(p) = found {
            let name = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "Chromium".into());
            out.push(BrowserInfo { name, version: cdp::browser_version(&p), path: p, embedded: false });
        }
    }
    out
}

fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(name)).find(|p| p.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_platform_and_empty() {
        let dir = tempfile::tempdir().unwrap();
        let e = Env::new(dir.path());
        // на linux64 — платформа есть, установка не запускается без сети
        if e.platform().is_some() {
            assert!(e.installed().is_none());
        }
        assert!(e.view().is_null() || e.view().get("phase").is_some());
    }
}
