use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const MAX_HISTORY_ENTRIES: usize = 500;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    pub timestamp_ms: u64,
    pub file_name: String,
    pub input_path: String,
    #[serde(default)]
    pub output_path: Option<String>,
    pub source_format: String,
    pub target_format: String,
    pub category: String,
    pub status: String,
    pub input_bytes: u64,
    #[serde(default)]
    pub output_bytes: Option<u64>,
    #[serde(default)]
    pub elapsed_ms: Option<u64>,
    #[serde(default)]
    pub engine_used: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub preset_title: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub options_override: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntryView {
    #[serde(flatten)]
    pub entry: HistoryEntry,
    pub output_exists: bool,
    pub input_exists: bool,
}

#[derive(Debug, Serialize, Deserialize)]
struct HistoryFilePayload {
    version: u32,
    entries: Vec<HistoryEntry>,
}

struct HistoryStoreInner {
    file_path: PathBuf,
    entries: Vec<HistoryEntry>,
    loaded: bool,
}

pub struct HistoryStore {
    inner: Mutex<HistoryStoreInner>,
}

fn path_exists_non_empty(path: Option<&str>) -> bool {
    match path {
        Some(p) if !p.trim().is_empty() => Path::new(p).exists(),
        _ => false,
    }
}

fn to_view(entry: &HistoryEntry) -> HistoryEntryView {
    HistoryEntryView {
        output_exists: path_exists_non_empty(entry.output_path.as_deref()),
        input_exists: path_exists_non_empty(Some(entry.input_path.as_str())),
        entry: entry.clone(),
    }
}

impl HistoryStoreInner {
    fn ensure_loaded(&mut self) {
        if self.loaded {
            return;
        }
        self.loaded = true;

        let raw = match fs::read_to_string(&self.file_path) {
            Ok(content) => content,
            Err(_) => {
                self.entries = Vec::new();
                return;
            }
        };

        if raw.trim().is_empty() {
            self.entries = Vec::new();
            return;
        }

        if let Ok(payload) = serde_json::from_str::<HistoryFilePayload>(&raw) {
            let mut entries = payload.entries;
            entries.truncate(MAX_HISTORY_ENTRIES);
            self.entries = entries;
            return;
        }

        if let Ok(mut entries) = serde_json::from_str::<Vec<HistoryEntry>>(&raw) {
            entries.truncate(MAX_HISTORY_ENTRIES);
            self.entries = entries;
            return;
        }

        // Corrupted JSON: back up best-effort and reset cleanly
        let backup_path = self.file_path.with_extension("corrupt.json");
        let _ = fs::rename(&self.file_path, backup_path);
        self.entries = Vec::new();
    }

    fn persist_atomic(&self) -> Result<(), String> {
        if let Some(parent) = self.file_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Impossibile creare directory cronologia: {e}"))?;
        }

        let payload = HistoryFilePayload {
            version: 1,
            entries: self.entries.clone(),
        };
        let bytes = serde_json::to_vec(&payload)
            .map_err(|e| format!("Errore serializzazione cronologia: {e}"))?;

        let tmp_path = self.file_path.with_extension("json.tmp");
        fs::write(&tmp_path, &bytes)
            .map_err(|e| format!("Impossibile scrivere file temporaneo cronologia: {e}"))?;

        if fs::rename(&tmp_path, &self.file_path).is_err() {
            let _ = fs::remove_file(&tmp_path);
            fs::write(&self.file_path, &bytes)
                .map_err(|e| format!("Impossibile salvare cronologia: {e}"))?;
        }

        Ok(())
    }
}

impl HistoryStore {
    pub fn new(file_path: PathBuf) -> Self {
        Self {
            inner: Mutex::new(HistoryStoreInner {
                file_path,
                entries: Vec::new(),
                loaded: false,
            }),
        }
    }

    pub fn list(&self) -> Vec<HistoryEntryView> {
        let entries = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.ensure_loaded();
            guard.entries.clone()
        };
        entries.iter().map(to_view).collect()
    }

    pub fn append(&self, entry: HistoryEntry) -> Result<HistoryEntryView, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.ensure_loaded();
        guard.entries.retain(|existing| existing.id != entry.id);
        guard.entries.insert(0, entry.clone());
        if guard.entries.len() > MAX_HISTORY_ENTRIES {
            guard.entries.truncate(MAX_HISTORY_ENTRIES);
        }
        guard.persist_atomic()?;
        drop(guard);
        Ok(to_view(&entry))
    }

    pub fn delete(&self, id: &str) -> Result<bool, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.ensure_loaded();
        let before = guard.entries.len();
        guard.entries.retain(|e| e.id != id);
        let removed = guard.entries.len() != before;
        if removed {
            guard.persist_atomic()?;
        }
        Ok(removed)
    }

    pub fn clear(&self, mode: Option<&str>) -> Result<usize, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.ensure_loaded();
        let before = guard.entries.len();

        match mode.unwrap_or("all") {
            "errors" => {
                guard.entries.retain(|e| e.status != "error");
            }
            "missing" => {
                guard.entries.retain(|e| {
                    if e.status == "error" {
                        return true;
                    }
                    path_exists_non_empty(e.output_path.as_deref())
                });
            }
            _ => {
                guard.entries.clear();
            }
        }

        let removed = before.saturating_sub(guard.entries.len());
        if removed > 0 {
            guard.persist_atomic()?;
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_test_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "omniconverter-history-test-{tag}-{}-{nanos}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    fn sample_entry(id: &str, status: &str, output_path: Option<String>) -> HistoryEntry {
        HistoryEntry {
            id: id.to_string(),
            timestamp_ms: 1_700_000_000_000,
            file_name: format!("{id}.png"),
            input_path: format!("/tmp/{id}.png"),
            output_path,
            source_format: "png".to_string(),
            target_format: "webp".to_string(),
            category: "image".to_string(),
            status: status.to_string(),
            input_bytes: 1024,
            output_bytes: Some(512),
            elapsed_ms: Some(42),
            engine_used: Some("Core Rust".to_string()),
            source: Some("manual".to_string()),
            preset_title: None,
            error_message: if status == "error" {
                Some("Errore test".to_string())
            } else {
                None
            },
            options_override: None,
        }
    }

    #[test]
    fn test_append_order_and_persistence() {
        let dir = unique_test_dir("persist");
        let file_path = dir.join("history.json");

        let store = HistoryStore::new(file_path.clone());
        store
            .append(sample_entry("h1", "done", None))
            .expect("append h1");
        store
            .append(sample_entry("h2", "done", None))
            .expect("append h2");

        // Reload from disk in a fresh store instance
        let reloaded = HistoryStore::new(file_path);
        let items = reloaded.list();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].entry.id, "h2");
        assert_eq!(items[1].entry.id, "h1");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_cap_at_max_entries() {
        let dir = unique_test_dir("cap");
        let file_path = dir.join("history.json");
        let store = HistoryStore::new(file_path);

        for i in 0..(MAX_HISTORY_ENTRIES + 15) {
            store
                .append(sample_entry(&format!("e-{i}"), "done", None))
                .expect("append");
        }

        let items = store.list();
        assert_eq!(items.len(), MAX_HISTORY_ENTRIES);
        assert_eq!(
            items[0].entry.id,
            format!("e-{}", MAX_HISTORY_ENTRIES + 14)
        );
        assert_eq!(items[MAX_HISTORY_ENTRIES - 1].entry.id, "e-15");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_delete_and_clear_modes() {
        let dir = unique_test_dir("clear");
        let file_path = dir.join("history.json");
        let existing_out = dir.join("existing.webp");
        fs::write(&existing_out, b"webp-bytes").expect("write existing output");

        let store = HistoryStore::new(file_path);
        store
            .append(sample_entry(
                "ok-existing",
                "done",
                Some(existing_out.to_string_lossy().to_string()),
            ))
            .expect("append ok-existing");
        store
            .append(sample_entry(
                "ok-missing",
                "done",
                Some(dir.join("does-not-exist.webp").to_string_lossy().to_string()),
            ))
            .expect("append ok-missing");
        store
            .append(sample_entry("err-1", "error", None))
            .expect("append err-1");

        let list = store.list();
        assert_eq!(list.len(), 3);
        let existing_view = list.iter().find(|v| v.entry.id == "ok-existing").unwrap();
        assert!(existing_view.output_exists);
        let missing_view = list.iter().find(|v| v.entry.id == "ok-missing").unwrap();
        assert!(!missing_view.output_exists);

        // Clear missing only
        let removed_missing = store.clear(Some("missing")).expect("clear missing");
        assert_eq!(removed_missing, 1);
        assert_eq!(store.list().len(), 2);

        // Clear errors only
        let removed_err = store.clear(Some("errors")).expect("clear errors");
        assert_eq!(removed_err, 1);
        assert_eq!(store.list().len(), 1);

        // Delete single remaining item
        assert!(store.delete("ok-existing").expect("delete"));
        assert!(!store.delete("ok-existing").expect("delete missing id"));
        assert!(store.list().is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_corrupt_json_graceful_recovery() {
        let dir = unique_test_dir("corrupt");
        let file_path = dir.join("history.json");
        fs::write(&file_path, "{ not valid json !!!").expect("write corrupt");

        let store = HistoryStore::new(file_path.clone());
        assert!(store.list().is_empty());
        assert!(file_path.with_extension("corrupt.json").exists());

        store
            .append(sample_entry("fresh", "done", None))
            .expect("append after recovery");
        assert_eq!(store.list().len(), 1);

        let _ = fs::remove_dir_all(&dir);
    }
}
