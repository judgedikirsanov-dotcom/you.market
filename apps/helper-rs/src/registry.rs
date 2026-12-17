//! Реестр магазинов: встроенный список + найденные при запуске (обновление
//! по последнему запросу), файл registry.json — формат тот же, что у helper.js
//! (совместим с обеими версиями помощника).

use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// Встроенные магазины (первая строка реестра: магазин → поисковые адреса).
const BUILTIN: &[(&str, &str)] = &[
    ("ozon.ru", "https://www.ozon.ru/search/?text="),
    ("wildberries.ru", "https://www.wildberries.ru/catalog/0/search.aspx?search="),
    ("market.yandex.ru", "https://market.yandex.ru/search?text="),
];

#[derive(Clone)]
pub struct Store {
    pub host: String,
    pub search: String,
    pub cats: Vec<String>,
    pub kind: String,      // builtin | online
    pub src: String,       // откуда: search (форма на главной) | manual
    pub found: u64,        // когда найден
}

pub struct Registry {
    pub stores: Vec<Store>,
    pub region: String,
    pub refreshed_at: u64,   // 0 — ещё не обновляли
    pub refreshing: bool,
    path: PathBuf,
}

impl Registry {
    pub fn load(dir: &Path) -> Result<Registry, String> {
        let path = dir.join("registry.json");
        let mut r = Registry { stores: vec![], region: String::new(), refreshed_at: 0, refreshing: false, path };
        for (host, search) in BUILTIN {
            r.stores.push(Store { host: host.to_string(), search: search.to_string(), cats: vec![], kind: "builtin".into(), src: "manual".into(), found: 0 });
        }
        if let Ok(text) = std::fs::read_to_string(&r.path) {
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                r.region = v.get("region").and_then(|x| x.as_str()).unwrap_or("").to_string();
                r.refreshed_at = v.get("refreshedAt").and_then(|x| x.as_u64()).unwrap_or(0);
                if let Some(list) = v.get("stores").and_then(|x| x.as_array()) {
                    r.stores = list.iter().filter_map(|s| {
                        Some(Store {
                            host: s.get("host")?.as_str()?.to_string(),
                            search: s.get("search").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                            cats: s.get("cats").and_then(|x| x.as_array()).map(|a| a.iter().filter_map(|c| c.as_str().map(String::from)).collect()).unwrap_or_default(),
                            kind: s.get("kind").and_then(|x| x.as_str()).unwrap_or("online").to_string(),
                            src: s.get("src").and_then(|x| x.as_str()).unwrap_or("search").to_string(),
                            found: s.get("found").and_then(|x| x.as_u64()).unwrap_or(0),
                        })
                    }).collect();
                }
            }
        }
        Ok(r)
    }

    pub fn save(&self) {
        let stores: Vec<Value> = self.stores.iter().map(|s| json!({
            "host": s.host, "search": s.search, "cats": s.cats, "kind": s.kind, "src": s.src, "found": s.found
        })).collect();
        if let Ok(t) = serde_json::to_string(&json!({
            "v": 1, "region": self.region, "refreshedAt": self.refreshed_at, "stores": stores
        })) { let _ = std::fs::write(&self.path, t); }
    }

    /// Сводка для /ping и полный список для /registry (registryView/registryFull).
    pub fn view(&self) -> Value {
        json!({
            "total": self.stores.len(),
            "builtin": self.stores.iter().filter(|s| s.kind == "builtin").count(),
            "discovered": self.stores.iter().filter(|s| s.kind != "builtin").count(),
            "refreshing": self.refreshing,
            "refreshedAt": self.refreshed_at,
            "region": self.region,
        })
    }

    pub fn full(&self) -> Value {
        json!({
            "v": 1, "region": self.region, "refreshedAt": self.refreshed_at,
            "stores": self.stores.iter().map(|s| json!({
                "host": s.host, "search": s.search, "cats": s.cats, "kind": s.kind, "src": s.src, "found": s.found
            })).collect::<Vec<_>>()
        })
    }

    /// Узнать магазин по хосту (есть ли он в реестре).
    pub fn has(&self, host: &str) -> bool {
        self.stores.iter().any(|s| s.host == host)
    }

    /// Добавить/обновить магазин (форма поиска найдена на странице товара).
    pub fn learn(&mut self, host: &str, search: &str, cats: Vec<String>) {
        if let Some(s) = self.stores.iter_mut().find(|s| s.host == host) {
            if s.search.is_empty() && !search.is_empty() {
                s.search = search.to_string();
            }
            if !cats.is_empty() { s.cats = cats; }
            return;
        }
        self.stores.push(Store { host: host.to_string(), search: search.to_string(), cats, kind: "online".into(), src: "search".into(), found: crate::crawl::now_ms() });
    }

    /// Свежий ли реестр (обновление раз в 7 дней).
    pub fn stale(&self) -> bool {
        self.refreshed_at == 0 || crate::crawl::now_ms().saturating_sub(self.refreshed_at) > 7 * 24 * 3600 * 1000
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_loaded_and_saved() {
        let dir = tempfile::tempdir().unwrap();
        let mut r = Registry::load(dir.path()).unwrap();
        assert!(r.stores.len() >= 3);
        r.learn("shop-9.example", "https://shop-9.example/search?q=", vec!["велосипеды".into()]);
        r.save();
        let r2 = Registry::load(dir.path()).unwrap();
        assert!(r2.stores.iter().any(|s| s.host == "shop-9.example"));
        assert!(r2.view()["discovered"].as_u64().unwrap() >= 1);
    }
}
