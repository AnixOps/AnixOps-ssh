//! The activity log: what AI clients did, kept in memory only.

use serde::Serialize;
use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_ENTRIES: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    /// A read tool, or an act tool the user or the level allowed.
    Allowed,
    Denied,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub time_ms: u64,
    /// Empty when the client did not name itself.
    pub client: String,
    pub tool: String,
    pub host: Option<String>,
    pub verdict: Verdict,
    /// `ok`, or a short reason (`read_only`, `declined`, `timeout`, `error`).
    pub result: String,
}

#[derive(Default)]
pub struct ActivityLog {
    entries: Mutex<VecDeque<Activity>>,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl ActivityLog {
    pub fn push(&self, entry: Activity) {
        let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        if entries.len() >= MAX_ENTRIES {
            entries.pop_front();
        }
        entries.push_back(entry);
    }

    /// Newest first.
    pub fn list(&self) -> Vec<Activity> {
        let entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        entries.iter().rev().cloned().collect()
    }

    pub fn clear(&self) {
        self.entries
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_last_200_newest_first_and_clears() {
        let log = ActivityLog::default();
        for i in 0..250 {
            log.push(Activity {
                time_ms: i,
                client: String::new(),
                tool: "list_hosts".into(),
                host: None,
                verdict: Verdict::Allowed,
                result: "ok".into(),
            });
        }
        let list = log.list();
        assert_eq!(list.len(), MAX_ENTRIES);
        assert_eq!(list[0].time_ms, 249);
        assert_eq!(list[199].time_ms, 50);
        log.clear();
        assert!(log.list().is_empty());
    }
}
