import { describe, expect, it } from "vitest";
import { handleBridge, listSessions, type BridgeDeps } from "./mcpBridge";
import type { TerminalTarget } from "./terminals";

function terminal(connected = true) {
  const written: string[] = [];
  const target: TerminalTarget = {
    send: () => {},
    write: (data) => void written.push(data),
    readText: (n) => `last ${n} lines`,
    paste: () => {},
    connected: () => connected,
    focus: () => {},
    toggleCopyMode: () => {},
    busy: () => null,
    close: () => {},
  };
  return { target, written };
}

function deps(over: Partial<BridgeDeps> = {}) {
  const web = terminal();
  const down = terminal(false);
  const opened: string[] = [];
  const value: BridgeDeps = {
    tabs: () => [
      { hostId: "h1", title: "web", paneIds: ["p1", "p2"], paneConnected: (id) => id === "p1" },
      { hostId: null, title: "Local", paneIds: ["p3"], paneConnected: () => true },
    ],
    hostName: (id) => (id === "h1" ? "Web 1" : null),
    terminal: (id) => (id === "p1" ? web.target : id === "p2" ? down.target : undefined),
    openHost: (id) => {
      opened.push(id);
      return id === "h1" ? "p1" : null;
    },
    ...over,
  };
  return { value, web, opened };
}

describe("MCP window bridge", () => {
  it("lists the panes of host tabs, not local shells, with their connected state", () => {
    const { value } = deps();
    expect(listSessions(value)).toEqual([
      { id: "p1", host_id: "h1", host: "Web 1", title: "web", connected: true },
      { id: "p2", host_id: "h1", host: "Web 1", title: "web", connected: false },
    ]);
  });

  it("reads terminal text with the line count clamped", async () => {
    const { value } = deps();
    expect(await handleBridge("read_terminal", { session_id: "p1", max_lines: 5 }, value)).toBe("last 5 lines");
    expect(await handleBridge("read_terminal", { session_id: "p1", max_lines: 99999 }, value)).toBe("last 2000 lines");
    expect(await handleBridge("read_terminal", { session_id: "p1" }, value)).toBe("last 200 lines");
  });

  it("types raw input into a connected terminal only", async () => {
    const { value, web } = deps();
    await handleBridge("send_input", { session_id: "p1", data: "ls\r" }, value);
    expect(web.written).toEqual(["ls\r"]);
    await expect(handleBridge("send_input", { session_id: "p2", data: "x" }, value)).rejects.toThrow("not connected");
    await expect(handleBridge("send_input", { session_id: "p3", data: "x" }, value)).rejects.toThrow("not open");
    await expect(handleBridge("send_input", { session_id: "nope", data: "x" }, value)).rejects.toThrow("not open");
  });

  it("opens a host's terminal and says when it cannot", async () => {
    const { value, opened } = deps();
    expect(await handleBridge("open_session", { host_id: "h1" }, value)).toEqual({ session_id: "p1" });
    await expect(handleBridge("open_session", { host_id: "zzz" }, value)).rejects.toThrow("cannot be opened");
    expect(opened).toEqual(["h1", "zzz"]);
  });

  it("rejects unknown operations", async () => {
    await expect(handleBridge("format_disk", {}, deps().value)).rejects.toThrow("unknown request");
  });
});
