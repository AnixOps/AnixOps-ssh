//! Leftovers of features that were removed.
//!
//! The built-in "Ask AI" (an API endpoint and a vault-sealed API key per
//! provider) was removed in favour of the MCP server: AI clients connect to
//! the app, the app no longer calls any AI provider. Upgrading clears what the
//! old feature stored, once.

use crate::error::Result;
use crate::store::Store;

/// Marks that the AI settings were cleared, so the scan runs once.
pub const AI_PURGED_MARKER: &str = "legacy_ai_purged";

/// The AI provider settings.
const AI_SETTINGS_KEY: &str = "ai";
/// Prefix of the vault-sealed API key slots (`ai_key.anthropic`, ...).
const AI_KEY_PREFIX: &str = "ai_key.";

/// Deletes the stored AI settings and every sealed AI key slot, once.
/// Returns how many entries were removed; `0` also when it ran before.
///
/// Best effort by design: the caller ignores an error and the next start
/// tries again, because the marker is written only after every deletion
/// worked.
pub fn purge_legacy_ai(store: &Store) -> Result<usize> {
    if store.get_setting(AI_PURGED_MARKER)?.is_some() {
        return Ok(0);
    }
    let mut removed = 0;
    for key in store.list_settings()?.into_keys() {
        if (key == AI_SETTINGS_KEY || key.starts_with(AI_KEY_PREFIX))
            && store.delete_setting(&key)?
        {
            removed += 1;
        }
    }
    store.set_setting(AI_PURGED_MARKER, &serde_json::Value::Bool(true))?;
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::PlaintextForTests;
    use serde_json::json;
    use std::sync::Arc;

    fn store() -> Store {
        Store::open_in_memory("dev", Arc::new(PlaintextForTests)).unwrap()
    }

    #[test]
    fn removes_the_ai_settings_and_every_sealed_key_once() {
        let store = store();
        store.set_setting("ai", &json!({"enabled": true})).unwrap();
        for provider in ["anthropic", "openai", "ollama", "future"] {
            store
                .set_setting(&format!("ai_key.{provider}"), &json!("SEALED"))
                .unwrap();
        }
        store.set_setting("theme", &json!("dark")).unwrap();
        store.set_setting("aimed", &json!(1)).unwrap();

        assert_eq!(purge_legacy_ai(&store).unwrap(), 5);
        let left = store.list_settings().unwrap();
        let keys: Vec<&str> = left.keys().map(String::as_str).collect();
        assert_eq!(keys, ["aimed", AI_PURGED_MARKER, "theme"]);

        // A later start does nothing, even if a key shows up again (for
        // example from a downgrade and a second upgrade it is not touched).
        store.set_setting("ai_key.anthropic", &json!("X")).unwrap();
        assert_eq!(purge_legacy_ai(&store).unwrap(), 0);
        assert!(store.get_setting("ai_key.anthropic").unwrap().is_some());
    }

    #[test]
    fn a_clean_database_only_gets_the_marker() {
        let store = store();
        assert_eq!(purge_legacy_ai(&store).unwrap(), 0);
        assert!(store.get_setting(AI_PURGED_MARKER).unwrap().is_some());
        assert_eq!(purge_legacy_ai(&store).unwrap(), 0);
    }
}
