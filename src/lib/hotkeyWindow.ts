/* The hotkey window (iTerm2): one system-wide shortcut that brings the app
   forward with the terminal focused, and hides it when pressed again while
   it has the focus. The shortcut is registered by the Rust side
   (src-tauri/src/hotkey.rs, desktop only); this file turns key presses into
   the accelerator text it takes, checks the choice, and tells the backend. */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import { isTauri } from "./backend";
import { t } from "./i18n";
import { isMobileShell } from "./platform";
import { onSettings, settings } from "./settings";
import { acceleratorLabel, checkShortcut, type ShortcutProblem } from "./hotkeyShortcut";

export function problemText(problem: ShortcutProblem): string {
  switch (problem) {
    case "empty":
      return t.hotkeyWindowNeedsShortcut;
    case "malformed":
      return t.hotkeyWindowMalformed;
    case "needs-modifier":
      return t.hotkeyWindowNeedsModifier;
    case "ctrl-alt":
      return t.hotkeyWindowCtrlAlt;
    case "app-shortcut":
      return t.hotkeyWindowAppShortcut;
  }
}

/* Telling the backend. */

export type HotkeyStatus = { state: "off" } | { state: "on"; shortcut: string } | { state: "error"; message: string };

let status: HotkeyStatus = { state: "off" };
const listeners = new Set<() => void>();
const publish = (next: HotkeyStatus) => {
  status = next;
  for (const listener of listeners) listener();
};

export function useHotkeyStatus(): HotkeyStatus {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => status,
  );
}

let applied = "";
let generation = 0;

/** Registers (or removes) the shortcut for what the settings say now. */
export async function applyHotkeyWindow(enabled: boolean, shortcut: string): Promise<void> {
  const wanted = enabled ? shortcut : "";
  if (wanted === applied && status.state !== "error") return;
  const mine = ++generation;
  if (!wanted) {
    applied = "";
    if (isTauri && !isMobileShell()) await invoke("hotkey_window_apply", { shortcut: null }).catch(console.error);
    if (mine === generation) publish({ state: "off" });
    return;
  }
  const problem = checkShortcut(wanted);
  if (problem) {
    publish({ state: "error", message: problemText(problem) });
    return;
  }
  if (!isTauri || isMobileShell()) {
    // The preview and phones have no system-wide shortcuts; the choice is kept.
    publish({ state: "on", shortcut: wanted });
    return;
  }
  try {
    await invoke("hotkey_window_apply", { shortcut: wanted });
    if (mine !== generation) return;
    applied = wanted;
    publish({ state: "on", shortcut: wanted });
  } catch (reason) {
    if (mine !== generation) return;
    applied = "";
    publish({ state: "error", message: t.hotkeyWindowTaken.replace("{shortcut}", acceleratorLabel(wanted, /Mac/.test(navigator.platform))).replace("{reason}", String(reason)) });
  }
}

/** Follows the settings; call once after they are loaded. `onShown` runs when the hotkey brought the window forward. */
export function startHotkeyWindow(onShown: () => void): () => void {
  const sync = () => void applyHotkeyWindow(settings().hotkeyWindowEnabled, settings().hotkeyWindowShortcut);
  sync();
  const stop = onSettings(sync);
  let unlisten: (() => void) | null = null;
  let stopped = false;
  if (isTauri && !isMobileShell()) {
    void listen("hotkey-window-shown", onShown).then((fn) => {
      if (stopped) fn();
      else unlisten = fn;
    });
  }
  return () => {
    stopped = true;
    stop();
    unlisten?.();
  };
}
