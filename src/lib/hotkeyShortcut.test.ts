import { describe, expect, it, vi } from "vitest";

// i18n reads the language from the page URL; the tests run in node.
vi.stubGlobal("window", { location: { search: "?lang=en" } });

const { acceleratorLabel, checkShortcut, eventToAccelerator, parseAccelerator, suggestedShortcut } = await import("./hotkeyShortcut");

const press = (code: string, key: string, mods: Partial<Record<"ctrlKey" | "shiftKey" | "altKey" | "metaKey", boolean>> = {}) => ({
  key,
  code,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

describe("recording a hotkey", () => {
  it("writes the key by its position, whatever the layout", () => {
    expect(eventToAccelerator(press("Backquote", "`", { ctrlKey: true }))).toBe("Ctrl+Backquote");
    expect(eventToAccelerator(press("Space", " ", { altKey: true }))).toBe("Alt+Space");
    expect(eventToAccelerator(press("KeyK", "K", { ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+K");
    expect(eventToAccelerator(press("Digit1", "!", { metaKey: true }))).toBe("Super+1");
    expect(eventToAccelerator(press("F12", "F12"))).toBe("F12");
  });

  it("waits while only modifiers are held, and ignores keys it cannot register", () => {
    expect(eventToAccelerator(press("ControlLeft", "Control", { ctrlKey: true }))).toBeNull();
    expect(eventToAccelerator(press("ShiftRight", "Shift", { shiftKey: true }))).toBeNull();
    expect(eventToAccelerator(press("NumLock", "NumLock", { ctrlKey: true }))).toBeNull();
  });
});

describe("hotkey validation", () => {
  it("accepts shortcuts that need a real modifier", () => {
    expect(checkShortcut("Ctrl+Backquote")).toBeNull();
    expect(checkShortcut("Alt+Space")).toBeNull();
    expect(checkShortcut("Ctrl+Shift+Space")).toBeNull();
    expect(checkShortcut("Super+Shift+T")).toBeNull();
    expect(checkShortcut("F12")).toBeNull();
  });

  it("refuses empty and malformed text", () => {
    expect(checkShortcut("")).toBe("empty");
    expect(checkShortcut("  ")).toBe("empty");
    expect(checkShortcut("Ctrl+")).toBe("malformed");
    expect(checkShortcut("Ctrl+Ctrl+K")).toBe("malformed");
    expect(checkShortcut("Hyper+K")).toBe("malformed");
    expect(checkShortcut("Ctrl+Shift")).toBe("malformed");
  });

  it("refuses a bare key or Shift alone, which would take typing from every app", () => {
    expect(checkShortcut("K")).toBe("needs-modifier");
    expect(checkShortcut("Space")).toBe("needs-modifier");
    expect(checkShortcut("Shift+K")).toBe("needs-modifier");
  });

  it("never takes Ctrl+Alt (AltGr), the shell's Ctrl+letter or the app's own shortcuts", () => {
    expect(checkShortcut("Ctrl+Alt+K")).toBe("ctrl-alt");
    expect(checkShortcut("Ctrl+Alt+Shift+Space")).toBe("ctrl-alt");
    expect(checkShortcut("Ctrl+C")).toBe("app-shortcut");
    expect(checkShortcut("Ctrl+Shift+K")).toBe("app-shortcut");
    expect(checkShortcut("Ctrl+Shift+X")).toBe("app-shortcut");
    expect(checkShortcut("Ctrl+Shift+Tab")).toBe("app-shortcut");
  });

  it("parses and labels", () => {
    expect(parseAccelerator("Ctrl+Shift+Space")).toEqual({ modifiers: ["Ctrl", "Shift"], key: "Space" });
    expect(acceleratorLabel("Ctrl+Backquote", false)).toBe("Ctrl+`");
    expect(acceleratorLabel("Alt+Space", true)).toBe("⌥Space");
    expect(acceleratorLabel("Super+Shift+T", false)).toBe("Win+Shift+T");
    expect(checkShortcut(suggestedShortcut(true))).toBeNull();
    expect(checkShortcut(suggestedShortcut(false))).toBeNull();
  });
});
