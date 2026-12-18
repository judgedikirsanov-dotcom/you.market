//! JS-слой помощника: библиотеки моста — ТЕ ЖЕ ФАЙЛЫ, что подключает страница
//! (apps/web/*.js), исполняются в quickjs. Как и helper.js (vm.createContext),
//! но на Rust: один контекст, библиотеки грузятся один раз.
//!
//! Что используется (все — чистые функции, DOM им не нужен):
//! * FSCore.detectBlock / detectEmpty — причина пустой выдачи;
//! * FSBridge.pickProductTargets — какие ссылки выдачи открыть за ценами
//!   (работает и по JSON-модели из кэша, без документа);
//! * FSRegistry.learn — форма поиска на странице товара (реестр);
//! * FSPlanner.buildPlan — рыночный текст запроса для обновления реестра.

use once_cell::sync::Lazy;
use quickjs_rusty::Context;
use std::path::PathBuf;
use std::sync::Mutex;

/// Каталог файлов страницы: рядом с бинарником (сборка) или из репозитория.
fn web_dir() -> PathBuf {
    // сборка: web/ рядом с исполняемым файлом (build.rs кладёт туда файлы)
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let d = dir.join("web");
            if d.join("core.js").is_file() {
                return d;
            }
        }
    }
    // репозиторий: apps/helper-rs/src → apps/web
    let d = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web");
    if d.join("core.js").is_file() {
        return d;
    }
    PathBuf::from("apps/web")
}

/// Контекст quickjs с загруженными библиотеками моста.
/// Один на процесс: quickjs-контекст не потокобезопасен — все вызовы
/// сериализуются мьютексом (вызовы короткие, очередь обхода и так одна).
pub struct Js {
    ctx: Context,
}

// Safety: Js живёт в глобальном Mutex — доступ строго последовательный;
// внутри quickjs никаких других ссылок на контекст не хранится.
unsafe impl Send for Js {}

static JS: Lazy<Mutex<Js>> = Lazy::new(|| {
    let ctx = Context::builder().build().expect("quickjs-контекст не создался");
    let dir = web_dir();
    let mut prelude = String::new();
    for name in ["filter-core.js", "core.js", "bridge-lib.js", "registry.js"] {
        let src = std::fs::read_to_string(dir.join(name))
            .unwrap_or_else(|e| panic!("библиотека {}: {}", name, e));
        prelude.push_str(&src);
        prelude.push('\n');
    }
    // planner ждёт window.FilterCore и window.FSRegistry
    prelude.push_str("var window = this; window.FilterCore = FilterCore; window.FSRegistry = FSRegistry;\n");
    let planner = std::fs::read_to_string(dir.join("planner.js"))
        .unwrap_or_else(|e| panic!("planner.js: {}", e));
    prelude.push_str(&planner);
    ctx.eval(prelude.as_str(), false).expect("библиотеки моста не собрались");
    Mutex::new(Js { ctx })
});

/// Выполнить JS-выражение, вернуть строку (JSON). Ошибка JS — Err.
fn eval_json(expr: &str) -> Result<String, String> {
    let js = JS.lock().unwrap();
    let v = js.ctx.eval(expr, false).map_err(|e| format!("js: {:?}", e))?;
    v.to_string().map_err(|e| format!("js-строка: {:?}", e))
}

fn parse_ok(s: &str) -> Result<serde_json::Value, String> {
    let v: serde_json::Value = serde_json::from_str(s).map_err(|e| format!("js-json: {}", e))?;
    if v.get("ok").and_then(|x| x.as_i64()) == Some(1) {
        Ok(v)
    } else {
        Err(v.get("error").and_then(|x| x.as_str()).unwrap_or("js: не ok").to_string())
    }
}

/// Причина пустой выдачи (капча/согласие/заглушка) — та же таблица, что
/// на странице. None — маркеров нет.
pub fn detect_block(html: &str) -> Option<String> {
    let expr = format!(
        "(function(){{ try {{ return JSON.stringify({{ ok: 1, why: FSCore.detectBlock({}) || \"\" }}); }} catch (e) {{ return JSON.stringify({{ ok: 0, error: String(e && e.message || e) }}); }} }})()",
        js_str(html)
    );
    let v = parse_ok(&eval_json(&expr).ok()?).ok()?;
    let why = v.get("why")?.as_str()?;
    if why.is_empty() { None } else { Some(why.to_string()) }
}

/// Причина «ничего не найдено» (пустая выдача без антибота).
pub fn detect_empty(html: &str) -> Option<String> {
    let expr = format!(
        "(function(){{ try {{ return JSON.stringify({{ ok: 1, e: FSCore.detectEmpty({}) || null }}); }} catch (e) {{ return JSON.stringify({{ ok: 0, error: String(e && e.message || e) }}); }} }})()",
        js_str(html)
    );
    let v = parse_ok(&eval_json(&expr).ok()?).ok()?;
    v.get("e").and_then(|x| x.as_str()).map(|s| s.to_string())
}

/// Какие ссылки выдачи открыть за ценами: pickProductTargets(items, null, limit, q).
/// Возвращает список адресов (в порядке приоритета).
pub fn pick_product_targets(items: &serde_json::Value, limit: usize, q: &str) -> Vec<String> {
    let expr = format!(
        "(function(){{ try {{ var t = FSBridge.pickProductTargets({}, null, {}, {}); return JSON.stringify({{ ok: 1, urls: (t || []).map(function(x){{ return x.url; }}) }}); }} catch (e) {{ return JSON.stringify({{ ok: 0, error: String(e && e.message || e) }}); }} }})()",
        items, limit, js_str(q)
    );
    match eval_json(&expr).and_then(|s| parse_ok(&s)) {
        Ok(v) => v.get("urls").and_then(|x| x.as_array()).map(|a| {
            a.iter().filter_map(|u| u.as_str().map(String::from)).collect()
        }).unwrap_or_default(),
        Err(e) => {
            // не глотаем молча: причина пустых целей видна в журнале тестов/CI
            eprintln!("pick_product_targets: js-ошибка: {}", e);
            vec![]
        }
    }
}

/// План запроса (planner): рыночный текст для реестра, намерение, лестница.
pub fn build_plan(q: &str) -> Option<serde_json::Value> {
    let expr = format!(
        "(function(){{ try {{ var p = FSPlanner.buildPlan({}); return JSON.stringify({{ ok: 1, p: p }}); }} catch (e) {{ return JSON.stringify({{ ok: 0, error: String(e && e.message || e) }}); }} }})()",
        js_str(q)
    );
    let v = eval_json(&expr).and_then(|s| parse_ok(&s)).ok()?;
    v.get("p").cloned()
}

/// Источник по хосту адреса: FSBridge.detectSrcFromHost — тот же файл, что
/// в закладке и расширении.
pub fn detect_src_from_host(host: &str) -> Option<String> {
    let expr = format!(
        "(function(){{ try {{ var s = FSBridge.detectSrcFromHost({}); return JSON.stringify({{ ok: 1, s: s || null }}); }} catch (e) {{ return JSON.stringify({{ ok: 0, error: String(e && e.message || e) }}); }} }})()",
        js_str(host)
    );
    let v = eval_json(&expr).and_then(|s| parse_ok(&s)).ok()?;
    v.get("s").and_then(|x| x.as_str()).map(String::from)
}

/// Магазин из формы поиска (реестр): FSRegistry.learn(form, host) — вызов
/// делается на странице товара при проверке цен; здесь — для кэша выдач.
pub fn registry_learn(form: &serde_json::Value, host: &str) -> Option<serde_json::Value> {
    let expr = format!(
        "(function(){{ try {{ var r = FSRegistry.learn({}, {}); return JSON.stringify({{ ok: 1, r: r || null }}); }} catch (e) {{ return JSON.stringify({{ ok: 0, error: String(e && e.message || e) }}); }} }})()",
        serde_json::to_string(form).ok()?, js_str(host)
    );
    let v = eval_json(&expr).and_then(|s| parse_ok(&s)).ok()?;
    v.get("r").cloned()
}

/// Экранирование строки в JS-литерал (кавычки и слэши; без unicode-эскейпов —
/// русские буквы едут как есть).
fn js_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Инициализация quickjs-контекста ДО тела каждого теста: Rust-тесты
    /// бегут в нескольких потоках, QuickJS не потокобезопасен даже при
    /// создании — первая инициализация обязана закончиться до того, как
    /// второй тест войдёт в JS (в release-сборке без этого ловили гонку
    /// «Could not convert value to string»: два потока одновременно
    /// оказывались внутри создания контекста и загрузки библиотек).
    /// OnceLock::get_or_init взаимно исключает: второй поток ждёт первого.
    static INIT: std::sync::OnceLock<()> = std::sync::OnceLock::new();
    fn js_ready() {
        INIT.get_or_init(|| {
            // QuickJS-парсер (bridge-lib.js — 1300 строк) при загрузке тратит
            // много стека: тестовым потокам Rust (2 МБ в release) его не
            // хватало — stack overflow. Инициализируем JS в потоке с большим
            // стеком; OnceLock держит остальные тесты до конца инициализации.
            let t = std::thread::Builder::new()
                .name("js-init".into())
                .stack_size(64 * 1024 * 1024)
                .spawn(|| Lazy::force(&JS))
                .expect("поток js-init не создался");
            t.join().expect("инициализация quickjs упала");
        });
    }

    /// Диагностика моста: печатается в stdout теста и попадает в failures-блок.
    mod panic {
        pub fn diagnose(info: String) {
            eprintln!("js-диагностика: {}", info);
        }
    }

    #[test]
    fn detect_block_works() {
        js_ready();
        // диагностика Windows: если JS-мост не работает, показываем фактическую
        // ошибку движка — она попадёт в аннотации CI и в журнал
        let diag = eval_json("JSON.stringify({ t: typeof FSCore, d: typeof FSCore === 'object' ? typeof FSCore.detectBlock : null, n: typeof FilterCore, r: typeof FSRegistry, p: typeof FSPlanner })")
            .unwrap_or_else(|e| format!("\"js-контекст не отвечает: {}\"", e));
        panic::diagnose(diag);
        assert_eq!(
            detect_block("<html><div class='SmartCaptcha'>Подтвердите</div></html>").as_deref(),
            Some("капча (антибот) — выдача с этой сети недоступна")
        );
        assert_eq!(detect_block("<html><h1>Обычная страница</h1></html>"), None);
    }

    #[test]
    fn pick_targets_works() {
        js_ready();
        let items = serde_json::json!([
            { "url": "https://shop-1.example/products/a", "title": "Велосипед Stels", "price": 12990, "currency": "RUB" },
            { "url": "https://shop-1.example/products/b", "title": "Велосипед Forward", "price": 15990, "currency": "RUB" }
        ]);
        let urls = pick_product_targets(&items, 10, "велосипед");
        assert_eq!(urls.len(), 2);
        assert_eq!(urls[0], "https://shop-1.example/products/a");
    }

    #[test]
    fn plan_works() {
        js_ready();
        let p = build_plan("купить горный велосипед").expect("план");
        assert_eq!(p["intent"], "buy");
        assert!(p["queries"]["market"].as_str().unwrap().contains("велосипед"));
    }

    #[test]
    fn src_from_host() {
        js_ready();
        assert_eq!(detect_src_from_host("yandex.ru").as_deref(), Some("yandex"));
    }
}
