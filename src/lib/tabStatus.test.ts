import { describe, expect, it } from "vitest";
import { idleStatus, reduceStatus, strongest, type TabStatusEvent, type TabStatusState } from "./tabStatus";

const prefs = { longCommandSeconds: 10 };
const run = (events: TabStatusEvent[], start: TabStatusState = idleStatus, p = prefs) => {
  let state = start;
  const notices: unknown[] = [];
  for (const event of events) {
    const result = reduceStatus(state, event, p);
    state = result.state;
    if (result.notify) notices.push(result.notify);
  }
  return { state, notices };
};

describe("tab status", () => {
  it("runs, then is clear when the command ends in front", () => {
    const { state } = run([
      { type: "commandStart", at: 0, command: "make" },
      { type: "commandEnd", at: 3000, exitCode: 0, attending: true },
    ]);
    expect(state.activity).toBeNull();
  });

  it("shows running while a command runs", () => {
    expect(run([{ type: "commandStart", at: 0, command: "make" }]).state.activity).toBe("running");
  });

  it("is done when a command ends out of sight with exit 0, error otherwise", () => {
    const ok = run([{ type: "commandStart", at: 0, command: "a" }, { type: "commandEnd", at: 1000, exitCode: 0, attending: false }]);
    expect(ok.state.activity).toBe("done");
    const bad = run([{ type: "commandStart", at: 0, command: "a" }, { type: "commandEnd", at: 1000, exitCode: 2, attending: false }]);
    expect(bad.state.activity).toBe("error");
    const unknown = run([{ type: "commandStart", at: 0, command: "a" }, { type: "commandEnd", at: 1000, exitCode: null, attending: false }]);
    expect(unknown.state.activity).toBe("done");
  });

  it("focus clears done and error", () => {
    for (const exitCode of [0, 1]) {
      const { state } = run([
        { type: "commandStart", at: 0, command: "a" },
        { type: "commandEnd", at: 1000, exitCode, attending: false },
        { type: "attend" },
      ]);
      expect(state.activity).toBeNull();
    }
  });

  it("focus does not clear running", () => {
    expect(run([{ type: "commandStart", at: 0, command: "a" }, { type: "attend" }]).state.activity).toBe("running");
  });

  it("typing clears waiting, done and error but not running", () => {
    expect(run([{ type: "report", status: "waiting" }, { type: "input" }]).state.activity).toBeNull();
    expect(run([{ type: "report", status: "done" }, { type: "input" }]).state.activity).toBeNull();
    expect(run([{ type: "commandStart", at: 0, command: "a" }, { type: "input" }]).state.activity).toBe("running");
  });

  it("a report sets and clears the status", () => {
    expect(run([{ type: "report", status: "waiting" }]).state.activity).toBe("waiting");
    expect(run([{ type: "report", status: "error" }, { type: "report", status: "clear" }]).state.activity).toBeNull();
  });

  it("a new command replaces a waiting status", () => {
    const { state } = run([{ type: "report", status: "waiting" }, { type: "commandStart", at: 0, command: "x" }]);
    expect(state.activity).toBe("running");
  });

  it("ignores a command end whose start was not seen", () => {
    const { state, notices } = run([{ type: "commandEnd", at: 5000, exitCode: 1, attending: false }]);
    expect(state.activity).toBeNull();
    expect(notices).toEqual([]);
  });

  it("notifies for a long command that ends out of sight, not for a short one or one in front", () => {
    const long = run([{ type: "commandStart", at: 0, command: "sleep 30" }, { type: "commandEnd", at: 30_000, exitCode: 0, attending: false }]);
    expect(long.notices).toEqual([{ command: "sleep 30", exitCode: 0, seconds: 30 }]);
    const edge = run([{ type: "commandStart", at: 0, command: "x" }, { type: "commandEnd", at: 10_000, exitCode: 0, attending: false }]);
    expect(edge.notices).toHaveLength(1);
    const short = run([{ type: "commandStart", at: 0, command: "x" }, { type: "commandEnd", at: 9_400, exitCode: 0, attending: false }]);
    expect(short.notices).toHaveLength(0);
    const front = run([{ type: "commandStart", at: 0, command: "x" }, { type: "commandEnd", at: 60_000, exitCode: 0, attending: true }]);
    expect(front.notices).toHaveLength(0);
  });

  it("does not notify when the long-command alert is off", () => {
    const { notices } = run(
      [{ type: "commandStart", at: 0, command: "x" }, { type: "commandEnd", at: 60_000, exitCode: 0, attending: false }],
      idleStatus,
      { longCommandSeconds: 0 },
    );
    expect(notices).toEqual([]);
  });

  it("alert on next mark notifies once, even for a short command in front", () => {
    const { state, notices } = run([
      { type: "alertNext", on: true },
      { type: "commandStart", at: 0, command: "make" },
      { type: "commandEnd", at: 500, exitCode: 0, attending: true },
      { type: "commandStart", at: 1000, command: "ls" },
      { type: "commandEnd", at: 1500, exitCode: 0, attending: true },
    ]);
    expect(notices).toEqual([{ command: "make", exitCode: 0, seconds: 1 }]);
    expect(state.alertNext).toBe(false);
  });

  it("alert on next mark can be switched off again", () => {
    const { notices } = run([
      { type: "alertNext", on: true },
      { type: "alertNext", on: false },
      { type: "commandStart", at: 0, command: "x" },
      { type: "commandEnd", at: 500, exitCode: 0, attending: true },
    ]);
    expect(notices).toEqual([]);
  });

  it("the end of the session stops running and waiting but keeps done and error", () => {
    expect(run([{ type: "commandStart", at: 0, command: "x" }, { type: "ended" }]).state.activity).toBeNull();
    expect(run([{ type: "report", status: "waiting" }, { type: "ended" }]).state.activity).toBeNull();
    expect(run([{ type: "report", status: "error" }, { type: "ended" }]).state.activity).toBe("error");
  });

  it("a tab with several panes shows the most urgent status", () => {
    expect(strongest([undefined, "running", "done"])).toBe("done");
    expect(strongest(["done", "error", "waiting"])).toBe("error");
    expect(strongest(["running", "waiting"])).toBe("waiting");
    expect(strongest([undefined])).toBeUndefined();
  });
});
