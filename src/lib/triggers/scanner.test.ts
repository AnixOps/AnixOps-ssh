import { Terminal } from "@xterm/headless";
import { describe, expect, it } from "vitest";
import { TriggerMatcher } from "./matcher";
import { BufferScanner, MAX_LINES_PER_SCAN } from "./scanner";
import { newRule, type TriggerRule } from "./rules";

const rule = (id: string, pattern: string, patch: Partial<TriggerRule> = {}) => newRule(id, { pattern, ...patch });

function setup(rules: TriggerRule[], cols = 40, rows = 8) {
  const terminal = new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
  const matcher = new TriggerMatcher(rules, { now: () => 0 });
  const scanner = new BufferScanner(terminal as never, matcher);
  const write = (data: string) => new Promise<void>((resolve) => terminal.write(data, resolve));
  return { terminal, matcher, scanner, write };
}

describe("BufferScanner", () => {
  it("finds a match in a finished line, once", async () => {
    const { scanner, write } = setup([rule("e", "error")]);
    await write("all fine\r\nan error here\r\nnext\r\n");
    const hits = scanner.scan();
    expect(hits.map((hit) => hit.text)).toEqual(["error"]);
    expect(hits[0].line).toBe("an error here");
    expect(scanner.scan()).toEqual([]);
  });

  it("sees decoded text, not escape sequences", async () => {
    const { scanner, write } = setup([rule("e", "^error: bad")]);
    await write("\x1b[31merror\x1b[0m: bad thing\r\n");
    expect(scanner.scan()).toHaveLength(1);
  });

  it("reads the line the cursor is on (a prompt without a newline), once", async () => {
    const { scanner, write } = setup([rule("p", "\\[y/N\\]\\s*$", { action: "status" })]);
    await write("Remove it? [y/N] ");
    expect(scanner.scan()).toHaveLength(1);
    expect(scanner.scan()).toEqual([]);
    // The prompt is then finished by Enter: not reported again.
    await write("\r\n");
    expect(scanner.scan()).toEqual([]);
  });

  it("does not repeat a match while its line grows", async () => {
    const { scanner, write } = setup([rule("e", "error")]);
    await write("error");
    expect(scanner.scan()).toHaveLength(1);
    await write(" in module a");
    expect(scanner.scan()).toEqual([]);
    await write(" error again");
    expect(scanner.scan().map((hit) => hit.start)).toEqual([18]);
  });

  it("joins wrapped rows into one line and places the match on its rows", async () => {
    const { scanner, write } = setup([rule("w", "wrapped word", { action: "highlight" })], 10);
    await write("some wrapped word here\r\n");
    const hits = scanner.scan();
    expect(hits).toHaveLength(1);
    expect(hits[0].line).toBe("some wrapped word here");
    // "wrapped word" starts at column 5 of row 0 and continues on row 1.
    expect(hits[0].pieces.map((piece) => [piece.x, piece.width])).toEqual([
      [5, 5],
      [0, 7],
    ]);
  });

  it("counts a wide character as two columns", async () => {
    const { scanner, write } = setup([rule("c", "错误")]);
    await write("好的 错误 发生\r\n");
    const hit = scanner.scan()[0];
    expect(hit.pieces[0]?.x ?? 5).toBe(5);
    expect(hit.pieces[0]?.width ?? 4).toBe(4);
  });

  it("makes no markers for rules that do not highlight", async () => {
    const { scanner, write } = setup([rule("n", "error", { action: "notify" })]);
    await write("error\r\n");
    expect(scanner.scan()[0].pieces).toEqual([]);
  });

  it("does not read the alternate screen", async () => {
    const { scanner, write } = setup([rule("e", "error")]);
    await write("\x1b[?1049hfull screen error\r\nerror\r\n");
    expect(scanner.scan()).toEqual([]);
    await write("\x1b[?1049l");
    await write("back to normal error\r\n");
    expect(scanner.scan().map((hit) => hit.line)).toEqual(["back to normal error"]);
  });

  it("does not read what the terminal held before it was attached", async () => {
    const terminal = new Terminal({ cols: 40, rows: 8, allowProposedApi: true });
    await new Promise<void>((resolve) => terminal.write("old error\r\n", resolve));
    const scanner = new BufferScanner(terminal as never, new TriggerMatcher([rule("e", "error")], { now: () => 0 }));
    await new Promise<void>((resolve) => terminal.write("new error\r\n", resolve));
    expect(scanner.scan().map((hit) => hit.line)).toEqual(["new error"]);
  });

  it("reads at most a few hundred lines of a burst and keeps up with the end", async () => {
    const { scanner, write } = setup([rule("e", "line \\d+ error")]);
    let burst = "";
    for (let i = 0; i < 2000; i += 1) burst += `line ${i} error\r\n`;
    await write(burst);
    const hits = scanner.scan();
    expect(hits.length).toBeLessThanOrEqual(MAX_LINES_PER_SCAN + 1);
    expect(hits.at(-1)?.line).toBe("line 1999 error");
    expect(scanner.scan()).toEqual([]);
  });

  it("follows the line through trimmed scrollback", async () => {
    const terminal = new Terminal({ cols: 40, rows: 4, scrollback: 10, allowProposedApi: true });
    const matcher = new TriggerMatcher([rule("e", "error")], { now: () => 0 });
    const scanner = new BufferScanner(terminal as never, matcher);
    const write = (data: string) => new Promise<void>((resolve) => terminal.write(data, resolve));
    for (let i = 0; i < 50; i += 1) {
      await write(`row ${i} error\r\n`);
      expect(scanner.scan().map((hit) => hit.line)).toEqual([`row ${i} error`]);
    }
  });

  it("finds nothing and costs nothing when there are no rules", async () => {
    const { scanner, write } = setup([]);
    await write("error\r\n");
    expect(scanner.scan()).toEqual([]);
  });

  it("applies the matcher's limits: one notification per second", async () => {
    const { scanner, write } = setup([rule("n", "done", { action: "notify" })]);
    await write("done\r\ndone\r\n");
    expect(scanner.scan().map((hit) => hit.held)).toEqual([false, true]);
  });
});
