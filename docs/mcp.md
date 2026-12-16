# MCP: connect your own AI client

AnixOps SSH calls no AI service and stores no API key. Instead it hosts an
[MCP](https://modelcontextprotocol.io) server on your computer. Your own AI
client (Claude Desktop, Claude Code, Cursor, VS Code) connects to it and can
look at your hosts and terminals, and act on them when you approve.

The server is **off by default**. Turn it on in Settings, MCP.

## Connect a client

Settings, MCP shows a ready configuration for each client. The token is hidden
until you reveal or copy it.

| Client | How |
| --- | --- |
| Claude Desktop | Add to `claude_desktop_config.json`: `{"mcpServers": {"anixops-ssh": {"command": "<path of AnixOps SSH>", "args": ["mcp"]}}}`. The `mcp` argument makes the app a stdio proxy to the running window; no token appears in the file. |
| Claude Code | `claude mcp add --transport http anixops-ssh http://127.0.0.1:PORT/mcp --header "Authorization: Bearer TOKEN"` |
| Cursor | `.cursor/mcp.json`: `{"mcpServers": {"anixops-ssh": {"url": "http://127.0.0.1:PORT/mcp", "headers": {"Authorization": "Bearer TOKEN"}}}}` |
| VS Code | `.vscode/mcp.json`: `{"servers": {"anixops-ssh": {"type": "http", "url": "http://127.0.0.1:PORT/mcp", "headers": {"Authorization": "Bearer TOKEN"}}}}` |

If AnixOps SSH is not running (or MCP is off), `anixops-ssh mcp` answers every
request with an error that says to open AnixOps SSH.

The port is chosen once and remembered. Regenerating the token (Settings, MCP)
makes every configuration with the old one stop working.

## Tools

| Tool | What it does | Asks? |
| --- | --- | --- |
| `list_hosts` | Name, group, tags, environment. No secrets. | no |
| `list_sessions` | Open terminal tabs: id, host, title, connected. | no |
| `read_terminal` | The screen and recent scrollback (up to 2000 lines). | no |
| `list_files`, `read_file` | SFTP listing; a file up to 1 MiB (binary only as base64). | no |
| `server_status` | CPU cores, load, memory, disks, uptime of a connected host. | no |
| `open_session` | Opens a terminal tab for a host. | yes |
| `run_command` | Runs one command on a separate exec channel of the host's existing connection (up to 300 s; stdout and stderr up to 256 KiB each, with truncation flags). The host must be connected, for example with `open_session`. | yes |
| `send_input` | Types text into an interactive terminal; Enter only with `enter: true`. | yes |
| `write_file` | Writes a file up to 1 MiB over SFTP, atomically: a temporary file, then a rename. | yes |

`run_command`, `list_files`, `read_file`, `write_file` and `server_status` use
the built-in SSH engine (the default). A host set to the OpenSSH engine only
supports `run_command`, over the control connection of an open terminal, and
without an exit code.

## Permissions

Settings, MCP, Permission:

- **Read only**: act tools are refused.
- **Ask every time** (default): an approval dialog names the client, the host
  and the exact command, text or path. Deny is focused. No answer in 120
  seconds counts as Deny.
- **Allow until restart**: no more questions until the app restarts. This is
  never saved.

Hosts marked **production** always ask, in every mode except read only (which
refuses). A terminal an AI client is operating shows a small dot for about ten
seconds after each action.

Settings, MCP also lists the last 200 actions (time, client, tool, host,
allowed or denied, result). The list is in memory only.

## Security model

- Listens on `127.0.0.1` only. Every request needs the bearer token (256
  random bits, sealed by the vault, never synced). A request with an `Origin`
  header that is not local, or a `Host` that is not a loopback name, is
  refused (DNS rebinding). Bodies are limited to 3 MiB and at most 8 requests
  run at once.
- The stdio proxy reads the port and token from `mcp-endpoint.json` in the
  app's config folder, written with owner-only permissions and removed when
  the app quits.
- No tool returns a password, key, passphrase or token. Everything a tool
  returns passes a scrubber that removes private keys, access tokens,
  `password=...` assignments and flags, and passwords in URLs. A file whose
  text would be scrubbed is refused as base64. The scrubber catches the
  obvious; it is a safety net, not a guarantee. The approval dialog and the
  activity log are the real control.
- Protocol revisions 2025-11-25 (and 2025-06-18, 2025-03-26) with the
  `initialize` handshake and an optional `Mcp-Session-Id`, and 2026-07-28
  (stateless, `server/discover`) are supported over plain JSON responses.
