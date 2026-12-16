/* Types and pure helpers of the MCP server settings. The server itself is in
   Rust (crates/easyssh-mcp); AI clients such as Claude Desktop, Claude Code,
   Cursor and VS Code connect to it. */

export type McpLevel = "read_only" | "ask" | "allow_run";

export interface McpStatus {
  enabled: boolean;
  running: boolean;
  port: number | null;
  level: McpLevel;
  error: string | null;
  /** This executable, for the Claude Desktop config. */
  exePath: string;
}

export interface McpActivity {
  timeMs: number;
  /** Empty when the client did not name itself. */
  client: string;
  tool: string;
  host: string | null;
  verdict: "allowed" | "denied";
  /** `ok`, or a reason: `read_only`, `declined`, `timeout`, `error`, `invalid_arguments`. */
  result: string;
}

/** What the user is asked to approve. */
export interface McpApproval {
  id: string;
  client: string;
  tool: string;
  hostId: string | null;
  host: string;
  production: boolean;
  /** The exact command, text or path. */
  detail: string;
}

export type McpDecision = "deny" | "once" | "run";

/** What the settings page shows in place of the token until it is revealed. */
export const TOKEN_MASK = "••••••••••••••••••••••••••••••••";

export const MCP_SERVER_NAME = "anixops-ssh";

export type SnippetKind = "claude-desktop" | "claude-code" | "cursor" | "vscode";

export interface SnippetInput {
  exePath: string;
  port: number;
  /** The real token to copy, or a mask to display. */
  token: string;
}

export const SNIPPET_KINDS: SnippetKind[] = ["claude-desktop", "claude-code", "cursor", "vscode"];

export function mcpUrl(port: number): string {
  return `http://127.0.0.1:${port}/mcp`;
}

/** The text a user pastes into an AI client to connect it. */
export function buildSnippet(kind: SnippetKind, input: SnippetInput): string {
  const url = mcpUrl(input.port);
  const headers = { Authorization: `Bearer ${input.token}` };
  switch (kind) {
    case "claude-desktop":
      // Claude Desktop starts a command; `mcp` makes this app proxy stdio to
      // the running window, with the token from its own private file.
      return JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { command: input.exePath, args: ["mcp"] } } }, null, 2);
    case "claude-code":
      return `claude mcp add --transport http ${MCP_SERVER_NAME} ${url} --header "Authorization: Bearer ${input.token}"`;
    case "cursor":
      return JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { url, headers } } }, null, 2);
    case "vscode":
      return JSON.stringify({ servers: { [MCP_SERVER_NAME]: { type: "http", url, headers } } }, null, 2);
  }
}

/** Whether a snippet contains the token (so it is masked until revealed). */
export function snippetHasToken(kind: SnippetKind): boolean {
  return kind !== "claude-desktop";
}

/** The level the page's segmented control shows. */
export const LEVELS: McpLevel[] = ["read_only", "ask", "allow_run"];

/** The newest `limit` entries, newest first (the server already sorts them). */
export function recentActivity(entries: McpActivity[], limit = 200): McpActivity[] {
  return entries.slice(0, limit);
}

/** The approval dialog hides "allow until restart" for production hosts. */
export function offersRun(approval: Pick<McpApproval, "production">): boolean {
  return !approval.production;
}
