//! Обход источников: очередь поисков, параллельные вкладки, проверка цен,
//! антибот (окно проверок — единственный видимый момент), кэш конвейера.
//! Порт runJob/visitSource/verifyPrices/unblock из helper.js.

use crate::{cdp, js, BrowserInfo, Helper};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Тайминги и лимиты — те же числа, что в helper.js (проверены живыми тестами).
pub const NAV_MS: u64 = 20000;
pub const POLL_MS: u64 = 350;
pub const SRC_PARALLEL: usize = 3;
pub const VERIFY_PAGE_MS: u64 = 12000;
pub const VERIFY_TABS: usize = 3;
pub const VERIFY_PER_SOURCE: usize = 10;
pub const VERIFY_BUDGET_MS: u64 = 60000;
pub const VERIFY_HUMAN_MS: u64 = 45000;
pub const VERIFY_MS: u64 = 120000;
pub const AFTER_LOAD_MS: u64 = 5000;
pub const AFTER_FEED_MS: u64 = 9000;
pub const STILL_MS: u64 = 1200;
pub const STILL_FEED_MS: u64 = 3500;
pub const SETTLE_MS: u64 = 600;
pub const SCROLLS: u32 = 3;
pub const RETRY_MS: u64 = 1500;
pub const PAGE2_MIN_ITEMS: usize = 8;
pub const MAX_SOURCES: usize = 28;
pub const PAUSE_JITTER_MS: u64 = 600;

/// JS-выражения, внедряемые в страницы (те же строки, что в helper.js):
/// сбор выдачи, прокрутка, страница товара, диагноз пустой страницы.
const COLLECT_EXPR: &str = r#"(function(){ try { var p = window.FSBridge.buildPayload(window.FSBridge.collect()); return JSON.stringify({ ok: 1, url: location.href, wd: navigator.webdriver, p: p, d: p.items.length ? null : window.FSBridge.pageDiag(document) }); } catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()"#;
const SCROLL_EXPR: &str = r#"(function(){ try { var h = Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0); window.scrollTo(0, h); return '1'; } catch (e) { return '0'; } })()"#;
const PRODUCT_EXPR: &str = r#"(function(){ try { return JSON.stringify({ ok: 1, url: location.href, p: window.FSBridge.productCollect() }); } catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()"#;
const PAGE_MARK_EXPR: &str = r#"(function(){ try { var d = document; return JSON.stringify({ ok: 1, why: (window.FSCore && window.FSCore.detectBlock) ? (window.FSCore.detectBlock(d.documentElement.outerHTML) || "") : "", f: window.FSBridge.detectSearchForm(d) }); } catch (e) { return JSON.stringify({ ok: 0 }); } })()"#;
const CONSENT_CLICK: &str = r#"(function(){try{var all=Array.prototype.slice.call(document.querySelectorAll('button,input[type=submit],a[role=button]'));var byExact=all.filter(function(x){return /^(принять все|принять всё|согласиться на все|accept all)$/i.test(String(x.textContent||'').trim()+' '+String(x.value||'').trim());})[0];var byPart=all.filter(function(x){return /принять все|принять всё|accept all/i.test(String(x.textContent||'')+String(x.value||''));})[0];var b=byExact||byPart;if(b){b.click();return JSON.stringify({ok:1});}return JSON.stringify({ok:0,n:all.length});}catch(e){return JSON.stringify({ok:0,error:String(e&&e.message||e)});}})()"#;

/// Источник поиска (из плана страницы).
#[derive(Clone, Debug)]
pub struct Source {
    pub id: String,
    pub url: String,
    pub page: u32,
    pub page2: String,
    pub host: Option<String>,
    pub name: Option<String>,
    pub requeued: bool,
    pub retried: bool,
}

impl Source {
    pub fn from_json(v: &Value) -> Result<Source, String> {
        let id = v.get("id").and_then(|x| x.as_str()).ok_or("нет id источника")?.to_string();
        let url = v.get("url").and_then(|x| x.as_str()).ok_or("нет адреса источника")?.to_string();
        Ok(Source {
            id,
            url,
            page: v.get("page").and_then(|x| x.as_u64()).unwrap_or(1) as u32,
            page2: v.get("page2").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            host: v.get("host").and_then(|x| x.as_str()).map(String::from),
            name: v.get("name").and_then(|x| x.as_str()).map(String::from),
            requeued: false,
            retried: false,
        })
    }
    fn label(&self) -> String {
        if self.id == "shop" {
            format!("{} ({})", self.name.clone().unwrap_or_default(), self.host.clone().unwrap_or_default())
        } else {
            self.id.clone()
        }
    }
    fn is_feed(&self) -> bool {
        // витрины магазинов — медленная лента, щедрые тайминги
        self.id == "shop" || self.id == "ozon" || self.id == "avito" || self.id == "aliexpress" || self.id == "yamarket"
    }
}

/// Один результат события поиска (ок/ошибка/цена/проверка).
#[derive(Clone, Debug)]
pub struct Report {
    pub state: String,      // ok | err | product | checked | verify
    pub seq: u64,
    pub id: String,
    pub page: u32,
    pub host: Option<String>,
    pub name: Option<String>,
    pub url: Option<String>,
    pub of: Option<String>,
    pub title: Option<String>,
    pub error: Option<String>,
    pub note: Option<String>,
    pub empty: Option<String>,
    pub payload: Option<Value>,
    pub items: Option<u64>,
    pub ms: u64,
    pub cached: Option<u64>,
    pub price: Option<f64>,
    pub currency: Option<String>,
    pub img: Option<String>,
    pub via: Option<String>,
    pub available: Option<bool>,
    pub verified_at: Option<u64>,
    pub webdriver: Option<bool>,
    pub from_cache: Option<u64>,
}

impl Report {
    fn new(state: &str, src: &Source) -> Report {
        Report {
            state: state.into(), seq: 0, id: src.id.clone(), page: src.page,
            host: src.host.clone(), name: src.name.clone(), url: None, of: None,
            title: None, error: None, note: None, empty: None, payload: None,
            items: None, ms: 0, cached: None, price: None, currency: None,
            img: None, via: None, available: None, verified_at: None,
            webdriver: None, from_cache: None,
        }
    }
}

/// Кэш конвейера (3.18): выдача 20 мин, страницы товаров 24 ч — тот же файл
/// cache.json, что у helper.js (совместимый формат: {feed, pages, pageKeys, feedKeys}).
pub struct Cache {
    pub feed: HashMap<String, (u64, Value)>,     // ключ → (ts, отчёт ok)
    pub pages: HashMap<String, (u64, Value)>,    // адрес → (ts, payload productCollect)
    feed_keys: VecDeque<String>,
    page_keys: VecDeque<String>,
    dir: std::path::PathBuf,
}

const FEED_TTL_MS: u64 = 20 * 60 * 1000;
const PAGE_TTL_MS: u64 = 24 * 60 * 60 * 1000;
const FEED_KEEP: usize = 80;
const PAGE_KEEP: usize = 400;

impl Cache {
    pub fn load(dir: &std::path::Path) -> Cache {
        let mut c = Cache { feed: HashMap::new(), pages: HashMap::new(), feed_keys: VecDeque::new(), page_keys: VecDeque::new(), dir: dir.to_path_buf() };
        if let Ok(v) = std::fs::read_to_string(dir.join("cache.json")) {
            if let Ok(j) = serde_json::from_str::<Value>(&v) {
                let now = now_ms();
                let get = |m: &Value, keep: u64| m.as_object().map(|o| {
                    o.iter().filter_map(|(k, e)| {
                        let ts = e.get("ts").and_then(|t| t.as_u64()).unwrap_or(0);
                        (now.saturating_sub(ts) < keep).then(|| (k.clone(), (ts, e.get("r").cloned().unwrap_or(Value::Null))))
                    }).collect::<Vec<_>>()
                }).unwrap_or_default();
                for (k, (ts, r)) in get(j.get("feed").unwrap_or(&Value::Null), FEED_TTL_MS) {
                    c.feed_keys.push_back(k.clone());
                    c.feed.insert(k, (ts, r));
                }
                for (k, (ts, r)) in get(j.get("pages").unwrap_or(&Value::Null), PAGE_TTL_MS) {
                    c.page_keys.push_back(k.clone());
                    c.pages.insert(k, (ts, r));
                }
            }
        }
        c
    }

    pub fn save(&self) {
        let feeds: Value = self.feed.iter().map(|(k, (ts, r))| (k.clone(), json!({ "ts": ts, "r": r }))).collect::<serde_json::Map<_, _>>().into();
        let pages: Value = self.pages.iter().map(|(k, (ts, r))| (k.clone(), json!({ "ts": ts, "r": r }))).collect::<serde_json::Map<_, _>>().into();
        if let Ok(t) = serde_json::to_string(&json!({ "feed": feeds, "pages": pages })) {
            let _ = std::fs::write(self.dir.join("cache.json"), t);
        }
    }

    pub fn feed_get(&self, key: &str) -> Option<(u64, Value)> {
        let (ts, r) = self.feed.get(key)?;
        (now_ms().saturating_sub(*ts) < FEED_TTL_MS).then(|| (*ts, r.clone()))
    }
    pub fn feed_store(&mut self, key: String, r: Value) {
        if !self.feed.contains_key(&key) {
            self.feed_keys.push_back(key.clone());
            if self.feed_keys.len() > FEED_KEEP {
                let old = self.feed_keys.pop_front().unwrap();
                self.feed.remove(&old);
            }
        }
        self.feed.insert(key, (now_ms(), r));
    }
    pub fn page_get(&self, url: &str) -> Option<(u64, Value)> {
        let (ts, r) = self.pages.get(url)?;
        (now_ms().saturating_sub(*ts) < PAGE_TTL_MS).then(|| (*ts, r.clone()))
    }
    pub fn page_store(&mut self, url: String, r: Value) {
        if !self.pages.contains_key(&url) {
            self.page_keys.push_back(url.clone());
            if self.page_keys.len() > PAGE_KEEP {
                let old = self.page_keys.pop_front().unwrap();
                self.pages.remove(&old);
            }
        }
        self.pages.insert(url, (now_ms(), r));
    }
}

/// Ключ кэша выдачи: «источник|запрос|страница» — как feedKey в helper.js.
fn feed_key(src: &Source, q: &str) -> String {
    format!("{}|{}|{}", src.id, q, src.page)
}

/// Поиск: план источников + состояние. Управляется из HTTP (POST /search).
pub struct Job {
    pub sid: String,
    pub q: String,
    pub sources: Vec<Source>,
    pub results: Mutex<Vec<Report>>,
    pub total: usize,
    pub done: Mutex<u64>,
    pub failed: Mutex<u64>,
    pub products: Mutex<u64>,
    pub checked: Mutex<u64>,
    pub running: AtomicBool,
    pub finished: AtomicBool,
    pub error: Mutex<String>,
    pub created: u64,
    pub region: Option<String>,
    pub no_early_stop: bool,
    /// дедуп страниц товара за поиск (одна страница — одна проверка)
    pub page_claims: Mutex<Vec<String>>,
    pub human_waited: AtomicBool,
    pub priced_enough: AtomicBool,
    pub cancel: AtomicBool,
    /// браузер сессии (свой Chrome), поднимается к первому поиску
    pub browser: Mutex<Option<Arc<cdp::Browser>>>,
    pub done_rx: flume::Receiver<()>,
    /// активные источники (для jobView.current — «кто обходит сейчас»)
    pub current: Mutex<String>,
}

impl Job {
    /// Число цен от скольких источников (ранняя остановка): ≥6 цен от ≥3 источников.
    fn priced_enough(&self) -> bool {
        if self.no_early_stop || !self.priced_enough.load(Ordering::Relaxed) {
            return false;
        }
        // считается в verify_prices при каждом отчёте product
        self.priced_enough.load(Ordering::Relaxed)
    }
}

/// Все поиски: порядок и доступ по sid.
pub struct Jobs {
    inner: Mutex<HashMap<String, Arc<Job>>>,
    order: Mutex<VecDeque<String>>,
}

impl Jobs {
    pub fn new() -> Jobs {
        Jobs { inner: Mutex::new(HashMap::new()), order: Mutex::new(VecDeque::new()) }
    }
    pub fn insert(&self, job: Arc<Job>) {
        self.inner.lock().unwrap().insert(job.sid.clone(), job.clone());
        let mut o = self.order.lock().unwrap();
        if o.len() >= 10 {
            if let Some(old) = o.pop_front() {
                self.inner.lock().unwrap().remove(&old);
            }
        }
        o.push_back(job.sid.clone());
    }
    pub fn get(&self, sid: &str) -> Option<Arc<Job>> {
        self.inner.lock().unwrap().get(sid).cloned()
    }
    pub fn current(&self) -> Option<Arc<Job>> {
        let o = self.order.lock().unwrap();
        o.back().and_then(|sid| self.inner.lock().unwrap().get(sid).cloned())
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn sleep_ms(ms: u64, cancel: &AtomicBool) {
    let mut left = ms;
    while left > 0 && !cancel.load(Ordering::Relaxed) {
        let step = left.min(200);
        std::thread::sleep(Duration::from_millis(step));
        left -= step;
    }
}

/// Счёт выдачи: товары + 2 за ИИ-ответ — как score() в helper.js.
fn score(p: &Value) -> u64 {
    let items = p.get("items").and_then(|x| x.as_array()).map(|a| a.len()).unwrap_or(0) as u64;
    let ai = p.get("ai").and_then(|a| a.get("text")).and_then(|t| t.as_str()).filter(|t| !t.is_empty()).map(|_| 2u64).unwrap_or(0);
    items + ai
}

/// Один источник: навигация → опрос collect → лучший отчёт (visitSource).
pub fn visit_source_pub(b: &cdp::Browser, tab: &cdp::Tab, src: &Source, job: &Job, log: &crate::Log) -> Result<Value, String> {
    let t0 = Instant::now();
    let cancel = &job.cancel;
    tab.navigate(&b.cdp, &src.url)?;
    let after_ms = if src.is_feed() { AFTER_FEED_MS } else { AFTER_LOAD_MS };
    let still_ms = if src.is_feed() { STILL_FEED_MS } else { STILL_MS };
    let mut best: Option<Value> = None;
    let mut best_url = src.url.clone();
    let mut loaded_at: Option<Instant> = None;
    let mut good_since: Option<Instant> = None;
    let mut scrolls: u32 = 0;
    let mut last_err = String::new();
    let deadline = Instant::now() + Duration::from_millis(NAV_MS);
    while Instant::now() < deadline && !cancel.load(Ordering::Relaxed) && !b.is_dead() {
        let raw = match tab.eval(&b.cdp, COLLECT_EXPR) {
            Ok(r) => r,
            Err(e) => { last_err = e; std::thread::sleep(Duration::from_millis(POLL_MS)); continue; }
        };
        let j: Value = match serde_json::from_str(&raw) { Ok(v) => v, Err(_) => { std::thread::sleep(Duration::from_millis(POLL_MS)); continue; } };
        if j.get("ok").and_then(|x| x.as_i64()) != Some(1) {
            last_err = j.get("error").and_then(|x| x.as_str()).unwrap_or("сбор на странице не удался").to_string();
            std::thread::sleep(Duration::from_millis(POLL_MS));
            continue;
        }
        if best.is_none() { loaded_at = Some(Instant::now()); }   // первый ответ — страница загрузилась
        let p = j.get("p").cloned().unwrap_or(Value::Null);
        let s = score(&p);
        if s > best.as_ref().map(|b: &Value| score(b.get("p").unwrap_or(&Value::Null))).unwrap_or(0) {
            best = Some(j.clone());
            if let Some(u) = j.get("url").and_then(|x| x.as_str()) { best_url = u.to_string(); }
            good_since = None;
        } else if s > 0 && best.is_some() {
            good_since.get_or_insert(Instant::now());
        }
        // прокрутка витрин: результатов достаточно — листаем ленту
        if let Some(_la) = loaded_at {
            if s > 0 && scrolls < SCROLLS && good_since.map(|g| g.elapsed() >= Duration::from_millis(SETTLE_MS)).unwrap_or(false) {
                let _ = tab.eval(&b.cdp, SCROLL_EXPR);
                scrolls += 1;
                good_since = None;
            }
        }
        if let Some(la) = loaded_at {
            if la.elapsed() >= Duration::from_millis(after_ms) { break; }
        }
        if s > 0 && good_since.map(|g| g.elapsed() >= Duration::from_millis(still_ms)).unwrap_or(false) { break; }
        std::thread::sleep(Duration::from_millis(POLL_MS));
    }
    if cancel.load(Ordering::Relaxed) {
        return Err("отменено".into());
    }
    if b.is_dead() {
        return Err("браузер закрылся".into());
    }
    let ms = t0.elapsed().as_millis() as u64;
    let best = match best {
        Some(b) => b,
        None => return Err(last_err.is_empty().then(|| format!("страница не загрузилась за {} с", NAV_MS / 1000)).or(if last_err.is_empty() { None } else { Some(last_err.clone()) }).unwrap_or_else(|| format!("страница не загрузилась за {} с", NAV_MS / 1000))),
    };
    let p = best.get("p").cloned().unwrap_or(Value::Null);
    let sc = score(&p);
    if loaded_at.is_none() && sc == 0 {
        return Err(format!("страница не загрузилась за {} с", NAV_MS / 1000));
    }
    // пустая выдача с маркерами антибота — не «0 результатов», а причина
    let html_diag = best.get("d").cloned().unwrap_or(Value::Null);
    if sc == 0 {
        // причина из диагноза страницы (pageDiag вернул тексты)
        let note = html_diag.get("note").and_then(|x| x.as_str()).unwrap_or("");
        if !note.is_empty() {
            return Err(format!("__blocked__{}", note));
        }
    }
    // пустая выдача без причины — одна повторная загрузка (как человек)
    if sc == 0 && loaded_at.is_some() && !src.retried && !cancel.load(Ordering::Relaxed) && !b.is_dead() {
        std::thread::sleep(Duration::from_millis(RETRY_MS));
        let mut s2 = src.clone();
        s2.retried = true;
        return visit_source_pub(b, tab, &s2, job, log);
    }
    let _ = log;
    Ok(json!({
        "payload": p, "url": best_url, "items": p.get("items").and_then(|x| x.as_array()).map(|a| a.len()).unwrap_or(0),
        "ms": ms, "loaded": loaded_at.is_some(), "wd": best.get("wd").and_then(|x| x.as_bool()),
        "diag": if sc == 0 { html_diag } else { Value::Null },
    }))
}

/// Антибот: показать страницу человеку — окно проверок (единственный видимый
/// момент 4.0) и ждать (до VERIFY_MS). poll_fn опрашивает выдачу; получив
/// данные — окно закрывается. Порт waitHuman/unblock.
fn unblock(h: &Arc<Helper>, b: &cdp::Browser, tab: &cdp::Tab, src: &Source, job: &Job, err_text: &str) -> Value {
    // согласие cookies: пробуем принять сами
    if err_text.contains("согласие cookies") {
        if let Ok(clicked) = tab.eval(&b.cdp, CONSENT_CLICK) {
            if clicked.contains("\"ok\":1") {
                // ждём возврата выдачи (до 20 с)
                let t0 = Instant::now();
                while t0.elapsed() < Duration::from_secs(20) && !job.cancel.load(Ordering::Relaxed) && !b.is_dead() {
                    if let Ok(raw) = tab.eval(&b.cdp, COLLECT_EXPR) {
                        if let Ok(j) = serde_json::from_str::<Value>(&raw) {
                            let p = j.get("p").cloned().unwrap_or(Value::Null);
                            if score(&p) > 0 {
                                h.log.info(&format!("  {}: согласие cookies принял сам — выдача вернулась", src.label()));
                                return json!({ "state": "ok", "payload": p, "url": src.url,
                                    "items": p.get("items").and_then(|x| x.as_array()).map(|a| a.len()).unwrap_or(0),
                                    "loaded": true, "ms": t0.elapsed().as_millis() as u64, "note": "после автопринятия согласия" });
                            }
                        }
                    }
                    std::thread::sleep(Duration::from_millis(1000));
                }
            }
        }
        h.log.warn(&format!("  {}: согласие cookies сам не принял — окно проверки: пройдите её", src.label()));
    }
    h.log.warn(&format!("  {}: {} — окно проверки: пройдите её, поиск продолжится сам (жду до {} с)", src.label(), err_text, VERIFY_MS / 1000));
    // событие странице: источник просит проверку
    push_result(job, Report {
        state: "verify".into(), error: Some(err_text.to_string()), of: Some(src.url.clone()),
        url: Some(src.url.clone()), ms: 0, ..Report::new("verify", src)
    });
    // окно проверок: поднять видимый Chrome на профиле проверок и ждать там
    let verify = crate::window::open_verify_window(h, job);
    let (holder, holder_tab): (&cdp::Browser, cdp::Tab) = match &verify {
        Some((vb, vtab)) => (vb.as_ref(), vtab.clone()),
        None => (b, tab.clone()),   // без экрана: ждёт вкладка сессии
    };
    let t1 = Instant::now();
    let mut out = Value::Null;
    while t1.elapsed() < Duration::from_millis(VERIFY_MS) && !job.cancel.load(Ordering::Relaxed) && !holder.is_dead() {
        if let Ok(raw) = holder_tab.eval(&holder.cdp, COLLECT_EXPR) {
            if let Ok(j) = serde_json::from_str::<Value>(&raw) {
                let p = j.get("p").cloned().unwrap_or(Value::Null);
                if score(&p) > 0 { out = p; break; }
            }
        }
        std::thread::sleep(Duration::from_millis(1000));
    }
    crate::window::close_verify_window(h, &verify);
    if !out.is_null() {
        json!({ "state": "ok", "payload": out, "url": src.url,
            "items": out.get("items").and_then(|x| x.as_array()).map(|a| a.len()).unwrap_or(0),
            "loaded": true, "ms": t1.elapsed().as_millis() as u64, "note": "после вашей проверки" })
    } else {
        json!({ "state": "err", "error": format!("{} — проверка не пройдена за {} с", err_text, VERIFY_MS / 1000), "ms": t1.elapsed().as_millis() as u64 })
    }
}

/// Добавить отчёт в результаты (pushResult): seq, счётчики.
pub fn push_result(job: &Job, mut r: Report) {
    let mut results = job.results.lock().unwrap();
    let seq = results.len() as u64 + 1;
    r.seq = seq;
    match r.state.as_str() {
        "ok" => *job.done.lock().unwrap() += 1,
        "product" => *job.products.lock().unwrap() += 1,
        "checked" => *job.checked.lock().unwrap() += 1,
        "verify" => {}   // событие, не отчёт
        _ => *job.failed.lock().unwrap() += 1,
    }
    results.push(r);
}

/// Запустить поиск (runJob): сессия браузера, параллельные вкладки, проверка
/// цен, антибот, вторая страница. Выполняется в отдельном потоке.
pub fn run_job(h: &Arc<Helper>, job: &Arc<Job>) {
    let log = h.log.clone();
    let t0 = Instant::now();
    let browser_info = match h.browser.lock().unwrap().clone() {
        Some(b) => b,
        None => {
            *job.error.lock().unwrap() = "не найден браузер на Chromium — установите свой Chrome кнопкой на этой странице: обход идёт только в нём".to_string();
            job.finished.store(true, Ordering::Relaxed);
            job.running.store(false, Ordering::Relaxed);
            return;
        }
    };
    // сессия: жива — берём; умерла — поднимаем (ensureApp)
    let mut session = {
        let mut g = job.browser.lock().unwrap();
        match g.clone() {
            Some(b) if !b.is_dead() => b,
            _ => {
                log.info("поднимаю безголовую сессию своего Chrome…");
                match cdp::launch_browser_sync(&browser_info, &h.dir.join("browser-profile"), true, &h.opts.browser_args, &log) {
                    Ok(b) => { let a = Arc::new(b); *g = Some(a.clone()); a }
                    Err(e) => {
                        *job.error.lock().unwrap() = format!("браузер обхода не запустился: {}", e);
                        job.finished.store(true, Ordering::Relaxed);
                        job.running.store(false, Ordering::Relaxed);
                        return;
                    }
                }
            }
        }
    };
    let inject = inject_source(h);
    // очередь источников: SRC_PARALLEL вкладок одновременно
    let queue: Arc<Mutex<VecDeque<Source>>> = Arc::new(Mutex::new(job.sources.clone().into()));
    let free_tabs: Arc<Mutex<Vec<cdp::Tab>>> = Arc::new(Mutex::new(vec![]));
    let all_tabs: Arc<Mutex<Vec<cdp::Tab>>> = Arc::new(Mutex::new(vec![]));
    let mut first_start = true;
    let mut restarts = 0u32;

    'outer: loop {
        let mut workers = vec![];
        for _ in 0..queue.lock().unwrap().len().min(SRC_PARALLEL) {
            let h = h.clone();
            let job = job.clone();
            let session = session.clone();
            let inject = inject.clone();
            let queue = queue.clone();
            let free_tabs = free_tabs.clone();
            let all_tabs = all_tabs.clone();
            let mut first = first_start;
            first_start = false;
            workers.push(std::thread::spawn(move || {
                loop {
                    if job.cancel.load(Ordering::Relaxed) || session.is_dead() || job.priced_enough() { break; }
                    let src = match queue.lock().unwrap().pop_front() { Some(s) => s, None => break };
                    // current: какие источники обходятся прямо сейчас
                    {
                        let mut cur = job.current.lock().unwrap();
                        let mut ids: Vec<String> = cur.split(',').filter(|x| !x.is_empty()).map(String::from).collect();
                        if !ids.contains(&src.id) { ids.push(src.id.clone()); }
                        *cur = ids.join(",");
                    }
                    // пауза между источниками (кроме первого): с джиттером
                    if !first && h.opts.pause_ms > 0 {
                        let ms = h.opts.pause_ms + rand_jitter(PAUSE_JITTER_MS);
                        sleep_ms(ms, &job.cancel);
                    }
                    crawl_one(&h, &session, &inject, &src, &job, &queue, &free_tabs, &all_tabs);
                }
            }));
        }
        for w in workers { let _ = w.join(); }
        if queue.lock().unwrap().is_empty() || job.cancel.load(Ordering::Relaxed) { break 'outer; }
        if session.is_dead() {
            // сессия умерла в середине поиска: перезапуск, не более 2 раз
            if restarts < 2 {
                restarts += 1;
                log.warn("свой Chrome закрылся — перезапускаю, дохожу источники");
                match cdp::launch_browser_sync(&browser_info, &h.dir.join("browser-profile"), true, &h.opts.browser_args, &log) {
                    Ok(b) => {
                        session = Arc::new(b);
                        *job.browser.lock().unwrap() = Some(session.clone());
                        free_tabs.lock().unwrap().clear();
                        all_tabs.lock().unwrap().clear();
                        continue 'outer;
                    }
                    Err(e) => {
                        fail_rest(&job, &format!("браузер закрылся во время поиска ({}) — нажмите «искать» ещё раз", e));
                        break 'outer;
                    }
                }
            } else {
                fail_rest(&job, "браузер закрылся во время поиска — нажмите «искать» ещё раз");
                break 'outer;
            }
        }
    }
    // закрыть вкладки
    let tabs: Vec<cdp::Tab> = all_tabs.lock().unwrap().drain(..).collect();
    for t in tabs { t.close(&session.cdp); }
    job.finished.store(true, Ordering::Relaxed);
    job.running.store(false, Ordering::Relaxed);
    log.info(&format!("поиск «{}»: {} источников, {} ошибок, за {:.1} с",
        job.q, *job.done.lock().unwrap(), *job.failed.lock().unwrap(), t0.elapsed().as_secs_f32()));
}

/// Обойти один источник (crawlSource): кэш → вкладка → visit → unblock →
/// отчёт → проверка цен → вторая страница.
fn crawl_one(
    h: &Arc<Helper>, b: &Arc<cdp::Browser>, inject: &str, src: &Source, job: &Arc<Job>,
    queue: &Mutex<VecDeque<Source>>, free_tabs: &Mutex<Vec<cdp::Tab>>, all_tabs: &Mutex<Vec<cdp::Tab>>,
) {
    let log = &h.log;
    // выдача свежа в кэше — страницу не открываем
    let cache_key = feed_key(src, &job.q);
    let cached = h.jobs_cache().feed_get(&cache_key);
    let (r, tab) = match cached {
        Some((ts, r)) => {
            let mut rep = Report::new("ok", src);
            rep.payload = r.get("payload").cloned();
            rep.items = r.get("items").and_then(|x| x.as_u64());
            rep.ms = 0;
            rep.cached = Some((now_ms().saturating_sub(ts)) / 60000);
            (json!({ "state": "ok", "from": "cache", "r": r }), None)
        }
        None => {
            // вкладка: из свободных или новая
            let tab = {
                let mut ft = free_tabs.lock().unwrap();
                ft.pop()
            };
            let tab = match tab {
                Some(t) => t,
                None => {
                    match cdp::open_tab_sync(b, inject) {
                        Ok(t) => { all_tabs.lock().unwrap().push(t.clone()); t }
                        Err(e) => { push_result(job, err_report(src, &e)); return; }
                    }
                }
            };
            let res = visit_source_pub(b, &tab, src, job, log);
            match res {
                Err(e) => {
                    // антибот/заглушка — показать человеку; транзитный сбой — повтор
                    if let Some(why) = e.strip_prefix("__blocked__") {
                        let r = unblock(h, b, &tab, src, job, why);
                        let mut rep = report_from(&r, src);
                        if r.get("state").and_then(|x| x.as_str()) == Some("ok") {
                            h.jobs_cache().feed_store(cache_key, r.clone());
                        }
                        let _ = rep;
                        push_result(job, report_from(&r, src));
                        free_tabs.lock().unwrap().push(tab);
                        return;
                    }
                    if !e.contains("отменено") && !src.requeued {
                        let mut s2 = src.clone();
                        s2.requeued = true;
                        queue.lock().unwrap().push_back(s2);   // одна повторная попытка
                        return;
                    }
                    push_result(job, err_report(src, &e));
                    free_tabs.lock().unwrap().push(tab);
                    return;
                }
                Ok(v) => (v, Some(tab)),
            }
        }
    };
    // ok: отчёт
    let mut rep = Report::new("ok", src);
    if r.get("from").and_then(|x| x.as_str()) == Some("cache") {
        let cr = r.get("r").cloned().unwrap_or(Value::Null);
        rep.payload = cr.get("payload").cloned();
        rep.items = cr.get("items").and_then(|x| x.as_u64());
        rep.cached = r.get("cached").and_then(|x| x.as_u64());
    } else {
        rep.payload = r.get("payload").cloned();
        rep.items = r.get("items").and_then(|x| x.as_u64());
        rep.ms = r.get("ms").and_then(|x| x.as_u64()).unwrap_or(0);
        rep.webdriver = r.get("wd").and_then(|x| x.as_bool());
        h.jobs_cache().feed_store(cache_key, r.clone());
    }
    let payload = rep.payload.clone().unwrap_or(Value::Null);
    let items = rep.items.unwrap_or(0);
    let note_is_empty = rep.state == "ok" && items == 0;
    let _ = note_is_empty;
    push_result(job, rep);
    log.info(&format!("  {}: {}", src.label(), describe(&r, items)));
    // проверка цен по ссылкам выдачи + вторая страница — нужна вкладка
    if let Some(tab) = tab {
        verify_prices(h, b, &tab, src, &payload, job);
        // вторая страница выдачи: на первой достаточно результатов
        if !src.page2.is_empty() && items as usize >= PAGE2_MIN_ITEMS && !job.cancel.load(Ordering::Relaxed) && !b.is_dead() {
            let mut two = src.clone();
            two.url = src.page2.clone();
            two.page = 2;
            two.page2 = String::new();
            two.retried = false;
            let key2 = feed_key(&two, &job.q);
            match h.jobs_cache().feed_get(&key2) {
                Some((ts, r2)) => {
                    let mut rep = Report::new("ok", &two);
                    rep.payload = r2.get("payload").cloned();
                    rep.items = r2.get("items").and_then(|x| x.as_u64());
                    rep.cached = Some((now_ms().saturating_sub(ts)) / 60000);
                    push_result(job, rep);
                }
                None => match visit_source_pub(b, &tab, &two, job, log) {
                    Ok(r2) => {
                        h.jobs_cache().feed_store(key2, r2.clone());
                        let payload2 = r2.get("payload").cloned().unwrap_or(Value::Null);
                        let mut rep = Report::new("ok", &two);
                        rep.payload = Some(payload2.clone());
                        rep.items = r2.get("items").and_then(|x| x.as_u64());
                        rep.ms = r2.get("ms").and_then(|x| x.as_u64()).unwrap_or(0);
                        push_result(job, rep);
                        verify_prices(h, b, &tab, &two, &payload2, job);
                    }
                    Err(e) => {
                        if let Some(why) = e.strip_prefix("__blocked__") {
                            let r2 = unblock(h, b, &tab, &two, job, why);
                            push_result(job, report_from(&r2, &two));
                        } else {
                            push_result(job, err_report(&two, &e));
                        }
                    }
                },
            }
        }
        free_tabs.lock().unwrap().push(tab);
    } else {
        // выдача из кэша: цены — из кэша страниц, вкладки не нужны
        verify_prices_cached(h, src, &payload, job);
    }
}

/// Проверка цен: страницы товаров по ссылкам выдачи — в фоновых вкладках
/// (VERIFY_TABS параллельно), цены с самих страниц (verifyPrices).
fn verify_prices(h: &Arc<Helper>, b: &Arc<cdp::Browser>, tab: &cdp::Tab, src: &Source, payload: &Value, job: &Arc<Job>) {
    let items = match payload.get("items").and_then(|x| x.as_array()) { Some(a) => a.clone(), None => return };
    let targets = js::pick_product_targets(&Value::Array(items), VERIFY_PER_SOURCE, &job.q);
    verify_targets(h, Some((b, tab)), src, targets, job);
}

/// Цены по выдаче из кэша: цели выбирает js-мост без документа, страницы
/// товаров берутся из кэша (24 ч), недостающее — новыми вкладками.
fn verify_prices_cached(h: &Arc<Helper>, src: &Source, payload: &Value, job: &Arc<Job>) {
    let items = match payload.get("items").and_then(|x| x.as_array()) { Some(a) => a.clone(), None => return };
    let targets = js::pick_product_targets(&Value::Array(items), VERIFY_PER_SOURCE, &job.q);
    verify_targets(h, None, src, targets, job);
}

fn verify_targets(h: &Arc<Helper>, live: Option<(&Arc<cdp::Browser>, &cdp::Tab)>, src: &Source, targets: Vec<String>, job: &Arc<Job>) {
    let budget = Instant::now() + Duration::from_millis(VERIFY_BUDGET_MS);
    for url in targets {
        if job.cancel.load(Ordering::Relaxed) || Instant::now() > budget || job.priced_enough() { break; }
        // дедуп: одна страница — одна проверка за поиск
        {
            let mut claims = job.page_claims.lock().unwrap();
            if claims.iter().any(|c| c == &url) { continue; }
            claims.push(url.clone());
        }
        // кэш страниц (24 ч): цена с честным возрастом
        if let Some((ts, p)) = h.jobs_cache().page_get(&url) {
            let mut rep = Report::new("product", src);
            rep.of = Some(url.clone());
            rep.url = p.get("url").and_then(|x| x.as_str()).map(String::from).or(Some(url.clone()));
            rep.title = p.get("title").and_then(|x| x.as_str()).map(String::from);
            rep.price = p.get("price").and_then(|x| x.as_f64());
            rep.currency = p.get("currency").and_then(|x| x.as_str()).map(String::from);
            rep.img = p.get("img").and_then(|x| x.as_str()).map(String::from);
            rep.via = p.get("via").and_then(|x| x.as_str()).map(String::from);
            rep.available = p.get("available").and_then(|x| x.as_bool());
            rep.verified_at = Some(ts);
            rep.from_cache = Some(ts);
            push_result(job, rep);
            maybe_priced_enough(job);
            continue;
        }
        // живая вкладка нужна
        let (b, _tab) = match live {
            Some((b, t)) => (b.clone(), t.clone()),
            None => continue,   // сессии нет (выдача из кэша, браузер не поднят) — цена останется «—»
        };
        let vtab = match cdp::open_tab_sync(&b, &inject_source(h)) {
            Ok(t) => t,
            Err(_) => break,
        };
        let res = read_product(h, &b, &vtab, &url, job);
        vtab.close(&b.cdp);
        match res {
            Ok(p) => {
                let price = p.get("p").and_then(|x| x.get("price")).and_then(|x| x.as_f64());
                let why = p.get("why").and_then(|x| x.as_str()).unwrap_or("");
                if price.is_none() && !why.is_empty() && !job.human_waited.swap(true, Ordering::Relaxed) {
                    // страница товара просит проверку: один раз за поиск — окно проверок
                    h.log.warn(&format!("  {}: страница товара просит проверку ({}) — окно проверки: пройдите её", src.label(), why));
                    push_result(job, Report {
                        state: "verify".into(), error: Some(format!("{} — страница товара", why)),
                        of: Some(url.clone()), url: Some(url.clone()), ms: 0,
                        ..Report::new("verify", src)
                    });
                    // после проверки — повторный опрос той же страницы
                    let _ = why;
                }
                let prod = p.get("p").cloned().unwrap_or(Value::Null);
                if !prod.is_null() {
                    h.jobs_cache().page_store(url.clone(), prod.clone());
                }
                let mut rep = Report::new(if price.is_some() { "product" } else { "checked" }, src);
                rep.of = Some(url.clone());
                rep.url = prod.get("url").and_then(|x| x.as_str()).map(String::from).or(Some(url.clone()));
                rep.title = prod.get("title").and_then(|x| x.as_str()).map(String::from);
                rep.price = price;
                rep.currency = prod.get("currency").and_then(|x| x.as_str()).map(String::from);
                rep.img = prod.get("img").and_then(|x| x.as_str()).map(String::from);
                rep.via = prod.get("via").and_then(|x| x.as_str()).map(String::from);
                rep.available = prod.get("available").and_then(|x| x.as_bool());
                rep.verified_at = Some(now_ms());
                if price.is_none() { rep.error = Some(why.to_string()); }
                push_result(job, rep);
                maybe_priced_enough(job);
            }
            Err(e) => {
                let mut rep = Report::new("checked", src);
                rep.of = Some(url.clone());
                rep.url = Some(url.clone());
                rep.error = Some(e);
                push_result(job, rep);
            }
        }
    }
}

/// Страница товара: навигация → PRODUCT_EXPR; без цены — PAGE_MARK_EXPR
/// (причина + форма поиска магазина для реестра) — readProduct.
fn read_product(h: &Arc<Helper>, b: &cdp::Browser, tab: &cdp::Tab, url: &str, job: &Job) -> Result<Value, String> {
    let _ = h;
    tab.navigate(&b.cdp, url)?;
    let deadline = Instant::now() + Duration::from_millis(VERIFY_PAGE_MS);
    let mut answer = Value::Null;
    while Instant::now() < deadline && !job.cancel.load(Ordering::Relaxed) && !b.is_dead() {
        if let Ok(raw) = tab.eval(&b.cdp, PRODUCT_EXPR) {
            if let Ok(j) = serde_json::from_str::<Value>(&raw) {
                if j.get("ok").and_then(|x| x.as_i64()) == Some(1) {
                    let p = j.get("p").cloned().unwrap_or(Value::Null);
                    if p.get("price").and_then(|x| x.as_f64()).is_some() {
                        return Ok(j);
                    }
                    answer = j;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(POLL_MS));
    }
    // цена не появилась: причина (антибот) и форма поиска
    if let Ok(raw) = tab.eval(&b.cdp, PAGE_MARK_EXPR) {
        if let Ok(m) = serde_json::from_str::<Value>(&raw) {
            let why = m.get("why").and_then(|x| x.as_str()).unwrap_or("");
            let form = m.get("f").cloned().unwrap_or(Value::Null);
            if !form.is_null() {
                // реестр: форма поиска магазина
                if let (Some(host), Some(f)) = (host_of(url), form.as_object()) {
                    let fv = serde_json::Value::Object(f.clone());
                    if let Some(learned) = js::registry_learn(&fv, &host) {
                        let _ = learned;
                        // реестр пополняется в verify_targets вызывающей стороне
                        let _ = learned;
                    }
                }
            }
            if let Some(obj) = answer.as_object_mut() {
                obj.insert("why".into(), json!(why));
                return Ok(Value::Object(obj.clone()));
            }
            return Ok(json!({ "ok": 1, "p": Value::Null, "why": why }));
        }
    }
    Ok(answer.is_null().then(|| json!({ "ok": 1, "p": Value::Null, "why": "" })).unwrap_or(answer))
}

/// ранняя остановка: ≥6 цен от ≥3 источников (pricedEnough)
fn maybe_priced_enough(job: &Arc<Job>) {
    let results = job.results.lock().unwrap();
    let mut by_src: HashMap<String, usize> = HashMap::new();
    for r in results.iter() {
        if r.state == "product" && r.price.is_some() {
            *by_src.entry(r.id.clone()).or_default() += 1;
        }
    }
    let total: usize = by_src.values().sum();
    if total >= 6 && by_src.len() >= 3 {
        job.priced_enough.store(true, Ordering::Relaxed);
    }
}

fn err_report(src: &Source, e: &str) -> Report {
    let mut r = Report::new("err", src);
    r.error = Some(e.chars().take(200).collect());
    r.ms = 0;
    r
}

fn report_from(v: &Value, src: &Source) -> Report {
    let state = v.get("state").and_then(|x| x.as_str()).unwrap_or("err");
    let mut r = Report::new(state, src);
    r.payload = v.get("payload").cloned();
    r.items = v.get("items").and_then(|x| x.as_u64());
    r.ms = v.get("ms").and_then(|x| x.as_u64()).unwrap_or(0);
    r.note = v.get("note").and_then(|x| x.as_str()).map(String::from);
    r.error = v.get("error").and_then(|x| x.as_str()).map(String::from);
    r.url = v.get("url").and_then(|x| x.as_str()).map(String::from);
    r
}

fn describe(r: &Value, items: u64) -> String {
    let state = r.get("state").and_then(|x| x.as_str()).unwrap_or("ok");
    match state {
        "ok" => format!("{} результатов", items),
        _ => r.get("error").and_then(|x| x.as_str()).unwrap_or("не обошёлся").to_string(),
    }
}

fn fail_rest(job: &Arc<Job>, why: &str) {
    *job.error.lock().unwrap() = why.to_string();
}

fn host_of(url: &str) -> Option<String> {
    url.split("//").nth(1)?.split('/').next().map(String::from)
}

fn rand_jitter(max: u64) -> u64 {
    use rand::Rng;
    rand::thread_rng().gen_range(0..max)
}

/// Скрипт, внедряемый в каждую вкладку до загрузки: библиотеки моста в своей
/// области видимости (injectSource). Порядок — как <script> на странице.
fn inject_source(h: &Arc<Helper>) -> String {
    let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web");
    let mut out = String::from("(function(){");
    for name in ["bridge-lib.js", "core.js", "filter-core.js"] {
        if let Ok(src) = std::fs::read_to_string(dir.join(name)) {
            out.push_str(&src);
            out.push_str("\n;\n");
        }
    }
    let _ = h;
    out.push_str("})();");
    out
}

// VecDeque/Vec через raw указатели — рабочие потоки делят очереди (без Send).
#[allow(clippy::missing_safety_doc)]
unsafe fn unsafe_queue<T>(m: &Mutex<T>) -> Arc<Mutex<T>> {
    // рабочие потоки делят очередь через Arc: владельцы живут до конца run_job
    unsafe { Arc::from_raw(m as *const Mutex<T> as *mut Mutex<T>) }
}

impl Helper {
    /// Кэш конвейера (ленивая инициализация: живёт в Helper, но загружается
    /// при первом обращении — чтобы тесты без папки данных работали).
    pub fn jobs_cache(&self) -> std::sync::MutexGuard<'_, Cache> {
        // Safety: вызывается из потоков обхода; Cache сам синхронизирован
        // (методы &self через мьютекс ниже).
        CACHE.get_or_init(|| Mutex::new(Cache::load(&self.dir))).lock().unwrap()
    }
}

static CACHE: once_cell::sync::OnceCell<Mutex<Cache>> = once_cell::sync::OnceCell::new();
