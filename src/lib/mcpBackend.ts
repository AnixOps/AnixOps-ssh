import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "./backend";
import type { McpActivity, McpApproval, McpDecision, McpLevel, McpStatus } from "./mcp";
import { previewMcp } from "./previewMcp";

/* Everything here talks to Rust. The token is only ever fetched when the
   person reveals or copies it. */

export async function mcpStatus(): Promise<McpStatus> {
  return isTauri ? invoke<McpStatus>("mcp_status") : previewMcp.status();
}

export async function mcpSetEnabled(enabled: boolean): Promise<McpStatus> {
  return isTauri ? invoke<McpStatus>("mcp_set_enabled", { enabled }) : previewMcp.setEnabled(enabled);
}

export async function mcpSetLevel(level: McpLevel): Promise<McpStatus> {
  return isTauri ? invoke<McpStatus>("mcp_set_level", { level }) : previewMcp.setLevel(level);
}

export async function mcpTokenReveal(): Promise<string> {
  return isTauri ? invoke<string>("mcp_token_reveal") : previewMcp.reveal();
}

/** A new token; clients holding the old one are refused from now on. */
export async function mcpTokenRegenerate(): Promise<McpStatus> {
  return isTauri ? invoke<McpStatus>("mcp_token_regenerate") : previewMcp.regenerate();
}

export async function mcpActivity(): Promise<McpActivity[]> {
  return isTauri ? invoke<McpActivity[]>("mcp_activity") : previewMcp.activity();
}

export async function mcpActivityClear(): Promise<void> {
  if (isTauri) await invoke("mcp_activity_clear");
  else await previewMcp.clear();
}

export function mcpApprovalReply(id: string, decision: McpDecision): void {
  if (isTauri) invoke("mcp_approval_reply", { id, decision }).catch(console.error);
  else previewMcp.reply(id, decision);
}

export function mcpBridgeReply(id: string, result: unknown, error: string | null): void {
  invoke("mcp_bridge_reply", { id, result: error === null ? (result ?? null) : null, error }).catch(console.error);
}

/** The window is asked about its tabs. Returns the unsubscribe function. */
export function onMcpRequest(handler: (request: { id: string; op: string; params: Record<string, unknown> }) => void): () => void {
  if (!isTauri) return () => {};
  const unlisten = listen<{ id: string; op: string; params: Record<string, unknown> }>("mcp://request", (event) =>
    handler(event.payload),
  );
  return () => void unlisten.then((fn) => fn());
}

/** An action waits for the user's answer. */
export function onMcpApproval(handler: (approval: McpApproval) => void): () => void {
  if (!isTauri) {
    const samples = previewMcp.approvals();
    const timer = window.setTimeout(() => samples.forEach(handler), 0);
    return () => window.clearTimeout(timer);
  }
  const unlisten = listen<McpApproval>("mcp://approval", (event) => handler(event.payload));
  return () => void unlisten.then((fn) => fn());
}

/** The server stopped waiting (or MCP was turned off): the dialog closes. */
export function onMcpApprovalCancel(handler: (id: string) => void): () => void {
  if (!isTauri) return () => {};
  const unlisten = listen<{ id: string }>("mcp://approval-cancel", (event) => handler(event.payload.id));
  return () => void unlisten.then((fn) => fn());
}

/** An AI client acted on a terminal. */
export function onMcpDriven(handler: (sessionId: string, client: string) => void): () => void {
  if (!isTauri) return () => {};
  const unlisten = listen<{ sessionId: string; client: string }>("mcp://driven", (event) =>
    handler(event.payload.sessionId, event.payload.client),
  );
  return () => void unlisten.then((fn) => fn());
}
