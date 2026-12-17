//! История: последние 30 запросов (подсказки-чипы на странице) и статистика
//! источников (engines: ok/err/block) — файл history.json, формат тот же,
//! что у helper.js (loadHistory/saveHistory/recordHistory).

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub struct History {
    pub q: Vec<(u64, String)>,                       // (ts, текст)
    pub eng: BTreeMap<String, EngineStat>,           // id источника → статистика
    path: PathBuf,
}

#[derive(Clone, Default)]
pub struct EngineStat { pub ok: u64, pub err: u64, pub block: u64 }

impl History {
    pub fn load(dir: &Path) -> Result<History, String> {
        let path = dir.join("history.json");
        let mut h = History { q: vec![], eng: BTreeMap::new(), path };
        if let Ok(text) = std::fs::read_to_string(&h.path) {
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                if let Some(list) = v.get("q").and_then(|x| x.as_array()) {
                    h.q = list.iter().filter_map(|e| Some((
                        e.get("ts")?.as_u64()?,
                        e.get("text")?.as_str()?.to_string(),
                    ))).collect();
                }
                if let Some(eng) = v.get("eng").and_then(|x| x.as_object()) {
                    for (id, st) in eng {
                        h.eng.insert(id.clone(), EngineStat {
                            ok: st.get("ok").and_then(|x| x.as_u64()).unwrap_or(0),
                            err: st.get("err").and_then(|x| x.as_u64()).unwrap_or(0),
                            block: st.get("block").and_then(|x| x.as_u64()).unwrap_or(0),
                        });
                    }
                }
            }
        }
        Ok(h)
    }

    pub fn save(&self) {
        let q: Vec<Value> = self.q.iter().map(|(ts, t)| json!({ "ts": ts, "text": t })).collect();
        let eng: serde_json::Map<String, Value> = self.eng.iter()
            .map(|(id, s)| (id.clone(), json!({ "ok": s.ok, "err": s.err, "block": s.block })))
            .collect();
        if let Ok(t) = serde_json::to_string(&json!({ "q": q, "eng": eng })) {
            let _ = std::fs::write(&self.path, t);
        }
    }

    /// Записать поиск: текст наверх (дубли схлопываются), максимум 30.
    pub fn record(&mut self, text: &str) {
        self.q.retain(|(_, t)| t != text);
        self.q.insert(0, (crate::crawl::now_ms(), text.to_string()));
        if self.q.len() > 30 {
            self.q.truncate(30);
        }
        self.save();
    }

    /// Последний запрос (тема обновления реестра) или None.
    pub fn last(&self) -> Option<String> {
        self.q.first().map(|(_, t)| t.clone())
    }

    /// Подсказки для /ping (последние 8).
    pub fn hints(&self) -> Vec<Value> {
        self.q.iter().take(8).map(|(ts, t)| json!({ "ts": ts, "text": t })).collect()
    }

    /// Статистика источников для /ping.
    pub fn engines(&self) -> Value {
        let m: serde_json::Map<String, Value> = self.eng.iter()
            .map(|(id, s)| (id.clone(), json!({ "ok": s.ok, "err": s.err, "block": s.block })))
            .collect();
        m.into()
    }

    /// Засчитать отчёт источника (verify = встретилась капча).
    pub fn count(&mut self, id: &str, state: &str) {
        let e = self.eng.entry(id.to_string()).or_default();
        match state {
            "ok" => e.ok += 1,
            "verify" => e.block += 1,
            _ => e.err += 1,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_and_stats() {
        let dir = tempfile::tempdir().unwrap();
        let mut h = History::load(dir.path()).unwrap();
        h.record("купить велосипед");
        h.record("купить самокат");
        h.record("купить велосипед");
        assert_eq!(h.last().as_deref(), Some("купить велосипед"));
        h.count("yandex", "ok");
        h.count("yandex", "verify");
        h.count("ozon", "err");
        h.save();
        let h2 = History::load(dir.path()).unwrap();
        assert_eq!(h2.q.len(), 2);
        assert_eq!(h2.engines()["yandex"]["ok"], 1);
        assert_eq!(h2.engines()["yandex"]["block"], 1);
    }
}
