/* The folders a terminal was in, kept per host on this device for the
   toolbelt's "recent folders". Only absolute POSIX paths without control
   characters are kept; each host keeps the last RECENT_DIRS_LIMIT, and only
   the MAX_HOSTS hosts used most recently are remembered. Browser storage can
   be missing or full (private mode, tests): every access is guarded and a
   failure just means nothing is remembered. */

export const RECENT_DIRS_LIMIT = 50;
export const MAX_HOSTS = 200;
export const MAX_PATH_LENGTH = 1024;

const KEY = "anixops-ssh.recent-dirs";

/** The host's key: its id, or "local" for a shell on this computer. */
export const hostKeyOf = (hostId: string | null): string => hostId ?? "local";

export function validDir(path: string): boolean {
  if (!path.startsWith("/") || path.length > MAX_PATH_LENGTH) return false;
  for (const char of path) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** No trailing slash (except "/" itself). */
export function normaliseDir(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

/** `path` moved to the front of `list`, which stays within `limit` entries. */
export function pushDir(list: readonly string[], path: string, limit = RECENT_DIRS_LIMIT): string[] {
  if (!validDir(path)) return [...list];
  const clean = normaliseDir(path);
  return [clean, ...list.filter((item) => item !== clean)].slice(0, limit);
}

/** A single-quoted shell word (`'` becomes `'\''`), which bash, zsh, fish and sh all read the same. */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** What is typed (without Enter) to go to `path`. */
export function cdCommand(path: string): string {
  return `cd -- ${shellQuote(path)}`;
}

export interface DirStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): DirStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

type Table = Record<string, string[]>;

/** Everything stored, sanitised: unknown shapes, bad paths and extra entries are dropped. */
function readTable(storage: DirStorage | null): Table {
  try {
    const raw = storage?.getItem(KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const table: Table = {};
    for (const [host, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      let list: string[] = [];
      for (const item of [...value].reverse()) if (typeof item === "string") list = pushDir(list, item);
      if (list.length > 0) table[host] = list;
    }
    return table;
  } catch {
    return {};
  }
}

function writeTable(storage: DirStorage | null, table: Table): void {
  try {
    storage?.setItem(KEY, JSON.stringify(table));
  } catch {
    // Not remembered.
  }
}

const listeners = new Set<() => void>();

/** Called when a host's list changed (in this window). */
export function onRecentDirs(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The host's folders, newest first. */
export function recentDirs(host: string, storage: DirStorage | null = defaultStorage()): string[] {
  return readTable(storage)[host] ?? [];
}

/** Remembers that the host's terminal was in `path`. */
export function recordDir(host: string, path: string, storage: DirStorage | null = defaultStorage()): void {
  if (!validDir(path)) return;
  const table = readTable(storage);
  const list = pushDir(table[host] ?? [], path);
  // Most recently used hosts last, so the oldest are the ones to go.
  delete table[host];
  table[host] = list;
  const hosts = Object.keys(table);
  for (const old of hosts.slice(0, Math.max(0, hosts.length - MAX_HOSTS))) delete table[old];
  writeTable(storage, table);
  for (const listener of listeners) listener();
}

export function clearRecentDirs(host: string, storage: DirStorage | null = defaultStorage()): void {
  const table = readTable(storage);
  if (!(host in table)) return;
  delete table[host];
  if (Object.keys(table).length === 0) {
    try {
      storage?.removeItem(KEY);
    } catch {
      // Left as it is.
    }
  } else writeTable(storage, table);
  for (const listener of listeners) listener();
}
