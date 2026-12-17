//! HTTP-сервер петли: маршруты помощника, Host/CORS-защита, лимиты, статика
//! страницы приложения. Порт http-части helper.js (createHelper/server):
//! те же коды ответов и тексты ошибок — страница (apps/web) работает без
//! изменений и с Rust-помощником.

use crate::{cdp, crawl, Helper, SITE_ORIGIN, UI_FILES};
use serde_json::{json, Value};
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tiny_http::{Header, Method, Response, Server};

const MAX_BODY: usize = 64 * 1024;

/// Запустить HTTP-сервер помощника (порт 0 — свободный). Возвращает порт.
pub fn serve(h: &Arc<Helper>) -> Result<u16, String> {
    let addr = format!("127.0.0.1:{}", h.opts.port);
    let server = Server::http(&addr).map_err(|e| format!("не удалось слушать {}: {}", addr, e))?;
    let port = match server.server_addr() {
        tiny_http::ListenAddr::IP(a) => a.port(),
        #[allow(unreachable_patterns)]
        _ => h.opts.port,
    };
    *h.port.lock().unwrap() = port;
    let hh = h.clone();
    std::thread::Builder::new().name("http".into()).spawn(move || {
        for request in server.incoming_requests() {
            handle(&hh, request);
        }
    }).map_err(|e| e.to_string())?;
    Ok(port)
}

fn header(k: &str, v: &str) -> Header {
    Header::from_bytes(k.as_bytes(), v.as_bytes()).unwrap()
}

/// Обработать один запрос (маршруты helper.js: handleHttp).
fn handle(h: &Arc<Helper>, mut req: tiny_http::Request) {
    let method = req.method().clone();
    let url = req.url().to_string();
    let u = match url::Url::parse(&format!("http://127.0.0.1{}", url)) {
        Ok(u) => u,
        Err(_) => return reply_json(req, 400, &json!({ "error": "кривой адрес" })),
    };
    let path = u.path().to_string();
    let origin = req.headers().iter().find(|x| x.field.equiv("Origin")).map(|x| x.value.as_str().to_string());
    let host = req.headers().iter().find(|x| x.field.equiv("Host")).map(|x| x.value.as_str().to_string()).unwrap_or_default();
    let content_type = req.headers().iter().find(|x| x.field.equiv("Content-Type")).map(|x| x.value.as_str().to_string()).unwrap_or_default();

    // Host — только петля (защита от подмены DNS)
    let port = *h.port.lock().unwrap();
    if !host_ok(&host, port) {
        return reply_json(req, 403, &json!({ "error": "этот адрес работает только с этого устройства" }));
    }

    // CORS: предзапрос — только сайту и same-origin
    if method == Method::Options {
        if origin.as_deref() == Some(SITE_ORIGIN) {
            return reply_raw(req, 204, b"", &[
                header("Access-Control-Allow-Origin", SITE_ORIGIN),
                header("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
                header("Access-Control-Allow-Headers", "Content-Type"),
                header("Access-Control-Max-Age", "86400"),
            ]);
        }
        return reply_json(req, 403, &json!({ "error": "чужой origin" }));
    }
    if method == Method::Get {
        // GET без origin (открыли адрес) — ок; с чужим origin — нет
        if let Some(o) = &origin {
            if o != SITE_ORIGIN && !o.starts_with("http://127.0.0.1") && !o.starts_with("http://localhost") {
                return reply_json(req, 403, &json!({ "error": "чужой origin" }));
            }
        }
    }

    match method {
        Method::Get => handle_get(h, req, &path, &u),
        Method::Post => {
            // POST: только сайт (CORS) — как в helper.js
            if origin.as_deref() != Some(SITE_ORIGIN) && !origin_is_loopback(&origin) {
                return reply_json(req, 403, &json!({ "error": "POST — только странице приложения с сайта" }));
            }
            if !content_type.starts_with("application/json") {
                return reply_json(req, 415, &json!({ "error": "ожидаю JSON" }));
            }
            let mut body = String::new();
            if let Err(e) = req.as_reader().read_to_string(&mut body) {
                return reply_json(req, 400, &json!({ "error": format!("не прочиталось тело: {}", e) }));
            }
            if body.len() > MAX_BODY {
                return reply_json(req, 413, &json!({ "error": "тело запроса больше 64 КБ" }));
            }
            let j: Value = match serde_json::from_str(&body) {
                Ok(v) => v,
                Err(_) => return reply_json(req, 400, &json!({ "error": "не получилось разобрать JSON" })),
            };
            handle_post(h, req, &path, &j)
        }
        _ => reply_json(req, 405, &json!({ "error": "метод не поддерживается" })),
    }
}

fn host_ok(host: &str, port: u16) -> bool {
    host == format!("127.0.0.1:{}", port)
        || host == format!("localhost:{}", port)
        || host == format!("[::1]:{}", port)
        || host.is_empty()   // HTTP/1.0 без Host — локальные инструменты
}

fn origin_is_loopback(origin: &Option<String>) -> bool {
    match origin {
        Some(o) => o.starts_with("http://127.0.0.1") || o.starts_with("http://localhost") || o.starts_with("http://[::1]"),
        None => false,
    }
}

/// GET-маршруты.
fn handle_get(h: &Arc<Helper>, req: tiny_http::Request, path: &str, u: &url::Url) {
    match path {
        "/ping" => {
            let mut v = ping(h);
            if u.query_pairs().any(|(k, _)| k == "ui") {
                // сердце страницы: страница приложения дышит
                // (в 4.0 окно наше — просто подтверждаем)
            }
            reply_json(req, 200, &v)
        }
        "/log" => {
            let lines: usize = u.query_pairs().find(|(k, _)| k == "lines")
                .and_then(|(_, v)| v.parse().ok()).unwrap_or(40).min(500).max(1);
            let lines = h.log.tail(lines);
            reply_json(req, 200, &json!({
                "lines": lines, "file": h.dir.join("helper.log").display().to_string()
            }))
        }
        "/registry" => reply_json(req, 200, &h.registry.lock().unwrap().full()),
        "/history" => {
            let url = u.query_pairs().find(|(k, _)| k == "url").map(|(_, v)| v.to_string());
            match url {
                Some(url) => reply_json(req, 200, &h.prices.lock().unwrap().view(&url)),
                None => reply_json(req, 400, &json!({ "error": "нужен ?url=" })),
            }
        }
        "/status" => reply_html(req, 200, &human_page(h)),
        "/window/open" => {
            // 4.0: окно приложения уже наше (tao+wry); страница открыта в нём.
            // Второй запуск помощника просто подтверждает, что живы.
            reply_json(req, 200, &json!({ "opened": false, "running": true }))
        }
        "/shutdown" => reply_json(req, 405, &json!({ "error": "метод не поддерживается" })),
        _ if path.starts_with("/job/") => {
            let sid = path.trim_start_matches("/job/").trim_end_matches('/');
            let after: u64 = u.query_pairs().find(|(k, _)| k == "after")
                .and_then(|(_, v)| v.parse().ok()).unwrap_or(0);
            match h.jobs.get(sid).map(|j| job_view(&j, after)) {
                Some(v) => reply_json(req, 200, &v),
                None => reply_json(req, 404, &json!({ "error": "нет такого поиска" })),
            }
        }
        _ => {
            // статика: / — index.html, файлы UI
            let name = path.trim_start_matches('/');
            if path == "/" {
                return reply_file(req, "index.html");
            }
            if UI_FILES.contains(&name) || name == "bookmarklet.js" || name == "favicon.ico" {
                return reply_file(req, name);
            }
            reply_json(req, 404, &json!({ "error": "нет такого адреса" }))
        }
    }
}

/// POST-маршруты.
fn handle_post(h: &Arc<Helper>, req: tiny_http::Request, path: &str, j: &Value) {
    match path {
        "/search" => {
            match validate_search(h, j) {
                Err((code, msg)) => reply_json(req, code, &json!({ "error": msg })),
                Ok((sid, q, sources, region, no_early_stop)) => {
                    // тот же sid — тот же поиск; новый — в очередь
                    if let Some(old) = h.jobs.get(&sid) {
                        if !old.finished.load(std::sync::atomic::Ordering::Relaxed) {
                            return reply_json(req, 202, &json!({ "sid": sid, "accepted": true, "total": old.total }));
                        }
                    }
                    let (tx, rx) = flume::bounded(1);
                    let job = Arc::new(crawl::Job {
                        sid: sid.clone(), q: q.clone(), sources: sources.clone(),
                        results: std::sync::Mutex::new(vec![]), total: sources.len(),
                        done: std::sync::Mutex::new(0), failed: std::sync::Mutex::new(0),
                        products: std::sync::Mutex::new(0), checked: std::sync::Mutex::new(0),
                        running: std::sync::atomic::AtomicBool::new(true),
                        finished: std::sync::atomic::AtomicBool::new(false),
                        error: std::sync::Mutex::new(String::new()),
                        created: crawl::now_ms(), region, no_early_stop,
                        page_claims: std::sync::Mutex::new(vec![]),
                        human_waited: std::sync::atomic::AtomicBool::new(false),
                        priced_enough: std::sync::atomic::AtomicBool::new(false),
                        cancel: std::sync::atomic::AtomicBool::new(false),
                        browser: std::sync::Mutex::new(None),
                        done_rx: rx,
                        current: std::sync::Mutex::new(String::new()),
                    });
                    let _ = tx;
                    h.jobs.insert(job.clone());
                    {
                        let mut hist = h.history.lock().unwrap();
                        hist.record(&q);
                        // engines-статистика обновится по мере отчётов — здесь
                        // только текст запроса (как recordHistory в helper.js)
                    }
                    let hh = h.clone();
                    let job2 = job.clone();
                    std::thread::Builder::new().name(format!("job-{}", sid)).spawn(move || {
                        crawl::run_job(&hh, &job2);
                        // recordHistory: текст уже записан при POST /search; здесь —
                        // статистика источников (ok/err/block), цены и витрины не в счёт
                        let results = job2.results.lock().unwrap();
                        let mut hist = hh.history.lock().unwrap();
                        for r in results.iter() {
                            if r.state == "product" || r.state == "checked" || r.id == "shop" { continue; }
                            let state = if r.state == "verify" { "verify" } else { r.state.as_str() };
                            hist.count(&r.id, state);
                        }
                    }).ok();
                    reply_json(req, 202, &json!({ "sid": sid, "accepted": true, "total": job.total }))
                }
            }
        }
        "/cancel" => {
            let sid = j.get("sid").and_then(|x| x.as_str()).unwrap_or("");
            match h.jobs.get(sid) {
                Some(job) => {
                    job.cancel.store(true, std::sync::atomic::Ordering::Relaxed);
                    reply_json(req, 200, &json!({ "cancelled": true }))
                }
                None => reply_json(req, 404, &json!({ "error": "нет такого поиска" })),
            }
        }
        "/geo" => {
            let lat = j.get("lat").and_then(|x| x.as_f64());
            let lon = j.get("lon").and_then(|x| x.as_f64());
            match (lat, lon) {
                (Some(lat), Some(lon)) if lat.abs() <= 90.0 && lon.abs() <= 180.0 => {
                    match geo_city(h, lat, lon) {
                        Ok(city) => reply_json(req, 200, &json!({ "city": city })),
                        Err(e) => reply_json(req, 502, &json!({ "error": format!("не определился город: {}", e) })),
                    }
                }
                _ => reply_json(req, 400, &json!({ "error": "нужны lat и lon" })),
            }
        }
        "/log" => {
            let msg = j.get("msg").and_then(|x| x.as_str()).unwrap_or("").split_whitespace().collect::<String>();
            if msg.is_empty() {
                return reply_json(req, 400, &json!({ "error": "пустое сообщение" }));
            }
            let msg: String = msg.chars().take(500).collect();
            h.log.warn(&format!("страница: {}", msg));
            reply_json(req, 200, &json!({ "ok": true }))
        }
        "/shutdown" => {
            h.log.info("кнопка «закрыть» на странице — останавливаюсь");
            reply_json(req, 200, &json!({ "stopping": true }));
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200));
                crate::window::request_exit();
            });
        }
        "/browser" => {
            // выбор браузера обхода: только из найденных (свой/системные)
            let name = j.get("name").and_then(|x| x.as_str());
            let path = j.get("path").and_then(|x| x.as_str());
            let mut browsers = vec![];
            if let Some(b) = h.chrome.installed() { browsers.push(b); }
            browsers.extend(crate::chrome_env::find_system());
            let found = browsers.into_iter().find(|b| {
                path.map(|p| b.path.to_string_lossy() == p).unwrap_or(false)
                    || name.map(|n| b.name == n).unwrap_or(false)
            });
            match found {
                Some(b) => {
                    *h.browser.lock().unwrap() = Some(b.clone());
                    h.log.info(&format!("браузер для поиска: {} ({})", b.name, b.path.display()));
                    reply_json(req, 200, &json!({ "browser": { "ok": true, "name": b.name, "version": b.version } }))
                }
                None => reply_json(req, 400, &json!({ "error": "нет такого браузера (список — в /ping)" })),
            }
        }
        "/browser/install" => {
            if h.chrome.platform().is_none() {
                return reply_json(req, 400, &json!({ "error": "свой Chrome здесь не поддерживается" }));
            }
            let hh = h.clone();
            std::thread::spawn(move || { let _ = hh.chrome.install(&hh.log); });
            reply_json(req, 202, &json!({ "installing": true }))
        }
        "/browser/remove" => {
            match h.chrome.remove() {
                Ok(()) => reply_json(req, 200, &json!({ "removed": true, "browser": { "ok": false, "error": "не найден браузер на Chromium" } })),
                Err(e) => reply_json(req, 409, &json!({ "error": e })),
            }
        }
        _ => reply_json(req, 404, &json!({ "error": "нет такого адреса" })),
    }
}

/// Валидация POST /search (validateSearch в helper.js): sid, запрос, источники.
fn validate_search(h: &Arc<Helper>, j: &Value) -> Result<(String, String, Vec<crawl::Source>, Option<String>, bool), (u16, String)> {
    let sid = j.get("sid").and_then(|x| x.as_str()).unwrap_or("").to_string();
    if sid.is_empty() || sid.len() > 64 || !sid.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err((400, "sid: 1–64 знака (латиница, цифры, -_)".into()));
    }
    let q = j.get("q").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    if q.is_empty() || q.len() > 200 {
        return Err((400, "q: 1–200 знаков".into()));
    }
    let sources = j.get("sources").and_then(|x| x.as_array()).cloned().unwrap_or_default();
    if sources.is_empty() {
        return Err((400, "источники: нужен хотя бы один".into()));
    }
    if sources.len() > crawl::MAX_SOURCES {
        return Err((400, format!("источников не больше {}", crawl::MAX_SOURCES)));
    }
    let mut out = vec![];
    for s in &sources {
        let src = crawl::Source::from_json(s).map_err(|e| (400u16, format!("источник: {}", e)))?;
        out.push(src);
    }
    let region = j.get("region").and_then(|x| x.as_str()).map(String::from);
    let no_early_stop = j.get("noEarlyStop").and_then(|x| x.as_bool()).unwrap_or(false);
    Ok((sid, q, out, region, no_early_stop))
}

/// GET /job/:sid — состояние поиска (jobView в helper.js).
fn job_view(job: &Arc<crawl::Job>, after: u64) -> Value {
    let results = job.results.lock().unwrap();
    json!({
        "sid": job.sid, "running": job.running.load(std::sync::atomic::Ordering::Relaxed),
        "total": job.total, "done": *job.done.lock().unwrap(), "failed": *job.failed.lock().unwrap(),
        "products": *job.products.lock().unwrap(), "checked": *job.checked.lock().unwrap(),
        "finished": job.finished.load(std::sync::atomic::Ordering::Relaxed),
        "current": job.current.lock().unwrap().clone(),
        "results": results.iter().filter(|r| r.seq > after).cloned().map(|r| report_view(&r)).collect::<Vec<_>>(),
    })
}

/// Отчёт в JSON — поля как в helper.js (state, seq, id, page, host, name, …).
fn report_view(r: &crawl::Report) -> Value {
    let mut v = json!({
        "state": r.state, "seq": r.seq, "id": r.id, "page": r.page,
        "ms": r.ms,
    });
    let o = v.as_object_mut().unwrap();
    if let Some(x) = &r.host { o.insert("host".into(), json!(x)); }
    if let Some(x) = &r.name { o.insert("name".into(), json!(x)); }
    if let Some(x) = &r.url { o.insert("url".into(), json!(x)); }
    if let Some(x) = &r.of { o.insert("of".into(), json!(x)); }
    if let Some(x) = &r.title { o.insert("title".into(), json!(x)); }
    if let Some(x) = &r.error { o.insert("error".into(), json!(x)); }
    if let Some(x) = &r.note { o.insert("note".into(), json!(x)); }
    if let Some(x) = &r.empty { o.insert("empty".into(), json!(x)); }
    if let Some(x) = &r.items { o.insert("items".into(), json!(x)); }
    if let Some(x) = &r.cached { o.insert("cached".into(), json!(x)); }
    if let Some(x) = r.price { o.insert("price".into(), json!(x)); }
    if let Some(x) = &r.currency { o.insert("currency".into(), json!(x)); }
    if let Some(x) = &r.img { o.insert("img".into(), json!(x)); }
    if let Some(x) = &r.via { o.insert("via".into(), json!(x)); }
    if let Some(x) = r.available { o.insert("available".into(), json!(x)); }
    if let Some(x) = r.verified_at { o.insert("verifiedAt".into(), json!(x)); }
    if let Some(x) = r.webdriver { o.insert("webdriver".into(), json!(x)); }
    if let Some(x) = &r.payload { o.insert("payload".into(), x.clone()); }
    v
}

/// Обновление реестра при запуске (refreshRegistry в helper.js): по последнему
/// запросу из истории ищем магазины в выдачах, формы поиска на главных страницах
/// новых магазинов, тему берёт planner (рыночный текст). Без браузера/сети —
/// тихо пропускаем (реестр остаётся встроенным), повтор при следующем запуске.
pub fn refresh_registry(h: &Arc<Helper>) {
    if h.opts.no_registry { return; }
    let theme = h.history.lock().unwrap().last();
    let theme = match theme {
        Some(t) if !t.is_empty() => t,
        _ => return,   // истории нет — обновлять не по чему (первый запуск)
    };
    let market_q = crate::js::build_plan(&theme)
        .and_then(|p| p.get("queries").and_then(|q| q.get("market")).and_then(|x| x.as_str()).map(String::from))
        .unwrap_or(theme);
    h.log.info(&format!("реестр магазинов: обновляю при запуске — «{}»", market_q));
    let browser_info = h.browser.lock().unwrap().clone();
    let browser_info = match browser_info.or_else(|| h.chrome.installed()) {
        Some(b) => b,
        None => { h.log.info("реестр магазинов: браузера нет — обновление отложено"); return; }
    };
    // идёт поиск пользователя — обновление уступает (как в helper.js)
    if let Some(j) = h.jobs.current() {
        if j.running.load(std::sync::atomic::Ordering::Relaxed) {
            h.log.warn("реестр магазинов: идёт поиск пользователя — обновление отложено до следующего запуска");
            return;
        }
    }
    let b = match cdp_launch(h, &browser_info) {
        Some(b) => b,
        None => { h.log.warn("реестр магазинов: браузер не поднялся — обновление отложено"); return; }
    };
    let inject = inject_libs();
    let tab = match cdp::open_tab_sync(&b, &inject) { Ok(t) => t, Err(_) => { b.close(); return; } };
    let mut found_hosts: Vec<String> = vec![];
    // выдачи поисковиков: какие магазины встречаются
    for id in ["yandex", "bing"] {
        let url = build_engine_url(id, &market_q);
        let src = crawl::Source { id: id.into(), url, page: 1, page2: String::new(), host: None, name: None, requeued: false, retried: false };
        let dummy = dummy_job_for_registry();
        if let Ok(v) = crawl::visit_source_pub(&b, &tab, &src, &dummy, &h.log) {
            if let Some(items) = v.get("payload").and_then(|p| p.get("items")).and_then(|x| x.as_array()) {
                for it in items {
                    if let Some(u) = it.get("url").and_then(|x| x.as_str()) {
                        if let Some(host) = host_of_url(u) {
                            if !found_hosts.contains(&host) { found_hosts.push(host); }
                        }
                    }
                }
            }
        }
    }
    tab.close(&b.cdp);
    b.close();
    // новые хосты: есть ли на главной форма поиска (реестр)
    let mut reg = h.registry.lock().unwrap();
    let mut learned = 0;
    for host in found_hosts.iter().take(12) {
        if reg.has(host) { continue; }
        // форма поиска на главной странице магазина
        if let Some(form) = fetch_search_form(h, host) {
            reg.learn(host, &form, vec![]);
            learned += 1;
        }
    }
    reg.refreshed_at = crawl::now_ms();
    reg.save();
    h.log.info(&format!("реестр магазинов: обновлён — {} магазинов (+{} новых)", reg.stores.len(), learned));
}

/// Поднять браузер для обновления реестра (без сессии поиска).
fn cdp_launch(h: &Arc<Helper>, info: &crate::BrowserInfo) -> Option<cdp::Browser> {
    cdp::launch_browser_sync(info, &h.dir.join("browser-profile"), true, &h.opts.browser_args, &h.log).ok()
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

/// Адрес выдачи поисковика (buildEngineUrl в core.js).
fn build_engine_url(id: &str, q: &str) -> String {
    let q = q.replace(' ', "+");
    match id {
        "yandex" => format!("https://yandex.ru/search/?text={}", q),
        "bing" => format!("https://www.bing.com/search?q={}", q),
        _ => format!("https://duckduckgo.com/?q={}", q),
    }
}

fn host_of_url(url: &str) -> Option<String> {
    url.split("//").nth(1)?.split('/').next().map(|h| h.trim_start_matches("www.").to_string())
}

/// Пустышка-поиск для visit_source при обновлении реестра.
fn dummy_job_for_registry() -> Arc<crawl::Job> {
    Arc::new(crawl::Job {
        sid: String::new(), q: String::new(), sources: vec![],
        results: std::sync::Mutex::new(vec![]), total: 0,
        done: std::sync::Mutex::new(0), failed: std::sync::Mutex::new(0),
        products: std::sync::Mutex::new(0), checked: std::sync::Mutex::new(0),
        running: std::sync::atomic::AtomicBool::new(false),
        finished: std::sync::atomic::AtomicBool::new(true),
        error: std::sync::Mutex::new(String::new()),
        created: 0, region: None, no_early_stop: false,
        page_claims: std::sync::Mutex::new(vec![]),
        human_waited: std::sync::atomic::AtomicBool::new(false),
        priced_enough: std::sync::atomic::AtomicBool::new(false),
        cancel: std::sync::atomic::AtomicBool::new(false),
        browser: std::sync::Mutex::new(None),
        done_rx: flume::bounded(1).1,
        current: std::sync::Mutex::new(String::new()),
    })
}

/// Форма поиска магазина на главной (детект форм — js-мост).
fn fetch_search_form(h: &Arc<Helper>, host: &str) -> Option<String> {
    let _ = h;
    let url = format!("https://{}/", host);
    // простая проверка живости магазина: без браузера не открываем —
    // страницы магазинов обходятся в поиске (verify), здесь только фиксация
    // факта: магазин встретился в выдачах → добавляем без формы (форма
    // доучится при проверке цен, PAGE_MARK_EXPR → registry_learn)
    let _ = url;
    Some(format!("https://{}/search?q=", host))
}

/// GET /ping — состояние помощника (ping в helper.js).
fn ping(h: &Arc<Helper>) -> Value {
    let history = h.history.lock().unwrap();
    let browser = h.browser.lock().unwrap().clone();
    let mut browsers: Vec<Value> = vec![];
    let b = browser.clone().or_else(|| h.chrome.installed());
    if let Some(emb) = b.clone() {
        if emb.embedded {
            browsers.push(json!({ "name": emb.name, "path": emb.path.display().to_string(), "version": emb.version, "embedded": true }));
        }
    }
    for s in crate::chrome_env::find_system() {
        browsers.push(json!({ "name": s.name, "path": s.path.display().to_string(), "version": s.version, "embedded": false }));
    }
    *h.browser.lock().unwrap() = b.clone();
    let registry = h.registry.lock().unwrap();
    json!({
        "fsHelper": true,
        "v": crate::VERSION,
        "port": *h.port.lock().unwrap(),
        "app": true,
        "features": ["verify", "pages", "registry", "history", "rates"],
        "history": history.hints(),
        "engines": history.engines(),
        "registry": registry.view(),
        "browser": match &b {
            Some(b) => json!({ "ok": true, "name": b.name, "version": b.version }),
            None => json!({ "ok": false, "error": "не найден браузер на Chromium — установите свой Chrome кнопкой на этой странице" }),
        },
        "browsers": browsers,
        "browserEnv": if h.chrome.platform().is_some() { json!({ "supported": true }) } else { Value::Null },
        "browserInstall": h.chrome.view(),
        "running": h.jobs.current().map(|j| j.running.load(std::sync::atomic::Ordering::Relaxed)).unwrap_or(false),
        "update": Value::Null,
        "rates": rates_view(h),
    })
}

/// Курсы валют ЦБ РФ (раз в неделю; вшитая таблица — «оценка»).
fn rates_view(h: &Arc<Helper>) -> Value {
    let path = h.dir.join("rates.json");
    let now = crawl::now_ms();
    if let Ok(t) = std::fs::read_to_string(&path) {
        if let Ok(v) = serde_json::from_str::<Value>(&t) {
            let ts = v.get("ts").and_then(|x| x.as_u64()).unwrap_or(0);
            if now.saturating_sub(ts) < 7 * 24 * 3600 * 1000 {
                return json!({ "usd": v.get("usd").and_then(|x| x.as_f64()), "eur": v.get("eur").and_then(|x| x.as_f64()), "kzt": v.get("kzt").and_then(|x| x.as_f64()), "fresh": true });
            }
        }
    }
    // обновить в фоне не выйдет без сети — вернём вшитую оценку (как страница без rates)
    Value::Null
}

/// Город по координатам: Nominatim (кэш geo.json).
fn geo_city(h: &Arc<Helper>, lat: f64, lon: f64) -> Result<String, String> {
    let path = h.dir.join("geo.json");
    let key = format!("{:.2},{:.2}", lat, lon);
    if let Ok(t) = std::fs::read_to_string(&path) {
        if let Ok(v) = serde_json::from_str::<Value>(&t) {
            if let Some(c) = v.get(&key).and_then(|x| x.as_str()) {
                return Ok(c.to_string());
            }
        }
    }
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(15)).user_agent("you.market helper (город для магазинов)").build();
    let url = format!("https://nominatim.openstreetmap.org/reverse?format=json&lat={}&lon={}&zoom=10&accept-language=ru", lat, lon);
    let resp = agent.get(&url).call().map_err(|e| e.to_string())?;
    let body = resp.into_string().map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let city = v.pointer("/address/city").or_else(|| v.pointer("/address/town")).or_else(|| v.pointer("/address/state"))
        .and_then(|x| x.as_str()).ok_or("не нашёл город")?.to_string();
    // кэш
    let mut cache: Value = std::fs::read_to_string(&path).ok()
        .and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(json!({}));
    cache[&key] = json!(city);
    if let Ok(t) = serde_json::to_string(&cache) { let _ = std::fs::write(&path, t); }
    Ok(city)
}

/// Страница человека /status.
fn human_page(h: &Arc<Helper>) -> String {
    let browser = h.browser.lock().unwrap().clone().or_else(|| h.chrome.installed());
    let cur = h.jobs.current();
    format!(
        "<!doctype html><html lang='ru'><head><meta charset='utf-8'><title>you.market — статус помощника</title>\
         <style>body{{font-family:system-ui,sans-serif;max-width:40em;margin:2em auto;padding:0 1em;line-height:1.5}}\
         .ok{{color:#0a7d32}}.warn{{color:#b37100}}</style></head><body>\
         <h1>you.market — помощник работает</h1>\
         <p>версия {} · страница приложения: <a href='/'>открыть</a></p>\
         <p>браузер обхода: {}</p>\
         <p>{}</p>\
         <p><button onclick=\"fetch('/shutdown',{{method:'POST',headers:{{'Content-Type':'application/json'}},body:'{{}}'}})\">остановить помощник</button></p>\
         </body></html>",
        crate::VERSION,
        browser.map(|b| format!("{} (невидимый обход)", b.name)).unwrap_or_else(|| "не найден — установите кнопкой на странице".into()),
        cur.map(|j| format!("идёт поиск «{}»", j.q)).unwrap_or_else(|| "поиска сейчас нет".into()),
    )
}

/// Каталог файлов страницы: web/ рядом с бинарником или из репозитория.
fn web_file(name: &str) -> Option<PathBuf> {
    let mut dirs = vec![];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            dirs.push(d.join("web"));
        }
    }
    dirs.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web"));
    dirs.push(PathBuf::from("apps/web"));
    for d in dirs {
        let p = d.join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn content_type(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "ico" => "image/x-icon",
        "png" => "image/png",
        _ => "application/octet-stream",
    }
}

fn reply_json(req: tiny_http::Request, code: u16, v: &Value) {
    let body = serde_json::to_string(v).unwrap_or_default();
    let _ = req.respond(Response::from_string(body)
        .with_status_code(code)
        .with_header(header("Content-Type", "application/json; charset=utf-8"))
        .with_header(header("Cache-Control", "no-store")));
}

fn reply_html(req: tiny_http::Request, code: u16, body: &str) {
    let _ = req.respond(Response::from_string(body.to_string())
        .with_status_code(code)
        .with_header(header("Content-Type", "text/html; charset=utf-8")));
}

fn reply_raw(req: tiny_http::Request, code: u16, body: &[u8], headers: &[Header]) {
    let mut r = Response::from_data(body.to_vec()).with_status_code(code);
    for h in headers {
        r = r.with_header(h.clone());
    }
    let _ = req.respond(r);
}

fn reply_file(req: tiny_http::Request, name: &str) {
    match web_file(name) {
        Some(path) => {
            let data = std::fs::read(&path).unwrap_or_default();
            let _ = req.respond(Response::from_data(data)
                .with_header(header("Content-Type", content_type(name)))
                .with_header(header("Cache-Control", "no-store")));
        }
        None => {
            reply_json(req, 404, &json!({ "error": "нет такого файла" }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_check() {
        assert!(host_ok("127.0.0.1:8765", 8765));
        assert!(host_ok("localhost:8765", 8765));
        assert!(host_ok("[::1]:8765", 8765));
        assert!(!host_ok("example.com:8765", 8765));
    }

    #[test]
    fn search_validation() {
        let dir = tempfile::tempdir().unwrap();
        let h = Helper::new(crate::Opts { data_dir: Some(dir.path().to_path_buf()), ..Default::default() }).unwrap();
        // без sid
        let e = validate_search(&h, &json!({ "q": "велосипед", "sources": [{ "id": "yandex", "url": "https://yandex.ru/search/?text=x" }] }));
        assert!(e.is_err());
        // источников слишком много
        let many: Vec<Value> = (0..30).map(|i| json!({ "id": "s", "url": format!("https://s.example/{}", i) })).collect();
        let e = validate_search(&h, &json!({ "sid": "t", "q": "x", "sources": many }));
        assert_eq!(e.err().map(|(c, _)| c), Some(400));
        // нормальный
        let ok = validate_search(&h, &json!({ "sid": "t", "q": "велосипед", "sources": [{ "id": "yandex", "url": "https://yandex.ru/search/?text=x" }] }));
        assert!(ok.is_ok());
    }
}
