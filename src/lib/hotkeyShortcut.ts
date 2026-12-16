/* The hotkey shortcut as text: turning a key press into the accelerator the
   backend parses ("Ctrl+Shift+Space"), checking the choice, and writing it
   the way the platform does. No browser or backend needed, so it is tested. */

import { shortcutTable } from "./shortcutTable";

export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "OS", "Super"]);

/** `KeyboardEvent.code` names the key does not change with the layout, and are what the backend parses. */
function keyName(event: KeyLike): string | null {
  const code = event.code ?? "";
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1\d|2[0-4])$/.test(code)) return code;
  const named: Record<string, string> = {
    Space: "Space",
    Backquote: "Backquote",
    Minus: "Minus",
    Equal: "Equal",
    BracketLeft: "BracketLeft",
    BracketRight: "BracketRight",
    Backslash: "Backslash",
    Semicolon: "Semicolon",
    Quote: "Quote",
    Comma: "Comma",
    Period: "Period",
    Slash: "Slash",
    Enter: "Enter",
    Tab: "Tab",
    ArrowUp: "ArrowUp",
    ArrowDown: "ArrowDown",
    ArrowLeft: "ArrowLeft",
    ArrowRight: "ArrowRight",
    Home: "Home",
    End: "End",
    PageUp: "PageUp",
    PageDown: "PageDown",
    Insert: "Insert",
    Delete: "Delete",
  };
  return named[code] ?? null;
}

/** The accelerator text for a key press ("Ctrl+Shift+Space"); null while only modifiers are down or the key is not one we can register. */
export function eventToAccelerator(event: KeyLike): string | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  const key = keyName(event);
  if (!key) return null;
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Super");
  return [...parts, key].join("+");
}

export type ShortcutProblem = "empty" | "malformed" | "needs-modifier" | "ctrl-alt" | "app-shortcut";

const MODIFIERS = ["Ctrl", "Alt", "Shift", "Super"];

export function parseAccelerator(text: string): { modifiers: string[]; key: string } | null {
  const parts = text.split("+").map((part) => part.trim());
  const key = parts.pop();
  if (!key || parts.some((part) => !MODIFIERS.includes(part)) || new Set(parts).size !== parts.length) return null;
  if (MODIFIERS.includes(key)) return null;
  return { modifiers: parts, key };
}

/** The app's own Ctrl and Ctrl+Shift shortcuts in accelerator form (Ctrl+Shift+K, Ctrl+K outside terminals): a global shortcut on one would take it from the app. */
function appAccelerators(): Set<string> {
  const out = new Set<string>();
  for (const row of shortcutTable) {
    for (const text of [row.pc, row.pcOutside ?? ""]) {
      const match = /^Ctrl\+(Shift\+)?([A-Z0-9,/=-]|Tab|Enter|PageUp|PageDown)$/.exec(text);
      if (match) out.add(`Ctrl+${match[1] ?? ""}${match[2]}`.toUpperCase());
    }
  }
  return out;
}

/** Why a shortcut cannot be the hotkey, or null when it can. A bare key or Shift alone would take typing from every app; Ctrl+Alt is AltGr on many layouts (the app never uses it); Ctrl+letter belongs to the shell. */
export function checkShortcut(text: string): ShortcutProblem | null {
  if (text.trim() === "") return "empty";
  const parsed = parseAccelerator(text);
  if (!parsed) return "malformed";
  const { key } = parsed;
  const modifiers = MODIFIERS.filter((modifier) => parsed.modifiers.includes(modifier));
  const solid = modifiers.filter((modifier) => modifier !== "Shift");
  if (solid.length === 0 && !/^F\d+$/.test(key)) return "needs-modifier";
  if (modifiers.includes("Ctrl") && modifiers.includes("Alt")) return "ctrl-alt";
  const onlyCtrl = modifiers.every((modifier) => modifier === "Ctrl" || modifier === "Shift") && modifiers.includes("Ctrl");
  if (onlyCtrl && (/^[A-Z0-9]$/.test(key) && !modifiers.includes("Shift"))) return "app-shortcut";
  if (onlyCtrl && appAccelerators().has([...modifiers, key].join("+").toUpperCase())) return "app-shortcut";
  return null;
}

/** How the shortcut reads on this system. */
export function acceleratorLabel(text: string, mac: boolean): string {
  const parsed = parseAccelerator(text);
  if (!parsed) return text;
  const symbols: Record<string, string> = { Backquote: "`", Space: mac ? "Space" : "Space", Minus: "-", Equal: "=", Comma: ",", Period: ".", Slash: "/", Semicolon: ";", Quote: "'", BracketLeft: "[", BracketRight: "]", Backslash: "\\", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" };
  const key = symbols[parsed.key] ?? parsed.key;
  if (!mac) return [...parsed.modifiers.map((m) => (m === "Super" ? "Win" : m)), key].join("+");
  const glyph: Record<string, string> = { Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Super: "⌘" };
  const order = ["Ctrl", "Alt", "Shift", "Super"];
  return `${order.filter((m) => parsed.modifiers.includes(m)).map((m) => glyph[m]).join("")}${key}`;
}

/** Suggested first choice: Option+Space on macOS (iTerm2's habit), Ctrl+` elsewhere. */
export function suggestedShortcut(mac: boolean): string {
  return mac ? "Alt+Space" : "Ctrl+Backquote";
}
