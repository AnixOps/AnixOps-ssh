import type { McpActivity, McpApproval, McpDecision, McpLevel, McpStatus } from "./mcp";

/* In-memory stand-in for the MCP server in browser previews and CI
   screenshots. `?mcp=on` starts with MCP turned on and listening, with some
   activity; `?mcp=approval` also asks to approve a command on a production
   host, `?mcp=approval-dev` text typed into a staging terminal (all three buttons). Nothing here opens a port. */

const mode = new URLSearchParams(window.location.search).get("mcp");
const on = mode === "on" || mode === "approval" || mode === "approval-dev";

const PREVIEW_TOKEN = "3f9c1b7a52d84e60a1c7e9b04d2f8a65c0e1d3b7948a6f2e5c1d0b9a87e6f4d3";

let status: McpStatus = {
  enabled: on,
  running: on,
  port: on ? 47218 : null,
  level: "ask",
  error: null,
  exePath: "/Applications/AnixOps SSH.app/Contents/MacOS/anixops-ssh",
};

const now = Date.now();
let activity: McpActivity[] = on
  ? [
      { timeMs: now - 12_000, client: "Claude Code", tool: "run_command", host: "prod-web", verdict: "denied", result: "declined" },
      { timeMs: now - 95_000, client: "Claude Code", tool: "read_terminal", host: "staging", verdict: "allowed", result: "ok" },
      { timeMs: now - 140_000, client: "Claude Desktop", tool: "run_command", host: "staging", verdict: "allowed", result: "ok" },
      { timeMs: now - 141_000, client: "Claude Desktop", tool: "list_hosts", host: null, verdict: "allowed", result: "ok" },
      { timeMs: now - 600_000, client: "Cursor", tool: "write_file", host: "staging", verdict: "denied", result: "read_only" },
    ]
  : [];

const listeners = new Set<(status: McpStatus) => void>();
const publish = () => listeners.forEach((listener) => listener({ ...status }));

export const previewMcp = {
  status: async (): Promise<McpStatus> => ({ ...status }),
  setEnabled: async (enabled: boolean): Promise<McpStatus> => {
    status = { ...status, enabled, running: enabled, port: enabled ? (status.port ?? 47218) : status.port };
    publish();
    return { ...status };
  },
  setLevel: async (level: McpLevel): Promise<McpStatus> => {
    status = { ...status, level };
    publish();
    return { ...status };
  },
  reveal: async (): Promise<string> => PREVIEW_TOKEN,
  regenerate: async (): Promise<McpStatus> => ({ ...status }),
  activity: async (): Promise<McpActivity[]> => activity.map((entry) => ({ ...entry })),
  clear: async (): Promise<void> => {
    activity = [];
  },
  approvals: (): McpApproval[] =>
    mode === "approval-dev"
      ? [
          {
            id: "preview-2",
            client: "Cursor",
            tool: "send_input",
            hostId: "staging-api",
            host: "staging-api",
            production: false,
            detail: "systemctl status nginx \u21b5",
          },
        ]
      : mode === "approval"
      ? [
          {
            id: "preview-1",
            client: "Claude Code",
            tool: "run_command",
            hostId: "prod-web",
            host: "prod-web",
            production: true,
            detail: "sudo systemctl restart nginx && sudo journalctl -u nginx --since '5 min ago' | tail -n 50",
          },
        ]
      : [],
  reply: (_id: string, _decision: McpDecision): void => {},
};
