import { describe, expect, it } from "vitest";
import { lastLines, readLines, type BufferLike } from "./terminalText";

/** Rows as xterm stores them: a wrapped row continues the one above it. */
function buffer(rows: (string | { wrapped: string })[]): BufferLike {
  return {
    length: rows.length,
    getLine: (y) => {
      const row = rows[y];
      if (row === undefined) return undefined;
      const wrapped = typeof row !== "string";
      const text = typeof row === "string" ? row : row.wrapped;
      return { isWrapped: wrapped, translateToString: (trim) => (trim ? text.trimEnd() : text) };
    },
  };
}

describe("terminal buffer text", () => {
  const rows = ["$ ls", "a  b", "$ make", "cc main.c", { wrapped: " -o main" }, "error: boom", "$ ", ""];

  it("joins wrapped rows into one line", () => {
    expect(readLines(buffer(rows), 3, 5)).toBe("cc main.c -o main\nerror: boom");
  });

  it("takes the last lines up to the cursor, skipping blank rows at the end", () => {
    const b = buffer(rows);
    expect(lastLines(b, 7, 2)).toBe("error: boom\n$");
    expect(lastLines(b, 7, 3)).toBe("cc main.c -o main\nerror: boom\n$");
    expect(lastLines(b, 7, 100)).toBe("$ ls\na  b\n$ make\ncc main.c -o main\nerror: boom\n$");
    expect(lastLines(buffer(["", ""]), 1, 5)).toBe("");
  });
});
