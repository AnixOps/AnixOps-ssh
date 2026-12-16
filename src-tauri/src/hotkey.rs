//! The hotkey window (iTerm2): one system-wide shortcut that shows the app
//! with its terminal focused, and hides it when pressed again while it has
//! the focus. Registered here, in Rust, because the shortcut must still work
//! while the window is hidden (a hidden web view may not run its scripts).
//! Desktop only; Android and iOS have no global shortcuts.

use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// The window the shortcut controls.
const MAIN_WINDOW: &str = "main";

/// Longest accelerator text accepted, so a bad value cannot grow without bound.
const MAX_ACCELERATOR: usize = 64;

/// What the window should do when the shortcut is pressed.
#[derive(Debug, PartialEq, Eq)]
enum Toggle {
    Hide,
    Show,
}

/// Hide only a window that is on screen and has the focus; anything else
/// (hidden, minimised, behind another window) comes to the front.
fn decide(visible: bool, minimized: bool, focused: bool) -> Toggle {
    if visible && !minimized && focused {
        Toggle::Hide
    } else {
        Toggle::Show
    }
}

fn parse(text: &str) -> Result<Shortcut, String> {
    let text = text.trim();
    if text.is_empty() || text.len() > MAX_ACCELERATOR {
        return Err("the shortcut is empty or too long".to_owned());
    }
    text.parse::<Shortcut>()
        .map_err(|error| format!("not a valid shortcut: {error}"))
}

fn toggle(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    let state = decide(
        window.is_visible().unwrap_or(false),
        window.is_minimized().unwrap_or(false),
        window.is_focused().unwrap_or(false),
    );
    match state {
        Toggle::Hide => {
            let _ = window.hide();
        }
        Toggle::Show => {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            // The page puts the keyboard back in the active terminal.
            let _ = app.emit("hotkey-window-shown", ());
        }
    }
}

/// Registers `shortcut` as the hotkey (replacing the previous one), or
/// removes it with `None`. An error says why: the text does not parse, or
/// another program already holds the shortcut.
#[tauri::command]
pub fn hotkey_window_apply(app: AppHandle, shortcut: Option<String>) -> Result<(), String> {
    let global = app.global_shortcut();
    // Parse first, so a bad value never costs the shortcut that works.
    let parsed = shortcut.as_deref().map(parse).transpose()?;
    global.unregister_all().map_err(|error| error.to_string())?;
    if let Some(parsed) = parsed {
        global
            .on_shortcut(parsed, |app, _, event| {
                if event.state() == ShortcutState::Pressed {
                    toggle(app);
                }
            })
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hides_only_a_focused_visible_window() {
        assert_eq!(decide(true, false, true), Toggle::Hide);
        assert_eq!(decide(true, false, false), Toggle::Show);
        assert_eq!(decide(false, false, false), Toggle::Show);
        assert_eq!(decide(true, true, true), Toggle::Show);
    }

    #[test]
    fn parses_what_the_settings_page_writes() {
        for text in [
            "Ctrl+Backquote",
            "Alt+Space",
            "Ctrl+Shift+Space",
            "Super+Shift+K",
            "Ctrl+F12",
            "Alt+ArrowUp",
        ] {
            assert!(parse(text).is_ok(), "{text}");
        }
    }

    #[test]
    fn refuses_empty_long_and_malformed_text() {
        assert!(parse("").is_err());
        assert!(parse("   ").is_err());
        assert!(parse(&"A+".repeat(40)).is_err());
        assert!(parse("Ctrl+").is_err());
        assert!(parse("Banana+K").is_err());
    }
}
