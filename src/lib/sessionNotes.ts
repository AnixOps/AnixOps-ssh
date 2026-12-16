/* Session notes (iTerm2 3.7): notes about a host in a small panel over its
   terminal. Plain text, kept on this device per host id and never synced. */

/** Longest note, in UTF-8 bytes. */
export const MAX_NOTE_BYTES = 64 * 1024;
/** Hosts with notes kept at most, so storage cannot grow without bound. */
export const MAX_NOTE_HOSTS = 500;

const encoder = new TextEncoder();
export const noteBytes = (text: string): number => encoder.encode(text).length;

/** Cuts a text to the limit without splitting a character. */
export function clampNote(text: string): string {
  if (noteBytes(text) <= MAX_NOTE_BYTES) return text;
  let end = Math.min(text.length, MAX_NOTE_BYTES);
  while (end > 0 && noteBytes(text.slice(0, end)) > MAX_NOTE_BYTES) end = Math.floor(end * 0.95);
  // Grow back while it still fits (the loop above can undershoot).
  while (end < text.length && noteBytes(text.slice(0, end + 1)) <= MAX_NOTE_BYTES) end++;
  const cut = text.slice(0, end);
  // Do not end inside a surrogate pair.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

export type NoteMap = Record<string, string>;

export function parseNotes(raw: string | null): NoteMap {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    const out: NoteMap = {};
    for (const [host, text] of Object.entries(value)) {
      if (typeof text !== "string" || text === "") continue;
      out[host] = clampNote(text);
      if (Object.keys(out).length >= MAX_NOTE_HOSTS) break;
    }
    return out;
  } catch {
    return {};
  }
}

export interface NotesStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const KEY = "anixops-ssh:session-notes";

export class SessionNotes {
  private notes: NoteMap;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly storage: NotesStorage | null) {
    let raw: string | null = null;
    try {
      raw = storage?.getItem(KEY) ?? null;
    } catch {
      raw = null;
    }
    this.notes = parseNotes(raw);
  }

  get = (hostId: string): string => this.notes[hostId] ?? "";
  has = (hostId: string | null): boolean => hostId !== null && (this.notes[hostId] ?? "") !== "";

  /** Saves a note (empty deletes it). Returns false when the host limit stopped a new note. */
  set(hostId: string, text: string): boolean {
    const value = clampNote(text);
    const next = { ...this.notes };
    if (value === "") delete next[hostId];
    else {
      if (!(hostId in next) && Object.keys(next).length >= MAX_NOTE_HOSTS) return false;
      next[hostId] = value;
    }
    this.notes = next;
    try {
      this.storage?.setItem(KEY, JSON.stringify(next));
    } catch {
      // Storage full or unavailable: the note stays until the app closes.
    }
    for (const listener of this.listeners) listener();
    return true;
  }

  /** A snapshot that changes whenever a note does, for `useSyncExternalStore`. */
  snapshot = (): NoteMap => this.notes;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
}

function browserStorage(): NotesStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The app's notes. */
export const sessionNotes = new SessionNotes(browserStorage());
