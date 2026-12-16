/* Paste history (iTerm2 "Paste History"): the last texts pasted into
   terminals or copied from them, to paste again from a searchable list.

   Kept in memory. Only when the person turns it on are they also stored on
   this device (never synced). Text from a password field or a password
   prompt is never recorded, nor is anything over 64 KiB. */

export const MAX_ENTRIES = 30;
/** Longest text kept, in UTF-8 bytes. */
export const MAX_ENTRY_BYTES = 64 * 1024;
/** What the stored copy may take in all; the oldest entries go first. */
export const MAX_STORED_BYTES = 512 * 1024;

export type ClipSource = "paste" | "copy";

export interface PasteEntry {
  id: number;
  text: string;
  at: number;
  source: ClipSource;
}

const encoder = new TextEncoder();
export const byteLength = (text: string): number => encoder.encode(text).length;

/** Whether a text is worth keeping: something other than blanks, and not too big. */
export function acceptable(text: string): boolean {
  if (text.trim() === "") return false;
  // Cheap bound first: a UTF-16 unit is at most 3 bytes in UTF-8.
  if (text.length * 3 <= MAX_ENTRY_BYTES) return true;
  return byteLength(text) <= MAX_ENTRY_BYTES;
}

/** A prompt that asks for a secret ("Password:", "[sudo] password for x:", "Enter passphrase"). */
const SECRET_PROMPT = /(pass(word|phrase)|passcode|pin\b|口令|密码|密語|验证码|otp|token)[^\n]{0,40}[:：?]\s*$/i;

export function looksLikeSecretPrompt(line: string): boolean {
  return SECRET_PROMPT.test(line.trimEnd());
}

/** Whether the focused element holds a secret: a password field or something marked `data-secret`. */
export function isSecretElement(element: Element | null): boolean {
  if (!element) return false;
  if (element instanceof HTMLInputElement && element.type === "password") return true;
  return element.closest("[data-secret]") !== null;
}

/** Adds an entry at the front; the same text moves up instead of repeating; at most 30 stay. */
export function addEntry(list: readonly PasteEntry[], text: string, source: ClipSource, at: number, id: number): PasteEntry[] {
  if (!acceptable(text)) return [...list];
  const rest = list.filter((entry) => entry.text !== text);
  return [{ id, text, at, source }, ...rest].slice(0, MAX_ENTRIES);
}

/** Entries whose text contains every word of the query (case-insensitive). */
export function filterEntries(list: readonly PasteEntry[], query: string): PasteEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...list];
  return list.filter((entry) => {
    const text = entry.text.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** One line to show in the list: line breaks as ↵, long text cut with an ellipsis. */
export function previewOf(text: string, max = 120): string {
  const one = text.trim().replace(/\r\n|\r|\n/g, " ↵ ").replace(/\s+/g, " ");
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export const lineCount = (text: string): number => text.split(/\r\n|\r|\n/).filter((line) => line !== "").length;

/** What is written to storage: the newest entries that fit in `MAX_STORED_BYTES`. */
export function trimForStorage(list: readonly PasteEntry[]): PasteEntry[] {
  const kept: PasteEntry[] = [];
  let total = 0;
  for (const entry of list) {
    const size = byteLength(entry.text);
    if (total + size > MAX_STORED_BYTES) break;
    total += size;
    kept.push(entry);
  }
  return kept;
}

export function parseStored(raw: string | null): PasteEntry[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const out: PasteEntry[] = [];
    for (const item of value) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Partial<PasteEntry>;
      if (typeof entry.text !== "string" || !acceptable(entry.text)) continue;
      out.push({
        id: typeof entry.id === "number" ? entry.id : out.length,
        text: entry.text,
        at: typeof entry.at === "number" ? entry.at : 0,
        source: entry.source === "copy" ? "copy" : "paste",
      });
      if (out.length >= MAX_ENTRIES) break;
    }
    return out;
  } catch {
    return [];
  }
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const STORE_KEY = "anixops-ssh:paste-history";
const PREF_KEY = "anixops-ssh:paste-history-keep";

export class PasteHistoryStore {
  private list: PasteEntry[] = [];
  private nextId = 1;
  private keep: boolean;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly storage: StorageLike | null,
    private readonly now: () => number = Date.now,
  ) {
    this.keep = this.readKeep();
    if (this.keep) {
      this.list = parseStored(this.read(STORE_KEY));
      this.nextId = this.list.reduce((max, entry) => Math.max(max, entry.id), 0) + 1;
    }
  }

  private read(key: string): string | null {
    try {
      return this.storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  private readKeep(): boolean {
    return this.read(PREF_KEY) === "1";
  }

  entries = (): readonly PasteEntry[] => this.list;

  keeps(): boolean {
    return this.keep;
  }

  /** Records a paste or a copy; returns whether it was kept. `secret`: it came from a password field or prompt. */
  record(text: string, source: ClipSource, options: { secret?: boolean } = {}): boolean {
    if (options.secret || !acceptable(text)) return false;
    this.list = addEntry(this.list, text, source, this.now(), this.nextId++);
    this.persist();
    this.emit();
    return true;
  }

  remove(id: number): void {
    this.list = this.list.filter((entry) => entry.id !== id);
    this.persist();
    this.emit();
  }

  clear(): void {
    this.list = [];
    try {
      this.storage?.removeItem(STORE_KEY);
    } catch {
      // Nothing stored that can be removed.
    }
    this.emit();
  }

  /** Keep across restarts (off by default). Turning it off deletes the stored copy at once. */
  setKeep(keep: boolean): void {
    this.keep = keep;
    try {
      if (keep) this.storage?.setItem(PREF_KEY, "1");
      else this.storage?.removeItem(PREF_KEY);
    } catch {
      // The choice still applies until the app closes.
    }
    if (keep) this.persist();
    else
      try {
        this.storage?.removeItem(STORE_KEY);
      } catch {
        // Nothing to remove.
      }
    this.emit();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private persist() {
    if (!this.keep) return;
    try {
      this.storage?.setItem(STORE_KEY, JSON.stringify(trimForStorage(this.list)));
    } catch {
      // Storage can be full or unavailable; the list stays in memory.
    }
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}

function browserStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The app's one history. */
export const pasteHistory = new PasteHistoryStore(browserStorage());
