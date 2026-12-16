import { describe, expect, it } from "vitest";
import { entryOf, filterCommands, formatClock, formatDuration, newestFirst, outputText, trimRange, typeable, type CommandEntry } from "./commands";
import type { PromptMark } from "./marks";

function lines(rows: (string | { text: string; wrapped: true })[]) {
  return {
    length: rows.length,
    getLine: (y: number) => {
      const row = rows[y];
      if (row === undefined) return undefined;
      const text = typeof row === "string" ? row : row.text;
      return { isWrapped: typeof row !== "string", translateToString: () => text.replace(/\s+$/, "") };
    },
  };
}

const entry = (over: Partial<CommandEntry>): CommandEntry => ({
  id: 1,
  command: "ls",
  cut: false,
  status: "succeeded",
  exitCode: 0,
  startedAt: 0,
  endedAt: 10,
  durationMs: 10,
  cwd: null,
  ...over,
});

describe("entryOf", () => {
  const marker = { line: 0, isDisposed: false, dispose() {} };
  const mark = (over: Partial<PromptMark>): PromptMark => ({
    id: 3,
    marker,
    command: "make",
    commandCut: false,
    exitCode: 2,
    status: "failed",
    startedAt: 1000,
    endedAt: 3500,
    cwd: "/srv",
    outputMarker: null,
    endMarker: null,
    endPartial: false,
    ...over,
  });

  it("takes the duration from the start and the finish", () => {
    expect(entryOf(mark({}))).toMatchObject({ id: 3, command: "make", exitCode: 2, durationMs: 2500, cwd: "/srv", status: "failed" });
  });

  it("has no duration while the command runs", () => {
    expect(entryOf(mark({ status: "running", exitCode: null, endedAt: null }))?.durationMs).toBeNull();
  });

  it("skips a prompt nothing was run from", () => {
    expect(entryOf(mark({ command: null, status: "prompt" }))).toBeNull();
  });

  it("never reports a negative duration (the clock moved back)", () => {
    expect(entryOf(mark({ startedAt: 5000, endedAt: 4000 }))?.durationMs).toBe(0);
  });
});

describe("formatting", () => {
  it("writes durations compactly", () => {
    expect(formatDuration(0)).toBe("0 ms");
    expect(formatDuration(320)).toBe("320 ms");
    expect(formatDuration(1234)).toBe("1.2 s");
    expect(formatDuration(42_000)).toBe("42 s");
    expect(formatDuration(125_000)).toBe("2m 05s");
    expect(formatDuration(3_780_000)).toBe("1h 03m");
  });

  it("writes the clock with two digits per field", () => {
    const at = new Date(2026, 0, 2, 3, 4, 5).getTime();
    expect(formatClock(at)).toBe("03:04:05");
  });
});

describe("filterCommands", () => {
  const all = [entry({ id: 1, command: "git status", cwd: "/srv/app" }), entry({ id: 2, command: "docker ps" }), entry({ id: 3, command: "git push", cwd: "/home/me" })];

  it("keeps everything for an empty filter", () => {
    expect(filterCommands(all, "  ")).toHaveLength(3);
  });

  it("needs every word, in any case, in the command or the folder", () => {
    expect(filterCommands(all, "GIT").map((e) => e.id)).toEqual([1, 3]);
    expect(filterCommands(all, "git srv").map((e) => e.id)).toEqual([1]);
    expect(filterCommands(all, "nothing")).toEqual([]);
  });

  it("lists newest first without touching the original", () => {
    const original = [1, 2, 3];
    expect(newestFirst(original)).toEqual([3, 2, 1]);
    expect(original).toEqual([1, 2, 3]);
  });
});

describe("typeable", () => {
  it("allows one plain line", () => {
    expect(typeable(entry({ command: "ls -la /tmp" }))).toBe(true);
    expect(typeable(entry({ command: "echo 你好" }))).toBe(true);
  });

  it("refuses what would run by itself or was cut", () => {
    expect(typeable(entry({ command: "a\nb" }))).toBe(false);
    expect(typeable(entry({ command: "a\rb" }))).toBe(false);
    expect(typeable(entry({ command: "a\u001b[31m" }))).toBe(false);
    expect(typeable(entry({ command: "   " }))).toBe(false);
    expect(typeable(entry({ cut: true }))).toBe(false);
  });
});

describe("output text", () => {
  it("joins wrapped rows and drops blank rows around the output", () => {
    const buffer = lines(["$ ls", "", "alpha", "beta is long", { text: " and wraps", wrapped: true }, "", ""]);
    expect(outputText(buffer, { from: 1, to: 6 })).toBe("alpha\nbeta is long and wraps");
  });

  it("keeps blank rows inside the output", () => {
    const buffer = lines(["a", "", "b"]);
    expect(outputText(buffer, { from: 0, to: 2 })).toBe("a\n\nb");
  });

  it("trims a range to its first and last text rows", () => {
    const buffer = lines(["", "x", "", "y", "", ""]);
    expect(trimRange(buffer, { from: 0, to: 5 })).toEqual({ from: 1, to: 3 });
    expect(trimRange(buffer, { from: 4, to: 5 })).toBeNull();
  });
});
