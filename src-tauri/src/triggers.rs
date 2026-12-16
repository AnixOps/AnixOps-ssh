//! Terminal triggers, alerts and their per-host rules. The frontend owns the
//! shape (`src/lib/triggers/config.ts` validates and trims it when it loads);
//! this side only keeps the JSON in the app's settings store, under its own
//! key, and refuses anything that is not an object or is unreasonably large,
//! so a bad write cannot grow the database or break the other settings.

use crate::hosts::open_store;
use serde_json::Value;

const KEY: &str = "triggers";
/// 64 global rules and a few host lists stay far below this.
const MAX_BYTES: usize = 512 * 1024;

#[tauri::command]
pub fn triggers_get() -> Result<Value, String> {
    Ok(open_store()?
        .get_setting_as::<Value>(KEY)
        .map_err(|error| error.to_string())?
        .unwrap_or(Value::Null))
}

#[tauri::command]
pub fn triggers_save(config: Value) -> Result<(), String> {
    checked(&config)?;
    open_store()?
        .set_setting_as(KEY, &config)
        .map_err(|error| error.to_string())
}

fn checked(config: &Value) -> Result<(), String> {
    if !config.is_object() {
        return Err("the trigger settings must be an object".to_owned());
    }
    let size = serde_json::to_vec(config)
        .map_err(|error| error.to_string())?
        .len();
    if size > MAX_BYTES {
        return Err("the trigger settings are too large".to_owned());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{checked, MAX_BYTES};
    use serde_json::json;

    #[test]
    fn accepts_an_object_and_refuses_the_rest() {
        assert!(checked(&json!({"version": 1, "rules": []})).is_ok());
        assert!(checked(&json!([1, 2])).is_err());
        assert!(checked(&json!("text")).is_err());
        assert!(checked(&json!(null)).is_err());
    }

    #[test]
    fn refuses_an_oversized_object() {
        let big = "x".repeat(MAX_BYTES + 1);
        assert!(checked(&json!({ "rules": big })).is_err());
    }
}
