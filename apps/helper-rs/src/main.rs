//! Точка входа: ключи → помощник → HTTP-сервер → окно (feature "window").
//! Окно приложения — своё (tao+wry); обход невидим; всё внутри окна.

#[cfg(feature = "window")]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let opts = match you_market_helper::Opts::parse(args) {
        Ok(o) => o,
        Err(e) => { eprintln!("✗ {}", e); std::process::exit(2); }
    };
    let h = match you_market_helper::Helper::new(opts.clone()) {
        Ok(h) => h,
        Err(e) => { eprintln!("✗ {}", e); std::process::exit(1); }
    };
    // HTTP-сервер петли
    let port = match you_market_helper::http_api::serve(&h) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("✗ {}", e);
            gui_alert(&format!("Помощник you.market не запустился: {}", e));
            std::process::exit(1);
        }
    };
    h.log.info(&format!("помощник you.market {} слушает http://127.0.0.1:{} — окно приложения открывается", you_market_helper::VERSION, port));
    // браузер обхода: свой Chrome или системный (фолбэк до установки)
    {
        let mut b = h.browser.lock().unwrap();
        *b = h.chrome.installed().or_else(|| {
            you_market_helper::chrome_env::find_system().into_iter().next()
        });
        if let Some(b) = &*b {
            h.log.info(&format!("браузер: {}{} · обход невидимый", b.name,
                b.version.as_deref().map(|v| format!(" {}", v)).unwrap_or_default()));
        } else if !h.opts.no_browser && !h.opts.no_update {
            // первый запуск без Chrome: ставим в фоне (страница-установщик)
            h.log.info("первый запуск: ставлю свой Chrome для обхода (невидимого) — прогресс на странице");
            let hh = h.clone();
            std::thread::spawn(move || { let _ = hh.chrome.install(&hh.log); });
        }
    }
    // реестр магазинов: обновление при запуске (в фоне)
    if !h.opts.no_registry {
        let hh = h.clone();
        std::thread::spawn(move || you_market_helper::http_api::refresh_registry(&hh));
    }
    // окно приложения: блокирует главный поток до закрытия.
    // --no-window / headless (нет DISPLAY и WAYLAND_DISPLAY) — сервер без окна
    // (CI, smoke-проверки, Linux-серверы): то же поведение, что и сборка
    // без фичи window
    if opts.no_window || (cfg!(target_os = "linux")
        && std::env::var("DISPLAY").is_err()
        && std::env::var("WAYLAND_DISPLAY").is_err())
    {
        h.log.info("окно не открывается (нет экрана или --no-window) — работаю как сервер");
        loop {
            std::thread::sleep(std::time::Duration::from_secs(3600));
        }
    }
    you_market_helper::window::run_window(h, port);
    std::process::exit(0);
}

/// Ошибка запуска — окно сообщения (Windows: без консоли).
#[cfg(feature = "window")]
fn gui_alert(msg: &str) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("msg")
            .args(["*", msg])
            .creation_flags(0x08000000)
            .status();
    }
    #[cfg(not(target_os = "windows"))]
    let _ = msg;
}

/// Без окна (feature "window" выключена): головной сервер — CI, тесты,
/// Linux-серверы. Останавливается по /shutdown или SIGTERM.
#[cfg(not(feature = "window"))]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let opts = match you_market_helper::Opts::parse(args) {
        Ok(o) => o,
        Err(e) => { eprintln!("✗ {}", e); std::process::exit(2); }
    };
    let h = match you_market_helper::Helper::new(opts.clone()) {
        Ok(h) => h,
        Err(e) => { eprintln!("✗ {}", e); std::process::exit(1); }
    };
    let port = match you_market_helper::http_api::serve(&h) {
        Ok(p) => p,
        Err(e) => { eprintln!("✗ {}", e); std::process::exit(1); }
    };
    h.log.info(&format!("помощник you.market {} (без окна) слушает http://127.0.0.1:{}", you_market_helper::VERSION, port));
    {
        let mut b = h.browser.lock().unwrap();
        *b = h.chrome.installed().or_else(|| you_market_helper::chrome_env::find_system().into_iter().next());
    }
    if !h.opts.no_registry {
        let hh = h.clone();
        std::thread::spawn(move || you_market_helper::http_api::refresh_registry(&hh));
    }
    // держим процесс живым до SIGTERM/убийства (HTTP-поток не держит main)
    loop {
        std::thread::sleep(std::time::Duration::from_secs(3600));
    }
}
