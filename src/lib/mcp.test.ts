import { describe, expect, it } from "vitest";
import { buildSnippet, mcpUrl, offersRun, recentActivity, snippetHasToken, TOKEN_MASK, type McpActivity } from "./mcp";

const input = { exePath: "C:\\Program Files\\AnixOps SSH\\AnixOps SSH.exe", port: 41234, token: "a".repeat(64) };

describe("config snippets", () => {
  it("Claude Desktop starts this executable with the mcp argument, no token in the file", () => {
    const text = buildSnippet("claude-desktop", input);
    const parsed = JSON.parse(text);
    expect(parsed.mcpServers["anixops-ssh"]).toEqual({ command: input.exePath, args: ["mcp"] });
    expect(text).not.toContain(input.token);
    expect(snippetHasToken("claude-desktop")).toBe(false);
  });

  it("Claude Code gets the one-line command with the URL and the header", () => {
    expect(buildSnippet("claude-code", input)).toBe(
      `claude mcp add --transport http anixops-ssh http://127.0.0.1:41234/mcp --header "Authorization: Bearer ${input.token}"`,
    );
  });

  it("Cursor and VS Code get JSON with a url and a header", () => {
    const cursor = JSON.parse(buildSnippet("cursor", input));
    expect(cursor.mcpServers["anixops-ssh"]).toEqual({
      url: "http://127.0.0.1:41234/mcp",
      headers: { Authorization: `Bearer ${input.token}` },
    });
    const vscode = JSON.parse(buildSnippet("vscode", input));
    expect(vscode.servers["anixops-ssh"].type).toBe("http");
    expect(vscode.servers["anixops-ssh"].url).toBe(mcpUrl(41234));
  });

  it("shows the mask instead of the token when asked to", () => {
    const masked = buildSnippet("cursor", { ...input, token: TOKEN_MASK });
    expect(masked).toContain(TOKEN_MASK);
    expect(masked).not.toContain("aaaa");
  });
});

describe("activity and approval helpers", () => {
  it("keeps the newest entries", () => {
    const entries: McpActivity[] = Array.from({ length: 5 }, (_, i) => ({
      timeMs: 5 - i,
      client: "",
      tool: "list_hosts",
      host: null,
      verdict: "allowed",
      result: "ok",
    }));
    expect(recentActivity(entries, 2).map((e) => e.timeMs)).toEqual([5, 4]);
  });

  it("never offers allow-until-restart for production", () => {
    expect(offersRun({ production: true })).toBe(false);
    expect(offersRun({ production: false })).toBe(true);
  });
});
