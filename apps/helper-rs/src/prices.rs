//! История цен: локальные наблюдения (цена + дата, дедуп 10 минут) и снимки
//! Internet Archive (CDX API) — файлы prices.json / archive.json, форматы те
//! же, что у helper.js (appendPrice/view/refreshArchive).

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

const PRICE_KEEP: usize = 40;          // точек на адрес
const PRICE_URLS: usize = 4000;        // адресов всего
const ARCHIVE_LIMIT: usize = 24;       // снимков на адрес
const ARCHIVE_TTL_MS: u64 = 7 * 24 * 3600 * 1000;
const ARCHIVE_RETRY_MS: u64 = 12 * 3600 * 1000;

pub struct PriceHistory {
    /// адрес → [(ts, цена)]
    prices: HashMap<String, Vec<(u64, f64)>>,
    order: Vec<String>,
    /// адрес → (ts проверки, снимки или null при ошибке)
    archive: HashMap<String, (u64, Option<Vec<Value>>)>,
    dir: PathBuf,
}

impl PriceHistory {
    pub fn load(dir: &Path) -> Result<PriceHistory, String> {
        let mut p = PriceHistory { prices: HashMap::new(), order: vec![], archive: HashMap::new(), dir: dir.to_path_buf() };
        if let Ok(t) = std::fs::read_to_string(dir.join("prices.json")) {
            if let Ok(v) = serde_json::from_str::<Value>(&t) {
                if let Some(map) = v.as_object() {
                    for (url, arr) in map {
                        if let Some(list) = arr.as_array() {
                            let pts: Vec<(u64, f64)> = list.iter().filter_map(|e| Some((
                                e.get("ts")?.as_u64()?, e.get("price")?.as_f64()?,
                            ))).collect();
                            p.order.push(url.clone());
                            p.prices.insert(url.clone(), pts);
                        }
                    }
                }
            }
        }
        if let Ok(t) = std::fs::read_to_string(dir.join("archive.json")) {
            if let Ok(v) = serde_json::from_str::<Value>(&t) {
                if let Some(map) = v.as_object() {
                    for (url, e) in map {
                        p.archive.insert(url.clone(), (
                            e.get("ts").and_then(|x| x.as_u64()).unwrap_or(0),
                            e.get("shots").and_then(|x| x.as_array()).cloned(),
                        ));
                    }
                }
            }
        }
        Ok(p)
    }

    fn save_prices(&self) {
        let m: serde_json::Map<String, Value> = self.prices.iter()
            .map(|(url, pts)| (url.clone(), json!(pts.iter().map(|(ts, p)| json!({ "ts": ts, "price": p })).collect::<Vec<_>>())))
            .collect();
        if let Ok(t) = serde_json::to_string(&Value::Object(m)) {
            let _ = std::fs::write(self.dir.join("prices.json"), t);
        }
    }

    fn save_archive(&self) {
        let m: serde_json::Map<String, Value> = self.archive.iter()
            .map(|(url, (ts, shots))| (url.clone(), json!({ "ts": ts, "shots": shots.clone().unwrap_or_default() })))
            .collect();
        if let Ok(t) = serde_json::to_string(&Value::Object(m)) {
            let _ = std::fs::write(self.dir.join("archive.json"), t);
        }
    }

    /// Записать наблюдение цены (дедуп: не чаще, чем раз в 10 минут).
    pub fn append(&mut self, url: &str, price: f64) {
        let now = crate::crawl::now_ms();
        let pts = self.prices.entry(url.to_string()).or_insert_with(|| {
            self.order.push(url.to_string());
            vec![]
        });
        if pts.last().map(|(ts, _)| now.saturating_sub(*ts) < 10 * 60 * 1000).unwrap_or(false) {
            if let Some(last) = pts.last_mut() { last.1 = price; }   // точка того же наблюдения
            return;
        }
        pts.push((now, price));
        if pts.len() > PRICE_KEEP { pts.drain(0..pts.len() - PRICE_KEEP); }
        if self.order.len() > PRICE_URLS {
            let old = self.order.remove(0);
            self.prices.remove(&old);
        }
        self.save_prices();
    }

    /// Ответ GET /history?url= — локальные точки + снимки архива.
    /// Снимки старше 7 дней обновляются в фоне (ошибка — повтор через 12 ч).
    pub fn view(&mut self, url: &str) -> Value {
        let now = crate::crawl::now_ms();
        let local: Vec<Value> = self.prices.get(url).map(|pts| {
            pts.iter().map(|(ts, p)| json!({ "ts": ts, "price": p })).collect()
        }).unwrap_or_default();
        let need_archive = match self.archive.get(url) {
            None => true,
            Some((ts, shots)) => {
                (shots.is_none() && now.saturating_sub(*ts) > ARCHIVE_RETRY_MS)
                    || (shots.is_some() && now.saturating_sub(*ts) > ARCHIVE_TTL_MS)
            }
        };
        let mut archive_state = "fresh".to_string();
        let mut archive_shots: Option<Vec<Value>> = None;
        if need_archive {
            match fetch_archive(url) {
                Ok(shots) => {
                    archive_state = if shots.is_empty() { "empty".into() } else { "fresh".into() };
                    archive_shots = Some(shots.clone());
                    self.archive.insert(url.to_string(), (now, Some(shots)));
                    self.save_archive();
                }
                Err(_) => {
                    archive_state = "error".into();
                    self.archive.insert(url.to_string(), (now, None));
                    self.save_archive();
                }
            }
        } else {
            archive_shots = self.archive.get(url).and_then(|(_, s)| s.clone());
            if archive_shots.is_none() {
                archive_state = "error".into();
            }
        }
        json!({
            "url": url,
            "key": url_key(url),
            "local": local,
            "archive": archive_shots.unwrap_or_default(),
            "archiveState": archive_state,
            "error": if archive_state == "error" { json!("архив недоступен — попробуйте ещё раз позже") } else { Value::Null },
        })
    }
}

/// Ключ адреса для архива (urlKey в bridge-lib): без схемы и www.
fn url_key(url: &str) -> String {
    let s = url.split("//").nth(1).unwrap_or(url);
    let s = s.trim_start_matches("www.");
    s.split('?').next().unwrap_or(s).to_string()
}

/// Internet Archive CDX: снимки страницы (timestamp, статус).
fn fetch_archive(url: &str) -> Result<Vec<Value>, String> {
    let api = format!("https://web.archive.org/cdx/search/cdx?url={}&output=json&filter=statuscode:200&collapse=timestamp:6&limit={}", url, ARCHIVE_LIMIT);
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(20))
        .user_agent("you.market helper (цены: история)")
        .build();
    let resp = agent.get(&api).call().map_err(|e| e.to_string())?;
    let body = resp.into_string().map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let rows = v.as_array().ok_or("архив вернул не список")?;
    // первая строка — заголовки колонок [url, timestamp, mimetype, statuscode, digest, length]
    let mut shots = vec![];
    for row in rows.iter().skip(1) {
        if let Some(arr) = row.as_array() {
            if arr.len() >= 2 {
                let ts = arr[1].as_str().unwrap_or("");
                shots.push(json!({
                    "ts": ts,
                    "url": format!("https://web.archive.org/web/{}/{}", ts, url),
                }));
            }
        }
    }
    Ok(shots)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_dedup_and_view() {
        let dir = tempfile::tempdir().unwrap();
        let mut p = PriceHistory::load(dir.path()).unwrap();
        p.append("https://shop.example/a", 12990.0);
        p.append("https://shop.example/a", 12990.0);   // дедуп 10 мин
        assert_eq!(p.prices["https://shop.example/a"].len(), 1);
        // архив недоступен в тестах — view не должен падать
        let v = p.view("https://shop.example/a");
        assert_eq!(v["local"].as_array().unwrap().len(), 1);
    }
}
