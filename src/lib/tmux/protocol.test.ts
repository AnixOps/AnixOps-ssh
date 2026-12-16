import { describe, expect, it } from "vitest";
import {
  CONTROL_START,
  ControlParser,
  MAX_BLOCK_LINES,
  MAX_LINE,
  StartDetector,
  parseNotification,
  unescapeOutput,
} from "./protocol";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("unescapeOutput", () => {
  it("turns octal escapes into bytes", () => {
    expect(Array.from(unescapeOutput("a\\015\\012b"))).toEqual([97, 13, 10, 98]);
    expect(Array.from(unescapeOutput("\\033[0m"))).toEqual([27, 91, 48, 109]);
  });

  it("decodes an escaped backslash", () => {
    expect(text(unescapeOutput("a\\134b"))).toBe("a\\b");
  });

  it("keeps UTF-8 text whole", () => {
    expect(text(unescapeOutput("日本語 \\015é"))).toBe("日本語 \ré");
  });

  it("leaves a lone or malformed backslash alone", () => {
    expect(text(unescapeOutput("a\\"))).toBe("a\\");
    expect(text(unescapeOutput("a\\9zz"))).toBe("a\\9zz");
    expect(text(unescapeOutput("a\\01"))).toBe("a\\01");
    // Only three digits, and the first can be 0-3 (a byte).
    expect(Array.from(unescapeOutput("\\477"))).toEqual([92, 52, 55, 55]);
  });

  it("is empty for empty input", () => {
    expect(unescapeOutput("").length).toBe(0);
  });
});

describe("notifications", () => {
  it("parses %output", () => {
    const event = parseNotification("%output %3 hi\\015\\012");
    expect(event).toMatchObject({ kind: "output", pane: "%3", extended: false, age: null });
    expect(event && event.kind === "output" && Array.from(event.data)).toEqual([104, 105, 13, 10]);
  });

  it("parses %output with empty data and with spaces in it", () => {
    expect(parseNotification("%output %3 ")).toMatchObject({ kind: "output", pane: "%3" });
    const event = parseNotification("%output %3 a b  c");
    expect(event && event.kind === "output" && text(event.data)).toBe("a b  c");
  });

  it("parses %extended-output with its age", () => {
    const event = parseNotification("%extended-output %0 1234 : abc\\134");
    expect(event).toMatchObject({ kind: "output", pane: "%0", extended: true, age: 1234 });
    expect(event && event.kind === "output" && text(event.data)).toBe("abc\\");
  });

  it("parses %extended-output with reserved fields before the colon and empty data", () => {
    const event = parseNotification("%extended-output %1 7 x y : q");
    expect(event && event.kind === "output" && text(event.data)).toBe("q");
    const empty = parseNotification("%extended-output %1 0 : ");
    expect(empty && empty.kind === "output" && empty.data.length).toBe(0);
    expect(parseNotification("%extended-output %1 7 no colon")).toBeNull();
  });

  it("rejects an output line for something that is not a pane", () => {
    expect(parseNotification("%output 3 hi")).toBeNull();
    expect(parseNotification("%output @3 hi")).toBeNull();
  });

  it("parses window notifications", () => {
    expect(parseNotification("%window-add @4")).toEqual({ kind: "window-add", window: "@4", linked: true });
    expect(parseNotification("%unlinked-window-add @4")).toEqual({ kind: "window-add", window: "@4", linked: false });
    expect(parseNotification("%window-close @4")).toEqual({ kind: "window-close", window: "@4", linked: true });
    expect(parseNotification("%unlinked-window-close @9")).toEqual({ kind: "window-close", window: "@9", linked: false });
    expect(parseNotification("%window-renamed @4 my shell")).toEqual({
      kind: "window-renamed",
      window: "@4",
      name: "my shell",
      linked: true,
    });
    expect(parseNotification("%window-pane-changed @4 %7")).toEqual({ kind: "window-pane-changed", window: "@4", pane: "%7" });
    expect(parseNotification("%window-add 4")).toBeNull();
  });

  it("parses %layout-change with and without the extra fields", () => {
    expect(parseNotification("%layout-change @1 aaaa,1x1,0,0,0 bbbb,1x1,0,0,0 *")).toEqual({
      kind: "layout-change",
      window: "@1",
      layout: "aaaa,1x1,0,0,0",
      visibleLayout: "bbbb,1x1,0,0,0",
      flags: "*",
    });
    expect(parseNotification("%layout-change @1 aaaa,1x1,0,0,0")).toMatchObject({ visibleLayout: null, flags: "" });
    expect(parseNotification("%layout-change @1")).toBeNull();
  });

  it("parses session notifications", () => {
    expect(parseNotification("%session-changed $1 my session")).toEqual({ kind: "session-changed", session: "$1", name: "my session" });
    expect(parseNotification("%session-renamed $1 other")).toEqual({ kind: "session-renamed", session: "$1", name: "other" });
    expect(parseNotification("%session-window-changed $1 @3")).toEqual({ kind: "session-window-changed", session: "$1", window: "@3" });
    expect(parseNotification("%sessions-changed")).toEqual({ kind: "sessions-changed" });
    expect(parseNotification("%session-changed 1 x")).toBeNull();
  });

  it("parses pane mode, pause, continue and exit", () => {
    expect(parseNotification("%pane-mode-changed %2")).toEqual({ kind: "pane-mode-changed", pane: "%2" });
    expect(parseNotification("%pause %2")).toEqual({ kind: "pause", pane: "%2" });
    expect(parseNotification("%continue %2")).toEqual({ kind: "continue", pane: "%2" });
    expect(parseNotification("%exit")).toEqual({ kind: "exit", reason: "" });
    expect(parseNotification("%exit server exited unexpectedly")).toEqual({ kind: "exit", reason: "server exited unexpectedly" });
    expect(parseNotification("%pause 2")).toBeNull();
  });

  it("ignores notifications it does not know", () => {
    expect(parseNotification("%client-session-changed c1 $1 s")).toBeNull();
    expect(parseNotification("%subscription-changed x $1 @1 1 %1 : v")).toBeNull();
    expect(parseNotification("%something-new a b c")).toBeNull();
    expect(parseNotification("%")).toBeNull();
  });
});

describe("ControlParser", () => {
  it("correlates a %begin/%end block", () => {
    const parser = new ControlParser();
    const events = parser.push("%begin 100 7 1\r\nline one\r\nline two\r\n%end 100 7 1\r\n");
    expect(events).toEqual([{ kind: "block", time: 100, number: 7, ok: true, fromClient: true, lines: ["line one", "line two"], truncated: false }]);
  });

  it("reports %error blocks and server-started blocks", () => {
    const parser = new ControlParser();
    const events = parser.push("%begin 1 2 0\n%end 1 2 0\n%begin 1 3 1\nbad\n%error 1 3 1\n");
    expect(events).toMatchObject([
      { kind: "block", number: 2, ok: true, fromClient: false, lines: [] },
      { kind: "block", number: 3, ok: false, fromClient: true, lines: ["bad"] },
    ]);
  });

  it("keeps lines that look like notifications inside a block as its body", () => {
    const parser = new ControlParser();
    const events = parser.push("%begin 1 5 1\n%0\n%output %1 x\n%end 9 4 1\n%end 1 5 1\n");
    expect(events).toMatchObject([{ kind: "block", number: 5, lines: ["%0", "%output %1 x", "%end 9 4 1"] }]);
  });

  it("handles input split at any point", () => {
    const whole = "%begin 1 5 1\r\nabc\r\n%end 1 5 1\r\n%output %1 h\\015\r\n%exit\r\n";
    const reference = new ControlParser().push(whole);
    for (let cut = 1; cut < whole.length; cut += 1) {
      const parser = new ControlParser();
      const events = [...parser.push(whole.slice(0, cut)), ...parser.push(whole.slice(cut))];
      expect(events).toEqual(reference);
    }
  });

  it("ignores lines that are not notifications, outside a block", () => {
    const parser = new ControlParser();
    expect(parser.push("noise\r\n\r\n%sessions-changed\r\n")).toEqual([{ kind: "sessions-changed" }]);
  });

  it("drops a line past the limit and goes on", () => {
    const parser = new ControlParser();
    const long = `%output %1 ${"a".repeat(MAX_LINE + 10)}`;
    const events = parser.push(`${long}\n%sessions-changed\n`);
    expect(events).toEqual([{ kind: "oversize", length: expect.any(Number) }, { kind: "sessions-changed" }]);
  });

  it("drops an oversized line that arrives in pieces, without buffering it", () => {
    const parser = new ControlParser();
    const events = [];
    events.push(...parser.push("%output %1 "));
    for (let i = 0; i < 20; i += 1) events.push(...parser.push("b".repeat(MAX_LINE / 4)));
    events.push(...parser.push("\n%sessions-changed\n"));
    expect(events.filter((e) => e.kind === "oversize")).toHaveLength(1);
    expect(events[events.length - 1]).toEqual({ kind: "sessions-changed" });
    // A line right at the limit still passes.
    const ok = new ControlParser().push(`%output %1 ${"c".repeat(MAX_LINE - 20)}\n`);
    expect(ok).toHaveLength(1);
  });

  it("truncates a block that is too long and still closes it", () => {
    const parser = new ControlParser();
    const body = Array.from({ length: MAX_BLOCK_LINES + 50 }, (_, i) => `l${i}`).join("\n");
    const events = parser.push(`%begin 1 1 1\n${body}\n%end 1 1 1\n`);
    expect(events).toHaveLength(1);
    const block = events[0];
    expect(block.kind === "block" && block.truncated).toBe(true);
    expect(block.kind === "block" && block.lines.length).toBe(MAX_BLOCK_LINES);
  });

  it("stops at %exit and hands back what follows", () => {
    const parser = new ControlParser();
    const events = parser.push("%output %1 a\n%exit\r\n\x1b\\shell$ ");
    expect(events.map((e) => e.kind)).toEqual(["output", "exit"]);
    expect(parser.takeRest()).toBe("\x1b\\shell$ ");
    expect(parser.takeRest()).toBeNull();
  });

  it("does not treat %exit inside a block as an exit", () => {
    const parser = new ControlParser();
    const events = parser.push("%begin 1 1 1\n%exit\n%end 1 1 1\n");
    expect(events.map((e) => e.kind)).toEqual(["block"]);
    expect(parser.takeRest()).toBeNull();
  });

  it("ignores a malformed guard", () => {
    const parser = new ControlParser();
    expect(parser.push("%begin x y z\n%end 1 1 1\n%sessions-changed\n")).toEqual([{ kind: "sessions-changed" }]);
    expect(parser.inBlock()).toBe(false);
  });
});

describe("StartDetector", () => {
  it("finds the marker in one piece", () => {
    const detector = new StartDetector();
    expect(detector.push(`$ tmux -CC\r\n${CONTROL_START}%begin 1 1 0\r\n`)).toEqual({
      text: "$ tmux -CC\r\n",
      control: "%begin 1 1 0\r\n",
    });
  });

  it("finds a marker split across chunks, at every split", () => {
    for (let cut = 1; cut < CONTROL_START.length; cut += 1) {
      const detector = new StartDetector();
      const first = detector.push(`abc${CONTROL_START.slice(0, cut)}`);
      expect(first).toEqual({ text: "abc", control: null });
      expect(detector.holding).toBe(true);
      expect(detector.push(`${CONTROL_START.slice(cut)}rest`)).toEqual({ text: "", control: "rest" });
    }
  });

  it("gives back a held tail that turns out not to be the marker", () => {
    const detector = new StartDetector();
    expect(detector.push("x\x1bP1")).toEqual({ text: "x", control: null });
    expect(detector.push("2 more")).toEqual({ text: "\x1bP12 more", control: null });
    expect(detector.holding).toBe(false);
  });

  it("flushes what it holds", () => {
    const detector = new StartDetector();
    detector.push("a\x1b");
    expect(detector.flush()).toBe("\x1b");
    expect(detector.flush()).toBe("");
  });

  it("passes plain text through", () => {
    expect(new StartDetector().push("hello")).toEqual({ text: "hello", control: null });
  });
});
