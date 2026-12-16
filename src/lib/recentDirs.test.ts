import { describe, expect, it } from "vitest";
import {
  cdCommand,
  clearRecentDirs,
  hostKeyOf,
  MAX_HOSTS,
  MAX_PATH_LENGTH,
  onRecentDirs,
  pushDir,
  recentDirs,
  RECENT_DIRS_LIMIT,
  recordDir,
  shellQuote,
  validDir,
  type DirStorage,
} from "./recentDirs";

function memory(initial: Record<string, string> = {}): DirStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => data[key] ?? null,
    setItem: (key, value) => void (data[key] = value),
    removeItem: (key) => void delete data[key],
  };
}

describe("validDir", () => {
  it("takes absolute paths without control characters", () => {
    expect(validDir("/home/me")).toBe(true);
    expect(validDir("/")).toBe(true);
    expect(validDir("/日本語/dir with space")).toBe(true);
    expect(validDir("relative")).toBe(false);
    expect(validDir("C:\\Users")).toBe(false);
    expect(validDir("/a\nb")).toBe(false);
    expect(validDir("/a\u001bb")).toBe(false);
    expect(validDir(`/${"x".repeat(MAX_PATH_LENGTH)}`)).toBe(false);
  });
});

describe("pushDir", () => {
  it("moves a revisited folder to the front and drops a trailing slash", () => {
    expect(pushDir(["/a", "/b"], "/b/")).toEqual(["/b", "/a"]);
    expect(pushDir(["/a"], "/")).toEqual(["/", "/a"]);
  });

  it("keeps the newest `limit`", () => {
    let list: string[] = [];
    for (let i = 0; i < RECENT_DIRS_LIMIT + 10; i++) list = pushDir(list, `/d${i}`);
    expect(list).toHaveLength(RECENT_DIRS_LIMIT);
    expect(list[0]).toBe(`/d${RECENT_DIRS_LIMIT + 9}`);
    expect(list.at(-1)).toBe("/d10");
  });

  it("ignores a path that is not valid", () => {
    expect(pushDir(["/a"], "nope")).toEqual(["/a"]);
  });
});

describe("quoting", () => {
  it("makes one single-quoted word", () => {
    expect(shellQuote("/srv/my app")).toBe("'/srv/my app'");
    expect(cdCommand("/srv/it's")).toBe("cd -- '/srv/it'\\''s'");
    // Nothing in the path is read by the shell.
    expect(cdCommand("/tmp/$(rm -rf ~)`x`;&|")).toBe("cd -- '/tmp/$(rm -rf ~)`x`;&|'");
  });
});

describe("the stored list", () => {
  it("is kept per host, newest first", () => {
    const storage = memory();
    recordDir("h1", "/a", storage);
    recordDir("h1", "/b", storage);
    recordDir("h2", "/c", storage);
    recordDir("h1", "/a", storage);
    expect(recentDirs("h1", storage)).toEqual(["/a", "/b"]);
    expect(recentDirs("h2", storage)).toEqual(["/c"]);
    expect(recentDirs("other", storage)).toEqual([]);
  });

  it("holds the last 50 per host", () => {
    const storage = memory();
    for (let i = 0; i < 80; i++) recordDir("h", `/d${i}`, storage);
    const list = recentDirs("h", storage);
    expect(list).toHaveLength(50);
    expect(list[0]).toBe("/d79");
    expect(list.at(-1)).toBe("/d30");
  });

  it("remembers only the most recently used hosts", () => {
    const storage = memory();
    for (let i = 0; i < MAX_HOSTS + 5; i++) recordDir(`host${i}`, "/x", storage);
    recordDir("host0", "/y", storage); // used again, so it stays
    const table = JSON.parse(storage.data["anixops-ssh.recent-dirs"]) as Record<string, string[]>;
    expect(Object.keys(table)).toHaveLength(MAX_HOSTS);
    expect(table.host0).toEqual(["/y"]);
    expect(table.host1).toBeUndefined();
  });

  it("does not store a bad path", () => {
    const storage = memory();
    recordDir("h", "relative", storage);
    recordDir("h", "/a\nb", storage);
    expect(storage.data).toEqual({});
  });

  it("survives damaged storage and cleans what it reads", () => {
    expect(recentDirs("h", memory({ "anixops-ssh.recent-dirs": "{nope" }))).toEqual([]);
    expect(recentDirs("h", memory({ "anixops-ssh.recent-dirs": "[1,2]" }))).toEqual([]);
    const dirty = memory({ "anixops-ssh.recent-dirs": JSON.stringify({ h: ["/ok", 5, "relative", "/ok/", "/two"], bad: "x" }) });
    expect(recentDirs("h", dirty)).toEqual(["/ok", "/two"]);
    expect(recentDirs("bad", dirty)).toEqual([]);
  });

  it("works without storage, and when writing fails", () => {
    expect(recentDirs("h", null)).toEqual([]);
    expect(() => recordDir("h", "/a", null)).not.toThrow();
    const full: DirStorage = { getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem: () => {} };
    expect(() => recordDir("h", "/a", full)).not.toThrow();
  });

  it("clears one host and tells listeners", () => {
    const storage = memory();
    recordDir("h1", "/a", storage);
    recordDir("h2", "/b", storage);
    let told = 0;
    const stop = onRecentDirs(() => told++);
    clearRecentDirs("h1", storage);
    expect(recentDirs("h1", storage)).toEqual([]);
    expect(recentDirs("h2", storage)).toEqual(["/b"]);
    clearRecentDirs("h2", storage);
    expect(storage.data).toEqual({});
    stop();
    clearRecentDirs("h2", storage);
    expect(told).toBe(2);
  });

  it("names the local shell's key", () => {
    expect(hostKeyOf(null)).toBe("local");
    expect(hostKeyOf("abc")).toBe("abc");
  });
});
