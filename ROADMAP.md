# Roadmap

Goal: an open-source, local-first SSH client that matches the best
commercial clients on everyday use and beats them on trust. Every version
ships a downloadable build.

The v2 direction (approved 2026-11-17, shipped in 2.0) is described in
[docs/architecture-v2.md](docs/architecture-v2.md).

## Done

| Version | Theme | Scope |
|---|---|---|
| v0.5 | Foundation | Tauri 2 + React shell on AnixOps Design; host list; tabs; CI on three platforms |
| v0.6 | Embedded terminal | xterm.js tabs on a PTY running the system `ssh`; local shell tab |
| v0.7 | SFTP pane | Long-lived `sftp` per pane; transfers; password prompts through `SSH_ASKPASS` |
| v0.8 | Productivity | Host editor, snippets, port forwarding, command palette |
| v1.0 | Polish | Settings, SSH environment check, export, import and Git sync, user guide |
| v1.0.1 | Motion | Motion in the macOS and Linear style; browser preview site |
| v2.0 | v2 architecture | Background service, built-in russh engine (default) with OpenSSH fallback, SQLite store and importers, encrypted vault with Windows Hello and Touch ID, end-to-end encrypted sync and team vaults, splits, shell integration, completion, AI with your own key, encrypted session logs, serial ports, AnixOps Design 1.2.0 |
| v2.1 | Keys and mobile | FIDO2 security keys on every desktop platform, vault unlock with a FIDO2 key, mobile app preview (Android and iOS) with terminal, files, forwards, vault and sync |
| v2.2 | Parity and AnixOps integration | Behaviour aligned with OpenSSH and mainstream clients (sign-in order, known_hosts, ssh_config, terminal modes, SFTP fidelity, tunnels and connections that recover), terminal comfort (right-click, links, OSC 52, auto-reconnect), server monitor, imports from AnixOps Control, Ansible and JumpServer, outbound proxies, signed update feed |
| v2.3 | Daily-use features | Patch releases 2.2.1 to 2.2.3 (transfer progress, Pageant, mobile jump-host chains, terminal fonts and find, file multi-select and chmod), then quick connect and `anixops-ssh://` links, remote editing in a local editor, files pane follows the terminal, rz/sz, server monitor on OpenSSH-engine hosts and on mobile, Unix socket forwards, X11 through OpenSSH |
| v2.6 | iTerm2-inspired upgrade and MCP | Built-in AI and stored API keys replaced by an MCP server your own AI client connects to (local HTTP with a token, or `anixops-ssh mcp` over stdio; read-only, ask or allow per run; production hosts always ask); triggers and alerts with tab status dots; inline images, copy mode and smart selection; command marks and the toolbelt; hotkey window, paste history, composer, session notes and tab groups; `tmux -CC` integration |

## What drives the work

In order of weight:

1. **Real servers in CI.** End-to-end tests against an OpenSSH server
   container: terminal, sftp, tunnels and password prompts. Until these
   exist, a green build only proves the code compiles and renders.
   Performance and stability are measured the same way, against targets, in
   CI and on every release: [docs/benchmarks.md](docs/benchmarks.md).
2. **Daily use.** The owner uses the app instead of their usual SSH client
   and files every rough edge as a GitHub issue. Started 2026-10-14; 1.1 is
   planned from these issues after two weeks.
3. **User issues**, with the version, OS and `ssh -V` attached.
4. **Comparison with Termius, Xshell and FinalShell**, for frequent tasks
   only.

Telemetry: crash reports are asked for on first start; anonymous usage
statistics only when the user turns them on. Terminal content, host names and
addresses are never collected. Built: `easyssh-telemetry` (Sentry envelope to
a self-hosted GlitchTip, scrubber, consent, Privacy settings); see
[docs/telemetry.md](docs/telemetry.md).

## Next · workspace reliability

Keep russh as the default and system OpenSSH as the desktop compatibility
path. Isolate prompts by connection attempt, route file actions by pane and
preserve unsent edits. Share structured SFTP operations and transfer outcomes
where the system transport supports them. Keep compatibility paths for other
platforms. See [module boundaries](docs/module-boundaries.md) for ownership
and CI policy.

## Historical implementation phases

Each phase ends with a release and `main` stays releasable. Old code is
replaced piece by piece, and every switch must pass the end-to-end suite
first. Details per phase are in
[docs/architecture-v2.md](docs/architecture-v2.md#12-phases).

| Phase | Version | Theme | Scope |
|---|---|---|---|
| 0 | v1.1 | Baseline | End-to-end tests against an OpenSSH server container on Linux, recorded against v1 |
| 1 | v1.2 | Daemon | JSON Schema contract, `easysshd` with authenticated local IPC, sessions survive UI reloads |
| 2 | v1.3 | Engine | russh engine with OpenSSH fallback; outbound proxy per host (SOCKS5 with optional login, HTTP CONNECT with optional basic auth; first hop only, names resolved by the proxy; the OpenSSH fallback refuses a proxied host instead of ignoring it); one connection for terminal, files and tunnels (done). The built-in engine now passes the whole end-to-end suite, including the daemon scenarios run on both engines, saved keys and passphrases from the vault and host keys in the store, so it is the default and OpenSSH is an advanced option in Settings that only gets fixes (done) |
| 3 | v2.0 | Store | SQLite with v1 migration (done: hosts, groups, settings and known hosts now live in `easyssh.db`), importers from every common client (done: OpenSSH config, PuTTY, SecureCRT, MobaXterm, Xshell, FinalShell, Termius, Ansible inventories and CSV, with preview, duplicate handling and an Import hosts dialog; services: AnixOps Control nodes through the admin API and JumpServer assets through signed requests with an optional KoKo gateway, with re-sync by source key) |
| 4 | v2.1 | Vault | Encrypted passwords, keys and key passphrases with a device key in the OS keychain and an optional Argon2id vault passphrase, auto-lock, askpass answers from the vault (done, step 1); Windows Hello, Touch ID and serial ports (done); FIDO2 `sk-ed25519` / `sk-ecdsa` SSH keys on the built-in engine with touch and PIN prompts (done: Linux and macOS over USB HID, Windows through the Windows WebAuthn API; Windows without the API keeps OpenSSH for them); FIDO2 vault unlock (done: `hmac-secret` credentials wrap the device key, up to four keys, touch and PIN prompts; Linux and macOS over USB HID, Windows through the WebAuthn API on Windows 11) |
| 5 | v2.2 | Sync | Open-source self-hosted server, signed end-to-end encrypted sync, team vaults (done in the app, step 1: sign up and in, personal sync across devices with field-level merge and restorable history, team vaults with roles and safety-number checks, Git sync is now "Backup to Git"; vault key rotation on member removal, dated device revocation, certificate expiry and a batch push are done; next: a hosted offer) |
| 6 | v2.x | Terminal | Splits and broadcast, shell integration, completion specs, AI with your own key (shipped in 2.0, replaced in 2.6 by MCP: see below), encrypted logs (done: per-host recording, viewer, export, retention; sharing through a vault is a hook only) |
| 7 | — | Mobile | Tauri mobile app with the embedded engine. Viability prototype done: engine crates build for Android and iOS (`easyssh-engine`), CI builds an Android debug APK and an iOS simulator app, a touch UI has the host list and a terminal with a key bar. Recommendation: commit, Android first, after one device test; evidence and blockers in [docs/mobile-prototype.md](docs/mobile-prototype.md). Vault on mobile done (compiled in CI, not yet run on a device): Android Keystore and iOS Keychain key stores, biometric unlock bound to the sensor with the passphrase as fallback, saved passwords and keys, lock on background, first-run flow and vault settings. Terminal experience done (Playwright touch tests in CI, not yet run on a device): IME and soft-keyboard handling, full and customisable key bar, touch selection with handles and copy/paste, one- and two-finger scrolling, pinch font size, hardware shortcuts on tablets, background policy with clean close, tmux/screen attach with automatic reconnect, optional Android foreground notification, accessibility pass. The connection registry, SFTP, tunnels and sync live in the engine, and the phone has files, port forwards (local, remote and SOCKS, with the phone's limits shown), jump hosts that use their own saved login, groups and tags and sync sign-in; terminal, files and forwards on a host share one connection that uses the saved login (also compiled in CI, not yet run on a device) |

## 2.2.x and 2.3.0

Planned 2026-11-20 and shipped the same day as 2.2.1, 2.2.2, 2.2.3 and 2.3.0; details in [docs/roadmap-2.2.md](docs/roadmap-2.2.md). Left for later: trzsz.

| Version | Theme | Scope |
|---|---|---|
| v2.2.1 | Transfers | Transfer queue within the server's MaxSessions, pipelined SFTP on the built-in engine, progress for uploads and folders, paths in errors |
| v2.2.2 | Connections | Automatic reconnect for desktop terminals, Pageant on Windows, jump hosts on mobile like desktop |
| v2.2.3 | Terminal and files | Font family, line height and cursor settings, a better find bar, ⌘K clears on macOS, back-pressure for large output, multi-select, chmod, rename to move |
| v2.3 | Daily-use features | Server monitor for OpenSSH-engine hosts and on mobile, edit remote files in a local editor, files pane follows the terminal's folder, rz/sz (ZMODEM and trzsz), X11 forwarding through OpenSSH, Unix socket forwards, quick connect, `anixops-ssh://` links |

Owner tasks that do not block this work: a hosted sync offer, device tests
on real phones and machines, store and signing secrets, and checking the
update feed secrets.

## 2.6: iTerm2-inspired upgrade and MCP

Planned 2026-12-16 at the owner's request: take the best ideas from iTerm2
(3.4 to 3.7) that the app does not have yet, and replace the built-in AI with
MCP. One branch and pull request per item. Shipped in 2.6.0.

| Batch | Item | Scope |
|---|---|---|
| 1 | AI through MCP | Remove the built-in AI, its settings, provider list and stored API keys. The app hosts an MCP server (Streamable HTTP on 127.0.0.1 with a random token and an Origin check, plus a stdio entry point; protocol 2025-11-25 and 2026-07-28), off by default. The user's own AI client (Claude Desktop, Claude Code, Cursor, VS Code) lists hosts and sessions, reads the screen, opens sessions, runs commands on a separate exec channel, types into a terminal and reads or writes remote files. Every action is read-only, asks each time (default) or is allowed for the session; production hosts always ask; passwords and keys never leave the app and output is scrubbed; a tab driven by a client shows it; an activity log lists every call |
| 1 | Triggers and alerts | Regex triggers on output (highlight, notify, set tab status, send text), notifications for long commands, OSC 9 and OSC 777 and the bell; tab status dots (running, waiting for input, done, error) |
| 1 | Images and selection | Inline images (OSC 1337 `imgcat`, sixel), keyboard copy mode with vi keys, smart selection (paths, addresses, URLs, hashes) |
| 2 | Command marks | Jump between prompts, select or copy one command's output, duration and timestamps, command history and recent folders |
| 2 | Window and productivity | Global hotkey window, paste history, multi-line composer that can send to a broadcast group, session notes, coloured tab groups |
| 3 | tmux integration | `tmux -CC` control mode: tmux windows and panes become tabs and splits and reattach after a disconnect |

## Not doing

Our own hosted-only cloud (the server is always self-hostable and open
source), storing any secret where a server can read it, Mosh and Telnet,
CRDT-based sync, telemetry without consent, AI through our own servers or API keys stored in the app (AI clients connect over MCP).

How versions are numbered and shipped: [RELEASING.md](RELEASING.md).
