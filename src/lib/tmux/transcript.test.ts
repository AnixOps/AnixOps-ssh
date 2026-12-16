import { describe, expect, it } from "vitest";
import { TRANSCRIPT } from "./fixtures";
import { TmuxGateway } from "./gateway";
import { ControlParser } from "./protocol";
import { ManualTimers } from "./testutil";

/** Cuts text into pieces of a given size, the way a network might. */
function pieces(text: string, size: number): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size));
  return out;
}

describe("a recorded control mode session", () => {
  it("parses into the notifications tmux sent, whatever the chunking", () => {
    const start = TRANSCRIPT.indexOf("\x1bP1000p") + 7;
    const body = TRANSCRIPT.slice(start);
    const reference = new ControlParser().push(body).map((e) => e.kind);
    expect(reference.filter((k) => k === "block")).toHaveLength(9);
    expect(reference[reference.length - 1]).toBe("exit");
    for (const size of [1, 2, 3, 7, 64, 1000]) {
      const parser = new ControlParser();
      const kinds = pieces(body, size).flatMap((p) => parser.push(p)).map((e) => e.kind);
      expect(kinds, `chunk size ${size}`).toEqual(reference);
    }
  });

  it("drives a gateway from the shell prompt through the session to the shell again", () => {
    for (const size of [1, 5, 40, 100_000]) {
      const timers = new ManualTimers();
      const shown: string[] = [];
      const written: string[] = [];
      const gateway = new TmuxGateway("pane-1", { write: (d) => written.push(d), text: (d) => shown.push(d) }, timers);
      const seen: string[] = [];
      let sawWindow = false;
      gateway.onStart(() => {
        gateway.driver?.subscribe(() => {
          const snap = gateway.driver?.snapshot();
          if (snap?.windows.some((w) => w.name === "shell")) sawWindow = true;
        });
      });
      gateway.onEnd((reason) => seen.push(reason.kind));
      for (const piece of pieces(TRANSCRIPT, size)) gateway.feed(piece);
      timers.advance(1000);

      // The shell's own text, before and after control mode, and nothing of the protocol.
      expect(shown.join(""), `size ${size}`).toBe("$ tmux -CC new -A -s anixops\r\nroot@vm:/tmp# ");
      expect(seen).toEqual(["exit"]);
      expect(sawWindow).toBe(true);
      expect(written[0]).toBe('display-message -p "#{version}"\n');
      expect(gateway.active).toBe(false);
      expect(timers.pending).toBe(0);
    }
  });

  it("delivers the pane's history, then its output, in the transcript's order", () => {
    const timers = new ManualTimers();
    const gateway = new TmuxGateway("pane-1", { write: () => {}, text: () => {} }, timers);
    const got: string[] = [];
    let attached = false;
    gateway.onStart(() => {
      gateway.driver?.subscribe(() => {
        const driver = gateway.driver;
        if (!attached && driver?.snapshot().panes["%0"]) {
          attached = true;
          driver.attachPane("%0", (data) => got.push(new TextDecoder().decode(data)));
        }
      });
    });
    gateway.feed(TRANSCRIPT);
    const all = got.join("");
    expect(all.indexOf("root@vm:/tmp# ")).toBe(0);
    expect(all).toContain("ls\r\n");
    expect(all).toContain("a.txt  b.txt\r\nroot@vm:/tmp# ");
    // The output that came before the history is part of the history, not repeated.
    expect(all).not.toContain("2004h");
  });
});
