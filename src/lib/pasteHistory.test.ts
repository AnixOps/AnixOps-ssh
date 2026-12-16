import { describe, expect, it } from "vitest";
import {
  MAX_ENTRIES,
  MAX_ENTRY_BYTES,
  MAX_STORED_BYTES,
  PasteHistoryStore,
  acceptable,
  addEntry,
  filterEntries,
  looksLikeSecretPrompt,
  parseStored,
  previewOf,
  trimForStorage,
  type StorageLike,
} from "./pasteHistory";

function memory(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

describe("paste history bounds", () => {
  it("keeps the last 30 and moves a repeated text to the front", () => {
    let list = addEntry([], "first", "paste", 0, 0);
    for (let i = 1; i <= 40; i++) list = addEntry(list, `text ${i}`, "copy", i, i);
    expect(list).toHaveLength(MAX_ENTRIES);
    expect(list[0].text).toBe("text 40");
    expect(list.at(-1)?.text).toBe("text 11");
    const again = addEntry(list, "text 20", "paste", 99, 99);
    expect(again[0].text).toBe("text 20");
    expect(again.filter((entry) => entry.text === "text 20")).toHaveLength(1);
    expect(again).toHaveLength(MAX_ENTRIES);
  });

  it("skips blanks and anything over 64 KiB (in bytes, not characters)", () => {
    expect(acceptable("")).toBe(false);
    expect(acceptable(" \n\t")).toBe(false);
    expect(acceptable("a".repeat(MAX_ENTRY_BYTES))).toBe(true);
    expect(acceptable("a".repeat(MAX_ENTRY_BYTES + 1))).toBe(false);
    // 30,000 CJK characters are 90,000 bytes.
    expect(acceptable("字".repeat(30_000))).toBe(false);
    expect(acceptable("字".repeat(20_000))).toBe(true);
  });

  it("filters by every word, ignoring case", () => {
    let list = addEntry([], "kubectl get pods -n Prod", "paste", 1, 1);
    list = addEntry(list, "ls -la /var/log", "copy", 2, 2);
    expect(filterEntries(list, "KUBECTL prod")).toHaveLength(1);
    expect(filterEntries(list, "log var")).toHaveLength(1);
    expect(filterEntries(list, "nothing")).toHaveLength(0);
    expect(filterEntries(list, "  ")).toHaveLength(2);
  });

  it("previews on one line with a marker for line breaks", () => {
    expect(previewOf("a\nb\r\nc")).toBe("a ↵ b ↵ c");
    expect(previewOf("x".repeat(500), 20)).toHaveLength(20);
    expect(previewOf("x".repeat(500), 20).endsWith("…")).toBe(true);
  });
});

describe("what is never recorded", () => {
  it("ignores text marked secret (a password field or vault)", () => {
    const store = new PasteHistoryStore(memory());
    expect(store.record("hunter2", "copy", { secret: true })).toBe(false);
    expect(store.record("ls", "copy")).toBe(true);
    expect(store.entries().map((entry) => entry.text)).toEqual(["ls"]);
  });

  it("recognises password prompts in several languages", () => {
    expect(looksLikeSecretPrompt("Password: ")).toBe(true);
    expect(looksLikeSecretPrompt("[sudo] password for alice:")).toBe(true);
    expect(looksLikeSecretPrompt("Enter passphrase for key '/home/a/.ssh/id_ed25519':")).toBe(true);
    expect(looksLikeSecretPrompt("请输入密码：")).toBe(true);
    expect(looksLikeSecretPrompt("alice@host:~$ ")).toBe(false);
    expect(looksLikeSecretPrompt("cat passwords.txt")).toBe(false);
  });
});

describe("keeping the history across restarts", () => {
  it("stays in memory by default and writes nothing", () => {
    const storage = memory();
    const store = new PasteHistoryStore(storage);
    store.record("secret-ish command", "paste");
    expect(storage.data.size).toBe(0);
    expect(new PasteHistoryStore(storage).entries()).toHaveLength(0);
  });

  it("is stored when the person turns it on, and restored", () => {
    const storage = memory();
    const store = new PasteHistoryStore(storage);
    store.record("before", "paste");
    store.setKeep(true);
    store.record("after", "copy");
    const restored = new PasteHistoryStore(storage);
    expect(restored.keeps()).toBe(true);
    expect(restored.entries().map((entry) => entry.text)).toEqual(["after", "before"]);
  });

  it("deletes the stored copy when turned off, and on clear", () => {
    const storage = memory();
    const store = new PasteHistoryStore(storage);
    store.setKeep(true);
    store.record("x", "paste");
    expect([...storage.data.keys()].some((key) => key.endsWith("paste-history"))).toBe(true);
    store.setKeep(false);
    expect([...storage.data.keys()].some((key) => key.endsWith("paste-history"))).toBe(false);
    expect(store.entries()).toHaveLength(1);
    store.setKeep(true);
    store.clear();
    expect(store.entries()).toHaveLength(0);
    expect(new PasteHistoryStore(storage).entries()).toHaveLength(0);
  });

  it("bounds what is stored and survives damaged or hostile data", () => {
    const big = Array.from({ length: 30 }, (_, i) => ({ id: i, text: "a".repeat(50_000) + i, at: i, source: "paste" as const }));
    const stored = trimForStorage(big);
    expect(stored.length).toBeLessThan(30);
    expect(stored.reduce((sum, entry) => sum + entry.text.length, 0)).toBeLessThanOrEqual(MAX_STORED_BYTES);
    expect(parseStored("not json")).toEqual([]);
    expect(parseStored('{"a":1}')).toEqual([]);
    expect(parseStored(JSON.stringify([{ text: "ok" }, { text: 5 }, null, { text: "x".repeat(MAX_ENTRY_BYTES + 1) }]))).toHaveLength(1);
    expect(parseStored(JSON.stringify(Array.from({ length: 80 }, (_, i) => ({ text: `t${i}` }))))).toHaveLength(MAX_ENTRIES);
  });

  it("notifies listeners on every change", () => {
    const store = new PasteHistoryStore(memory());
    let calls = 0;
    const stop = store.subscribe(() => calls++);
    store.record("a", "paste");
    store.clear();
    stop();
    store.record("b", "paste");
    expect(calls).toBe(2);
  });
});
