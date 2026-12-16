import { describe, expect, it } from "vitest";
import { MAX_COMMAND_LENGTH, MAX_COMMANDS, PromptMarks, type MarkerLike, type PromptMark } from "./marks";

class FakeMarker implements MarkerLike {
  isDisposed = false;
  constructor(public line: number) {}
  dispose() {
    this.isDisposed = true;
    this.line = -1;
  }
}

function tracker() {
  const log: string[] = [];
  const marks = new PromptMarks({
    added: (mark: PromptMark) => log.push(`add ${mark.marker.line}`),
    changed: (mark: PromptMark) => log.push(`change ${mark.marker.line} ${mark.status}`),
    removed: (mark: PromptMark) => log.push(`remove ${mark.marker.line}`),
  });
  return { marks, log };
}

describe("PromptMarks", () => {
  it("colours a mark by how its command ended", () => {
    const { marks } = tracker();
    const first = marks.promptStart(new FakeMarker(0));
    marks.commandStart("false");
    expect(first.status).toBe("running");
    marks.commandEnd(1);
    expect(first.status).toBe("failed");
    expect(first.exitCode).toBe(1);

    const second = marks.promptStart(new FakeMarker(3));
    marks.commandStart("true");
    marks.commandEnd(0);
    expect(second.status).toBe("succeeded");
    expect(marks.all()).toHaveLength(2);
  });

  it("replaces a prompt that no command was run from", () => {
    const { marks, log } = tracker();
    marks.promptStart(new FakeMarker(0));
    marks.promptStart(new FakeMarker(1)); // Enter on an empty line, or a repaint
    expect(marks.all().map((mark) => mark.marker.line)).toEqual([1]);
    expect(log).toEqual(["add 0", "remove 0", "add 1"]);
  });

  it("ignores a finish that has no start", () => {
    // fish reports the end of the delivery line before the first prompt.
    const { marks } = tracker();
    marks.commandEnd(0);
    const mark = marks.promptStart(new FakeMarker(0));
    marks.commandEnd(0);
    expect(mark.status).toBe("prompt");
  });

  it("forgets marks that scrolled out of the buffer", () => {
    const { marks } = tracker();
    const old = new FakeMarker(0);
    marks.promptStart(old);
    marks.commandStart("a");
    marks.commandEnd(0);
    marks.promptStart(new FakeMarker(5));
    old.dispose();
    marks.prune();
    expect(marks.all().map((mark) => mark.marker.line)).toEqual([5]);
  });

  describe("jumping", () => {
    function filled() {
      const { marks } = tracker();
      for (const line of [2, 10, 20]) {
        marks.promptStart(new FakeMarker(line));
        marks.commandStart("x");
        marks.commandEnd(0);
      }
      return marks;
    }

    it("goes to the prompt above the top of the view", () => {
      const marks = filled();
      expect(marks.previous(15)).toBe(10);
      expect(marks.previous(10)).toBe(2);
      expect(marks.previous(2)).toBeNull();
    });

    it("goes to the prompt below the top of the view", () => {
      const marks = filled();
      expect(marks.next(0)).toBe(2);
      expect(marks.next(2)).toBe(10);
      expect(marks.next(10)).toBe(20);
      expect(marks.next(20)).toBeNull();
    });
  });

  it("finds the last command and where the next prompt starts", () => {
    const { marks } = tracker();
    expect(marks.lastCommand()).toBeNull();
    marks.promptStart(new FakeMarker(0));
    expect(marks.lastCommand()).toBeNull();
    marks.commandStart("make");
    // Still running: its output runs to the cursor.
    expect(marks.lastCommand()?.mark.command).toBe("make");
    expect(marks.lastCommand()?.endLine).toBeNull();
    marks.commandEnd(2);
    const next = marks.promptStart(new FakeMarker(5));
    // The new prompt has no command yet, so the last command is still make,
    // and its output ends where that prompt starts.
    const found = marks.lastCommand();
    expect(found?.mark.exitCode).toBe(2);
    expect(found?.endLine).toBe(5);
    marks.commandStart("ls");
    expect(marks.lastCommand()?.mark).toBe(next);
    expect(marks.lastCommand()?.endLine).toBeNull();
    // A prompt that scrolled out of the buffer is not used.
    next.marker.dispose();
    expect(marks.lastCommand()?.mark.command).toBe("make");
  });

  describe("recording", () => {
    function clocked(limit?: number) {
      let now = 1000;
      const marks = new PromptMarks(
        { added() {}, changed() {}, removed() {} },
        { limit, now: () => now },
      );
      return { marks, tick: (ms: number) => (now += ms) };
    }

    it("records the command, the folder and when it started and finished", () => {
      const { marks, tick } = clocked();
      const mark = marks.promptStart(new FakeMarker(0));
      expect(marks.commandStart("make test", { cwd: "/srv/app", outputMarker: new FakeMarker(1) })).toBe(true);
      expect(mark.startedAt).toBe(1000);
      expect(mark.cwd).toBe("/srv/app");
      tick(2500);
      expect(marks.commandEnd(2, { endMarker: new FakeMarker(4) })).toBe(true);
      expect(mark.endedAt).toBe(3500);
      expect(mark.exitCode).toBe(2);
      expect(mark.status).toBe("failed");
    });

    it("says when a start or a finish had no prompt or command to belong to", () => {
      const { marks } = clocked();
      expect(marks.commandStart("x")).toBe(false);
      marks.promptStart(new FakeMarker(0));
      expect(marks.commandEnd(0)).toBe(false);
      expect(marks.commandStart("x")).toBe(true);
      expect(marks.commandStart("y")).toBe(false);
    });

    it("keeps the last commands only, disposing the markers of the ones it drops", () => {
      const { marks } = clocked(3);
      const made: FakeMarker[] = [];
      for (let i = 0; i < 5; i++) {
        const prompt = new FakeMarker(i * 10);
        const output = new FakeMarker(i * 10 + 1);
        const end = new FakeMarker(i * 10 + 5);
        made.push(prompt, output, end);
        marks.promptStart(prompt);
        marks.commandStart(`cmd ${i}`, { outputMarker: output });
        marks.commandEnd(0, { endMarker: end });
      }
      expect(marks.commands().map((mark) => mark.command)).toEqual(["cmd 2", "cmd 3", "cmd 4"]);
      // Every marker of the two oldest is gone, none of the others.
      expect(made.slice(0, 6).every((marker) => marker.isDisposed)).toBe(true);
      expect(made.slice(6).some((marker) => marker.isDisposed)).toBe(false);
    });

    it("never keeps more than MAX_COMMANDS by default", () => {
      const { marks } = clocked();
      for (let i = 0; i < MAX_COMMANDS + 20; i++) {
        marks.promptStart(new FakeMarker(i));
        marks.commandStart("x");
        marks.commandEnd(0);
      }
      expect(marks.all()).toHaveLength(MAX_COMMANDS);
    });

    it("cuts a very long command and says so", () => {
      const { marks } = clocked();
      const mark = marks.promptStart(new FakeMarker(0));
      marks.commandStart("a".repeat(MAX_COMMAND_LENGTH + 10));
      expect(mark.command).toHaveLength(MAX_COMMAND_LENGTH);
      expect(mark.commandCut).toBe(true);
    });

    it("gives every command its own id", () => {
      const { marks } = clocked();
      const first = marks.promptStart(new FakeMarker(0));
      const second = marks.promptStart(new FakeMarker(5));
      expect(second.id).not.toBe(first.id);
      expect(marks.byId(second.id)).toBe(second);
    });
  });

  describe("finding the command at a line and its output", () => {
    function session() {
      const { marks } = tracker();
      // prompt 0, output 1-3 | prompt 4 (two-line prompt), output 6-6 | prompt 8 (still typing)
      const a = marks.promptStart(new FakeMarker(0));
      marks.commandStart("ls", { outputMarker: new FakeMarker(1) });
      marks.commandEnd(0, { endMarker: new FakeMarker(4) });
      const b = marks.promptStart(new FakeMarker(4));
      marks.commandStart("false", { outputMarker: new FakeMarker(6) });
      marks.commandEnd(1, { endMarker: new FakeMarker(7) });
      const c = marks.promptStart(new FakeMarker(8));
      return { marks, a, b, c };
    }

    it("maps a line to the command whose prompt or output it belongs to", () => {
      const { marks, a, b } = session();
      expect(marks.commandAt(0)).toBe(a);
      expect(marks.commandAt(3)).toBe(a);
      expect(marks.commandAt(4)).toBe(b);
      expect(marks.commandAt(7)).toBe(b);
      // The prompt still being typed has no command; nor does a line above all prompts.
      expect(marks.commandAt(8)).toBeNull();
      expect(marks.commandAt(20)).toBeNull();
    });

    it("has no command above the first prompt", () => {
      const { marks } = tracker();
      marks.promptStart(new FakeMarker(5));
      marks.commandStart("x");
      expect(marks.commandAt(2)).toBeNull();
    });

    it("gives the lines of the output, both ends included", () => {
      const { marks, a, b } = session();
      expect(marks.outputRange(a, 9)).toEqual({ from: 1, to: 3 });
      expect(marks.outputRange(b, 9)).toEqual({ from: 6, to: 6 });
    });

    it("counts the last line when the output did not end with a newline", () => {
      const { marks } = tracker();
      const mark = marks.promptStart(new FakeMarker(0));
      marks.commandStart("printf hi", { outputMarker: new FakeMarker(1) });
      marks.commandEnd(0, { endMarker: new FakeMarker(1), partial: true });
      expect(marks.outputRange(mark, 5)).toEqual({ from: 1, to: 1 });
    });

    it("has no output for a command that printed nothing", () => {
      const { marks } = tracker();
      const mark = marks.promptStart(new FakeMarker(0));
      marks.commandStart("true", { outputMarker: new FakeMarker(1) });
      marks.commandEnd(0, { endMarker: new FakeMarker(1) });
      expect(marks.outputRange(mark, 3)).toBeNull();
    });

    it("runs a command that is still going to the cursor", () => {
      const { marks } = tracker();
      const mark = marks.promptStart(new FakeMarker(0));
      marks.commandStart("tail -f log", { outputMarker: new FakeMarker(1) });
      expect(marks.outputRange(mark, 12)).toEqual({ from: 1, to: 12 });
    });

    it("falls back to the next prompt when the end was lost, and to nothing once scrolled away", () => {
      const { marks } = tracker();
      const mark = marks.promptStart(new FakeMarker(0));
      marks.commandStart("x", { outputMarker: new FakeMarker(1) });
      marks.promptStart(new FakeMarker(6));
      expect(marks.outputRange(mark, 9)).toEqual({ from: 1, to: 5 });
      mark.marker.dispose();
      expect(marks.outputRange(mark, 9)).toBeNull();
    });
  });
});
