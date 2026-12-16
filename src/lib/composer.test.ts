import { describe, expect, it } from "vitest";
import { MAX_COMPOSER_HISTORY, MAX_COMPOSITION_BYTES, checkComposition, planSend, pushHistory, runsManyLines, splitLines, stepHistory } from "./composer";

describe("composer sending", () => {
  it("sends a shell with bracketed paste one paste, then Enter", () => {
    expect(planSend("cd /srv\nls -la", true)).toEqual([
      { type: "paste", text: "cd /srv\nls -la" },
      { type: "write", data: "\r" },
    ]);
  });

  it("sends any other shell one line at a time, each with Enter", () => {
    expect(planSend("cd /srv\nls -la", false)).toEqual([
      { type: "write", data: "cd /srv\r" },
      { type: "write", data: "ls -la\r" },
    ]);
  });

  it("keeps blank lines inside (a heredoc needs them) but drops trailing ones", () => {
    expect(planSend("a\n\nb\n\n\n", false).map((step) => (step as { data: string }).data)).toEqual(["a\r", "\r", "b\r"]);
    expect(planSend("a\n\nb\n\n", true)[0]).toEqual({ type: "paste", text: "a\n\nb" });
  });

  it("normalises Windows and old Mac line ends", () => {
    expect(splitLines("a\r\nb\rc")).toEqual(["a", "b", "c"]);
    expect(planSend("a\r\nb", true)[0]).toEqual({ type: "paste", text: "a\nb" });
  });

  it("sends nothing for a blank composition", () => {
    expect(planSend("  \n\n", true)).toEqual([]);
    expect(planSend("", false)).toEqual([]);
  });

  it("checks size and emptiness", () => {
    expect(checkComposition("")).toEqual({ ok: false, reason: "empty" });
    expect(checkComposition("ls")).toEqual({ ok: true });
    expect(checkComposition("a".repeat(MAX_COMPOSITION_BYTES + 1))).toEqual({ ok: false, reason: "too-long" });
    expect(checkComposition("字".repeat(25_000))).toEqual({ ok: false, reason: "too-long" });
  });

  it("knows when more than one line would run", () => {
    expect(runsManyLines("ls")).toBe(false);
    expect(runsManyLines("ls\n")).toBe(false);
    expect(runsManyLines("ls\npwd")).toBe(true);
  });
});

describe("composer history", () => {
  it("is newest first, without repeats, and bounded", () => {
    let history: string[] = [];
    for (let i = 0; i < 80; i++) history = pushHistory(history, `cmd ${i}`);
    expect(history).toHaveLength(MAX_COMPOSER_HISTORY);
    expect(history[0]).toBe("cmd 79");
    history = pushHistory(history, "cmd 70");
    expect(history[0]).toBe("cmd 70");
    expect(history.filter((item) => item === "cmd 70")).toHaveLength(1);
    expect(pushHistory(history, "   ")).toEqual(history);
  });

  it("steps back with up and forward to the draft with down", () => {
    const history = ["c", "b", "a"];
    let step = stepHistory(history, -1, "older");
    expect(step).toEqual({ index: 0, text: "c" });
    step = stepHistory(history, step.index, "older");
    expect(step).toEqual({ index: 1, text: "b" });
    step = stepHistory(history, 2, "older");
    expect(step).toEqual({ index: 2, text: null });
    expect(stepHistory(history, 1, "newer")).toEqual({ index: 0, text: "c" });
    expect(stepHistory(history, 0, "newer")).toEqual({ index: -1, text: null });
    expect(stepHistory([], -1, "older")).toEqual({ index: -1, text: null });
  });
});
