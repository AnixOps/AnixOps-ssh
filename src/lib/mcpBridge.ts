import type { TerminalTarget } from "./terminals";

/* Answers the MCP server's questions about the window's terminal tabs. The
   server (Rust) has no tabs of its own: they live here. */

/** The most the window ever sends back as terminal text. */
const MAX_LINES = 2000;

export interface BridgeTab {
  hostId: string | null;
  title: string;
  /** Every pane of the tab is a session of its own. */
  paneIds: string[];
  paneConnected(paneId: string): boolean;
}

export interface BridgeDeps {
  tabs(): BridgeTab[];
  hostName(hostId: string): string | null;
  terminal(paneId: string): TerminalTarget | undefined;
  /** Opens (or reuses) the host's tab and returns its first pane id. */
  openHost(hostId: string): string | null;
}

export interface BridgeSession {
  id: string;
  host_id: string;
  host: string;
  title: string;
  connected: boolean;
}

/** Terminals of saved or ad-hoc hosts; a local shell is not offered. */
export function listSessions(deps: BridgeDeps): BridgeSession[] {
  const out: BridgeSession[] = [];
  for (const tab of deps.tabs()) {
    if (!tab.hostId) continue;
    for (const paneId of tab.paneIds) {
      out.push({
        id: paneId,
        host_id: tab.hostId,
        host: deps.hostName(tab.hostId) ?? tab.title,
        title: tab.title,
        connected: tab.paneConnected(paneId) && (deps.terminal(paneId)?.connected() ?? false),
      });
    }
  }
  return out;
}

function sessionTerminal(deps: BridgeDeps, id: unknown): TerminalTarget {
  if (typeof id !== "string") throw new Error("session_id is required");
  const known = listSessions(deps).some((session) => session.id === id);
  const terminal = known ? deps.terminal(id) : undefined;
  if (!terminal) throw new Error("that terminal is not open");
  return terminal;
}

export async function handleBridge(op: string, params: Record<string, unknown>, deps: BridgeDeps): Promise<unknown> {
  switch (op) {
    case "list_sessions":
      return listSessions(deps);
    case "read_terminal": {
      const terminal = sessionTerminal(deps, params.session_id);
      const lines = Math.min(MAX_LINES, Math.max(1, Number(params.max_lines) || 200));
      return terminal.readText(lines);
    }
    case "send_input": {
      const terminal = sessionTerminal(deps, params.session_id);
      if (!terminal.connected()) throw new Error("that terminal is not connected");
      if (typeof params.data !== "string") throw new Error("data is required");
      terminal.write(params.data);
      return null;
    }
    case "open_session": {
      if (typeof params.host_id !== "string") throw new Error("host_id is required");
      const id = deps.openHost(params.host_id);
      if (!id) throw new Error("that host cannot be opened");
      return { session_id: id };
    }
    default:
      throw new Error(`unknown request ${op}`);
  }
}
