import { Terminal } from "@xterm/headless";
import { describe, expect, it, vi } from "vitest";
import type { ShellIntegrationHandle } from "./attach";
import { ShellIntegrationLineSource } from "./lineSource";

// The strings read the page's language when they load; there is no page here.
vi.stubGlobal("window", { location: { search: "?lang=en" }, localStorage: undefined });
const { attachShellIntegration, usedCells } = await import("./attach");

/* The real xterm parser and markers (headless), with the parts of the
   browser terminal that draw (decorations, selection) replaced by stubs. */

const osc = (body: string) => `\u001b]6973;${body}\u0007`;

function setup(rows = 24, scrollback = 1000) {
  const terminal = new Terminal({ cols: 40, rows, scrollback, allowProposedApi: true });
  const calls = { selected: [] as [number, number][], scrolled: [] as number[], decorations: 0 };
  const stub = terminal as unknown as Record<string, unknown>;
  stub.registerDecoration = () => {
    calls.decorations++;
    return undefined;
  };
  stub.selectLines = (a: number, b: number) => calls.selected.push([a, b]);
  stub.scrollToLine = (line: number) => calls.scrolled.push(line);
  stub.scrollToBottom = () => {};
  // The browser terminal says when a write was parsed; here the helper below does.
  const parsedListeners = new Set<() => void>();
  stub.onWriteParsed = (listener: () => void) => {
    parsedListeners.add(listener);
    return { dispose: () => parsedListeners.delete(listener) };
  };
  const source = new ShellIntegrationLineSource();
  const handle = attachShellIntegration(terminal as never, source, () => {});
  const write = (data: string) =>
    new Promise<void>((resolve) =>
      terminal.write(data, () => {
        for (const listener of parsedListeners) listener();
        resolve();
      }),
    );
  /** One prompt, the typed command, its output (`out` lines) and its end. */
  const run = (command: string, out: string[], code: number, dir = "/srv/app") =>
    write(
      osc(`P;${encodeURIComponent(dir)}`) +
        osc("A") +
        "$ " +
        osc("B") +
        `${command}\r\n` +
        osc(`C;${encodeURIComponent(command)}`) +
        out.map((line) => `${line}\r\n`).join("") +
        osc(`D;${code}`),
    );
  return { terminal, handle, source, calls, write, run };
}

const idOf = (handle: ShellIntegrationHandle, command: string) => handle.list().find((entry) => entry.command === command)?.id as number;

describe("attachShellIntegration with the real parser", () => {
  it("starts a new shell without the old directory, running command or input mode", async () => {
    const { handle, source, write, run } = setup();
    await write(osc("R;bash"));
    await run("pwd", ["/srv/app"], 0);
    await write(osc("A") + "$ " + osc("B") + "job\r\n" + osc("C;job"));
    expect(handle.running()).toBe("job");
    expect(handle.cwd()).toBe("/srv/app");
    const changed = vi.fn();
    source.onChange(changed);
    handle.resetSession();
    expect(changed).toHaveBeenCalledOnce();
    expect(handle.integrated()).toBe(false);
    expect(handle.cwd()).toBeUndefined();
    expect(handle.running()).toBeNull();
    expect(handle.list().map((entry) => entry.command)).toEqual(["pwd"]);
    source.feed("new");
    expect(source.line()).toBe("new");
  });

  it("records each command with its exit code, folder and times", async () => {
    const { handle, run, write } = setup();
    await write(osc("R;bash"));
    await run("ls", ["a", "b"], 0, "/srv/app");
    await run("false", [], 1, "/srv/app/sub");
    expect(handle.integrated()).toBe(true);
    const [first, second] = handle.list();
    expect(first).toMatchObject({ command: "ls", exitCode: 0, status: "succeeded" });
    expect(second).toMatchObject({ command: "false", exitCode: 1, status: "failed" });
    // The folder is the one reported before the command, which is where it ran.
    expect(first.cwd).toBe("/srv/app");
    expect(second.cwd).toBe("/srv/app/sub");
    expect(first.durationMs).not.toBeNull();
    expect(handle.visitedDirs()).toEqual(["/srv/app/sub", "/srv/app"]);
  });

  it("copies exactly the output of a command", async () => {
    const { handle, run } = setup();
    await run("seq 3", ["1", "2", "3"], 0);
    await run("echo hi", ["hi"], 0);
    await run("true", [], 0);
    expect(handle.output(idOf(handle, "seq 3"))).toBe("1\n2\n3");
    expect(handle.output(idOf(handle, "echo hi"))).toBe("hi");
    expect(handle.output(idOf(handle, "true"))).toBeNull();
    expect(handle.lastId()).toBe(idOf(handle, "true"));
  });

  it("finds the command at a buffer line", async () => {
    const { handle, run } = setup();
    await run("one", ["x", "y"], 0);
    await run("two", ["z"], 0);
    const one = idOf(handle, "one");
    const two = idOf(handle, "two");
    expect(handle.commandAtLine(0)).toBe(one);
    expect(handle.commandAtLine(2)).toBe(one);
    expect(handle.commandAtLine(3)).toBe(two);
    expect(handle.commandAtLine(4)).toBe(two);
  });

  it("selects the output lines and scrolls to a prompt", async () => {
    const { handle, run, calls } = setup();
    await run("one", ["x", "y"], 0);
    await run("two", ["z"], 0);
    expect(handle.selectOutput(idOf(handle, "one"))).toBe(true);
    expect(calls.selected).toEqual([[1, 2]]);
    expect(handle.reveal(idOf(handle, "two"))).toBe(true);
    expect(calls.scrolled).toEqual([3]);
  });

  it("includes an unterminated last output line", async () => {
    const { handle, write } = setup();
    await write(osc("A") + "$ " + osc("B") + "printf hi\r\n" + osc("C;printf hi") + "hi" + osc("D;0"));
    expect(handle.output(idOf(handle, "printf hi"))).toBe("hi");
  });

  it("keeps the output of a command still running, up to the cursor", async () => {
    const { handle, write } = setup();
    await write(osc("A") + "$ " + osc("B") + "tail\r\n" + osc("C;tail") + "l1\r\nl2\r\n");
    expect(handle.output(idOf(handle, "tail"))).toBe("l1\nl2");
    expect(handle.running()).toBe("tail");
  });

  it("drops the commands that scroll out of the buffer", async () => {
    const { handle, run } = setup(5, 20);
    for (let i = 0; i < 40; i++) await run(`c${i}`, ["o"], 0);
    const kept = handle.list();
    expect(kept.length).toBeGreaterThan(5);
    expect(kept.length).toBeLessThan(40);
    expect(kept.at(-1)?.command).toBe("c39");
    // What is left can still be read.
    expect(handle.output(kept.at(-1)!.id)).toBe("o");
  });

  it("tells subscribers when something changed, and says nothing after dispose", async () => {
    const { handle, run } = setup();
    let told = 0;
    const stop = handle.subscribe(() => told++);
    const before = handle.version();
    await run("a", [], 0);
    expect(handle.version()).toBeGreaterThan(before);
    expect(told).toBeGreaterThan(0);
    stop();
    const seen = told;
    await run("b", [], 0);
    expect(told).toBe(seen);
  });

  it("draws nothing when marks and timestamps are off, and draws when they come on", async () => {
    const { handle, run, calls } = setup();
    handle.display({ marks: false, timestamps: false });
    await run("a", [], 0);
    expect(calls.decorations).toBe(0);
    handle.display({ marks: true, timestamps: true });
    // One bar and one time for the one prompt.
    expect(calls.decorations).toBe(2);
    // The commands were recorded all along.
    expect(handle.list()).toHaveLength(1);
  });

  it("reports the cells a line uses, wide characters counted twice", async () => {
    const { terminal, write } = setup();
    await write("ab\r\n你好\r\n");
    expect(usedCells(terminal as never, 0)).toBe(2);
    expect(usedCells(terminal as never, 1)).toBe(4);
    expect(usedCells(terminal as never, 2)).toBe(0);
  });
});
