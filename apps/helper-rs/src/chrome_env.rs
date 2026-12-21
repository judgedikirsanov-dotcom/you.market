//! Окружение собственного Chrome: обычный Google Chrome, официальный
//! дистрибутив с dl.google.com (Windows — MSI, Linux — deb; macOS — пауза),
//! в папку данных, без установки в систему: без прав администратора, без
//! реестра и ярлыков. Установка/обновление/удаление кнопками, приёмочный
//! запуск. Порт createBrowserEnv (фазы установки и installed.json — формат
//! тот же). Никакого Chrome for Testing — по договорённости обход идёт
//! только в обычном Chrome, и пометки «для тестирования» быть не должно.

use crate::{cdp, BrowserInfo, Log};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const MIN_BYTES: u64 = 40 * 1024 * 1024;     // меньше — не дистрибутив Chrome
const MAX_BYTES: u64 = 400 * 1024 * 1024;
const EXTRACT_SECS: u64 = 10 * 60;           // распаковка — до десяти минут

// официальные адреса обычного Chrome (те же, что в helper.js с 3.9)
const CHROME_WIN_URL: &str =
    "https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi";
const CHROME_LINUX_URL: &str =
    "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb";

// первые байты 7z-сигнатуры (полная — 37 7A CA FB 1C AF 27 E1)
const SEVENZ_SIG: [u8; 6] = [0x37, 0x7A, 0xCA, 0xFB, 0x1C, 0xAF];

fn version_re() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"^\d+\.\d+\.\d+\.\d+$").unwrap())
}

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

    /// Установка: скачивание → распаковка → приёмка → installed.json.
    /// Кнопки на странице; прогресс виден в /ping.
    pub fn install(&self, log: &Log) -> Result<String, String> {
        if self.busy.swap(true, Ordering::SeqCst) {
            return Err("установка уже идёт".into());
        }
        let result = (|| -> Result<String, String> {
            let plat = self.platform().ok_or("для этой системы своего Chrome нет")?;
            std::fs::create_dir_all(self.dir.join("browser")).map_err(|e| e.to_string())?;
            let (url, ext, kind) = if plat == "win64" {
                (CHROME_WIN_URL, "msi", "MSI")
            } else {
                (CHROME_LINUX_URL, "deb", "deb")
            };
            let mut p = self.progress.lock().unwrap();
            p.phase = "download".into(); p.received = 0; p.total = 0;
            drop(p);
            log.info(&format!("браузер приложения: скачиваю Google Chrome ({}) с dl.google.com…", kind));
            // хвост прошлой попытки (прерванная установка): чистим
            let tmp = self.dir.join(format!("chrome-download-{}.{}", std::process::id(), ext));
            let _ = std::fs::remove_file(&tmp);
            match download(url, &tmp, &self.progress, log) {
                Ok(bytes) if bytes >= MIN_BYTES => {
                    log.info(&format!("браузер приложения: скачал {} МБ", bytes / 1048576));
                }
                Ok(bytes) => {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(format!("дистрибутив меньше {} МБ — это не Chrome ({})", MIN_BYTES / 1048576, bytes));
                }
                Err(e) => {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(format!("дистрибутив не скачался с dl.google.com ({})", e));
                }
            }
            let mut p = self.progress.lock().unwrap();
            p.phase = "unpack".into();
            drop(p);
            let version = if plat == "win64" {
                self.unpack_msi(&tmp, log)?
            } else {
                self.unpack_deb(&tmp)?
            };
            let _ = std::fs::remove_file(&tmp);
            // приёмочный запуск: браузер поднимается и закрывается
            let mut p = self.progress.lock().unwrap();
            p.phase = "verify".into();
            drop(p);
            let exe = if plat == "win64" {
                self.dir.join("browser").join(&version).join("chrome.exe")
            } else {
                self.dir.join("browser").join(&version).join("chrome")
            };
            let info = BrowserInfo {
                name: "Chrome (свой)".into(),
                path: exe,
                version: Some(version.clone()),
                embedded: true,
            };
            let probe = cdp::launch_browser_sync(&info, &self.dir.join(format!("probe-{}", std::process::id())), true, &[], log);
            let ver = match probe {
                Ok(b) => { let v = b.version.clone(); b.close(); if v.is_empty() { version.clone() } else { v } }
                Err(e) => return Err(format!("приёмочный запуск не удался ({})", e)),
            };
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

    /// Распаковка deb (ar + data.tar.xz): opt/google/chrome → browser/<версия>.
    /// Версия берётся из control-файла пакета: в chrome это ELF-бинарник,
    /// номер версии там не читается.
    fn unpack_deb(&self, file: &Path) -> Result<String, String> {
        let staging = self.dir.join("browser").join(".staging");
        let _ = std::fs::remove_dir_all(&staging);
        std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        let version = unpack_deb(file, &staging).map_err(|e| format!("deb: {}", e))?;
        // opt/google/chrome/chrome → browser/<версия>/
        let src = staging.join("opt/google/chrome");
        if !src.join("chrome").is_file() {
            let _ = std::fs::remove_dir_all(&staging);
            return Err("в deb нет opt/google/chrome/chrome — пакет повреждён".into());
        }
        let dest = self.dir.join("browser").join(&version);
        let _ = std::fs::remove_dir_all(&dest);
        std::fs::rename(&src, &dest).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_dir_all(&staging);
        make_executable(&dest.join("chrome"));
        Ok(version)
    }

    /// Распаковка MSI обычного Chrome (Windows). Основной путь —
    /// административная распаковка msiexec /a (штатный режим Windows
    /// Installer: файлы без установки в систему и без прав администратора).
    /// Запасной — свой разбор без внешних программ: MSI вскрывается как
    /// Compound File Binary, вложенные cab/7z/zip — своими декодерами.
    /// Возвращает версию; браузер ложится в browser/<версия>/chrome.exe.
    fn unpack_msi(&self, file: &Path, log: &Log) -> Result<String, String> {
        let staging = self.dir.join("browser").join(".staging");
        let _ = std::fs::remove_dir_all(&staging);
        std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        // 1) msiexec /a — только на настоящей Windows; на прочих системах
        //    (проверка MSI на CI) сразу идёт свой разбор
        self.msiexec_admin(file, &staging, log)?;
        if find_chrome_exe(&staging).is_none() {
            if cfg!(target_os = "windows") {
                log.warn("браузер приложения: msiexec /a не дал chrome.exe — вскрываю MSI сами");
            }
            self.peel_msi(&staging, log)?;
        }
        let exe = find_chrome_exe(&staging)
            .ok_or_else(|| format!("в распакованном MSI нет chrome.exe ({})", tree_list(&staging)))?;
        let exe = normalize_win_tree(&staging, &exe).unwrap_or_else(|| exe.clone());
        let app_dir = exe.parent().ok_or("chrome.exe без папки")?.to_path_buf();
        // версия: числовая папка рядом с chrome.exe (…\Application\<версия>\);
        // нет — любая числовая папка в распаковке (Chrome-bin/<версия>)
        let version = dir_version(&app_dir)
            .or_else(|| stage_version(&staging))
            .filter(|v| version_re().is_match(v))
            .ok_or_else(|| format!("не удалось понять версию Chrome ({})", tree_list(&staging)))?;
        let dest = self.dir.join("browser").join(&version);
        let _ = std::fs::remove_dir_all(&dest);
        std::fs::rename(&app_dir, &dest).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_dir_all(&staging);
        Ok(version)
    }

    /// Административная распаковка: msiexec /a <msi> /qn TARGETDIR=<папка>\.
    /// Достаёт файлы без установки в систему. Штатная попытка, не приговор:
    /// MSI Google Chrome с 2025 года файлы через /a не отдаёт (просто копирует
    /// сам MSI) — как в helper.js, неудача лишь пишет в журнал и передаёт
    /// эстафету своему разбору (peel_msi), не прерывая установку.
    fn msiexec_admin(&self, file: &Path, staging: &Path, log: &Log) -> Result<(), String> {
        if !cfg!(target_os = "windows") {
            return Ok(());   // вне Windows своего msiexec нет — сразу свой разбор
        }
        log.info("браузер приложения: распаковываю MSI (msiexec /a, без установки в систему)…");
        let msi_log = self.dir.join(".msiexec.log");
        let target = format!("TARGETDIR={}", staging.display().to_string() + "\\");
        let child = std::process::Command::new("msiexec")
            .args(["/a", file.to_string_lossy().as_ref(), "/qn", "/l*v"])
            .arg(&msi_log)
            .arg(target)
            .spawn();
        let mut child = match child {
            Ok(c) => c,
            Err(e) => {
                log.warn(&format!("браузер приложения: msiexec не запустился ({}) — вскрываю MSI сами", e));
                return Ok(());
            }
        };
        let started = Instant::now();
        let mut said = String::new();
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    if !status.success() {
                        said = format!("msiexec /a не распаковал MSI — код {}", status.code().unwrap_or(-1));
                    }
                    break;
                }
                Ok(None) => {
                    if started.elapsed() > Duration::from_secs(EXTRACT_SECS) {
                        let _ = child.kill();
                        said = "msiexec /a не ответил за 10 минут".into();
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(500));
                }
                Err(e) => {
                    said = format!("msiexec: {}", e);
                    break;
                }
            }
        }
        if !said.is_empty() {
            let tail = std::fs::read_to_string(&msi_log).unwrap_or_default()
                .lines().filter(|s| !s.trim().is_empty()).rev().take(3).collect::<Vec<_>>()
                .into_iter().rev().collect::<Vec<_>>().join(" | ");
            if !tail.is_empty() { said += &format!("; журнал msiexec: {}", tail); }
            log.warn(&format!("браузер приложения: {} — вскрываю MSI сами", said));
        } else {
            let _ = std::fs::remove_file(&msi_log);
        }
        Ok(())
    }

    /// Свой разбор MSI — как «луковичный» цикл в helper.js: потоки Compound
    /// File Binary выгружаются как файлы (cfb), затем кандидаты (cab/7z/zip,
    /// крупные без расширения, SFX-PE) вскрываются — 7z, если найден (PATH,
    /// рядом с программой, папка данных; он умеет то, что сам MSI не отдаёт:
    /// payload updater'а — это PE с вложенными архивами), иначе своими
    /// декодерами (cab/sevenz-rust/zip). До пяти кругов, до появления chrome.exe.
    fn peel_msi(&self, staging: &Path, log: &Log) -> Result<(), String> {
        let sz = seven_zip_exe(&self.dir);
        if sz.is_none() {
            log.warn("браузер приложения: 7z не найден (PATH, рядом с программой) — вложенные архивы вскрываю своими декодерами");
        }
        let msis = dump_msi_streams(staging, log)?;
        let mut tried: HashSet<PathBuf> = HashSet::new();
        tried.extend(msis);   // потоки этих MSI уже выгружены — вскрывать сами MSI больше не нужно
        for round in 0..5 {
            let fresh = archive_candidates(staging, &tried);
            if fresh.is_empty() { break; }
            log.info(&format!("браузер приложения: вскрываю вложенные архивы ({} шт., круг {})…",
                              fresh.len(), round + 1));
            for (i, f) in fresh.iter().enumerate() {
                tried.insert(f.clone());
                let out = staging.join(format!("x{}_{}", round, i));
                let peel = match &sz {
                    Some(z) => peel_with_7z(z, f, &out),
                    None => peel_archive(f, &out),
                };
                if let Err(e) = peel {
                    let _ = std::fs::remove_dir_all(&out);
                    log.warn(&format!("браузер приложения: {} не вскрылся ({})",
                                      f.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(), e));
                }
            }
            if find_chrome_exe(staging).is_some() { return Ok(()); }
        }
        Err(format!("свой разбор вскрыл MSI, но chrome.exe не нашёл ({})", tree_list(staging)))
    }
}

/// 7z рядом с программой, в папке данных или в PATH — как sevenZipExe() в
/// helper.js; FS_SEVENZ задаёт путь явно (проверки, разбор сбоев).
fn seven_zip_exe(data_dir: &Path) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("FS_SEVENZ") {
        let p = PathBuf::from(p);
        if p.is_file() { return Some(p); }
    }
    let name = if cfg!(target_os = "windows") { "7z.exe" } else { "7z" };
    if let Some(p) = which(name) { return Some(p); }
    if cfg!(not(target_os = "windows")) {
        if let Some(p) = which("7zz") { return Some(p); }
    }
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() { dirs.push(d.to_path_buf()); }
    }
    dirs.push(data_dir.to_path_buf());
    for d in dirs {
        let p = d.join(name);
        if p.is_file() { return Some(p); }
    }
    None
}

/// Вскрыть кандидат 7z в короткую папку (7z умеет и PE с вложенными
/// архивами, и MSI-контейнер — то, что не даёт ни msiexec /a, ни сырой
/// поиск сигнатур). Таймаут — как в helper.js, до десяти минут.
fn peel_with_7z(z: &Path, file: &Path, out: &Path) -> Result<(), String> {
    std::fs::create_dir_all(out).map_err(|e| e.to_string())?;
    let mut child = std::process::Command::new(z)
        .args(["x", "-y", &format!("-o{}", out.display())])
        .arg(file)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("7z не запустился: {}", e))?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err(format!("7z закончил с кодом {}", status.code().unwrap_or(-1)));
                }
                return Ok(());
            }
            Ok(None) => {
                if started.elapsed() > Duration::from_secs(EXTRACT_SECS) {
                    let _ = child.kill();
                    return Err("7z не ответил за 10 минут".into());
                }
                std::thread::sleep(Duration::from_millis(500));
            }
            Err(e) => return Err(e.to_string()),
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
fn download(url: &str, to: &Path, progress: &Mutex<Progress>, _log: &Log) -> Result<u64, String> {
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

// ---- вскрытие MSI обычного Chrome без внешних программ ---------------------------
// MSI — это Compound File Binary: потоки выгружаем сами (cfb), вложенные
// архивы (cab/7z/zip, крупные файлы без расширения и SFX-EXE) — своими
// декодерами (cab / sevenz-rust / zip). Настоящие файлы Chrome не трогаем

/// Все .msi в распаковке: крупные потоки выгружаются рядом (staging).
/// Возвращает пути разобранных MSI — их самих второй раз не вскрываем.
fn dump_msi_streams(staging: &Path, log: &Log) -> Result<Vec<PathBuf>, String> {
    let mut msis = Vec::new();
    walk(staging, 0, &mut |p| {
        if p.extension().map(|e| e.eq_ignore_ascii_case("msi")).unwrap_or(false) {
            msis.push(p.to_path_buf());
        }
    });
    for msi in &msis {
        log.info("браузер приложения: вскрываю MSI как контейнер (потоки Compound File Binary)…");
        dump_cfb(msi, staging)?;
    }
    Ok(msis)
}

/// Выгрузить крупные потоки Compound File Binary (MSI) как файлы: без
/// расширения (m0.bin, m1.bin…) или .cab, если имя потока на это указывает.
fn dump_cfb(file: &Path, out_dir: &Path) -> Result<(), String> {
    let mut comp = cfb::open(file).map_err(|e| format!("cfb {}: {}", file.display(), e))?;
    // оглавление собираем целиком (walk держит заём), чтение — вторым ходом
    let mut streams: Vec<(PathBuf, String, bool)> = Vec::new();
    for (i, entry) in comp.walk().enumerate() {
        if !entry.is_stream() { continue; }
        let name = entry.name().to_string();
        let is_cab = name.to_lowercase().ends_with(".cab");
        if entry.len() < 4 * 1024 * 1024 && !is_cab { continue; }
        // без расширения — как и ждёт поиск кандидатов (крупные файлы без
        // расширения); .cab — исключение, имя сохраняется
        streams.push((entry.path().to_path_buf(),
                      format!("m{}{}", i, if is_cab { ".cab" } else { "" }), is_cab));
    }
    for (path, fname, _is_cab) in streams {
        let dst = out_dir.join(&fname);
        let mut src = match comp.open_stream(&path) {
            Ok(s) => s,
            Err(e) => {
                if std::env::var_os("FS_DEBUG_CFB").is_some() {
                    eprintln!("[cfb] open_stream({:?}) не удался: {}", path, e);
                }
                continue;
            }
        };
        let mut out = match std::fs::File::create(&dst) { Ok(f) => f, Err(_) => continue };
        let wrote = std::io::copy(&mut src, &mut out).map_err(|e| format!("поток MSI {}: {}", fname, e))?;
        if std::env::var_os("FS_DEBUG_CFB").is_some() {
            eprintln!("[cfb] {:?} → {} ({} МБ)", path, fname, wrote / 1048576);
        }
    }
    Ok(())
}

/// Кандидаты на архив: .cab/.7z/.zip/.msi, крупные файлы без расширения и
/// крупные .exe (SFX). Настоящие файлы Chrome (dll/pak и прочее) не трогаем.
fn archive_candidates(root: &Path, tried: &HashSet<PathBuf>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    walk(root, 0, &mut |p| {
        if tried.contains(p) || out.len() >= 12 { return; }
        let Ok(md) = std::fs::metadata(p) else { return };
        if !md.is_file() || md.len() <= 8 * 1048576 { return; }
        let ext = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
        let is_archive = matches!(ext.as_str(), "cab" | "7z" | "zip" | "msi");
        let no_ext = ext.is_empty();
        let big_sfx = ext == "exe" && md.len() > 100 * 1048576;
        if is_archive || no_ext || big_sfx { out.push(p.to_path_buf()); }
    });
    out
}

/// Вскрыть один архив во вложенную папку — по сигнатуре в начале файла.
fn peel_archive(file: &Path, out: &Path) -> Result<(), String> {
    std::fs::create_dir_all(out).map_err(|e| e.to_string())?;
    let mut head = [0u8; 8];
    let mut f = std::fs::File::open(file).map_err(|e| e.to_string())?;
    let n = f.read(&mut head).map_err(|e| e.to_string())?;
    let head = &head[..n];
    if head.starts_with(b"MSCF") {
        return unpack_cab(file, out);
    }
    if head.starts_with(b"PK\x03\x04") {
        return unpack_zip(file, out);
    }
    if head.starts_with(&SEVENZ_SIG[..4]) {
        return unpack_7z(file, 0, out);
    }
    if head.starts_with(&[0xD0, 0xCF, 0x11, 0xE0]) {
        return dump_cfb(file, out);
    }
    // PE (MZ): у SFX-инсталляторов архив — в «хвосте» (overlay); zip-оглавление
    // ищется от конца файла, 7z-сигнатуру ищем в первых мегабайтах и в конце
    if head.starts_with(b"MZ") {
        return peel_pe(file, out);
    }
    Err("не распознан формат архива".into())
}

/// PE с appended-архивом: сначала zip (EOCD ищется от хвоста), затем SFX-7z.
fn peel_pe(file: &Path, out: &Path) -> Result<(), String> {
    if let Ok(mut z) = zip::ZipArchive::new(std::fs::File::open(file).map_err(|e| e.to_string())?) {
        if z.extract(out).is_ok() && file_count(out) > 0 {
            return Ok(());
        }
    }
    let data_len = file.metadata().map_err(|e| e.to_string())?.len();
    let windows = [0u64, 8 * 1048576, data_len.saturating_sub(1048576)];
    let sig = find_7z_sig(file, &windows).ok_or("в PE нет 7z-сигнатуры — не SFX")?;
    unpack_7z(file, sig, out)
}

/// Смещение 7z-сигнатуры в файле: проверяем «окна» от указанных офсетов.
fn find_7z_sig(file: &Path, windows: &[u64]) -> Option<u64> {
    let mut f = std::fs::File::open(file).ok()?;
    use std::io::Seek;
    let mut found = None;
    for &start in windows {
        if f.seek(std::io::SeekFrom::Start(start)).is_err() { continue; }
        let mut buf = vec![0u8; 1024 * 1024];
        let mut base = start;
        loop {
            let n = f.read(&mut buf).unwrap_or(0);
            if n == 0 { break; }
            if let Some(pos) = buf[..n].windows(SEVENZ_SIG.len()).position(|w| w == SEVENZ_SIG) {
                found = Some(base + pos as u64);
                break;
            }
            if n < buf.len() { break; }
            // со сдвигом на длину сигнатуры, чтобы не разрезать её на границе
            base += n as u64 - SEVENZ_SIG.len() as u64;
            if f.seek(std::io::SeekFrom::Start(base)).is_err() { break; }
        }
        if found.is_some() { break; }
    }
    found
}

/// 7z (в т.ч. SFX с офсета) — sevenz-rust.
fn unpack_7z(file: &Path, offset: u64, out: &Path) -> Result<(), String> {
    let f = std::fs::File::open(file).map_err(|e| e.to_string())?;
    let archive_len = f.metadata().map_err(|e| e.to_string())?.len().saturating_sub(offset);
    let mut r = std::io::BufReader::new(f);
    use std::io::Seek;
    r.seek(std::io::SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut zr = sevenz_rust::SevenZReader::new(r, archive_len, sevenz_rust::Password::empty())
        .map_err(|e| format!("7z: {}", e))?;
    zr.for_each_entries(|entry, data| {
        let name = entry.name();
        if name.contains("..") || name.contains('\\') { return Ok(true); }
        let dst = out.join(name);
        if entry.is_directory() {
            std::fs::create_dir_all(&dst)?;
            return Ok(true);
        }
        if let Some(p) = dst.parent() { std::fs::create_dir_all(p)?; }
        let mut fo = std::fs::File::create(&dst)?;
        std::io::copy(data, &mut fo)?;
        Ok(true)
    }).map_err(|e| format!("7z: {}", e))?;
    Ok(())
}

/// CAB — cab (MSZIP и LZX на чтение): сперва имена (чтобы не держать заём),
/// затем чтение каждого файла по имени.
fn unpack_cab(file: &Path, out: &Path) -> Result<(), String> {
    let f = std::fs::File::open(file).map_err(|e| e.to_string())?;
    let mut cabinet = cab::Cabinet::new(f).map_err(|e| format!("cab: {}", e))?;
    let mut names = Vec::new();
    for folder in cabinet.folder_entries() {
        for file_entry in folder.file_entries() {
            names.push(file_entry.name().to_string());
        }
    }
    for name in names {
        let safe = name.replace('\\', "/");
        if safe.contains("..") { continue; }
        let dst = out.join(&safe);
        if let Some(p) = dst.parent() { std::fs::create_dir_all(p).map_err(|e| e.to_string())?; }
        let mut reader = cabinet.read_file(&name).map_err(|e| format!("cab {}: {}", safe, e))?;
        let mut fo = std::fs::File::create(&dst).map_err(|e| e.to_string())?;
        std::io::copy(&mut reader, &mut fo).map_err(|e| format!("cab {}: {}", safe, e))?;
    }
    Ok(())
}

/// ZIP — zip-крейт (методы 0 и deflate).
fn unpack_zip(file: &Path, out: &Path) -> Result<(), String> {
    let mut z = zip::ZipArchive::new(std::fs::File::open(file).map_err(|e| e.to_string())?)
        .map_err(|e| format!("zip: {}", e))?;
    z.extract(out).map_err(|e| format!("zip: {}", e))?;
    Ok(())
}

// ---- обход дерева и мелочи --------------------------------------------------------

fn walk(dir: &Path, depth: usize, f: &mut impl FnMut(&Path)) {
    if depth > 6 { return; }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let p = e.path();
        let Ok(md) = e.metadata() else { continue };
        if md.is_dir() { walk(&p, depth + 1, f); } else { f(&p); }
    }
}

fn file_count(dir: &Path) -> usize {
    let mut n = 0;
    walk(dir, 0, &mut |_| n += 1);
    n
}

/// chrome.exe где бы он ни лежал в распаковке; приоритет — привычный
/// Google/Chrome/Application (как findChromeExe в helper.js)
fn find_chrome_exe(root: &Path) -> Option<PathBuf> {
    let mut found: Vec<PathBuf> = Vec::new();
    walk_exe(root, 0, &mut found);
    let good = found.iter().find(|p| {
        p.to_string_lossy().to_lowercase().contains("application")
    });
    good.cloned().or_else(|| found.first().cloned())
}

fn walk_exe(dir: &Path, depth: usize, found: &mut Vec<PathBuf>) {
    if depth > 8 || found.len() > 3 { return; }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let p = e.path();
        let Ok(md) = e.metadata() else { continue };
        if md.is_dir() {
            walk_exe(&p, depth + 1, found);
        } else if p.file_name().map(|n| n.eq_ignore_ascii_case("chrome.exe")).unwrap_or(false) {
            found.push(p);
        }
    }
}

/// Выравниваем дерево под путь browser/<версия>/chrome.exe: всё, что рядом
/// с chrome.exe, — это Application (как normalizeWinTree в helper.js).
/// Возвращает путь к chrome.exe в новом дереве.
fn normalize_win_tree(root: &Path, exe: &Path) -> Option<PathBuf> {
    let rel = exe.strip_prefix(root).ok()?;
    let comps: Vec<_> = rel.components().collect();
    let mut gi = None;
    for i in 0..comps.len().saturating_sub(2) {
        let a = comps[i].as_os_str().to_string_lossy().to_lowercase();
        let b = comps[i + 1].as_os_str().to_string_lossy().to_lowercase();
        let c = comps[i + 2].as_os_str().to_string_lossy().to_lowercase();
        if a == "google" && b == "chrome" && c == "application" { gi = Some(i); break; }
    }
    match gi {
        None => {
            // плоская распаковка (Chrome-bin/<версия>/…): всё рядом с chrome.exe —
            // и есть Application
            let from = exe.parent()?;
            if from == root { return None; }
            let app = root.join("Google").join("Chrome").join("Application");
            std::fs::create_dir_all(&app).ok()?;
            move_contents(from, &app).ok()?;
        }
        Some(0) => {}
        Some(i) => {
            // хвост Google/Chrome/Application уже есть — поднимаем содержимое
            // корня-обёртки в корень распаковки
            let mut src = root.to_path_buf();
            for c in &comps[..i] { src.push(c); }
            move_contents(&src, root).ok()?;
            let _ = std::fs::remove_dir_all(&src);
        }
    }
    // короткие папки кругов (x0_0, x1_2…) больше не нужны
    if let Ok(entries) = std::fs::read_dir(root) {
        for e in entries.flatten() {
            let n = e.file_name().to_string_lossy().to_string();
            let is_round = match n.strip_prefix('x').and_then(|r| r.split_once('_')) {
                Some((a, b)) => !a.is_empty() && !b.is_empty()
                    && a.chars().all(|c| c.is_ascii_digit())
                    && b.chars().all(|c| c.is_ascii_digit()),
                None => false,
            };
            if is_round && e.path().is_dir() {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
    }
    find_chrome_exe(root)
}

/// Перенести содержимое папки в другую; rename внутри одной распаковки
/// всегда работает, копирование — запаска на всякий случай.
fn move_contents(from: &Path, to: &Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| e.to_string())?;
    let entries = std::fs::read_dir(from).map_err(|e| e.to_string())?;
    for e in entries.flatten() {
        let dst = to.join(e.file_name());
        if std::fs::rename(e.path(), &dst).is_err() {
            if e.path().is_dir() {
                copy_dir(&e.path(), &dst)?;
                let _ = std::fs::remove_dir_all(e.path());
            } else {
                std::fs::copy(e.path(), &dst).map_err(|e| e.to_string())?;
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    Ok(())
}

fn copy_dir(from: &Path, to: &Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| e.to_string())?;
    for e in std::fs::read_dir(from).map_err(|e| e.to_string())?.flatten() {
        let dst = to.join(e.file_name());
        if e.path().is_dir() {
            copy_dir(&e.path(), &dst)?;
        } else {
            std::fs::copy(e.path(), &dst).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Версия по числовым подпапкам рядом с chrome.exe (как dirVersion в
/// helper.js; chrome.exe --version на Windows молчит и открывает окно).
fn dir_version(app_dir: &Path) -> Option<String> {
    let mut vers: Vec<[u32; 4]> = Vec::new();
    for e in std::fs::read_dir(app_dir).ok()?.flatten() {
        let n = e.file_name().to_string_lossy().to_string();
        let Some(parts) = n.split('.').map(|x| x.parse::<u32>().ok()).collect::<Option<Vec<u32>>>() else { continue };
        if parts.len() == 4 {
            vers.push([parts[0], parts[1], parts[2], parts[3]]);
        }
    }
    vers.sort();
    vers.last().map(|v| v.iter().map(|x| x.to_string()).collect::<Vec<_>>().join("."))
}

/// Любая числовая папка в распаковке (Chrome-bin/<версия> до нормализации).
fn stage_version(staging: &Path) -> Option<String> {
    let mut best: Option<[u32; 4]> = None;
    walk(staging, 0, &mut |p| {
        let Some(n) = p.file_name().map(|x| x.to_string_lossy().to_string()) else { return };
        let parts: Vec<u32> = n.split('.').map(|x| x.parse::<u32>().ok()).collect::<Option<_>>().unwrap_or_default();
        if parts.len() == 4 {
            let v = [parts[0], parts[1], parts[2], parts[3]];
            if best.map(|b| v > b).unwrap_or(true) { best = Some(v); }
        }
    });
    best.map(|v| v.iter().map(|x| x.to_string()).collect::<Vec<_>>().join("."))
}

/// Короткий список дерева — в ошибку, чтобы причина была видна сразу.
fn tree_list(root: &Path) -> String {
    let mut names = Vec::new();
    walk(root, 0, &mut |p| {
        if names.len() < 14 {
            let is_dir = p.is_dir();
            names.push(format!("{}{}", p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(), if is_dir { "/" } else { "" }));
        }
    });
    if names.is_empty() { "(пусто)".into() } else { names.join(", ") }
}

/// Разбор deb: ar-контейнер → data.tar.xz (файлы) и control.tar (версия).
/// Возвращает версию из control-файла («Version: 159.0.8154.112»).
fn unpack_deb(file: &Path, to: &Path) -> Result<String, String> {
    let data = std::fs::read(file).map_err(|e| e.to_string())?;
    let mut ar = ar::Archive::new(&data[..]);
    let mut data_entry: Option<(Vec<u8>, String)> = None;    // содержимое, имя
    let mut control_entry: Option<(Vec<u8>, String)> = None;
    while let Some(entry) = ar.next_entry() {
        let e = entry.map_err(|x| x.to_string())?;
        let name = String::from_utf8_lossy(e.header().identifier()).to_string();
        let mut buf = Vec::with_capacity(e.header().size() as usize);
        ({ e }).read_to_end(&mut buf).map_err(|x| x.to_string())?;
        if name.starts_with("data.tar") {
            data_entry = Some((buf, name));
        } else if name.starts_with("control.tar") {
            control_entry = Some((buf, name));
        }
    }
    let (data_tar, data_name) = data_entry.ok_or("в deb нет data.tar — пакет повреждён")?;
    // версия — из control-файла (control.tar → ./control)
    let mut version = "unknown".to_string();
    if let Some((control_tar, cname)) = control_entry {
        if let Ok(tar_bytes) = decompress_tar_member(&control_tar, &control_tar_name(&cname, &data_name)) {
            let mut ct = tar::Archive::new(&tar_bytes[..]);
            for mut e in ct.entries().map_err(|e| e.to_string())?.flatten() {
                let name = e.path().map(|p| p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()).unwrap_or_default();
                if name == "control" {
                    let mut buf = Vec::new();
                    if e.read_to_end(&mut buf).is_ok() {
                        if let Some(v) = control_version(&buf) { version = v; }
                    }
                    break;
                }
            }
        }
    }
    let tar_data = decompress_tar_member(&data_tar, &data_name)?;
    let mut tar = tar::Archive::new(&tar_data[..]);
    tar.unpack(to).map_err(|e| e.to_string())?;
    Ok(version)
}

/// Расжать члены deb-пакета (data.tar.xz / control.tar.xz / .gz / без сжатия).
fn decompress_tar_member(raw: &[u8], name: &str) -> Result<Vec<u8>, String> {
    if raw.starts_with(&[0xfd, b'7', b'z', b'X', b'Z', 0x00]) {
        let mut d = xz2::read::XzDecoder::new(raw);
        let mut out = vec![];
        d.read_to_end(&mut out).map_err(|e| e.to_string())?;
        Ok(out)
    } else if raw.starts_with(&[0x1f, 0x8b]) {
        let mut d = flate2::read::GzDecoder::new(raw);
        let mut out = vec![];
        d.read_to_end(&mut out).map_err(|e| e.to_string())?;
        Ok(out)
    } else if name.ends_with(".tar") {
        Ok(raw.to_vec())
    } else {
        Err(format!("{}: неизвестное сжатие", name))
    }
}

/// Имя control-члена по образу data-члена (data.tar.xz → control.tar.xz).
fn control_tar_name(control_name: &str, data_name: &str) -> String {
    let suffix = data_name.strip_prefix("data.tar").unwrap_or(".xz").to_string();
    let base = control_name.split('.').next().unwrap_or("control.tar").to_string();
    format!("{}{}", base, suffix)
}

/// Version из control-файла deb («Version: 159.0.8154.112-1» — суффикс
/// ревизии Debian отбрасываем, остаётся версия Chrome).
fn control_version(control: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(control);
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("Version:") {
            let v = rest.trim().split('-').next().unwrap_or("").trim();
            if version_re().is_match(v) { return Some(v.to_string()); }
        }
    }
    None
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

    #[test]
    fn sig_scan_and_version() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Application");
        std::fs::create_dir_all(app.join("159.0.8154.113")).unwrap();
        std::fs::write(app.join("chrome.exe"), b"MZ").unwrap();
        assert_eq!(dir_version(&app).as_deref(), Some("159.0.8154.113"));
        // zip как appended-архив PE открывается с хвоста
        let mut zip_bytes: Vec<u8> = b"MZ-JUNK-HEADER-JUNK-JUNK".to_vec();
        {
            let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
            w.start_file("Google/Chrome/Application/chrome.exe", zip::write::SimpleFileOptions::default()).unwrap();
            std::io::Write::write_all(&mut w, b"MZ fake chrome").unwrap();
            let c = w.finish().unwrap().into_inner();
            zip_bytes.extend_from_slice(&c);
        }
        let exe = dir.path().join("sfx.zip.exe");
        std::fs::write(&exe, &zip_bytes).unwrap();
        let out = dir.path().join("peeled");
        peel_pe(&exe, &out).unwrap();
        assert!(find_chrome_exe(&out).is_some(), "chrome.exe найден в распаковке");
    }

    /// Настоящий MSI обычного Chrome (dl.google.com): MSI вскрывается как
    /// контейнер, крупные потоки выгружаются как кандидаты, дальше — луковица:
    /// с 7z (FS_SEVENZ) доходит до chrome.exe (Chrome-bin/<версия>), без 7z
    /// свой разбор падает честно, без паники.
    /// Запуск: FS_CHROME_MSI=/путь/chrome.msi [FS_SEVENZ=/путь/7zz] cargo test msi_real
    #[test]
    fn msi_real_container() {
        let Ok(msi) = std::env::var("FS_CHROME_MSI") else { return };
        if !Path::new(&msi).is_file() { return; }
        let dir = tempfile::tempdir().unwrap();
        let e = Env::new(dir.path());
        let staging = e.dir.join("browser").join(".staging");
        std::fs::create_dir_all(&staging).unwrap();
        let copy_to = staging.join("chrome.msi");
        std::fs::copy(&msi, &copy_to).unwrap();
        let log = Log::new(dir.path(), true);
        eprintln!("[msi_real] MSI: {} ({})", msi, file_size(&Path::new(&msi)));
        let peel = e.peel_msi(&staging, &log);
        match &peel {
            Ok(()) => {
                let exe = find_chrome_exe(&staging).expect("peel вернул Ok — chrome.exe на месте");
                let ver = dir_version(exe.parent().unwrap())
                    .or_else(|| stage_version(&staging)).unwrap_or_default();
                eprintln!("[msi_real] луковица дошла до chrome.exe, версия {}", ver);
                if std::env::var_os("FS_SEVENZ").is_some() {
                    assert!(version_re().is_match(&ver), "с 7z версия извлекается, а не {}", ver);
                }
            }
            Err(m) => {
                eprintln!("[msi_real] честная ошибка: {}", m);
                assert!(std::env::var_os("FS_SEVENZ").is_none(),
                        "с 7z луковица обязана дойти до chrome.exe, а не: {}", m);
            }
        }
    }
}

fn file_size(p: &Path) -> String {
    p.metadata().map(|m| format!("{} МБ", m.len() / 1048576)).unwrap_or_else(|_| "?".into())
}

fn file_name_str(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
}

    /// Полная установка обычного Chrome с dl.google.com: скачивание,
    /// распаковка (Linux — deb, Windows — MSI через msiexec /a), приёмочный
    /// запуск, installed.json. Релизная проверка настоящего конвейера —
    ///   FS_REAL_INSTALL=1 cargo test real_install -- --nocapture
    /// (~130 МБ и пара минут; на Windows это единственный живой тест MSI-пути).
    #[test]
    fn real_install() {
        if std::env::var_os("FS_REAL_INSTALL").is_none() { return; }
        // FS_REAL_INSTALL_KEEP=1 — папка установки сохраняется (разбор сбоев:
        // в probe-*/ лежит chrome-stderr.log последнего запуска)
        let (dir, keep) = match std::env::var_os("FS_REAL_INSTALL_KEEP") {
            Some(_) => {
                let p = std::path::PathBuf::from("/tmp/ym-real-install");
                let _ = std::fs::remove_dir_all(&p);
                std::fs::create_dir_all(&p).unwrap();
                (p, true)
            }
            None => (tempfile::tempdir().unwrap().into_path(), false),
        };
        let e = Env::new(&dir);
        let log = Log::new(&dir, false);   // не тихо: причина падения видна в --nocapture
        let t0 = std::time::Instant::now();
        let version = e.install(&log).expect("установка обычного Chrome должна пройти");
        eprintln!("[real_install] Chrome {} стоит в папке помощника (за {} с)",
                  version, t0.elapsed().as_secs());
        let info = e.installed().expect("installed.json и браузер на месте");
        assert!(info.path.is_file(), "chrome(.exe) существует: {}", info.path.display());
        assert_eq!(info.version.as_deref(), Some(version.as_str()));
        if !keep { e.remove().unwrap(); }
        assert!(keep || !e.dir.join("browser").exists(), "после удаления папки нет");
    }
