import { describe, expect, it } from "vitest";
import {
  COMMAND_TIMEOUT_MS,
  MAX_PENDING,
  PANE_BACKLOG,
  PAUSE_ABOVE,
  START_TIMEOUT_MS,
  TmuxDriver,
  keyCommands,
  versionOk,
  type ExitReason,
} from "./driver";
import { FakeTmux } from "./fakeServer";
import { ManualTimers } from "./testutil";

function setup(options: { version?: string } = {}) {
  const timers = new ManualTimers();
  const sent: string[] = [];
  let server: FakeTmux;
  const driver = new TmuxDriver({
    send: (line) => {
      sent.push(line);
      server.receive(line);
    },
    timers,
  });
  // The transport is asynchronous: what the server says while the driver is
  // still busy with the last piece arrives after it.
  const queue: string[] = [];
  let feeding = false;
  server = new FakeTmux({
    ...options,
    out: (text) => {
      queue.push(text);
      if (feeding) return;
      feeding = true;
      while (queue.length) driver.feed(queue.shift() as string);
      feeding = false;
    },
  });
  const exits: ExitReason[] = [];
  driver.onExit((reason) => exits.push(reason));
  return { driver, server, timers, sent, exits };
}

const text = (data: Uint8Array) => new TextDecoder().decode(data);

describe("version check", () => {
  it("accepts 3.2 and newer, in the forms tmux prints", () => {
    for (const v of ["3.2", "3.2a", "3.3a", "3.4", "next-3.5", "4.0", "10.1"]) expect(versionOk(v), v).toBe(true);
    for (const v of ["", "3.1", "3.1c", "3.0a", "2.9", "1.8", "master", "x"]) expect(versionOk(v), v).toBe(false);
  });
});

describe("keyCommands", () => {
  it("types printable text literally and control characters as hex", () => {
    expect(keyCommands("%1", "ls\r")).toEqual(["send-keys -t %1 -l -- 'ls'", "send-keys -t %1 -H d"]);
    expect(keyCommands("%1", "\x1b[A")).toEqual(["send-keys -t %1 -H 1b", "send-keys -t %1 -l -- '[A'"]);
  });

  it("quotes single quotes and keeps semicolons, spaces and UTF-8 inside the quotes", () => {
    expect(keyCommands("%1", "echo 'a;b' 日本")).toEqual(["send-keys -t %1 -l -- 'echo '\\''a;b'\\'' 日本'"]);
  });

  it("sends a UTF-8 control character as its bytes and DEL as hex", () => {
    expect(keyCommands("%1", "\x7f")).toEqual(["send-keys -t %1 -H 7f"]);
    expect(keyCommands("%1", "\u0085")).toEqual(["send-keys -t %1 -H c2 85"]);
  });

  it("batches a long input into bounded commands", () => {
    const commands = keyCommands("%1", "a".repeat(1000));
    expect(commands.length).toBe(4);
    expect(commands.every((c) => c.length < 300)).toBe(true);
    const hex = keyCommands("%1", "\r".repeat(300));
    expect(hex.length).toBe(3);
  });

  it("never produces a line break inside a command", () => {
    for (const command of keyCommands("%1", "a\nb\r\nc")) expect(command).not.toMatch(/[\r\n]/);
  });
});

describe("start", () => {
  it("checks the version, sets the size options and lists the windows", () => {
    const { driver, server, sent } = setup();
    server.start();
    expect(sent.slice(0, 3)).toEqual([
      'display-message -p "#{version}"',
      "refresh-client -f pause-after=5",
      expect.stringContaining("list-windows"),
    ]);
    const snap = driver.snapshot();
    expect(snap.phase).toBe("ready");
    expect(snap.version).toBe("3.4");
    expect(snap.session).toEqual({ id: "$0", name: "anixops" });
    expect(snap.windows.map((w) => [w.id, w.name, w.activePane])).toEqual([["@0", "bash", "%0"]]);
    expect(snap.activeWindow).toBe("@0");
    expect(snap.panes["%0"]).toMatchObject({ cols: 80, rows: 24, window: "@0" });
  });

  it("does not answer the server's own opening block with a command's reply", () => {
    const { driver, server } = setup();
    server.start();
    expect(driver.snapshot().version).toBe("3.4");
  });

  it("sends the client size it was given before the handshake", () => {
    const { driver, server, sent } = setup();
    driver.setClientSize(120, 40);
    server.start();
    expect(sent).toContain("refresh-client -C 120x40");
    expect(driver.snapshot().panes["%0"]).toMatchObject({ cols: 120, rows: 40 });
  });

  it("refuses a tmux that is too old, leaves control mode and says why", () => {
    const { driver, server, sent, exits } = setup({ version: "3.1c" });
    server.start();
    expect(exits).toEqual([{ kind: "too-old", version: "3.1c" }]);
    expect(sent[sent.length - 1]).toBe("");
    expect(driver.snapshot().phase).toBe("exited");
  });

  it("treats an empty #{version} (tmux before 3.2) as too old", () => {
    const { server, exits } = setup({ version: "" });
    server.start();
    expect(exits).toEqual([{ kind: "too-old", version: "" }]);
  });

  it("gives up when the host never speaks control mode", () => {
    const { driver, timers, sent, exits } = setup();
    timers.advance(START_TIMEOUT_MS + 1);
    expect(exits).toEqual([{ kind: "no-response" }]);
    expect(sent).toEqual([""]);
    expect(driver.snapshot().phase).toBe("exited");
    expect(timers.pending).toBe(0);
  });

  it("does not time out once the server answered", () => {
    const { timers, server, exits } = setup();
    server.start();
    timers.advance(START_TIMEOUT_MS * 3);
    expect(exits).toEqual([]);
  });
});

describe("windows and panes", () => {
  it("follows new windows, renames, active window and closing", () => {
    const { driver, server } = setup();
    server.start();
    driver.newWindow();
    let snap = driver.snapshot();
    expect(snap.windows.map((w) => w.id)).toEqual(["@0", "@1"]);
    expect(snap.activeWindow).toBe("@1");
    expect(snap.panes["%1"]).toMatchObject({ window: "@1" });

    driver.feed("%window-renamed @1 build logs\r\n");
    expect(driver.snapshot().windows[1].name).toBe("build logs");

    driver.selectWindow("@0");
    expect(driver.snapshot().activeWindow).toBe("@0");

    driver.killWindow("@1");
    snap = driver.snapshot();
    expect(snap.windows.map((w) => w.id)).toEqual(["@0"]);
    expect(snap.panes["%1"]).toBeUndefined();
  });

  it("splits a pane into two and reads the layout", () => {
    const { driver, server } = setup();
    server.start();
    driver.splitPane("%0", "row");
    const snap = driver.snapshot();
    expect(Object.keys(snap.panes)).toEqual(["%0", "%1"]);
    expect(snap.panes["%0"].cols + snap.panes["%1"].cols + 1).toBe(80);
    expect(snap.windows[0].activePane).toBe("%1");
    expect(server.log).toContain('split-window -t %0 -h -c "#{pane_current_path}"');
    driver.splitPane("%1", "col");
    expect(Object.keys(driver.snapshot().panes)).toHaveLength(3);
    expect(server.log).toContain('split-window -t %1 -v -c "#{pane_current_path}"');
  });

  it("drops a pane that was killed and keeps the others", () => {
    const { driver, server } = setup();
    server.start();
    driver.splitPane("%0", "row");
    driver.killPane("%0");
    expect(Object.keys(driver.snapshot().panes)).toEqual(["%1"]);
    expect(driver.snapshot().panes["%1"].cols).toBe(80);
  });

  it("applies a layout change and ignores one whose checksum is wrong", () => {
    const { driver, server } = setup();
    server.start();
    driver.feed("%layout-change @0 0000,80x24,0,0,0 0000,80x24,0,0,0 *\r\n");
    expect(driver.snapshot().windows[0].layout).toMatch(/^b25d/);
    driver.setClientSize(100, 30);
    expect(driver.snapshot().panes["%0"]).toMatchObject({ cols: 100, rows: 30 });
  });

  it("marks a zoomed window from the layout flags", () => {
    const { driver, server } = setup();
    server.start();
    driver.feed(`%layout-change @0 ${server.windows[0].root && "b25d,80x24,0,0,0"} b25d,80x24,0,0,0 *Z\r\n`);
    expect(driver.snapshot().windows[0].zoomed).toBe(true);
  });

  it("tracks the active pane and the pane mode", () => {
    const { driver, server } = setup();
    server.start();
    driver.splitPane("%0", "row");
    driver.feed("%window-pane-changed @0 %0\r\n");
    expect(driver.snapshot().windows[0].activePane).toBe("%0");
    driver.feed("%pane-mode-changed %0\r\n");
    expect(server.log.some((l) => l.includes("pane_in_mode"))).toBe(true);
  });

  it("ignores unknown notifications and notifications about unknown panes", () => {
    const { driver, server } = setup();
    server.start();
    const before = driver.snapshot().rev;
    driver.feed("%subscription-changed x $1 @1 1 %1 : v\r\n%output %99 zz\r\n%future-thing 1 2\r\n");
    expect(driver.snapshot().rev).toBe(before);
    expect(driver.snapshot().phase).toBe("ready");
  });

  it("follows a switch to another session", () => {
    const { driver, server } = setup();
    server.start();
    driver.feed("%session-changed $5 other\r\n");
    expect(driver.snapshot().session).toEqual({ id: "$5", name: "other" });
    driver.feed("%session-renamed $5 renamed\r\n");
    expect(driver.snapshot().session?.name).toBe("renamed");
  });
});

describe("pane output", () => {
  it("fills in the history first, then the live output, in order", () => {
    const { driver, server } = setup();
    server.start();
    const got: string[] = [];
    driver.attachPane("%0", (data) => got.push(text(data)));
    server.pane("%0", "ls\r\n");
    expect(got.join("")).toContain("user@host:~$");
    expect(got[got.length - 1]).toBe("ls\r\n");
    // The history holds a full screen and puts the cursor where the pane's is.
    expect(got[0].split("\r\n").length).toBeGreaterThanOrEqual(24);
    expect(got[0]).toMatch(/\x1b\[\d+;\d+H$/);
  });

  it("drops output that is already part of the history", () => {
    const { driver, server } = setup();
    // The pane exists, its history is asked for, and output comes before the reply.
    server.start();
    const got: string[] = [];
    driver.splitPane("%0", "row");
    driver.attachPane("%1", (data) => got.push(text(data)));
    const seen = got.join("");
    expect(seen.match(/user@host:~\$/g)?.length).toBe(1);
  });

  it("keeps output for a pane that has no terminal yet, and hands it over on attach", () => {
    const { driver, server } = setup();
    server.start();
    server.pane("%0", "early\r\n");
    const got: string[] = [];
    driver.attachPane("%0", (data) => got.push(text(data)));
    expect(got.join("")).toContain("early");
  });

  it("bounds what it keeps for a pane without a terminal", () => {
    const { driver, server } = setup();
    server.start();
    const chunk = "x".repeat(60_000);
    for (let i = 0; i < 40; i += 1) server.pane("%0", chunk);
    let total = 0;
    driver.attachPane("%0", (data) => (total += data.length));
    expect(total).toBeLessThanOrEqual(PANE_BACKLOG + 60_000 + 10_000);
    expect(total).toBeGreaterThan(0);
  });

  it("decodes escapes in %extended-output too", () => {
    const { driver, server } = setup();
    server.start();
    const got: string[] = [];
    driver.attachPane("%0", (data) => got.push(text(data)));
    driver.feed("%extended-output %0 5 : a\\015\\012b\r\n");
    expect(got[got.length - 1]).toBe("a\r\nb");
  });

  it("stops delivering to a terminal that detached", () => {
    const { driver, server } = setup();
    server.start();
    const got: string[] = [];
    const stop = driver.attachPane("%0", (data) => got.push(text(data)));
    stop();
    const before = got.length;
    server.pane("%0", "later");
    expect(got.length).toBe(before);
  });
});

/** Output in pieces the size tmux sends. */
function flood(server: FakeTmux, pane: string, bytes: number): void {
  for (let sent = 0; sent < bytes; sent += 8000) server.pane(pane, "y".repeat(Math.min(8000, bytes - sent)));
}

describe("flow control", () => {
  it("pauses a pane whose terminal falls behind and continues once it caught up", () => {
    const { driver, server } = setup();
    server.start();
    let written = 0;
    driver.attachPane("%0", (data) => (written += data.length));
    const before = server.log.length;
    flood(server, "%0", PAUSE_ABOVE + 10);
    expect(server.log.slice(before)).toEqual(["refresh-client -A '%0:pause'"]);
    // More output while paused does not pause again.
    server.pane("%0", "z");
    expect(server.log.filter((l) => l.endsWith(":pause'"))).toHaveLength(1);
    driver.ack("%0", written);
    expect(server.log[server.log.length - 1]).toBe("refresh-client -A '%0:continue'");
  });

  it("continues a pane that tmux itself paused (%pause) once the terminal is idle", () => {
    const { driver, server } = setup();
    server.start();
    driver.attachPane("%0", () => {});
    driver.feed("%pause %0\r\n");
    expect(server.log[server.log.length - 1]).toBe("refresh-client -A '%0:continue'");
    driver.feed("%continue %0\r\n");
    expect(driver.snapshot().phase).toBe("ready");
  });

  it("does not continue a %pause while the terminal still has a backlog", () => {
    const { driver, server } = setup();
    server.start();
    let written = 0;
    driver.attachPane("%0", (data) => (written += data.length));
    flood(server, "%0", 100_000);
    driver.feed("%pause %0\r\n");
    expect(server.log.some((l) => l.endsWith(":continue'"))).toBe(false);
    driver.ack("%0", written);
    expect(server.log[server.log.length - 1]).toBe("refresh-client -A '%0:continue'");
  });

  it("forgets what a closed terminal owed", () => {
    const { driver, server } = setup();
    server.start();
    const stop = driver.attachPane("%0", () => {});
    flood(server, "%0", PAUSE_ABOVE + 1);
    stop();
    expect(server.log[server.log.length - 1]).toBe("refresh-client -A '%0:continue'");
  });
});

describe("input and commands", () => {
  it("sends keys to a pane through send-keys", () => {
    const { driver, server } = setup();
    server.start();
    driver.sendInput("%0", "echo hi\r");
    expect(server.keys["%0"]).toBe("echo hi\r");
  });

  it("refuses a pane id that is not one, so nothing can be injected", () => {
    const { driver, server, sent } = setup();
    server.start();
    const before = sent.length;
    expect(driver.sendInput("%0; kill-server", "x")).toBe(false);
    driver.killPane("%1 ; kill-server");
    driver.killWindow("@a");
    driver.selectPane("x");
    driver.resizePane("%0;x", "row", 10);
    expect(sent.length).toBe(before);
  });

  it("refuses a command with a line break and one that is too long", () => {
    const { driver, server } = setup();
    server.start();
    let result: boolean | null = null;
    expect(driver.command("a\nkill-server", (r) => (result = r.ok))).toBe(false);
    expect(result).toBe(false);
    expect(driver.command("x".repeat(9000))).toBe(false);
  });

  it("answers each command with its own reply, in order", () => {
    const { driver, server } = setup();
    server.start();
    const replies: string[] = [];
    driver.command('display-message -p "#{version}"', (r) => replies.push(`a:${r.lines.join("|")}`));
    driver.command("bogus-command", (r) => replies.push(`b:${r.ok}`));
    driver.command(server.log.length ? "list-windows" : "list-windows", (r) => replies.push(`c:${r.lines.length}`));
    expect(replies).toEqual(["a:3.4", "b:false", "c:1"]);
  });

  it("sends the client size only when it changed, and clamps it", () => {
    const { driver, server } = setup();
    server.start();
    driver.setClientSize(100, 30);
    driver.setClientSize(100, 30);
    driver.setClientSize(100.9, 30.2);
    driver.setClientSize(1, 5000);
    expect(server.log.filter((l) => l.startsWith("refresh-client -C"))).toEqual([
      "refresh-client -C 100x30",
      "refresh-client -C 2x1000",
    ]);
  });

  it("resizes a pane in cells", () => {
    const { driver, server } = setup();
    server.start();
    driver.resizePane("%0", "row", 33.4);
    driver.resizePane("%0", "col", 0);
    expect(server.log.slice(-2)).toEqual(["resize-pane -t %0 -x 33", "resize-pane -t %0 -y 1"]);
  });

  it("bounds the commands waiting for an answer", () => {
    const { driver, server } = setup();
    server.start();
    server.silent = true;
    let accepted = 0;
    let failed = 0;
    for (let i = 0; i < MAX_PENDING + 100; i += 1) {
      if (driver.command("list-windows", (r) => !r.ok && (failed += 1))) accepted += 1;
    }
    expect(accepted).toBe(MAX_PENDING);
    // The ones beyond the limit heard "no" at once.
    expect(failed).toBe(100);
    expect(driver.sendInput("%0", "x".repeat(100_000))).toBe(false);
  });
});

describe("deadlines", () => {
  it("fails a command the server never answers and leaves nothing waiting", () => {
    const { driver, server, timers } = setup();
    server.start();
    server.silent = true;
    const results: boolean[] = [];
    driver.command("list-windows", (r) => results.push(r.ok));
    timers.advance(COMMAND_TIMEOUT_MS + 1);
    expect(results).toEqual([false]);
    // A late reply is matched to its command and does nothing else.
    expect(driver.snapshot().phase).toBe("ready");
  });

  it("gives up after repeated stalls, leaving control mode", () => {
    const { driver, server, timers, sent, exits } = setup();
    server.start();
    server.silent = true;
    for (let i = 0; i < 3; i += 1) driver.command("list-windows");
    timers.advance(COMMAND_TIMEOUT_MS + 1);
    expect(exits).toEqual([{ kind: "stalled" }]);
    expect(sent[sent.length - 1]).toBe("");
    expect(timers.pending).toBe(0);
    expect(driver.command("list-windows")).toBe(false);
  });

  it("a late reply after the timeout is consumed by the command it belongs to", () => {
    const { driver, server, timers } = setup();
    server.start();
    server.silent = true;
    const seen: string[] = [];
    driver.command("a-one", (r) => seen.push(`one:${r.ok}`));
    timers.advance(COMMAND_TIMEOUT_MS + 1);
    driver.command('display-message -p "#{version}"', (r) => seen.push(`two:${r.lines[0]}`));
    // The server answers the first (late), then the second.
    driver.feed("%begin 1 900 1\r\n%end 1 900 1\r\n%begin 1 901 1\r\n3.4\r\n%end 1 901 1\r\n");
    expect(seen).toEqual(["one:false", "two:3.4"]);
  });
});

describe("exit", () => {
  it("ends on %exit, fails what was pending and hands back the rest", () => {
    const { driver, server, exits } = setup();
    server.start();
    server.silent = true;
    const results: boolean[] = [];
    driver.command("list-windows", (r) => results.push(r.ok));
    driver.feed("%exit server exited\r\n\x1b\\$ ");
    expect(exits).toEqual([{ kind: "exit", text: "server exited" }]);
    expect(results).toEqual([false]);
    expect(driver.takeRest()).toBe("\x1b\\$ ");
    expect(driver.snapshot().phase).toBe("exited");
  });

  it("ignores everything after the end", () => {
    const { driver, server, sent } = setup();
    server.start();
    driver.feed("%exit\r\n");
    const rev = driver.snapshot().rev;
    driver.feed("%window-add @9\r\n%output %0 x\r\n");
    driver.sendInput("%0", "x");
    driver.splitPane("%0", "row");
    expect(driver.snapshot().rev).toBe(rev);
    expect(sent.some((l) => l.includes("split-window"))).toBe(false);
  });

  it("detach asks tmux, and an empty line follows if it stays quiet", () => {
    const { driver, server, timers, sent, exits } = setup();
    server.start();
    server.silent = true;
    driver.detach();
    driver.detach();
    expect(sent.filter((l) => l === "detach-client")).toHaveLength(1);
    timers.advance(2001);
    expect(sent[sent.length - 1]).toBe("");
    timers.advance(2001);
    expect(exits).toEqual([{ kind: "closed" }]);
    expect(timers.pending).toBe(0);
  });

  it("detach ends cleanly when tmux answers with %exit", () => {
    const { driver, server, timers, exits } = setup();
    server.start();
    driver.detach();
    expect(exits).toEqual([{ kind: "exit", text: "" }]);
    expect(timers.pending).toBe(0);
    expect(driver.snapshot().exit).toEqual({ kind: "exit", text: "" });
  });

  it("closed() ends it at once and notifies late listeners", () => {
    const { driver, server, timers } = setup();
    server.start();
    driver.closed();
    const late: ExitReason[] = [];
    driver.onExit((r) => late.push(r));
    expect(late).toEqual([{ kind: "closed" }]);
    expect(timers.pending).toBe(0);
  });

  it("tells subscribers about every change, once per feed", () => {
    const { driver, server } = setup();
    let calls = 0;
    driver.subscribe(() => (calls += 1));
    server.start();
    expect(calls).toBeGreaterThan(0);
    const before = calls;
    driver.feed("%window-renamed @0 a\r\n");
    expect(calls).toBe(before + 1);
    driver.feed("%sessions-changed\r\n");
    expect(calls).toBe(before + 1);
  });
});
