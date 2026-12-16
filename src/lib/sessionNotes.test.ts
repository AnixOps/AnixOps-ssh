import { describe, expect, it } from "vitest";
import { MAX_NOTE_BYTES, MAX_NOTE_HOSTS, SessionNotes, clampNote, noteBytes, parseNotes, type NotesStorage } from "./sessionNotes";

function memory(): NotesStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

describe("session notes limits", () => {
  it("keeps a note up to 64 KiB and cuts a longer one without splitting a character", () => {
    const fits = "a".repeat(MAX_NOTE_BYTES);
    expect(clampNote(fits)).toBe(fits);
    expect(noteBytes(clampNote("a".repeat(MAX_NOTE_BYTES + 10)))).toBe(MAX_NOTE_BYTES);
    const cjk = clampNote("字".repeat(30_000));
    expect(noteBytes(cjk)).toBeLessThanOrEqual(MAX_NOTE_BYTES);
    expect(cjk).toBe("字".repeat(cjk.length));
    expect(noteBytes(cjk)).toBeGreaterThan(MAX_NOTE_BYTES - 3);
    // Emoji are surrogate pairs: never a lone half at the end.
    const emoji = clampNote("😀".repeat(20_000));
    expect(/[\uD800-\uDBFF]$/.test(emoji)).toBe(false);
    expect(noteBytes(emoji)).toBeLessThanOrEqual(MAX_NOTE_BYTES);
  });

  it("stores per host and deletes on empty", () => {
    const storage = memory();
    const notes = new SessionNotes(storage);
    expect(notes.has("h1")).toBe(false);
    notes.set("h1", "restart nginx after deploy");
    notes.set("h2", "jump via bastion");
    expect(notes.get("h1")).toBe("restart nginx after deploy");
    expect(notes.has("h2")).toBe(true);
    expect(notes.has(null)).toBe(false);
    notes.set("h1", "");
    expect(notes.has("h1")).toBe(false);
    const again = new SessionNotes(storage);
    expect(again.get("h2")).toBe("jump via bastion");
    expect(again.get("h1")).toBe("");
  });

  it("limits how many hosts have notes, while existing ones stay editable", () => {
    const notes = new SessionNotes(memory());
    for (let i = 0; i < MAX_NOTE_HOSTS; i++) expect(notes.set(`host-${i}`, "x")).toBe(true);
    expect(notes.set("one-too-many", "x")).toBe(false);
    expect(notes.has("one-too-many")).toBe(false);
    expect(notes.set("host-3", "edited")).toBe(true);
  });

  it("survives broken storage and clamps oversized stored notes", () => {
    expect(parseNotes("nope")).toEqual({});
    expect(parseNotes("[1,2]")).toEqual({});
    expect(parseNotes(JSON.stringify({ a: "ok", b: 3, c: "" }))).toEqual({ a: "ok" });
    const big = parseNotes(JSON.stringify({ a: "x".repeat(MAX_NOTE_BYTES * 2) }));
    expect(noteBytes(big.a)).toBe(MAX_NOTE_BYTES);
    const failing: NotesStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    const notes = new SessionNotes(failing);
    expect(notes.set("h", "still kept in memory")).toBe(true);
    expect(notes.get("h")).toBe("still kept in memory");
  });

  it("tells listeners about changes", () => {
    const notes = new SessionNotes(memory());
    let calls = 0;
    notes.subscribe(() => calls++);
    notes.set("h", "a");
    notes.set("h", "");
    expect(calls).toBe(2);
  });
});
