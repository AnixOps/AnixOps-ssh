import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { filterNotices, indexNotices, loadNotices, noticePages } from "./notices";

const example = [
  "Component index",
  "---------------",
  "@example/core@1.2.3 | MIT | LICENSE [001] [002],",
  "    NOTICE [1000]",
  "another@2.0 | Apache-2.0 | LICENSE [002]",
  "",
  "License texts and notices",
  "-------------------------",
  "----- [001] -----",
  "Copyright Example",
  "----- [002] -----",
  "Shared text",
  "----- [1000] -----",
  "A final notice",
].join("\n");

describe("offline third-party notices", () => {
  for (const source of ["Cargo", "npm"] as const) {
    it(`indexes every component in the shipped ${source} notices`, () => {
      const content = readFileSync(`notices/${source}.txt`, "utf8");
      // Count physical records independently of the application's parser.
      // Wrapped paths are indented. No unrecognised row may silently vanish.
      const index = content.split(/^Component index\r?$/m)[1].split(/^License texts and notices\r?$/m)[0];
      const names = index.split(/\r?\n/)
        .filter((line) => line && !/^\s|^-+$/.test(line))
        .map((line) => line.split("|", 1)[0].trim());
      const entries = indexNotices(source, content);
      expect(names.length).toBeGreaterThan(0);
      expect(entries.map((entry) => entry.name)).toEqual(names);
      for (const entry of entries) expect(entry.read()).toMatch(/\n----- \[\d+\] -----\r?\n\s*\S/);
      expect(noticePages(content).join("")).toBe(content);
    });
  }

  it("allows retry after an unavailable or empty file without serving an incomplete library", async () => {
    await expect(loadNotices(async (source) => {
      if (source === "Cargo") throw new Error("unavailable");
      return example;
    })).rejects.toThrow("unavailable");
    await expect(loadNotices(async (source) => source === "npm" ? " " : example)).rejects.toThrow("npm");
    const retry = await loadNotices(async () => example);
    expect(retry.documents.map((doc) => doc.source)).toEqual(["Cargo", "npm"]);
    expect(retry.entries).toHaveLength(4);
  });

  it("includes every referenced section in order, with no other component's text", () => {
    const [core, other] = indexNotices("npm", example.replaceAll("\n", "\r\n"));
    expect(core.name).toBe("@example/core@1.2.3");
    expect(core.read()).toMatch(/Copyright Example.*Shared text.*A final notice/s);
    expect(other.read()).toContain("Shared text");
    expect(other.read()).not.toMatch(/Copyright Example|A final notice/);
  });

  it("finds names, versions, licenses and sources without sharing references between files", () => {
    const npm = indexNotices("npm", example);
    const cargo = indexNotices("Cargo", example.replace("Shared text", "Rust text"));
    const all = [...npm, ...cargo];
    expect(filterNotices(all, " CORE@1.2 ")).toEqual([npm[0], cargo[0]]);
    expect(filterNotices(all, "apache")).toEqual([npm[1], cargo[1]]);
    expect(filterNotices(all, "cargo")).toEqual(cargo);
    expect(cargo[1].read()).toContain("Rust text");
    expect(npm[1].read()).not.toContain("Rust text");
    expect(filterNotices(all, "absent")).toEqual([]);
  });

  it("never presents a partial license when a referenced section is missing", () => {
    expect(indexNotices("Cargo", example.split("----- [1000]")[0]).map((entry) => entry.name)).toEqual(["another@2.0"]);
    expect(indexNotices("Cargo", "unindexed text")).toEqual([]);
  });

  it("paginates long notices without losing line breaks or splitting a character", () => {
    const content = "x".repeat(16_383) + "🌏" + "line\n".repeat(100_000);
    const pages = noticePages(content);
    expect(pages.join("")).toBe(content);
    expect(pages[1].startsWith("🌏")).toBe(true);
    expect(pages.every((page) => page.length <= 16_384)).toBe(true);
  });
});
