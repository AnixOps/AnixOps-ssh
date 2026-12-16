/* Composer (iTerm2): a multi-line command editor under the terminal. What it
   sends, and how, is decided here so it can be tested: a shell with
   bracketed paste takes the whole text as one paste and then Enter; any
   other gets one line at a time. */

/** Longest composition sent at once, in UTF-8 bytes (the same bound as a paste). */
export const MAX_COMPOSITION_BYTES = 64 * 1024;
export const MAX_COMPOSER_HISTORY = 50;

export const splitLines = (text: string): string[] => text.replace(/\r\n?/g, "\n").split("\n");

export type SendStep =
  /** Pasted through the terminal: wrapped in the bracketed-paste markers when the shell asked for them. */
  | { type: "paste"; text: string }
  /** Raw input to the session. */
  | { type: "write"; data: string };

/** The steps that send a composition. Trailing blank lines are dropped; a lone
 *  blank composition sends nothing. */
export function planSend(text: string, bracketed: boolean): SendStep[] {
  const lines = splitLines(text);
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length === 0) return [];
  if (bracketed) return [{ type: "paste", text: lines.join("\n") }, { type: "write", data: "\r" }];
  return lines.map((line): SendStep => ({ type: "write", data: `${line}\r` }));
}

export type Verdict = { ok: true } | { ok: false; reason: "empty" | "too-long" };

export function checkComposition(text: string): Verdict {
  if (text.trim() === "") return { ok: false, reason: "empty" };
  if (new TextEncoder().encode(text).length > MAX_COMPOSITION_BYTES) return { ok: false, reason: "too-long" };
  return { ok: true };
}

/** Lines that would run on arrival: more than one non-blank line. */
export const runsManyLines = (text: string): boolean => splitLines(text).filter((line) => line.trim() !== "").length > 1;

/** The history of sent compositions, newest first, without repeats. */
export function pushHistory(history: readonly string[], text: string): string[] {
  const value = text.replace(/\s+$/, "");
  if (value === "") return [...history];
  return [value, ...history.filter((item) => item !== value)].slice(0, MAX_COMPOSER_HISTORY);
}

/** ↑ and ↓ through the history: `index` -1 is the draft being written, and a
 *  `null` text means "back to the draft" (or nothing to change). */
export function stepHistory(
  history: readonly string[],
  index: number,
  direction: "older" | "newer",
): { index: number; text: string | null } {
  if (direction === "older") {
    const next = Math.min(index + 1, history.length - 1);
    return next < 0 || next === index ? { index, text: null } : { index: next, text: history[next] };
  }
  const next = index - 1;
  return next < 0 ? { index: -1, text: null } : { index: next, text: history[next] };
}
