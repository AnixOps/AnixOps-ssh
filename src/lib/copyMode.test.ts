import { describe, expect, it } from "vitest";
import { copyModeKey, copySelection, scrollTopFor, startCopyMode, type CopyBuffer, type CopyKey, type CopyState } from "./copyMode";

/** A buffer of text rows; CJK characters are two cells wide (the second cell is ""). */
function bufferOf(lines: string[], cols = 20, rows = 4): CopyBuffer {
  const grid = lines.map((line) => {
    const cells: string[] = [];
    for (const char of line) {
      cells.push(char);
      if (/[　-鿿]/.test(char)) cells.push("");
    }
    while (cells.length < cols) cells.push(" ");
    return cells.slice(0, cols);
  });
  return { length: grid.length, cols, rows, cells: (row) => grid[row] };
}

function run(buffer: CopyBuffer, start: { x: number; y: number }, keys: (string | CopyKey)[]): CopyState {
  let state = startCopyMode(start, buffer);
  for (const key of keys) state = copyModeKey(state, typeof key === "string" ? { key } : key, buffer).state;
  return state;
}

const text = ["hello world foo", "  bar_baz, qux", "", "last line here", "x", "y", "z", "end"];

describe("copy mode motions", () => {
  const buffer = bufferOf(text);

  it("moves by character and line, clamped to the buffer", () => {
    expect(run(buffer, { x: 0, y: 0 }, ["l", "l", "j"])).toMatchObject({ x: 2, y: 1 });
    expect(run(buffer, { x: 0, y: 0 }, ["h", "k"])).toMatchObject({ x: 0, y: 0 });
    expect(run(buffer, { x: 19, y: 7 }, ["l", "j"])).toMatchObject({ x: 19, y: 7 });
    expect(run(buffer, { x: 3, y: 0 }, ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"])).toMatchObject({ x: 3, y: 0 });
  });

  it("w, b and e step over words, punctuation and rows", () => {
    expect(run(buffer, { x: 0, y: 0 }, ["w"])).toMatchObject({ x: 6, y: 0 });
    expect(run(buffer, { x: 0, y: 0 }, ["w", "w", "w"])).toMatchObject({ x: 2, y: 1 });
    expect(run(buffer, { x: 2, y: 1 }, ["w"])).toMatchObject({ x: 9, y: 1 });
    expect(run(buffer, { x: 0, y: 0 }, ["e"])).toMatchObject({ x: 4, y: 0 });
    expect(run(buffer, { x: 4, y: 0 }, ["e"])).toMatchObject({ x: 10, y: 0 });
    expect(run(buffer, { x: 6, y: 0 }, ["b"])).toMatchObject({ x: 0, y: 0 });
    expect(run(buffer, { x: 2, y: 1 }, ["b"])).toMatchObject({ x: 12, y: 0 });
    // Punctuation is a word of its own.
    expect(run(buffer, { x: 2, y: 1 }, ["e", "e"])).toMatchObject({ x: 9, y: 1 });
  });

  it("w stays at the last cell at the end of the buffer instead of running off", () => {
    const end = run(buffer, { x: 0, y: 7 }, ["w", "w", "w"]);
    expect(end.y).toBe(7);
  });

  it("0, ^ and $ go to the line ends", () => {
    expect(run(buffer, { x: 5, y: 1 }, ["0"])).toMatchObject({ x: 0 });
    expect(run(buffer, { x: 0, y: 1 }, ["^"])).toMatchObject({ x: 2 });
    expect(run(buffer, { x: 0, y: 0 }, ["$"])).toMatchObject({ x: 14 });
    expect(run(buffer, { x: 4, y: 2 }, ["$"])).toMatchObject({ x: 0 });
  });

  it("g and G jump to the top and the bottom", () => {
    expect(run(buffer, { x: 5, y: 3 }, ["g"])).toMatchObject({ x: 0, y: 0 });
    expect(run(buffer, { x: 5, y: 3 }, ["G"])).toMatchObject({ x: 0, y: 7 });
  });

  it("Ctrl+U and Ctrl+D move half a page, Ctrl+B and Ctrl+F a page less a row", () => {
    expect(run(buffer, { x: 0, y: 0 }, [{ key: "d", ctrl: true }])).toMatchObject({ y: 2 });
    expect(run(buffer, { x: 0, y: 6 }, [{ key: "u", ctrl: true }])).toMatchObject({ y: 4 });
    expect(run(buffer, { x: 0, y: 0 }, [{ key: "f", ctrl: true }])).toMatchObject({ y: 3 });
    expect(run(buffer, { x: 0, y: 7 }, ["PageUp"])).toMatchObject({ y: 4 });
    expect(run(buffer, { x: 0, y: 1 }, [{ key: "u", ctrl: true }])).toMatchObject({ y: 0 });
  });

  it("plain d and u mean nothing: only Ctrl moves by pages", () => {
    const step = copyModeKey(startCopyMode({ x: 0, y: 0 }, buffer), { key: "d" }, buffer);
    expect(step.handled).toBe(false);
    expect(step.state.y).toBe(0);
  });

  it("never lands on the second half of a wide character", () => {
    const wide = bufferOf(["你好 ab"]);
    expect(run(wide, { x: 1, y: 0 }, [])).toMatchObject({ x: 0 });
    expect(run(wide, { x: 0, y: 0 }, ["l"])).toMatchObject({ x: 2 });
    expect(run(wide, { x: 2, y: 0 }, ["h"])).toMatchObject({ x: 0 });
    expect(run(wide, { x: 0, y: 0 }, ["w"])).toMatchObject({ x: 5 });
    expect(run(wide, { x: 0, y: 0 }, ["e"])).toMatchObject({ x: 2 });
    expect(run(wide, { x: 0, y: 0 }, ["$"])).toMatchObject({ x: 6 });
  });
});

describe("copy mode selection", () => {
  const buffer = bufferOf(text);

  it("v selects characters from where it started, either direction", () => {
    const forward = run(buffer, { x: 2, y: 0 }, ["v", "l", "l"]);
    expect(copySelection(forward, buffer)).toEqual({ col: 2, row: 0, length: 3 });
    const backward = run(buffer, { x: 4, y: 1 }, ["v", "k", "h"]);
    expect(copySelection(backward, buffer)).toEqual({ col: 3, row: 0, length: 22 });
  });

  it("V selects whole lines, growing with the cursor", () => {
    const lines = run(buffer, { x: 3, y: 1 }, ["V", "j"]);
    expect(copySelection(lines, buffer)).toEqual({ col: 0, row: 1, length: 40 });
    expect(copySelection(run(buffer, { x: 3, y: 1 }, ["V", "k"]), buffer)).toEqual({ col: 0, row: 0, length: 40 });
  });

  it("includes both halves of a wide character at the end", () => {
    const wide = bufferOf(["你好ab"]);
    expect(copySelection(run(wide, { x: 0, y: 0 }, ["v", "l"]), wide)).toEqual({ col: 0, row: 0, length: 4 });
  });

  it("pressing v or V again clears the selection; V after v switches to lines", () => {
    expect(copySelection(run(buffer, { x: 0, y: 0 }, ["v", "v"]), buffer)).toBeNull();
    const switched = run(buffer, { x: 0, y: 0 }, ["v", "j", "V"]);
    expect(switched.select).toBe("line");
    expect(copySelection(switched, buffer)).toEqual({ col: 0, row: 0, length: 40 });
    expect(copySelection(run(buffer, { x: 0, y: 0 }, []), buffer)).toBeNull();
  });
});

describe("copy mode effects", () => {
  const buffer = bufferOf(text);
  const state = startCopyMode({ x: 0, y: 0 }, buffer);
  const effect = (key: string, ctrl = false) => copyModeKey(state, { key, ctrl }, buffer).effect;

  it("y and Enter copy; Esc, q and Ctrl+C leave", () => {
    expect(effect("y")).toEqual({ type: "copy" });
    expect(effect("Enter")).toEqual({ type: "copy" });
    expect(effect("Escape")).toEqual({ type: "exit" });
    expect(effect("q")).toEqual({ type: "exit" });
    expect(effect("c", true)).toEqual({ type: "exit" });
  });

  it("/ and ? search, n and N repeat", () => {
    expect(effect("/")).toEqual({ type: "search", direction: "forward" });
    expect(effect("?")).toEqual({ type: "search", direction: "backward" });
    expect(effect("n")).toEqual({ type: "repeat-search", reverse: false });
    expect(effect("N")).toEqual({ type: "repeat-search", reverse: true });
  });

  it("ignores other keys without moving", () => {
    for (const key of ["a", "z", "Tab", "F5"]) {
      const step = copyModeKey(state, { key }, buffer);
      expect(step.handled).toBe(false);
      expect(step.state).toEqual(state);
    }
  });
});

describe("copy mode scrolling", () => {
  it("scrolls only when the cursor leaves the viewport", () => {
    expect(scrollTopFor(5, 3, 4)).toBe(3);
    expect(scrollTopFor(2, 3, 4)).toBe(2);
    expect(scrollTopFor(9, 3, 4)).toBe(6);
  });
});
