//! Окно приложения (feature "window"): СОБСТВЕННОЕ окно программы — tao
//! (нативное окно) + wry (WebView — системный движок отрисовки, НЕ браузер
//! пользователя и НЕ наш Chrome). Страница приложения, установка Chrome,
//! карточки товаров — всё внутри окна; наружу не выходит ничего.
//!
//! Карточки: клик по ссылке магазина открывается В ОКНЕ (встроенный
//! просмотрщик) с плашкой «← назад к поиску» — браузер пользователя не
//! открывается. Антибот: окно проверок — единственный видимый момент
//! обхода (временное окно видимого Chrome на профиле verify-profile).

#![cfg(feature = "window")]

use crate::{cdp, Helper};
use once_cell::sync::Lazy;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::WindowBuilder;
use wry::{WebView, WebViewBuilder};

/// События главного потока окна (tao требует действия на главном потоке).
pub enum WinEvent {
    /// пользователь попросил выйти (POST /shutdown)
    Exit,
    /// поднять окно проверок (антибот) — управление в crawl::unblock
    VerifyOpen,
    /// закрыть окно проверок
    VerifyClose,
}

static PROXY: OnceLock<EventLoopProxy<WinEvent>> = OnceLock::new();
static EXITING: AtomicBool = AtomicBool::new(false);
/// живое окно проверок (браузер+вкладка) — держится, пока проверку проходят
static VERIFY: Lazy<Mutex<Option<(Arc<cdp::Browser>, cdp::Tab)>>> =
    Lazy::new(|| Mutex::new(None));

/// Попросить выход (из HTTP-потока /shutdown).
pub fn request_exit() {
    if let Some(p) = PROXY.get() {
        let _ = p.send_event(WinEvent::Exit);
    } else {
        std::process::exit(0);
    }
}

/// Поднять окно проверок: запускает видимый Chrome на профиле verify-profile
/// и открывает адрес источника (crawl::unblock ждёт выдачу там же).
/// None — экрана нет (CI) или не вышло: проверку ждёт вкладка сессии.
pub fn open_verify_window(h: &Arc<Helper>, job: &crate::crawl::Job) -> Option<(Arc<cdp::Browser>, cdp::Tab)> {
    let _ = job;
    if h.opts.no_window {
        return None;
    }
    if cfg!(target_os = "linux") && std::env::var("DISPLAY").is_err() && std::env::var("WAYLAND_DISPLAY").is_err() {
        return None;   // безголовая система — проверку ждёт вкладка сессии
    }
    let browser_info = h.browser.lock().unwrap().clone()?;
    let profile = h.dir.join("verify-profile");
    let log = h.log.clone();
    // окно проверок — видимый Chrome на отдельном профиле; сессия обхода
    // остаётся безголовой и невидимой
    let b = cdp::launch_browser_sync(&browser_info, &profile, false, &h.opts.browser_args, &log).ok()?;
    let tab = cdp::open_tab_sync(&b, &inject_libs()).ok()?;
    let ab = Arc::new(b);
    VERIFY.lock().unwrap().replace((ab.clone(), tab.clone()));
    Some((ab, tab))
}

/// Закрыть окно проверок (браузер убивается вместе с окном).
pub fn close_verify_window(h: &Arc<Helper>, verify: &Option<(Arc<cdp::Browser>, cdp::Tab)>) {
    let _ = h;
    let live = VERIFY.lock().unwrap().take();
    let target = live.or_else(|| verify.clone());
    if let Some((b, _tab)) = target {
        // пометить мёртвым: потоки обхода перестанут ждать вкладку;
        // сам процесс завершит run-loop вместе с окном
        b.mark_dead();
    }
}

/// Внедрение библиотек моста в страницу (inject в helper.js).
fn inject_libs() -> String {
    let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web");
    let mut out = String::from("(function(){");
    for name in ["bridge-lib.js", "core.js", "filter-core.js"] {
        if let Ok(src) = std::fs::read_to_string(dir.join(name)) {
            out.push_str(&src);
            out.push_str("\n;\n");
        }
    }
    out.push_str("})();");
    out
}

/// Главное окно приложения: страница помощника + встроенный просмотрщик
/// карточек. Блокирует поток до закрытия окна (главный поток tao).
pub fn run_window(h: Arc<Helper>, port: u16) {
    let event_loop = EventLoopBuilder::<WinEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let _ = PROXY.set(proxy);
    let window = WindowBuilder::new()
        .with_title("you.market")
        .with_inner_size(tao::dpi::LogicalSize::new(1280.0, 860.0))
        .with_min_inner_size(tao::dpi::LogicalSize::new(480.0, 400.0))
        .build(&event_loop)
        .expect("окно приложения не создалось");

    // страница приложения — с сервера помощника; ссылки магазинов открываются
    // здесь же (встроенный просмотрщик), наружу ничего не уходит
    let app_url = format!("http://127.0.0.1:{}/", port);
    let _webview: WebView = WebViewBuilder::new()
        .with_url(&app_url)
        .with_initialization_script(VIEWER_JS)
        .with_ipc_handler(|_msg: wry::http::Request<String>| {
            // карточки открываются самим VIEWER_JS (переход в этом же WebView);
            // IPC резерв на будущее (например, «открыть в окне проверок»)
        })
        .build(&window)
        .expect("WebView приложения не создался");

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {}
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(WinEvent::Exit) => {
                EXITING.store(true, Ordering::SeqCst);
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(WinEvent::VerifyOpen) | Event::UserEvent(WinEvent::VerifyClose) => {
                // окно проверок рисует сам Chrome (launch_browser_sync headless=false)
            }
            _ => {}
        }
    });
}

/// Скрипт просмотра карточек: перехват кликов по внешним ссылкам → переход
/// В ОКНЕ с плашкой «назад к поиску» (браузер системы не открывается).
/// Инжектится на каждую страницу (wry: initialization_script) — действует
/// и на страницах магазинов, и на странице приложения.
const VIEWER_JS: &str = r#"
(function(){
    if (window.__ymShell) return; window.__ymShell = 1;

    // перехват кликов по внешним ссылкам (карточки, магазины): открыть В ОКНЕ
    document.addEventListener('click', function(e){
        var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a) return;
        var href = a.href || '';
        if (/^https?:\/\//.test(href) && href.indexOf('http://127.0.0.1:') !== 0) {
            e.preventDefault(); e.stopPropagation();
            try { sessionStorage.setItem('__ymBack', location.href); } catch (err) {}
            location.href = href;
            return false;
        }
    }, true);

    // на странице магазина — плашка «назад к поиску» (и адрес — честно виден)
    function drawBar(){
        if (window.__ymBar || document.getElementById('__ymBar')) return;
        if (!document.body) return;
        // плашка только на внешних страницах (не на странице приложения)
        if (location.href.indexOf('http://127.0.0.1:') === 0) return;
        var bar = document.createElement('div');
        bar.id = '__ymBar';
        bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#1a1a2e;color:#fff;font:14px system-ui,sans-serif;padding:8px 12px;display:flex;gap:12px;align-items:center;box-shadow:0 2px 10px rgba(0,0,0,.4)';
        bar.innerHTML = '<button id="__ymBackBtn" style="background:#4a6cf7;color:#fff;border:0;border-radius:8px;padding:6px 12px;cursor:pointer;font:inherit">← назад к поиску</button>' +
                        '<span id="__ymUrl" style="opacity:.85;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1"></span>';
        document.body.style.paddingTop = '44px';
        document.body.appendChild(bar);
        document.getElementById('__ymUrl').textContent = location.href;
        document.getElementById('__ymBackBtn').onclick = function(){
            var back = null;
            try { back = sessionStorage.getItem('__ymBack'); } catch (err) {}
            location.href = back || 'http://127.0.0.1:8765/';
        };
        window.__ymBar = 1;
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', drawBar); else drawBar();
    // SPA-страницы магазинов перерисовывают body — плашку возвращаем
    setInterval(drawBar, 1200);
})();
"#;
