//! you.market helper — локальный помощник (Rust-порт apps/helper/helper.js).
//!
//! Архитектура 4.0: браузер — внутренний механизм, пользователю не показывается.
//! Страница приложения живёт в СОБСТВЕННОМ окне программы (tao+wry, движок
//! WebView системы); поиск, открытие и закрытие страниц источников идут
//! невидимо в безголовом Chrome помощника. Пользователь видит только строку
//! поиска и карточки; карточки открываются во встроенном просмотрщике.
//!
//! Модули (порты соответствующих частей helper.js):
//! * [`js`]      — quickjs: библиотеки моста (core/bridge/registry/planner),
//!                 detectBlock/pickProductTargets/buildPlan — те же файлы,
//!                 что подключает страница;
//! * [`http_api`]— HTTP-сервер петли: маршруты, Host/CORS, лимиты, статика UI;
//! * [`cdp`]     — свой Chrome: запуск, DevTools-протокол, вкладки без окна;
//! * [`crawl`]   — обход источников, проверка цен, антибот, кэш конвейера;
//! * [`registry`], [`history`], [`prices`] — реестр магазинов, история
//!                 запросов и статистика источников, история цен и архив;
//! * [`chrome_env`] — установка/обновление/удаление собственного Chrome;
//! * [`window`]  — окно приложения (feature "window").

pub mod js;
pub mod http_api;
pub mod cdp;
pub mod crawl;
pub mod registry;
pub mod history;
pub mod prices;
pub mod chrome_env;
/// Окно приложения: с feature "window" — настоящее (tao+wry, файл window.rs),
/// без — заглушки (CI: окно не нужно, обход невидим, HTTP-сервер работает).
#[cfg(not(feature = "window"))]
pub mod window {
    use std::sync::Arc;
    use crate::Helper;
    /// Попросить выход (POST /shutdown). Без окна — завершить процесс.
    pub fn request_exit() {
        std::process::exit(0);
    }
    /// Окно проверок (антибот): без feature "window" экрана нет — None,
    /// проверку ждёт вкладка сессии (crawl::unblock).
    pub fn open_verify_window(_h: &Arc<Helper>, _job: &crate::crawl::Job)
        -> Option<(Arc<crate::cdp::Browser>, crate::cdp::Tab)> {
        None
    }
    pub fn close_verify_window(_h: &Arc<Helper>, _v: &Option<(Arc<crate::cdp::Browser>, crate::cdp::Tab)>) {}
}

#[cfg(feature = "window")]
pub mod window;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// Версия помощника — единственный источник: ../../version.json (в сборку вшит).
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Источник страницы приложения (сайт you.market): CORS и заголовок Origin
pub const SITE_ORIGIN: &str = "https://judgedikirsanov-dotcom.github.io";

/// Файлы страницы приложения, которые раздаёт сервер помощника.
/// Те же имена, что в apps/web и в старом helper.js (UI_FILES).
pub const UI_FILES: [&str; 11] = [
    "index.html", "install.html", "app.js", "bridge-lib.js", "filter-core.js",
    "core.js", "planner.js", "registry.js", "shuttle.js", "channels.js",
    "version.json",
];

/// Настройки помощника (ключи командной строки; см. parse_args).
#[derive(Clone, Debug)]
pub struct Opts {
    pub port: u16,
    pub origin: Vec<String>,
    pub data_dir: Option<PathBuf>,
    pub pause_ms: u64,
    pub headless: bool,
    pub no_window: bool,
    pub no_browser: bool,
    pub no_update: bool,
    pub no_registry: bool,
    pub quiet: bool,
    pub browser: Option<String>,
    pub browser_args: Vec<String>,
}

impl Default for Opts {
    fn default() -> Self {
        Opts {
            port: 8765,
            origin: vec![],
            data_dir: None,
            pause_ms: 1500,
            headless: true,      // обход всегда невидим; ключ --headed — отладка
            no_window: false,
            no_browser: false,
            no_update: false,
            no_registry: false,
            quiet: false,
            browser: None,
            browser_args: vec![],
        }
    }
}

impl Opts {
    /// Разбор аргументов командной строки — те же ключи, что у helper.js.
    pub fn parse<I: IntoIterator<Item = String>>(args: I) -> Result<Opts, String> {
        let mut o = Opts::default();
        let mut it = args.into_iter().peekable();
        while let Some(a) = it.next() {
            match a.as_str() {
                "--version" => {
                    println!("{}", VERSION);
                    std::process::exit(0);
                }
                "--help" | "-h" => {
                    print!("{}", Opts::help());
                    std::process::exit(0);
                }
                "--port" => o.port = next_val(&mut it, "--port")?.parse().map_err(|_| "--port: нужно число".to_string())?,
                "--origin" => o.origin.push(next_val(&mut it, "--origin")?),
                "--data-dir" => o.data_dir = Some(PathBuf::from(next_val(&mut it, "--data-dir")?)),
                "--pause" => o.pause_ms = next_val(&mut it, "--pause")?.parse().map_err(|_| "--pause: нужно число миллисекунд".to_string())?,
                "--browser" => o.browser = Some(next_val(&mut it, "--browser")?),
                "--browser-arg" => o.browser_args.push(next_val(&mut it, "--browser-arg")?),
                "--headless" => o.headless = true,
                "--headed" => o.headless = false,
                "--no-window" => o.no_window = true,
                "--no-browser" => o.no_browser = true,
                "--no-update" => o.no_update = true,
                "--no-registry" => o.no_registry = true,
                "--quiet" => o.quiet = true,
                other => return Err(format!("неизвестный ключ: {} (см. --help)", other)),
            }
        }
        Ok(o)
    }

    fn help() -> String {
        format!(
            "локальный помощник you.market v{} — приложение: страница поиска работает от него (окно программы), обход источников — невидимый, только в собственном Chrome помощника\n\
             \n\
             Использование: you-market-helper [ключи]\n\
             \n\
             Ключи:\n\
               --port N              порт HTTP-сервера (по умолчанию 8765)\n\
               --origin АДРЕС        дополнительный origin страницы, которому разрешён доступ\n\
               --data-dir ПАПКА      папка данных (свой Chrome — ПАПКА/browser, профили — ПАПКА/browser-profile и ПАПКА/verify-profile)\n\
               --pause МС            пауза между источниками (по умолчанию 1500)\n\
               --browser ПУТЬ        свой Chromium для обхода вместо собственного Chrome (отладка и тесты)\n\
               --browser-arg ФЛАГ    дополнительный флаг запуска браузера\n\
               --headless | --headed обхода это не меняет: обход всегда без окна (ключи — отладка)\n\
               --no-window           не открывать окно программы (только сервер)\n\
               --no-browser          только HTTP, браузер не запускать (тесты)\n\
               --no-update           не проверять обновление при старте\n\
               --no-registry         не обновлять реестр магазинов при запуске\n\
               --quiet               не писать журнал в консоль\n\
               --version | --help\n",
            VERSION
        )
    }
}

fn next_val<I: Iterator<Item = String>>(it: &mut I, key: &str) -> Result<String, String> {
    it.next().ok_or_else(|| format!("{}: нужно значение", key))
}

/// Папка данных помощника: переносная (рядом с исполняемым файлом) или
/// профиль пользователя — как в helper.js (dataDir()).
pub fn data_dir(opts: &Opts) -> PathBuf {
    if let Some(d) = &opts.data_dir {
        return d.clone();
    }
    // переносный режим: you-market-helper-data рядом с бинарником
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let writable = std::fs::create_dir_all(dir).is_ok();
            if writable {
                return dir.join("you-market-helper-data");
            }
        }
    }
    // профиль пользователя
    dirs::data_dir()
        .map(|d| d.join("you-market-helper"))
        .unwrap_or_else(|| PathBuf::from(".you-market-helper"))
}

/// Уровень журнала.
#[derive(Clone, Copy, PartialEq)]
pub enum LogLevel {
    Info,
    Warn,
}

/// Журнал помощника: кольцо строк в памяти + файл helper.log между запусками
/// (обрезка 256→96 КБ — как в helper.js). Клонируется в задачи обхода.
pub struct Log {
    file: Mutex<Option<std::fs::File>>,
    ring: Mutex<Vec<String>>,
    quiet: bool,
}

impl Log {
    pub fn new(dir: &Path, quiet: bool) -> Log {
        let file = std::fs::OpenOptions::new()
            .create(true).append(true)
            .open(dir.join("helper.log"))
            .ok();
        // обрезка: файл больше 256 КБ — остаётся хвост 96 КБ
        if let Ok(md) = std::fs::metadata(dir.join("helper.log")) {
            if md.len() > 256 * 1024 {
                if let Ok(text) = std::fs::read_to_string(dir.join("helper.log")) {
                    let tail: String = text.chars().skip(text.len().saturating_sub(96 * 1024)).collect();
                    let _ = std::fs::write(dir.join("helper.log"), tail);
                }
            }
        }
        Log { file: Mutex::new(file), ring: Mutex::new(Vec::new()), quiet }
    }

    /// Строка журнала: [время] сообщение; warn — с пометкой.
    pub fn log(&self, msg: &str, warn: bool) {
        let now = chrono::Local::now().format("%H:%M:%S").to_string();
        let line = format!("[{}] {}{}", now, if warn { "⚠ " } else { "" }, msg);
        if !self.quiet {
            eprintln!("{}", line);
        }
        if let Ok(mut f) = self.file.lock() {
            use std::io::Write;
            let _ = writeln!(f.as_mut().map(|f| f as &mut dyn Write).unwrap_or(&mut &mut std::io::empty() as &mut dyn Write), "{}", line);
        }
        if let Ok(mut r) = self.ring.lock() {
            r.push(line.clone());
            let len = r.len();
            if len > 200 {
                r.drain(0..len - 200);
            }
        }
    }

    pub fn info(&self, msg: &str) { self.log(msg, false); }
    pub fn warn(&self, msg: &str) { self.log(msg, true); }

    /// Последние строки (для GET /log).
    pub fn tail(&self, lines: usize) -> Vec<String> {
        let r = self.ring.lock().unwrap();
        if r.len() <= lines { r.clone() } else { r[r.len() - lines..].to_vec() }
    }
}

/// Глобальное состояние помощника: делится между HTTP-сервером и обходом.
pub struct Helper {
    pub opts: Opts,
    pub log: Arc<Log>,
    pub dir: PathBuf,
    pub port: Mutex<u16>,
    /// браузер обхода: найденный системный Chromium или собственный Chrome
    pub browser: Mutex<Option<BrowserInfo>>,
    /// установка собственного Chrome (прогресс в /ping)
    pub chrome: chrome_env::Env,
    /// очередь поисков и их состояние
    pub jobs: crawl::Jobs,
    /// реестр магазинов
    pub registry: Mutex<registry::Registry>,
    /// история запросов и статистика источников
    pub history: Mutex<history::History>,
    /// история цен и Internet Archive
    pub prices: Mutex<prices::PriceHistory>,
}

/// Найденный браузер для обхода.
#[derive(Clone, Debug)]
pub struct BrowserInfo {
    pub name: String,
    pub path: PathBuf,
    pub version: Option<String>,
    /// собственный Chrome помощника (в папке данных)
    pub embedded: bool,
}

impl Helper {
    /// Создать помощника: папка данных, журнал, реестр, история, цены.
    pub fn new(opts: Opts) -> Result<Arc<Helper>, String> {
        let dir = data_dir(&opts);
        std::fs::create_dir_all(&dir).map_err(|e| format!("папка данных {}: {}", dir.display(), e))?;
        let log = Arc::new(Log::new(&dir, opts.quiet));
        let jobs = crawl::Jobs::new();
        let registry = registry::Registry::load(&dir).map_err(|e| format!("реестр: {}", e))?;
        let history = history::History::load(&dir).map_err(|e| format!("история: {}", e))?;
        let prices = prices::PriceHistory::load(&dir).map_err(|e| format!("цены: {}", e))?;
        let chrome = chrome_env::Env::new(&dir);
        Ok(Arc::new(Helper {
            chrome,
            log,
            dir,
            port: Mutex::new(opts.port),
            browser: Mutex::new(None),
            jobs,
            registry: Mutex::new(registry),
            history: Mutex::new(history),
            prices: Mutex::new(prices),
            opts,
        }))
    }

    /// Версия страницы, которую раздаём (version.json из web-каталога).
    pub fn page_version() -> String { VERSION.to_string() }
}
