import { expect, it, vi } from "vitest";
import { onOpenInFilesRequested, requestOpenInFiles } from "./terminalActions";
import { clearTerminalCwd, onTerminalCwd, publishTerminalCwd, terminalCwd } from "./terminalCwd";

it("ignores a sibling's working directory and identical prompts after manual navigation", () => {
  const owner = Symbol();
  const notify = vi.fn();
  const stop = onTerminalCwd("a", notify);
  publishTerminalCwd("a", owner, { integration: true, cwd: "/app" });
  const snapshot = terminalCwd("a");
  publishTerminalCwd("a", owner, { integration: true, cwd: "/app" });
  publishTerminalCwd("b", owner, { integration: true, cwd: "/logs" });
  expect(terminalCwd("a")).toBe(snapshot);
  expect(terminalCwd("b").cwd).toBe("/logs");
  stop();
  clearTerminalCwd("a", owner);
  clearTerminalCwd("b", owner);
  expect(notify).toHaveBeenCalledTimes(1);
});

it("delivers paths with the source pane, including repeat requests, without replaying closed tabs", () => {
  const open = vi.fn();
  requestOpenInFiles("closed", "/old");
  const stop = onOpenInFilesRequested(open);
  requestOpenInFiles("a", "/app");
  requestOpenInFiles("b", "/logs");
  requestOpenInFiles("a", "/app");
  stop();
  requestOpenInFiles("a", "/ignored");
  expect(open.mock.calls).toEqual([["a", "/app"], ["b", "/logs"], ["a", "/app"]]);
});

it("resolves a relative action at its source, before a split can change focus", () => {
  const open = vi.fn();
  const owner = Symbol();
  const stop = onOpenInFilesRequested(open);
  publishTerminalCwd("left", owner, { integration: true, cwd: "/app/src" });
  publishTerminalCwd("right", owner, { integration: true, cwd: "/logs" });
  requestOpenInFiles("left", "../config");
  requestOpenInFiles("right", "./today");
  requestOpenInFiles("left", "~/notes");
  stop();
  clearTerminalCwd("left", owner);
  clearTerminalCwd("right", owner);
  expect(open.mock.calls).toEqual([["left", "/app/config"], ["right", "/logs/today"], ["left", "~/notes"]]);
});
