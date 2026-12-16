import { describe, expect, it } from "vitest";
import { DRAIN_MS, HOLD_MS, TmuxGateway } from "./gateway";
import { FakeTmux } from "./fakeServer";
import { ManualTimers } from "./testutil";

function setup(version = "3.4") {
  const timers = new ManualTimers();
  const shown: string[] = [];
  const written: string[] = [];
  const queue: string[] = [];
  let feeding = false;
  const server = new FakeTmux({
    version,
    out: (text) => {
      queue.push(text);
      if (feeding) return;
      feeding = true;
      while (queue.length) gateway.feed(queue.shift() as string);
      feeding = false;
    },
  });
  const gateway = new TmuxGateway(
    "pane-9",
    {
      write: (d) => {
        written.push(d);
        server.receive(d.replace(/\n$/, ""));
      },
      text: (d) => shown.push(d),
    },
    timers,
  );
  const ends: string[] = [];
  gateway.onEnd((r) => ends.push(r.kind));
  return { gateway, server, timers, shown, written, ends };
}

describe("TmuxGateway", () => {
  it("shows ordinary output and stays out of the way", () => {
    const { gateway, shown } = setup();
    gateway.feed("hello\r\n$ ");
    expect(shown.join("")).toBe("hello\r\n$ ");
    expect(gateway.active).toBe(false);
  });

  it("switches to control mode at the marker, even when typed by the user", () => {
    const { gateway, server, shown } = setup();
    gateway.feed("$ tmux -CC\r\n");
    server.start();
    expect(gateway.active).toBe(true);
    expect(shown.join("")).toBe("$ tmux -CC\r\n");
    expect(gateway.driver?.snapshot().windows).toHaveLength(1);
  });

  it("holds a possible marker only briefly", () => {
    const { gateway, shown, timers } = setup();
    gateway.feed("abc\x1b");
    expect(shown.join("")).toBe("abc");
    timers.advance(HOLD_MS + 1);
    expect(shown.join("")).toBe("abc\x1b");
  });

  it("returns to the shell when tmux exits, and treats its next output as terminal text", () => {
    const { gateway, server, shown, ends } = setup();
    server.start();
    gateway.detach();
    expect(ends).toEqual(["exit"]);
    expect(gateway.active).toBe(false);
    gateway.feed("[detached (from session anixops)]\r\n$ ");
    expect(shown.join("")).toBe("[detached (from session anixops)]\r\n$ ");
    // And can enter again.
    const again = new FakeTmux({ out: (t) => gateway.feed(t) });
    again.start();
    expect(gateway.active).toBe(true);
  });

  it("keeps shell text that follows %exit in the same chunk, without the terminator", () => {
    const { gateway, server, shown } = setup();
    server.start();
    gateway.feed("%exit\r\n\x1b\\$ ls\r\n");
    expect(shown.join("")).toBe("$ ls\r\n");
  });

  it("handles the terminator arriving in a later chunk, or a lone ESC held back", () => {
    const { gateway, server, shown, timers } = setup();
    server.start();
    gateway.feed("%exit\r\n\x1b");
    gateway.feed("\\prompt");
    expect(shown.join("")).toBe("prompt");

    const second = setup();
    second.server.start();
    second.gateway.feed("%exit\r\n\x1b");
    second.timers.advance(HOLD_MS + 1);
    second.timers.advance(HOLD_MS + 1);
    expect(second.shown.join("")).toBe("\x1b");
    void timers;
  });

  it("explains a tmux that is too old and leaves control mode without showing protocol text", () => {
    const { gateway, server, shown, written, ends, timers } = setup("3.0a");
    server.start();
    expect(ends).toEqual(["too-old"]);
    expect(written[written.length - 1]).toBe("\n");
    // The server answers the empty line with %exit; none of it reaches the terminal.
    expect(shown.join("")).toBe("");
    gateway.feed("$ ");
    expect(shown.join("")).toBe("$ ");
    expect(timers.pending).toBe(0);
  });

  it("stops draining after a deadline so a mute host cannot swallow the terminal", () => {
    const { gateway, server, shown, timers } = setup("3.0a");
    // The host does not answer the empty line that leaves control mode.
    const receive = server.receive.bind(server);
    server.receive = (line) => (line === "" ? undefined : receive(line));
    server.start();
    gateway.feed("");
    timers.advance(DRAIN_MS + 1);
    gateway.feed("echo back\r\n");
    expect(shown.join("")).toBe("echo back\r\n");
  });

  it("ends cleanly when the session ends in control mode", () => {
    const { gateway, server, ends, timers } = setup();
    server.start();
    gateway.dispose();
    expect(ends).toEqual(["closed"]);
    expect(gateway.active).toBe(false);
    expect(timers.pending).toBe(0);
    gateway.feed("anything");
  });

  it("reset ends control mode and forgets half-seen text, ready for a new session", () => {
    const { gateway, server, shown, ends } = setup();
    gateway.feed("abc\x1b");
    server.start();
    gateway.reset();
    expect(ends).toEqual(["closed"]);
    gateway.feed("x\x1bP");
    gateway.feed("1000");
    expect(shown.join("")).toContain("x");
    const fresh = new FakeTmux({ out: (text) => gateway.feed(text) });
    fresh.start();
    expect(gateway.active).toBe(true);
  });

  it("echoes the control stream to the terminal when debugging is on", () => {
    const { gateway, server, shown } = setup();
    gateway.debug = true;
    server.start();
    expect(shown.join("")).toContain("%session-changed $0 anixops");
  });
});
