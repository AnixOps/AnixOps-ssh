// Terminal end-to-end test: the app's real frontend in Chromium, talking to
// a real OpenSSH server through the real session daemon and built-in engine
// (crates/easyssh-e2e/examples/web_bridge.rs). Each check is something a
// person does every day in Windows Terminal, iTerm2 or WezTerm; the run
// writes a screenshot per check and a report.
//
// Usage: node scripts/terminal-e2e.mjs <base-url> <out-dir>
//   EASYSSH_BRIDGE  path of the built web_bridge example
//                   (default target/debug/examples/web_bridge)
//   ONLY            comma-separated check names
// Needs the e2e containers (e2e/README.md) or any sshd that the bridge's
// test ssh config reaches as `e2e-target`.
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const [baseUrl = "http://localhost:4173", outDir = "terminal-e2e"] = process.argv.slice(2);
await mkdir(outDir, { recursive: true });
// Local side of file transfers: downloads land here, uploads come from here.
const localDir = resolve(outDir, "local");
const downloadsDir = join(localDir, "downloads");
await mkdir(downloadsDir, { recursive: true });
// Outside the app, the editor's copies go where backend.ts editPrepare says.
await mkdir("/tmp/anixops-edit", { recursive: true });
const bridgePath = process.env.EASYSSH_BRIDGE || "target/debug/examples/web_bridge";
const only = process.env.ONLY ? new Set(process.env.ONLY.split(",")) : null;
// The app reads the system from navigator.platform; PLATFORM=win (default),
// mac or linux runs the checks as that system's user would press keys.
const platform = process.env.PLATFORM || "win";
const isMacRun = platform === "mac";
const navigatorPlatform = { win: "Win32", mac: "MacIntel", linux: "Linux x86_64" }[platform];
const mod = isMacRun ? "Meta" : "Control";

// ---- The bridge process --------------------------------------------------

const bridge = spawn(bridgePath, [], { stdio: ["pipe", "pipe", "inherit"] });
let bridgePage = null;
const pendingOpens = new Map();
const pendingRequests = new Map();
const openStarted = new Map();
const openTimes = [];
// What the bridge sent for each session, and deliveries to the page that
// failed: when a check times out, these say whether the output never came
// from the server or was lost on the way to the terminal.
const sessionOutput = new Map();
let failedDeliveries = 0;
// Which page each session belongs to, so output of a session from an earlier
// check never queues in front of the current page's.
const sessionPages = new Map();
// Messages go to a page in batches, one evaluate in flight per page: a burst
// (seq 1 200000 is thousands of chunks) costs a few round trips instead of
// one per chunk, which on a slow runner backed up for minutes.
const deliveries = new Map();
function deliver(page, message) {
  if (page.isClosed()) return;
  let state = deliveries.get(page);
  if (!state) deliveries.set(page, (state = { queue: [], busy: false }));
  state.queue.push(message);
  if (!state.busy) void flush(page, state);
}
async function flush(page, state) {
  state.busy = true;
  while (state.queue.length && !page.isClosed()) {
    const batch = state.queue.splice(0);
    await page
      .evaluate((messages) => messages.forEach((m) => window.__anixopsE2eReceive?.(m)), batch)
      .catch(() => (failedDeliveries += batch.length));
  }
  state.queue.length = 0;
  state.busy = false;
}
const ready = new Promise((resolve, reject) => {
  bridge.once("exit", (code) => reject(new Error(`web_bridge exited with ${code}`)));
  createInterface({ input: bridge.stdout }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.op === "ready") resolve();
    else if (message.op === "opened" || message.op === "error") {
      const started = openStarted.get(message.seq);
      if (started !== undefined) {
        const ms = Date.now() - started;
        openTimes.push(ms);
        // A session that takes this long is worth seeing in the log even when the check passes.
        if (ms > 5000) console.log(`slow session open: ${ms} ms (${message.op}${message.message ? `: ${message.message}` : ""})`);
      }
      openStarted.delete(message.seq);
      const pending = pendingOpens.get(message.seq);
      if (pending && message.op === "opened") sessionPages.set(message.id, pending.page);
      if (message.op === "error") console.log(`session open failed: ${message.message}`);
      pending?.resolve(message);
      pendingOpens.delete(message.seq);
    } else if (message.op === "reply") {
      pendingRequests.get(message.seq)?.(message);
      pendingRequests.delete(message.seq);
    } else if (sessionPages.has(message.id) || bridgePage) {
      if (process.env.DEBUG_BRIDGE) console.log("bridge>", line.slice(0, 160));
      if (message.op === "exit") {
        // Why a session ended goes in the timeout report.
        const seen = sessionOutput.get(message.id) ?? { chars: 0, tail: "" };
        seen.exit = `${message.reason ?? "?"} code=${message.code ?? "-"}${message.signal ? ` signal=${message.signal}` : ""}`;
        sessionOutput.set(message.id, seen);
      }
      if (message.op === "data") {
        const seen = sessionOutput.get(message.id) ?? { chars: 0, tail: "" };
        seen.chars += message.data.length;
        // The shell integration's prompt mark: its script is in place.
        if (message.data.includes("\u001b]6973;A")) seen.integrated = true;
        seen.tail = (seen.tail + message.data).slice(-120);
        sessionOutput.set(message.id, seen);
      }
      deliver(sessionPages.get(message.id) ?? bridgePage, message);
    }
  });
});
await ready;
let seq = 0;
const send = (message) => bridge.stdin.write(JSON.stringify(message) + "\n");

// Runs in the page: the session bridge the app looks for in backend.ts.
function pageBridge({ downloads }) {
  const sinks = new Map();
  const transfers = new Map();
  const tunnelSinks = new Map();
  // Transfer events that came before the enqueue reply.
  const early = new Map();
  // Output that comes before open() has its sink (the prompt can beat the
  // opened reply into the page) waits here instead of being dropped.
  const earlyOutput = new Map();
  window.__anixopsE2eDelivered = {};
  window.__anixopsE2eTerminals = new Map();
  const deliver = (sink, message) => {
    if (message.op === "data") {
      window.__anixopsE2eDelivered[message.id] = (window.__anixopsE2eDelivered[message.id] ?? 0) + message.data.length;
      sink({ kind: "data", data: message.data });
    } else if (message.op === "prompted") sink({ kind: "prompted" });
    else if (message.op === "exit") sink({ kind: "exit", code: message.code, reason: message.reason, signal: message.signal ?? undefined });
  };
  window.__anixopsE2eReceive = (message) => {
    if (message.op === "tunnel") {
      tunnelSinks.get(message.status.id)?.(message.status);
      return;
    }
    if (message.op === "transfer") {
      const sink = transfers.get(message.id);
      if (sink) sink(message.event);
      else early.set(message.id, [...(early.get(message.id) ?? []), message.event]);
      return;
    }
    const sink = sinks.get(message.id);
    if (sink) deliver(sink, message);
    else if (!window.__anixopsE2eOpened.includes(message.id)) earlyOutput.set(message.id, [...(earlyOutput.get(message.id) ?? []), message]);
  };
  window.__anixopsE2eOpened = [];
  window.__anixopsE2eSession = {
    async open(hostId, cols, rows, onEvent) {
      // A test turns the shell integration on for the next connections.
      const opened = await window.__anixopsE2eOpen({ hostId, cols, rows, integration: window.__anixopsE2eIntegration === true });
      if (opened.op === "error") throw new Error(opened.message);
      const id = opened.id;
      sinks.set(id, onEvent);
      window.__anixopsE2eOpened.push(id);
      for (const message of earlyOutput.get(id) ?? []) deliver(onEvent, message);
      earlyOutput.delete(id);
      const post = (message) => window.__anixopsE2ePost({ ...message, id });
      return {
        id,
        engine: "russh",
        engineReason: "end-to-end test",
        write: (data) => void post({ op: "write", data }),
        writeAsync: (data) => post({ op: "write", data }),
        resize: (cols, rows) => void post({ op: "resize", cols, rows }),
        detach: () => sinks.delete(id),
        close: () => {
          sinks.delete(id);
          void post({ op: "close" });
        },
      };
    },
  };
  // Files: the daemon's SFTP and transfer queue, as src-tauri/src/files.rs
  // drives them for a host on the built-in engine.
  const request = async (kind, payload, host = false) => {
    const reply = await window.__anixopsE2eRequest({ kind, payload, host });
    if (reply.error !== undefined) throw new Error(reply.error);
    return reply.value;
  };
  const modeString = (kind, bits = 0) => {
    let text = { dir: "d", file: "-", symlink: "l" }[kind] ?? "?";
    for (let i = 0; i < 9; i++) text += bits & (1 << (8 - i)) ? "rwx"[i % 3] : "-";
    return text;
  };
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const modified = (seconds) => {
    if (typeof seconds !== "number") return "";
    const d = new Date(seconds * 1000);
    const day = String(d.getDate()).padStart(2, " ");
    const recent = Math.abs(Date.now() - d.getTime()) < 180 * 86400e3;
    const tail = recent ? `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}` : ` ${d.getFullYear()}`;
    return `${months[d.getMonth()]} ${day} ${tail}`;
  };
  const kinds = { dir: "directory", file: "file", symlink: "symlink" };
  window.__anixopsE2eUploads = [];
  // Closed when the check ends: the server allows ten channels per connection.
  window.__anixopsE2eSftp = new Set();
  window.__anixopsE2eFiles = {
    async open() {
      const { sftp_id: id, home } = await request("sftp.open", {}, true);
      window.__anixopsE2eSftp.add(id);
      return {
        home,
        list: async (path) =>
          ((await request("sftp.list", { sftp_id: id, path })).entries ?? []).map((entry) => ({
            name: entry.name,
            kind: kinds[entry.kind] ?? "other",
            size: entry.size ?? 0,
            modified: modified(entry.modified),
            permissions: modeString(entry.kind, entry.permissions),
            owner: entry.uid?.toString() ?? null,
            group: entry.gid?.toString() ?? null,
          })),
        mkdir: (path) => request("sftp.mkdir", { sftp_id: id, path }).then(() => {}),
        remove: (path, directory) => request("sftp.remove", { sftp_id: id, path, directory }).then(() => {}),
        rename: (from, to) => request("sftp.rename", { sftp_id: id, from, to }).then(() => {}),
        chmod: (path, mode, recursive) => request("sftp.chmod", { sftp_id: id, path, mode, recursive }).then(() => {}),
        close: () => {
          window.__anixopsE2eSftp.delete(id);
          void request("sftp.close", { sftp_id: id }).catch(() => {});
        },
      };
    },
    async transfer({ upload, remote, local, resume, verify }, onEvent) {
      const name = (path) => path.split("/").filter(Boolean).pop();
      const localPath = upload ? local : (local ?? `${downloads}/${name(remote)}`);
      const remotePath = upload ? `${remote.replace(/\/$/, "")}/${name(local)}` : remote;
      const started = await request(
        "transfer.enqueue",
        {
          direction: upload ? "upload" : "download",
          local_path: localPath,
          remote_path: remotePath,
          recursive: true,
          resume: resume ?? false,
          verify: verify ?? false,
        },
        true,
      );
      transfers.set(started.transfer_id, onEvent);
      for (const event of early.get(started.transfer_id) ?? []) onEvent(event);
      early.delete(started.transfer_id);
      return { id: started.transfer_id, local: localPath, remote: remotePath, queued: started.queued ?? false, resumable: true };
    },
    async partial(_host, upload, remote, local) {
      const name = (path) => path.split("/").filter(Boolean).pop();
      const found = await request(
        "transfer.partial",
        {
          direction: upload ? "upload" : "download",
          local_path: upload ? local : undefined,
          remote_path: upload ? `${remote.replace(/\/$/, "")}/${name(local)}` : remote,
        },
        true,
      );
      return { found: found.found, files: found.files, bytes: found.bytes, size: found.size, localPath: found.local_path };
    },
    async discard(_host, upload, remote, local) {
      const name = (path) => path.split("/").filter(Boolean).pop();
      await request(
        "transfer.discard",
        {
          direction: upload ? "upload" : "download",
          local_path: upload ? local : undefined,
          remote_path: upload ? `${remote.replace(/\/$/, "")}/${name(local)}` : remote,
        },
        true,
      );
    },
    async verify(_host, local, remote) {
      const r = await request("transfer.verify", { local_path: local, remote_path: remote }, true);
      return { status: r.status, files: r.files, path: r.path, localSha256: r.local_sha256, remoteSha256: r.remote_sha256, detail: r.detail };
    },
    cancel: (id) => request("transfer.cancel", { transfer_id: id }).then(() => {}),
    pickUploads: async () => window.__anixopsE2eUploads.splice(0),
  };
  // Forwards: the daemon's tunnels, as src-tauri/src/tunnels.rs starts them
  // for a host on the built-in engine; statuses as daemon_status maps them.
  // The bridge's daemon outlives the page: each page's tunnel ids are its own.
  const tunnelPrefix = `page-${Math.random().toString(36).slice(2, 8)}-`;
  window.__anixopsE2eTunnels = {
    async start(tunnel, onStatus) {
      tunnelSinks.set(tunnelPrefix + tunnel.id, (status) => {
        const next =
          status.state === "starting"
            ? { state: "starting" }
            : status.state === "running"
              ? { state: "running", port: status.bind_port ?? undefined, lastError: status.channel_errors > 0 ? status.last_channel_error : undefined, errorCount: status.channel_errors }
              : status.state === "reconnecting"
                ? { state: "reconnecting", message: status.error ?? undefined }
                : status.state === "stopped"
                  ? { state: "stopped" }
                  : { state: "failed", message: status.error ?? "the tunnel stopped" };
        onStatus(next);
      });
      const body = {
        id: tunnelPrefix + tunnel.id,
        name: tunnel.name,
        host_id: "",
        kind: tunnel.kind,
        bind_address: tunnel.bindAddress,
        bind_port: tunnel.bindPort,
        target_host: tunnel.targetHost,
        target_port: tunnel.targetPort,
      };
      try {
        await request("tunnel.start", { tunnel: body }, true);
      } catch (error) {
        onStatus({ state: "failed", message: String(error.message ?? error) });
      }
    },
    stop: (id) => request("tunnel.stop", { id: tunnelPrefix + id }).then(() => {}),
  };
  // What the app hands to the system browser (links) is recorded here.
  window.__anixopsE2eOpenedUrls = [];
  window.open = (url) => {
    window.__anixopsE2eOpenedUrls.push(String(url));
    return null;
  };
}

// ---- Helpers -------------------------------------------------------------

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  // WebGL as in the app (WebView2, WKWebView, WebKitGTK all render with it).
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});

async function newPage({ width = 1200, height = 760, query = "" } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: "dark",
    locale: "zh-CN",
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  page.dialogs = [];
  page.on("dialog", (dialog) => {
    page.dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss();
  });
  page.errors = [];
  page.on("pageerror", (error) => page.errors.push(error.message));
  await page.exposeFunction("__anixopsE2eOpen", ({ cols, rows, integration }) => {
    const id = ++seq;
    bridgePage = page;
    return new Promise((resolve) => {
      pendingOpens.set(id, { resolve, page });
      openStarted.set(id, Date.now());
      // A check may point the page's sessions at another account (page.sshHost).
      send({ op: "open", seq: id, host: page.sshHost ?? "e2e-target", cols, rows, integration });
    });
  });
  await page.exposeFunction("__anixopsE2ePost", (message) => send(message));
  await page.exposeFunction("__anixopsE2eRequest", ({ kind, payload, host }) => {
    const id = ++seq;
    bridgePage = page;
    return new Promise((resolve) => {
      pendingRequests.set(id, resolve);
      send({ op: "request", seq: id, kind, payload, ...(host ? { host: "e2e-target" } : {}) });
    });
  });
  await page.addInitScript((value) => Object.defineProperty(Navigator.prototype, "platform", { get: () => value }), navigatorPlatform);
  await page.addInitScript(pageBridge, { downloads: downloadsDir });
  await page.goto(`${baseUrl}/?webgl=1${query ? `&${query}` : ""}`);
  await page.waitForLoadState("networkidle");
  return page;
}

/** Opens a host from the list; the bridge connects it to the e2e server. */
async function openHost(page, name = "prod-web-01") {
  await revealHosts(page);
  // A click picks a host; a double-click connects (Termius, FinalShell).
  await page.getByRole("button", { name: new RegExp(name) }).first().dblclick();
  await page.locator(".xterm-screen").last().waitFor();
  // The engine gives a channel that does not open 15 s before it reconnects;
  // the session-open times are reported at the end.
  await waitScreen(page, /keyuser@/, { timeout: 35000 });
}

/** With a session open the host list is folded away; the rail brings it back. */
async function revealHosts(page) {
  if (await page.getByPlaceholder(/搜索主机/).isVisible()) return;
  await page.getByRole("button", { name: "主机", exact: true }).click();
  await page.getByPlaceholder(/搜索主机/).waitFor({ timeout: 3000 });
}

/** Text of the active terminal's viewport (or the whole buffer). */
function screen(page, { all = false, index = -1, normal = false, unwrap = false } = {}) {
  return page.evaluate(
    ({ all, index, normal, unwrap }) => {
      const terminals = [...window.__anixopsE2eTerminals.values()];
      const terminal = terminals.at(index);
      if (!terminal) return "";
      // `normal`: the main screen even while a full-screen program (tmux)
      // shows the alternate one.
      const buffer = normal ? terminal.buffer.normal : terminal.buffer.active;
      const start = all ? 0 : buffer.viewportY;
      const end = all ? buffer.length : buffer.viewportY + terminal.rows;
      const lines = [];
      for (let y = start; y < end; y++) {
        const line = buffer.getLine(y);
        const text = line?.translateToString(true) ?? "";
        // `unwrap`: a line the terminal wrapped because it was too narrow
        // joins the one before it, as the program printed it.
        if (unwrap && line?.isWrapped && lines.length) lines[lines.length - 1] += text;
        else lines.push(text);
      }
      return lines.join("\n");
    },
    { all, index, normal, unwrap },
  );
}

async function waitScreen(page, pattern, { timeout = 15000, all = true, index = -1, normal = false, unwrap = false } = {}) {
  const deadline = Date.now() + timeout;
  let text = "";
  while (Date.now() < deadline) {
    text = await screen(page, { all, index, normal, unwrap });
    if (pattern.test(text)) return text;
    await page.waitForTimeout(100);
  }
  const shown = text.split("\n").filter((line) => line.trim()).slice(-12).join("\n");
  throw new Error(`timed out waiting for ${pattern} on screen:\n${shown}\n${await outputReport(page)}`);
}

/** Where the output of this page's sessions got to, for a timeout message. */
async function outputReport(page) {
  const state = await page
    .evaluate(() => ({
      opened: window.__anixopsE2eOpened,
      delivered: window.__anixopsE2eDelivered,
      buffers: [...window.__anixopsE2eTerminals.values()].map((t) => t.buffer.active.type),
    }))
    .catch((error) => ({ error: String(error) }));
  if (state.error) return `page: ${state.error}`;
  const sessions = state.opened.map((id) => {
    const seen = sessionOutput.get(id) ?? { chars: 0, tail: "" };
    return `session ${id}: bridge sent ${seen.chars} chars, page got ${state.delivered[id] ?? 0}, last sent ${JSON.stringify(seen.tail.slice(-60))}${seen.exit ? `, ended: ${seen.exit}` : ""}`;
  });
  const pending = [...pendingOpens.values()].filter((open) => open.page === page).length;
  if (pending) sessions.push(`opens with no answer from the bridge: ${pending}`);
  return [...sessions, `buffers: ${state.buffers.join(", ")}; failed deliveries: ${failedDeliveries}`].join("\n");
}

/** Waits until the newest session of the page shows the shell integration's prompt mark. */
async function waitIntegrated(page, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const id = (await page.evaluate(() => window.__anixopsE2eOpened)).at(-1);
    if (id && sessionOutput.get(id)?.integrated) return;
    await page.waitForTimeout(100);
  }
  throw new Error(`shell integration did not start:\n${await outputReport(page)}`);
}

/** Waits for the page to paint `n` frames: what the app does "next frame"
 *  (focus into a dialog, focus back to the opener) is done after this. */
function frames(page, n = 1) {
  return page.evaluate(
    (count) => new Promise((resolve) => {
      const step = (left) => (left <= 0 ? resolve() : requestAnimationFrame(() => step(left - 1)));
      step(count);
    }),
    n,
  );
}

/** Types a command and presses Enter, as a person would. */
async function run(page, command) {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}

/** Runs a command and waits for a marker it prints, so output is complete. */
async function runAndWait(page, command, marker = null, { timeout = 15000 } = {}) {
  const token = marker ?? `done-${Math.random().toString(36).slice(2, 8)}`;
  await run(page, marker ? command : `${command}; echo ${token.slice(0, 5)}''${token.slice(5)}`);
  await waitScreen(page, new RegExp(token), { timeout });
}

/** Output of a command run in the terminal (between two markers). */
async function remoteOutput(page, command) {
  const token = Math.random().toString(36).slice(2, 8);
  await page.locator(".xterm-screen").last().click();
  await run(page, `clear; echo B${token}''; ${command}; echo E${token}''`);
  // Unwrapped: a long line (a hash) in a narrow pane is still one line.
  const text = await waitScreen(page, new RegExp(`^E${token}$`, "m"), { unwrap: true });
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === `B${token}`);
  const end = lines.findIndex((line) => line === `E${token}`);
  return lines.slice(start + 1, end).join("\n").trim();
}

function term(page, fn, arg) {
  return page.evaluate(
    ({ source, arg }) => {
      const terminal = [...window.__anixopsE2eTerminals.values()].at(-1);
      return new Function("terminal", "arg", `return (${source})(terminal, arg);`)(terminal, arg);
    },
    { source: fn.toString(), arg },
  );
}

/** Pixel position of a cell (0-based col, viewport row) in the active terminal. */
async function cellPoint(page, col, row) {
  const box = await page.locator(".xterm-screen").last().boundingBox();
  const { cols, rows } = await term(page, (t) => ({ cols: t.cols, rows: t.rows }));
  return { x: box.x + ((col + 0.5) * box.width) / cols, y: box.y + ((row + 0.5) * box.height) / rows };
}

/** Viewport row of the last line containing `text`. */
async function rowOf(page, text) {
  return term(
    page,
    (t, needle) => {
      const buffer = t.buffer.active;
      for (let y = buffer.viewportY + t.rows - 1; y >= buffer.viewportY; y--) {
        const line = buffer.getLine(y)?.translateToString(true) ?? "";
        const col = line.indexOf(needle);
        if (col >= 0) return { row: y - buffer.viewportY, col };
      }
      return null;
    },
    text,
  );
}

const clipboard = (page) => page.evaluate(() => navigator.clipboard.readText());
const setClipboard = (page, text) => page.evaluate((value) => navigator.clipboard.writeText(value), text);

// ---- Checks --------------------------------------------------------------

/** Each check: area, name, what mainstream terminals do, and the test.
 *  The test returns a note (what we saw) or throws. */
const checks = [];
const check = (area, name, mainstream, fn) => checks.push({ area, name, mainstream, fn });

check("连接", "connect", "打开主机即得到远端 shell 提示符", async (page) => {
  await openHost(page);
  await run(page, "echo TERM=$TERM COLORTERM=$COLORTERM LANG=$LANG");
  const text = await waitScreen(page, /^TERM=/m);
  if (!/TERM=xterm-256color/.test(text)) throw new Error("TERM is not xterm-256color");
  // The server's sshd decides whether COLORTERM gets through (Debian and
  // Ubuntu accept only LANG and LC_*); 24-bit colour is announced through
  // XTGETTCAP instead (terminalInput.ts).
  if (!/LANG=\S*UTF-8/i.test(text)) throw new Error("LANG is not a UTF-8 locale");
  return text.match(/^TERM=.*$/m)?.[0];
});

check("显示", "cjk-emoji-width", "中文、emoji 各占两格，后面的字符和光标对齐（wcwidth / Unicode 11+）", async (page) => {
  await openHost(page);
  await run(page, "clear; printf '中文ab😀x|\\n'; printf '12345678|\\n'");
  await waitScreen(page, /^12345678\|$/m);
  const line = await term(page, (t) => {
    const buffer = t.buffer.active;
    for (let y = 0; y < buffer.length; y++) {
      const l = buffer.getLine(y);
      const s = l?.translateToString(true) ?? "";
      if (s.startsWith("中文ab")) {
        const cells = [];
        for (let x = 0; x < 10; x++) cells.push(l.getCell(x)?.getWidth());
        return { s, cells };
      }
    }
    return null;
  });
  if (!line) throw new Error("line not found");
  const pipe = line.cells.slice(0, 9).join("");
  // 中(2,0) 文(2,0) a b 😀(2,0) x | → bar at column 8, like the second line.
  if (pipe !== "202011201".slice(0, pipe.length)) throw new Error(`cell widths ${pipe}`);
  return "中/文/😀 各占 2 格，竖线与下一行第 9 列对齐";
});

check("显示", "truecolor", "24 位真彩色（38;2;r;g;b）按原色显示", async (page) => {
  await openHost(page);
  await run(page, "clear; printf '\\e[38;2;255;100;0mTRUECOLOR\\e[0m\\n'");
  await waitScreen(page, /^TRUECOLOR$/m);
  const color = await term(page, (t) => {
    const buffer = t.buffer.active;
    for (let y = 0; y < buffer.length; y++) {
      const l = buffer.getLine(y);
      if ((l?.translateToString(true) ?? "").startsWith("TRUECOLOR")) {
        const cell = l.getCell(0);
        return { rgb: cell.isFgRGB(), value: cell.getFgColor() };
      }
    }
    return null;
  });
  if (!color?.rgb || color.value !== 0xff6400) throw new Error(`color ${JSON.stringify(color)}`);
  return "前景色 #ff6400 按 RGB 保存";
});


check("显示", "ansi-black-contrast", "ANSI 黑色是深色，htop 表头、tmux 状态栏这类“彩色底黑字”清楚可读", async (page) => {
  await openHost(page);
  const { theme, ratio } = await term(page, (t) => ({ theme: t.options.theme, ratio: t.options.minimumContrastRatio }));
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => {
    const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const worst = Math.min(...["green", "cyan", "yellow"].map((name) => contrast(theme.black, theme[name])));
  await run(page, "clear; printf '\\e[30;46m F1Help \\e[30;42m PID USER CPU%% \\e[0m\\n'");
  await waitScreen(page, /^ F1Help/m);
  await page.screenshot({ path: join(outDir, "ansi-black-contrast.png") });
  if (worst < 4.5 && !(ratio >= 4.5)) throw new Error(`黑字在彩色底上的对比度只有 ${worst.toFixed(1)}:1，且未设最低对比度`);
  return `黑色 ${theme.black}，彩色底上最低对比度 ${worst.toFixed(1)}:1，最低对比度保护 ${ratio}`;
});

check("窗口", "sidebar-toggle", "打开会话后主机列表让位给终端（Termius）；点图标栏的主机图标浮在终端上，不改变终端宽度；Esc 收回且键盘回到终端；可固定在旁边", async (page) => {
  await openHost(page);
  const list = page.getByPlaceholder(/搜索主机/);
  if (await list.isVisible()) throw new Error("打开会话后主机列表还占着位置");
  const cols = await term(page, (t) => t.cols);
  await page.getByRole("button", { name: "主机", exact: true }).click();
  await list.waitFor({ timeout: 3000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(outDir, "sidebar-peek.png") });
  const peekCols = await term(page, (t) => t.cols);
  if (peekCols !== cols) throw new Error(`主机列表浮出时终端宽度变了（${cols} → ${peekCols} 列）`);
  await page.keyboard.press("Escape");
  await list.waitFor({ state: "hidden", timeout: 3000 });
  await page.waitForTimeout(200);
  const focused = await page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea"));
  if (!focused) throw new Error("Esc 收回主机列表后键盘没有回到终端");
  await page.getByRole("button", { name: "固定侧栏" }).click();
  await page.waitForTimeout(600);
  const pinned = await term(page, (t) => t.cols);
  if (!(await list.isVisible()) || !(pinned < cols)) throw new Error(`固定后主机列表没有停在终端旁边（${cols} → ${pinned} 列）`);
  return `终端 ${cols} 列；浮出时不变，Esc 收回回到终端；固定后 ${pinned} 列`;
});

check("窗口", "shortcuts-everywhere", "界面上显示的快捷键在哪里按都生效：终端外和终端内同一组（Windows Terminal）", async (page) => {
  if (isMacRun) return "macOS 用 ⌘，本来就同一组";
  const hint = await page.getByText(/Ctrl\+Shift\+K/).count();
  if (!hint) throw new Error("首页没有显示 Ctrl+Shift+K");
  if (await page.getByText(/^Ctrl\+K$/).count()) throw new Error("首页仍显示 Ctrl+K");
  await page.keyboard.press("Control+Shift+K");
  await page.getByRole("dialog").waitFor({ timeout: 2000 }).catch(() => { throw new Error("终端外 Ctrl+Shift+K 没有打开命令面板"); });
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached", timeout: 2000 });
  await frames(page, 2);
  await page.keyboard.press("Control+Shift+Comma");
  // The first open renders the settings view and its navigation. A busy
  // runner can finish layout after the shortcut has already moved focus.
  const settingsPage = page.locator("[data-settings-page]");
  const terminalSection = page.locator('[data-settings-nav="terminal"]');
  await Promise.all([
    page.locator("[data-settings-page]:focus").waitFor({ state: "visible", timeout: 5000 }),
    terminalSection.waitFor({ state: "visible", timeout: 5000 }),
  ]).catch(async (error) => {
    const state = await page.evaluate(() => ({
      active: document.activeElement?.tagName + "." + (document.activeElement?.className || ""),
      dialogs: document.querySelectorAll("[role=dialog]").length,
      nav: [...document.querySelectorAll("[data-settings-nav]")].length,
      rail: document.querySelector("[aria-current]")?.textContent ?? null,
    }));
    throw new Error(`终端外 Ctrl+Shift+, 没有打开设置 ${JSON.stringify(state)}: ${error.message}`);
  });
  await page.keyboard.press("Escape");
  await Promise.all([
    settingsPage.waitFor({ state: "detached", timeout: 5000 }),
    terminalSection.waitFor({ state: "detached", timeout: 5000 }),
  ]);
  await openHost(page);
  await page.keyboard.press("Control+Shift+K");
  await page.getByRole("dialog").waitFor({ timeout: 2000 }).catch(() => { throw new Error("终端内 Ctrl+Shift+K 没有打开命令面板"); });
  await page.keyboard.press("Escape");
  return "首页提示 Ctrl+Shift+K；终端内外都打开命令面板，Ctrl+Shift+, 终端外也打开设置";
});

check("窗口", "focus-returns", "关掉命令面板、快捷键列表、设置、文件面板、监控后，直接打字仍进终端（Windows Terminal、iTerm2）", async (page) => {
  await openHost(page);
  const mod = isMacRun ? "Meta" : "Control";
  const steps = [
    ["命令面板", async () => { await page.keyboard.press(isMacRun ? "Meta+Shift+K" : "Control+Shift+K"); await page.waitForTimeout(300); await page.keyboard.press("Escape"); }],
    ["设置（齿轮 + Esc）", async () => { await page.getByRole("button", { name: "设置", exact: true }).click(); await page.waitForTimeout(300); await page.keyboard.press("Escape"); }],
    ["文件面板（按钮开关）", async () => { await page.getByRole("button", { name: "文件", exact: true }).click(); await page.waitForTimeout(500); await page.getByRole("button", { name: "文件", exact: true }).click(); }],
    ["设置（打开过文件面板之后）", async () => { await page.keyboard.press(`${mod}+Shift+Comma`); await page.waitForTimeout(300); await page.keyboard.press("Escape"); }],
    ["点标签", async () => { await page.getByRole("tab").first().click(); }],
  ];
  for (const [what, act] of steps) {
    await act();
    await page.waitForTimeout(300);
    const marker = `F${Math.random().toString(36).slice(2, 8)}`;
    await page.keyboard.type(`echo ${marker}\n`);
    await waitScreen(page, new RegExp(`^${marker}$`, "m"), { timeout: 4000 }).catch(async () => {
      // Where the keyboard went, and what the terminal shows, for a CI failure.
      const focus = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el) return "none";
        const label = el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 20) || "";
        return `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).split(" ")[0]}` : ""} "${label}"`;
      });
      const shown = (await screen(page)).split("\n").filter((line) => line.trim()).slice(-3).join(" | ");
      await page.screenshot({ path: join(outDir, "focus-returns-fail.png") });
      throw new Error(`${what}之后打的字没有进终端（焦点在 ${focus}；屏幕末尾：${shown}）`);
    });
  }
  return steps.map(([what]) => what).join("、") + "之后打字都进了终端";
});

check("窗口", "focus-mode", "突出终端：打开会话后侧栏让位，终端里 Ctrl+Shift+S 浮出主机列表；专注模式（F11，macOS ⌃⌘Z）只留标签和终端，重开后记住", async (page) => {
  await openHost(page);
  const cols = () => term(page, (t) => t.cols);
  const settle = () => page.waitForTimeout(600);
  // The host list has made way for the session already (sidebar-toggle).
  const folded = await cols();
  await page.locator(".xterm-screen").last().click();
  await page.keyboard.press(isMacRun ? "Control+Meta+S" : "Control+Shift+S");
  await settle();
  if (!(await page.getByPlaceholder(/搜索主机/).isVisible())) throw new Error("终端里按快捷键没有展开侧栏");
  await page.keyboard.press("Escape");
  await settle();
  await page.getByRole("button", { name: "专注模式" }).click();
  await settle();
  const focused = await cols();
  if (await page.getByRole("navigation", { name: "AnixOps SSH" }).count()) throw new Error("专注模式下左侧图标栏还在");
  if (!(focused > folded)) throw new Error(`专注模式没有让终端更宽（${folded} → ${focused} 列）`);
  await page.screenshot({ path: join(outDir, "focus-mode-on.png") });
  // Remembered: a new window of the app opens in focus mode.
  await page.reload();
  await page.waitForLoadState("networkidle");
  await openHost(page);
  if (await page.getByRole("navigation", { name: "AnixOps SSH" }).count()) throw new Error("重开后没有记住专注模式");
  await page.locator(".xterm-screen").last().click();
  await page.keyboard.press(isMacRun ? "Control+Meta+Z" : "F11");
  await page.getByRole("navigation", { name: "AnixOps SSH" }).waitFor({ timeout: 3000 });
  await page.keyboard.press(isMacRun ? "Control+Meta+Z" : "F11");
  await page.getByRole("button", { name: "退出专注模式" }).click();
  await page.getByRole("navigation", { name: "AnixOps SSH" }).waitFor({ timeout: 3000 });
  return `会话打开后 ${folded} 列 → 专注模式 ${focused} 列；快捷键和“退出专注模式”按钮可用，重开后记住`;
});

check("复制粘贴", "copy-shortcut", "选中后 Ctrl+Shift+C（macOS ⌘C）复制", async (page) => {
  await openHost(page);
  await runAndWait(page, "echo copy-me-please");
  const at = await rowOf(page, "copy-me-please");
  const point = await cellPoint(page, at.col + 2, at.row);
  await page.mouse.dblclick(point.x, point.y);
  await page.keyboard.press(`${mod}+Shift+C`);
  if (isMacRun) await page.keyboard.press("Meta+C");
  const copied = await clipboard(page);
  if (copied !== "copy-me-please") throw new Error(`clipboard: ${JSON.stringify(copied)}`);
  return "双击选中整词，快捷键复制";
});

check("复制粘贴", "ctrl-c-copies-selection", "Windows Terminal：有选中时 Ctrl+C 复制（并清除选中），无选中时发送 ^C", async (page) => {
  if (isMacRun) return "macOS 用 ⌘C，不适用";
  await openHost(page);
  await setClipboard(page, "");
  await runAndWait(page, "echo select-for-ctrl-c");
  const at = await rowOf(page, "select-for-ctrl-c");
  const point = await cellPoint(page, at.col + 1, at.row);
  await page.mouse.click(point.x, point.y, { clickCount: 3 });
  await page.keyboard.press("Control+C");
  const copied = (await clipboard(page)).trim();
  if (copied !== "select-for-ctrl-c") throw new Error(`Ctrl+C 没有复制选中内容（剪贴板：${JSON.stringify(copied)}）`);
  // Without a selection, Ctrl+C still interrupts.
  await run(page, "sleep 30");
  await page.waitForTimeout(300);
  await page.keyboard.press("Control+C");
  await waitScreen(page, /\^C/);
  return "有选中复制，无选中中断";
});

check("复制粘贴", "ctrl-v-pastes", "Windows Terminal：Ctrl+V 粘贴；Ctrl+Shift+V 也粘贴", async (page) => {
  if (isMacRun) return "macOS 用 ⌘V，不适用";
  await openHost(page);
  await setClipboard(page, "echo pasted-$((40+2))");
  await page.keyboard.press("Control+V");
  await waitScreen(page, /echo pasted-\$/);
  await page.keyboard.press("Enter");
  await waitScreen(page, /pasted-42/);
  await setClipboard(page, "echo shift-pasted-$((40+3))");
  await page.keyboard.press("Control+Shift+V");
  await waitScreen(page, /echo shift-pasted-\$/);
  await page.keyboard.press("Enter");
  await waitScreen(page, /shift-pasted-43/);
  return "两种快捷键都把剪贴板内容送进远端";
});

check("复制粘贴", "multiline-paste", "多行粘贴：shell 开了括号粘贴（bash 5.1+）时直接粘贴不执行；否则先确认", async (page) => {
  await openHost(page);
  await setClipboard(page, "echo line-one\necho line-two");
  await page.keyboard.press(isMacRun ? "Meta+V" : "Control+Shift+V");
  await page.waitForTimeout(500);
  const dialog = await page.getByRole("dialog").count();
  const text = await screen(page);
  if (dialog > 0) return "弹出确认（shell 未开括号粘贴）";
  if (/^line-one$/m.test(text)) throw new Error("多行内容被直接执行了");
  await page.keyboard.press("Enter");
  await waitScreen(page, /^line-two$/m);
  return "bash 括号粘贴：两行一起放进命令行，按回车才执行";
});

check("复制粘贴", "paste-history", "粘贴历史（iTerm2 Paste History）：Ctrl+Shift+Y（⌘⇧Y）列出最近粘贴的文字，搜索后回车再次粘贴", async (page) => {
  await openHost(page);
  await setClipboard(page, "echo ph-$((20+1))");
  await page.keyboard.press(isMacRun ? "Meta+V" : "Control+Shift+V");
  await waitScreen(page, /echo ph-\$/);
  // Clear the command line, then bring the text back from the history.
  await page.keyboard.press("Control+U");
  await setClipboard(page, "echo other-$((1+1))");
  await page.keyboard.press(isMacRun ? "Meta+V" : "Control+Shift+V");
  await waitScreen(page, /echo other-\$/);
  await page.keyboard.press("Control+U");
  await page.keyboard.press(`${mod}+Shift+Y`);
  const popup = page.getByRole("dialog", { name: "粘贴历史" });
  await popup.waitFor();
  const options = await popup.getByRole("option").allInnerTexts();
  if (options.length < 2 || !/other-/.test(options[0]) || !options.some((text) => /ph-/.test(text))) throw new Error(`历史：${JSON.stringify(options)}`);
  await page.keyboard.type("ph-");
  await popup.getByRole("option").first().waitFor();
  if ((await popup.getByRole("option").count()) !== 1) throw new Error("搜索没有缩小列表");
  await page.keyboard.press("Enter");
  await waitScreen(page, /echo ph-\$/);
  // The popup fades out first; the keyboard is back in the terminal only once it is gone.
  await popup.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.activeElement?.classList.contains("xterm-helper-textarea"));
  await page.keyboard.press("Enter");
  await waitScreen(page, /^ph-21$/m);
  return "两次粘贴都在历史里，搜索 ph- 只剩一条，回车粘回并执行得到 ph-21";
});

check("复制粘贴", "composer", "命令编辑器（iTerm2 Composer）：多行输入，Ctrl+Enter（⌘↵）整段发送，Shift+Enter 换行，Esc 关闭回到终端", async (page) => {
  await openHost(page);
  await page.keyboard.press(`${mod}+Shift+M`);
  const box = page.getByRole("textbox", { name: "命令编辑器" });
  await box.waitFor();
  await box.type("echo comp-one");
  await page.keyboard.press("Shift+Enter");
  await box.type("echo comp-$((1+1))");
  if ((await box.inputValue()) !== "echo comp-one\necho comp-$((1+1))") throw new Error(`Shift+Enter 没有换行：${JSON.stringify(await box.inputValue())}`);
  await page.keyboard.press(isMacRun ? "Meta+Enter" : "Control+Enter");
  // A shell without bracketed paste asks before running several lines.
  const ask = page.getByRole("alertdialog").or(page.getByRole("dialog", { name: /行/ }));
  if (await ask.first().isVisible().catch(() => false)) await page.getByRole("button", { name: "发送", exact: true }).last().click();
  await waitScreen(page, /^comp-one$/m);
  await waitScreen(page, /^comp-2$/m);
  if ((await box.inputValue()) !== "") throw new Error("发送后输入框没有清空");
  // ↑ with an empty box brings the sent text back.
  await page.keyboard.press("ArrowUp");
  if (!(await box.inputValue()).includes("comp-one")) throw new Error("↑ 没有调出历史");
  await page.keyboard.press("Escape");
  await box.waitFor({ state: "detached" });
  // The keyboard is back in the terminal a frame or two after the box has gone.
  await page.waitForFunction(() => document.activeElement?.classList.contains("xterm-helper-textarea"));
  await run(page, "echo back-in-terminal");
  await waitScreen(page, /^back-in-terminal$/m);
  return "两行一起发送并执行；Shift+Enter 换行；↑ 调出历史；Esc 关闭后键盘回终端";
});

check("复制粘贴", "osc52", "远端程序（tmux、vim、nvim）用 OSC 52 写本机剪贴板", async (page) => {
  await openHost(page);
  await setClipboard(page, "");
  await runAndWait(page, "printf '\\e]52;c;%s\\a' $(printf from-osc52 | base64)");
  await page.waitForTimeout(300);
  const copied = await clipboard(page);
  if (copied !== "from-osc52") throw new Error(`clipboard: ${JSON.stringify(copied)}`);
  return "剪贴板得到 from-osc52";
});

/** Notifications the app raised on this page (recorded by `__anixopsNotifications`, which only the test sets). */
const notifications = (page) => page.evaluate(() => window.__anixopsNotifications ?? []);
const waitNotification = async (page, pattern, { timeout = 8000 } = {}) => {
  const deadline = Date.now() + timeout;
  let seen = [];
  while (Date.now() < deadline) {
    seen = await notifications(page);
    const found = seen.find((note) => pattern.test(`${note.title}\n${note.body}`));
    if (found) return found;
    await page.waitForTimeout(100);
  }
  throw new Error(`没有收到匹配 ${pattern} 的通知，收到：${JSON.stringify(seen)}`);
};

check("通知", "osc9-notification", "远端程序用 OSC 9 发通知（iTerm2、Windows Terminal），标题带主机名", async (page) => {
  await page.evaluate(() => (window.__anixopsNotifications = []));
  await openHost(page);
  await runAndWait(page, "printf '\\e]9;%s\\a' hello-from-osc9");
  const note = await waitNotification(page, /hello-from-osc9/);
  if (!/prod-web-01/.test(note.title)) throw new Error(`标题没有带主机名：${note.title}`);
  // Not a notification: ConEmu's progress report.
  const before = (await notifications(page)).length;
  await runAndWait(page, "printf '\\e]9;4;1;50\\a'");
  await page.waitForTimeout(300);
  if ((await notifications(page)).length !== before) throw new Error("OSC 9;4（进度）被当成了通知");
  return `通知：${note.title} / ${note.body}`;
});

check("通知", "osc777-notification", "OSC 777 notify;标题;正文（VTE、urxvt、Ghostty）", async (page) => {
  await page.evaluate(() => (window.__anixopsNotifications = []));
  await openHost(page);
  await runAndWait(page, "printf '\\e]777;notify;%s;%s\\a' Deploy 'all;hosts updated'");
  const note = await waitNotification(page, /all;hosts updated/);
  if (!/Deploy/.test(note.title)) throw new Error(`标题：${note.title}`);
  return `通知：${note.title} / ${note.body}`;
});

check("通知", "osc-notification-rate-limit", "服务器刷屏发通知时有频率限制（每个标签页 10 秒内最多 3 条）", async (page) => {
  await page.evaluate(() => (window.__anixopsNotifications = []));
  await openHost(page);
  await runAndWait(page, "for i in 1 2 3 4 5 6 7 8; do printf '\\e]9;spam-%s\\a' $i; done");
  await page.waitForTimeout(500);
  const spam = (await notifications(page)).filter((note) => /spam-/.test(note.body));
  if (spam.length !== 3) throw new Error(`收到 ${spam.length} 条，应当是 3 条`);
  return "8 条里只有前 3 条变成通知";
});

check("标签页", "status-osc6973", "程序用 OSC 6973;status=… 设置标签页状态点（iTerm2 3.7 的会话状态）；输入或回到标签页后清除", async (page) => {
  await openHost(page);
  const dot = (status) => page.locator(`[role=tab] [data-tab-status="${status}"]`);
  await runAndWait(page, "printf '\\e]6973;status=waiting\\a'");
  await dot("waiting").waitFor({ timeout: 3000 });
  const label = await dot("waiting").getAttribute("aria-label");
  if (!/等待输入/.test(label ?? "")) throw new Error(`状态点的名称：${label}`);
  await page.screenshot({ path: join(outDir, "status-osc6973.png") });
  await page.keyboard.type("x");
  await dot("waiting").waitFor({ state: "detached", timeout: 3000 });
  await page.keyboard.press("Backspace");
  await runAndWait(page, "printf '\\e]6973;status=error\\a'");
  await dot("error").waitFor({ timeout: 3000 });
  await runAndWait(page, "printf '\\e]6973;status=clear\\a'");
  await dot("error").waitFor({ state: "detached", timeout: 3000 });
  // Junk is ignored.
  await runAndWait(page, "printf '\\e]6973;status=bogus\\a'");
  if ((await page.locator("[role=tab] [data-tab-status]").count()) !== 0) throw new Error("未知状态被接受了");
  return "waiting → 键入后清除；error → clear 清除；未知值忽略";
});

check("触发器", "trigger-status-and-notify", "终端出现匹配的一行时执行规则：提示 [y/N] 设为“等待输入”，“build succeeded”发通知（iTerm2 Triggers）", async (page) => {
  await page.evaluate(() => (window.__anixopsNotifications = []));
  await openHost(page);
  await runAndWait(page, "printf 'build %s\\n' succeeded");
  const note = await waitNotification(page, /build succeeded/);
  if (!/Build done/.test(note.title)) throw new Error(`标题没有带规则名：${note.title}`);
  // A program that really waits: `read -p` prints the prompt and stays on that line. (A bare
  // printf would be followed by the shell's own prompt on the same line, which is not a prompt.)
  await run(page, "read -p 'Remove it? [y/N] ' answer");
  const waiting = page.locator('[role=tab] [data-tab-status="waiting"]');
  await waiting.waitFor({ timeout: 3000 });
  await page.screenshot({ path: join(outDir, "trigger-status-and-notify.png") });
  // The person answers: typing clears "waiting".
  await page.keyboard.type("n");
  await page.keyboard.press("Enter");
  await waiting.waitFor({ state: "detached", timeout: 3000 });
  return `通知：${note.title}；提示行没有换行也能触发，标签页变为“等待输入”，键入回答后清除`;
});

check("触发器", "trigger-never-answers-password", "自动回复规则不会匹配密码提示：保存被拒绝，对话框里写明原因", async (page) => {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.locator('[data-settings-nav="triggers"]').click();
  await page.getByRole("button", { name: "添加规则", exact: true }).click();
  await page.getByLabel("动作", { exact: true }).selectOption("sendText");
  await page.getByPlaceholder("\\berror\\b").fill("[Pp]assword");
  await page.getByLabel("要输入的文字", { exact: true }).fill("hunter2");
  await page.getByRole("checkbox", { name: /我明白这会向服务器输入文字/ }).check();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  const refusal = page.getByText(/会匹配密码、口令或验证码提示/);
  await refusal.first().waitFor({ timeout: 3000 });
  await page.screenshot({ path: join(outDir, "trigger-never-answers-password.png") });
  // The dialog is still open: nothing was saved.
  if (!(await page.getByRole("dialog").count())) throw new Error("对话框关闭了，规则可能已保存");
  await page.keyboard.press("Escape");
  return "规则被拒绝，对话框保持打开并说明原因";
});

check("通知", "alert-on-next-mark", "标签页菜单“命令结束时提醒我”：下一条命令结束时发通知（iTerm2 Alert on next mark，需要 Shell 集成）", async (page) => {
  await page.evaluate(() => {
    window.__anixopsNotifications = [];
    window.__anixopsE2eIntegration = true;
  });
  await openHost(page);
  await waitIntegrated(page);
  await page.locator(".xterm-screen").last().click();
  await page.getByRole("tab").first().click({ button: "right" });
  await page.getByRole("menuitemradio", { name: "命令结束时提醒我" }).click();
  await page.locator(".xterm-screen").last().click();
  await runAndWait(page, "sleep 1; true");
  const note = await waitNotification(page, /命令已结束/);
  // Once: the next command raises nothing.
  const count = (await notifications(page)).filter((item) => /命令已结束/.test(item.title)).length;
  await runAndWait(page, "true");
  await page.waitForTimeout(300);
  if ((await notifications(page)).filter((item) => /命令已结束/.test(item.title)).length !== count) throw new Error("提醒没有在一次之后解除");
  return `通知：${note.title} / ${note.body}`;
});

/** Runs two commands (the second fails) with the shell integration on, after enough output to have scrollback. */
async function twoCommands(page) {
  await page.evaluate(() => (window.__anixopsE2eIntegration = true));
  await openHost(page);
  await waitIntegrated(page);
  await page.locator(".xterm-screen").last().click();
  await runAndWait(page, "seq 1 120 >/dev/null; for i in $(seq 1 60); do echo filler-$i; done", "filler-60");
  await run(page, "printf 'alpha\\nbeta\\n'");
  await waitScreen(page, /^beta$/m);
  await run(page, "sh -c 'echo oops; exit 3'");
  await page.locator(".prompt-mark-failed").first().waitFor({ timeout: 10000 });
}

check("命令标记", "marks-error-and-tooltip", "每个提示符左边有一条标记，非零退出码为红色，悬停显示命令、退出码、用时和完成时间（iTerm2 Shell Integration marks）", async (page) => {
  await twoCommands(page);
  const title = await page.locator(".prompt-mark-failed").last().getAttribute("title");
  if (!title || !/退出码 3/.test(title)) throw new Error(`红色标记的提示不对：${JSON.stringify(title)}`);
  if (!/用时/.test(title) || !/完成于/.test(title)) throw new Error(`提示里缺少用时或完成时间：${JSON.stringify(title)}`);
  await page.screenshot({ path: join(outDir, "marks-error-and-tooltip.png") });
  return `红色标记：${title.replace(/\n/g, " | ")}`;
});

check("命令标记", "marks-jump-and-copy-output", "跳到上一个提示符（Ctrl+Shift+PageUp），命令面板“复制上一条命令的输出”得到那条命令的输出（iTerm2 Select Output of Last Command）", async (page) => {
  await twoCommands(page);
  const before = await term(page, (t) => t.buffer.active.viewportY);
  await page.keyboard.press("Control+Shift+PageUp");
  await page.waitForTimeout(300);
  const after = await term(page, (t) => ({ y: t.buffer.active.viewportY, top: t.buffer.active.getLine(t.buffer.active.viewportY)?.translateToString(true) ?? "" }));
  if (!(after.y < before)) throw new Error(`没有跳到上一个提示符：viewportY ${before} → ${after.y}`);
  if (!/keyuser@/.test(after.top)) throw new Error(`跳转后第一行不是提示符：${JSON.stringify(after.top)}`);
  await page.keyboard.press("Control+Shift+PageDown");
  await setClipboard(page, "");
  await page.keyboard.press("Control+Shift+K");
  await page.keyboard.type("复制上一条命令的输出");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => navigator.clipboard.readText().then((text) => text !== ""), null, { timeout: 5000 });
  const copied = await clipboard(page);
  if (copied !== "oops") throw new Error(`复制的输出应是 oops，实际是 ${JSON.stringify(copied)}`);
  return "上一个提示符在视口顶部；复制的输出恰为 oops";
});

check("命令标记", "marks-context-menu-output", "在某条命令的输出上右键：“复制此命令的输出”只复制这一条（不是最后一条）", async (page) => {
  await twoCommands(page);
  const row = await rowOf(page, "beta");
  const point = await cellPoint(page, row.col + 1, row.row);
  await page.mouse.click(point.x, point.y, { button: "right" });
  await setClipboard(page, "");
  await page.getByRole("menuitem", { name: "复制此命令的输出" }).click();
  await page.waitForFunction(() => navigator.clipboard.readText().then((text) => text !== ""), null, { timeout: 5000 });
  const copied = await clipboard(page);
  if (copied !== "alpha\nbeta") throw new Error(`复制的输出应是 alpha、beta，实际是 ${JSON.stringify(copied)}`);
  return "右键 beta 所在的输出，复制得到 alpha\\nbeta";
});

check("命令标记", "toolbelt-history", "工具带（Ctrl+Shift+J）的命令历史列出本终端的命令、退出码和用时；点一条跳到它；筛选可用", async (page) => {
  await twoCommands(page);
  await page.keyboard.press("Control+Shift+J");
  const belt = page.locator("[data-toolbelt]");
  await belt.waitFor({ timeout: 3000 });
  const rows = belt.locator("[data-command-row]");
  await rows.filter({ hasText: "printf" }).waitFor({ timeout: 5000 });
  const failed = rows.filter({ hasText: "退出码 3" });
  if ((await failed.count()) !== 1) throw new Error("工具带里没有带退出码 3 的那一条");
  // Newest first.
  const first = await rows.first().innerText();
  if (!/退出码 3/.test(first)) throw new Error(`最新的命令应在最上面：${JSON.stringify(first)}`);
  await belt.getByRole("searchbox").fill("printf");
  if ((await rows.count()) !== 1) throw new Error("筛选后应只剩 printf 一条");
  await rows.first().locator("button").first().click();
  await page.screenshot({ path: join(outDir, "toolbelt-history.png") });
  return "两条命令都在列表里，失败的带退出码，筛选和点击可用";
});

check("命令标记", "toolbelt-dirs-and-type", "最近目录：cd 之后目录出现在列表里，点一下把 cd 输入到终端但不回车；命令历史的“输入到终端”同样不回车", async (page) => {
  await twoCommands(page);
  const dir = `/tmp/e2e-belt-${Math.random().toString(36).slice(2, 8)}`;
  await runAndWait(page, `mkdir -p ${dir} && cd ${dir}`);
  await page.keyboard.press("Control+Shift+J");
  const belt = page.locator("[data-toolbelt]");
  await belt.getByRole("radio", { name: "最近目录" }).click();
  const entry = belt.locator("[data-dir-row]", { hasText: dir });
  await entry.waitFor({ timeout: 5000 });
  // Clicking the tab switch left the keyboard on it; typing goes to the terminal once that has it again.
  await page.locator(".xterm-screen").last().click();
  await runAndWait(page, "cd /");
  await entry.click();
  await waitScreen(page, new RegExp(`cd -- '${dir}'`), { timeout: 5000 });
  // Nothing was run: clear the typed line, and the shell is still in /.
  await page.keyboard.press("Control+u");
  const where = await remoteOutput(page, "pwd");
  if (where !== "/") throw new Error(`点击不应执行 cd，当前目录是 ${where}`);
  return `点击后输入了 cd -- '${dir}'（没有回车）`;
});

check("复制粘贴", "right-click-menu", "右键：应用自己的菜单（复制/粘贴/清屏…），不是浏览器默认菜单", async (page) => {
  await openHost(page);
  const box = await page.locator(".xterm-screen").last().boundingBox();
  await page.mouse.click(box.x + 200, box.y + 100, { button: "right" });
  const menu = page.getByRole("menu");
  await menu.waitFor({ timeout: 3000 });
  const items = await menu.getByRole("menuitem").allInnerTexts();
  await page.screenshot({ path: join(outDir, "right-click-menu.png") });
  await page.keyboard.press("Escape");
  return `菜单项：${items.map((s) => s.split("\n")[0]).join("、")}`;
});

check("选择", "triple-click-line", "三击选中整行", async (page) => {
  await openHost(page);
  await runAndWait(page, "echo alpha beta gamma");
  const at = await rowOf(page, "alpha beta gamma");
  const point = await cellPoint(page, at.col + 7, at.row);
  await page.mouse.click(point.x, point.y, { clickCount: 3 });
  const selection = await term(page, (t) => t.getSelection());
  if (selection.trim() !== "alpha beta gamma") throw new Error(`selection: ${JSON.stringify(selection)}`);
  return "整行选中";
});

check("选择", "shift-click-extend", "Shift+单击扩展选区", async (page) => {
  await openHost(page);
  await runAndWait(page, "echo one two three four");
  const at = await rowOf(page, "one two three four");
  const a = await cellPoint(page, at.col, at.row);
  const b = await cellPoint(page, at.col + 12, at.row);
  await page.mouse.click(a.x, a.y);
  await page.keyboard.down("Shift");
  await page.mouse.click(b.x, b.y);
  await page.keyboard.up("Shift");
  const selection = await term(page, (t) => t.getSelection());
  if (!selection.startsWith("one two thre")) throw new Error(`selection: ${JSON.stringify(selection)}`);
  return "选区扩展到点击处";
});

// A 16 x 16 red PNG, the way `imgcat` sends it (iTerm2's OSC 1337 File=).
const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR42mM4w8BAEmIY1TCqYfhqAABBZ8wBpACLEwAAAABJRU5ErkJggg==";

check("图片", "inline-image", "imgcat（iTerm2 的 OSC 1337 内联图片）在终端里显示图片，后面的提示符接在图片下面（iTerm2、WezTerm）", async (page) => {
  await openHost(page);
  // Like imgcat: `size` is the file's byte count. The addon drops a picture without it (it also bounds the data).
  const bytes = Buffer.from(RED_PNG, "base64").length;
  await runAndWait(page, `printf '\\e]1337;File=inline=1;size=${bytes};width=8;height=2:%s\\a\\n' ${RED_PNG}`);
  // The addon draws pictures on canvas layers of its own over the text.
  const deadline = Date.now() + 5000;
  let layers = 0;
  while (Date.now() < deadline && layers === 0) {
    layers = await page.locator(".xterm-image-layer").count();
    if (layers === 0) await page.waitForTimeout(100);
  }
  if (layers === 0) throw new Error("没有图片层（.xterm-image-layer）");
  await page.screenshot({ path: join(outDir, "inline-image.png") });
  // The picture's two rows are blank cells; what follows (the marker line, then the prompt) sits below them.
  const lines = (await screen(page)).split("\n");
  const marker = lines.findIndex((line) => /^done-\w+\s*$/.test(line));
  if (marker < 3 || lines.slice(marker - 2, marker).some((line) => line.trim())) throw new Error("图片没有占两行空白，后面的输出压在了图片上");
  if (!/keyuser@/.test(lines.filter((line) => line.trim()).at(-1) ?? "")) throw new Error("图片之后没有出现提示符");
  return `图片层 ${layers} 个`;
});

check("复制模式", "copy-mode", "复制模式（iTerm2 Copy Mode、tmux copy-mode）：快捷键进入，k 上移，V 选整行，y 复制并退出；期间按键不进远端", async (page) => {
  await openHost(page);
  await runAndWait(page, "echo copy-line-al''pha");
  await setClipboard(page, "");
  const target = await rowOf(page, "copy-line-alpha");
  const cursor = await term(page, (t) => t.buffer.active.cursorY);
  await page.keyboard.press(isMacRun ? "Meta+Shift+C" : "Control+Shift+X");
  await page.locator("[data-copy-mode-pill]").waitFor({ timeout: 3000 });
  const pill = await page.locator("[data-copy-mode-pill]").innerText();
  if (!/复制模式/.test(pill)) throw new Error(`提示条：${pill}`);
  for (let i = 0; i < cursor - target.row; i++) await page.keyboard.press("k");
  await page.keyboard.press("V");
  await page.screenshot({ path: join(outDir, "copy-mode.png") });
  const selected = await term(page, (t) => t.getSelection());
  if (selected.trim() !== "copy-line-alpha") throw new Error(`选区：${JSON.stringify(selected)}`);
  await page.keyboard.press("y");
  await page.waitForTimeout(300);
  const copied = await clipboard(page);
  if (copied.trim() !== "copy-line-alpha") throw new Error(`剪贴板：${JSON.stringify(copied)}`);
  if ((await page.locator("[data-copy-mode-pill]").count()) !== 0) throw new Error("y 之后没有退出复制模式");
  // Nothing typed in copy mode reached the shell: the prompt line is empty.
  const last = (await screen(page)).split("\n").filter((line) => line.trim()).at(-1);
  if (!/\$\s*$/.test(last)) throw new Error(`复制模式里的按键进了远端：${last}`);
  return "V 选中整行，y 复制到剪贴板并退出；k/V/y 没有出现在命令行";
});

check("选择", "smart-selection", "智能选择（iTerm2 Smart Selection）：四击选中光标下的路径、网址、IP 等整体；右键给出对应操作", async (page) => {
  await openHost(page);
  await runAndWait(page, "echo see /etc/host''name now");
  const at = await rowOf(page, "/etc/hostname");
  const point = await cellPoint(page, at.col + 6, at.row);
  await page.mouse.click(point.x, point.y, { clickCount: 4 });
  const selection = await term(page, (t) => t.getSelection());
  if (selection !== "/etc/hostname") throw new Error(`四击选中：${JSON.stringify(selection)}`);
  await page.mouse.click(point.x, point.y);
  await page.mouse.click(point.x, point.y, { button: "right" });
  const menu = page.getByRole("menu");
  await menu.waitFor({ timeout: 3000 });
  const items = (await menu.getByRole("menuitem").allInnerTexts()).map((text) => text.split("\n")[0]);
  await page.screenshot({ path: join(outDir, "smart-selection-menu.png") });
  if (!items.includes("复制路径") || !items.includes("在文件面板中打开")) throw new Error(`菜单项：${items.join("、")}`);
  await menu.getByRole("menuitem", { name: "在文件面板中打开" }).click();
  const pane = page.getByRole("complementary", { name: "文件" });
  await filesList(pane, "/etc").waitFor({ timeout: 15000 });
  if ((await fileRow(pane, "hostname").getAttribute("aria-selected")) !== "true") throw new Error("文件面板没有选中 hostname");
  return `四击选中 /etc/hostname；右键菜单：${items.slice(0, 2).join("、")}；文件面板跳到 /etc`;
});

check("选择", "select-in-mouse-app", "程序开了鼠标（tmux/htop）时，Shift+拖动（macOS ⌥+拖动）仍可选文字", async (page) => {
  await openHost(page);
  await run(page, "clear; printf 'mouse-mode-text\\n\\e[?1000h\\e[?1006h'");
  await waitScreen(page, /^mouse-mode-text$/m);
  await page.waitForFunction(() => [...window.__anixopsE2eTerminals.values()].at(-1).modes.mouseTrackingMode !== "none");
  const at = await rowOf(page, "mouse-mode-text");
  const a = await cellPoint(page, at.col, at.row);
  const b = await cellPoint(page, at.col + 9, at.row);
  const modifier = isMacRun ? "Alt" : "Shift";
  await page.keyboard.down(modifier);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up(modifier);
  const selection = await term(page, (t) => t.getSelection());
  await run(page, "printf '\\e[?1000l\\e[?1006l'");
  if (!selection.startsWith("mouse-mod")) throw new Error(`selection: ${JSON.stringify(selection)}`);
  return `${modifier}+拖动选中 "${selection}"`;
});

check("滚动", "wheel-scrollback", "滚轮翻看历史输出", async (page) => {
  await openHost(page);
  await runAndWait(page, "seq 1 2000");
  const box = await page.locator(".xterm-screen").last().boundingBox();
  await page.mouse.move(box.x + 200, box.y + 200);
  for (let i = 0; i < 5; i++) await page.mouse.wheel(0, -600);
  await page.waitForTimeout(300);
  const { viewportY, baseY } = await term(page, (t) => ({ viewportY: t.buffer.active.viewportY, baseY: t.buffer.active.baseY }));
  if (viewportY >= baseY) throw new Error("did not scroll");
  return `向上滚动 ${baseY - viewportY} 行`;
});

check("滚动", "shift-pageup", "Shift+PageUp / Shift+PageDown 按页翻历史", async (page) => {
  await openHost(page);
  await runAndWait(page, "seq 1 500");
  await page.keyboard.press("Shift+PageUp");
  await page.waitForTimeout(200);
  const { viewportY, baseY } = await term(page, (t) => ({ viewportY: t.buffer.active.viewportY, baseY: t.buffer.active.baseY }));
  if (viewportY >= baseY) throw new Error("Shift+PageUp did not scroll");
  await page.keyboard.press("Shift+PageDown");
  return `翻上一页（${baseY - viewportY} 行）`;
});

check("滚动", "wheel-in-less", "less/man（备用屏、未开鼠标）中滚轮翻页而不是翻命令历史", async (page) => {
  await openHost(page);
  await run(page, "seq 1 300 | less");
  await waitScreen(page, /^1$/m, { all: false });
  const box = await page.locator(".xterm-screen").last().boundingBox();
  await page.mouse.move(box.x + 200, box.y + 200);
  for (let i = 0; i < 3; i++) await page.mouse.wheel(0, 300);
  await page.waitForTimeout(500);
  const top = (await screen(page)).split("\n")[0].trim();
  await page.keyboard.press("q");
  if (top === "1") throw new Error("less did not scroll");
  return `滚动后首行为 ${top}`;
});

check("搜索", "find", "Ctrl+Shift+F（⌘F）在输出中查找，显示匹配数，回车跳下一个", async (page) => {
  await openHost(page);
  await runAndWait(page, "for i in 1 2 3; do echo needle-$i; done");
  await page.keyboard.press(isMacRun ? "Meta+F" : "Control+Shift+F");
  // The query goes to the find field only once it has the keyboard; typed
  // earlier it would reach the shell (a person cannot type that fast).
  await page.getByRole("textbox", { name: "在终端中查找" }).waitFor({ timeout: 3000 });
  if (!(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "在终端中查找")))
    throw new Error("按下查找快捷键后，键盘没有立刻进查找框");
  await page.keyboard.type("needle-");
  // Whatever the shell echoed (the command line, a redrawn prompt), the bar
  // must count exactly what is in the buffer: ask the buffer, not a constant.
  const inBuffer = () =>
    term(page, (t) => {
      const buffer = t.buffer.active;
      let text = "";
      for (let y = 0; y < buffer.length; y++) {
        const line = buffer.getLine(y);
        text += (line?.isWrapped ? "" : "\n") + (line?.translateToString(true) ?? "");
      }
      return text.split("needle-").length - 1;
    });
  const barText = () => page.locator("text=/\\d+\\s*\\/\\s*\\d+/").first().innerText().catch(() => "");
  let bar = "";
  let expected = 0;
  // The bar and the highlights follow the buffer a moment after the last write.
  for (const deadline = Date.now() + 5000; Date.now() < deadline; await page.waitForTimeout(100)) {
    expected = await inBuffer();
    bar = await barText();
    if (bar.replace(/\s/g, "").endsWith(`/${expected}`)) break;
  }
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  const afterEnter = await barText();
  await page.screenshot({ path: join(outDir, "find.png") });
  await page.keyboard.press("Escape");
  if (expected < 4) throw new Error(`缓冲区里只有 ${expected} 处 needle-（输出 3 行加命令行至少 4）`);
  if (!bar.replace(/\s/g, "").endsWith(`/${expected}`))
    throw new Error(`match count: ${JSON.stringify(bar)}，缓冲区里有 ${expected} 处\n${await screen(page, { all: true })}`);
  const [index] = afterEnter.split("/").map((part) => Number(part.trim()));
  if (!(index >= 1 && index <= expected)) throw new Error(`回车后位置 ${JSON.stringify(afterEnter)}`);
  return `匹配计数 ${afterEnter.trim()}（缓冲区 ${expected} 处）`;
});

check("链接", "url-click", "普通 URL：Ctrl+单击（⌘+单击）用系统浏览器打开", async (page) => {
  await openHost(page);
  await runAndWait(page, "echo see https://example.com/plain-link for details");
  const at = await rowOf(page, "https://example.com/plain-link");
  const point = await cellPoint(page, at.col + 5, at.row);
  await page.mouse.move(point.x, point.y);
  await page.waitForTimeout(300);
  await page.keyboard.down(isMacRun ? "Meta" : "Control");
  await page.mouse.click(point.x, point.y);
  await page.keyboard.up(isMacRun ? "Meta" : "Control");
  await page.waitForTimeout(300);
  const urls = await page.evaluate(() => window.__anixopsE2eOpenedUrls);
  if (!urls.includes("https://example.com/plain-link")) throw new Error(`opened: ${JSON.stringify(urls)}`);
  return "打开 https://example.com/plain-link";
});

check("链接", "osc8-hyperlink", "OSC 8 超链接（ls --hyperlink、gcc、systemd）：Ctrl+单击打开，不弹浏览器确认框", async (page) => {
  await openHost(page);
  await runAndWait(page, "printf '\\e]8;;https://example.com/osc8\\e\\\\osc8-link-text\\e]8;;\\e\\\\\\n'");
  const at = await rowOf(page, "osc8-link-text");
  const point = await cellPoint(page, at.col + 3, at.row);
  await page.mouse.move(point.x, point.y);
  await page.waitForTimeout(300);
  await page.keyboard.down(isMacRun ? "Meta" : "Control");
  await page.mouse.click(point.x, point.y);
  await page.keyboard.up(isMacRun ? "Meta" : "Control");
  await page.waitForTimeout(300);
  const urls = await page.evaluate(() => window.__anixopsE2eOpenedUrls);
  if (page.dialogs.length) throw new Error(`弹出了浏览器对话框：${page.dialogs.join(" | ")}`);
  if (!urls.includes("https://example.com/osc8")) throw new Error(`opened: ${JSON.stringify(urls)}`);
  return "打开 https://example.com/osc8";
});

check("标题与提醒", "title", "远端用 OSC 0/2 设置标题，标签上能看到", async (page) => {
  await openHost(page);
  // bash sets its own title at every prompt, so the program keeps running.
  await run(page, "printf '\\e]0;remote-title-xyz\\a'; sleep 5");
  await page.waitForTimeout(800);
  const visible = await page.getByText("remote-title-xyz").count();
  const titled = await page.locator('[title*="remote-title-xyz"]').count();
  if (visible === 0 && titled === 0) throw new Error("标题没有出现在标签上");
  return visible > 0 ? "标签文字显示远端标题" : "标签显示主机名，远端标题在悬停提示里（同 Termius；Windows Terminal 直接显示标题）";
});

check("输入", "ime-insert", "输入法上屏的中文直接进入远端", async (page) => {
  await openHost(page);
  await page.keyboard.type("echo ");
  await waitScreen(page, /\$ echo $/m);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
  await page.waitForTimeout(100);
  await cdp.send("Input.imeSetComposition", { text: "你好", selectionStart: 2, selectionEnd: 2 });
  await page.waitForTimeout(100);
  await cdp.send("Input.insertText", { text: "你好世界" });
  await waitScreen(page, /\$ echo 你好世界$/m);
  await page.keyboard.press("Enter");
  await waitScreen(page, /^你好世界$/m);
  return "组字后上屏的“你好世界”被远端回显";
});

check("输入", "keys", "方向键、Home/End、Ctrl+←/→ 按词移动、Alt+. 取上一个参数", async (page) => {
  await openHost(page);
  await run(page, "echo first-arg last-arg");
  await waitScreen(page, /^first-arg last-arg$/m);
  await page.keyboard.type("echo X");
  await page.keyboard.press("Home");
  await page.keyboard.press("Control+ArrowRight");
  await page.keyboard.type(" W");
  await page.keyboard.press("End");
  await page.keyboard.press("Alt+.");
  await page.keyboard.press("Enter");
  await waitScreen(page, /^W Xlast-arg$/m);
  return "编辑结果正确";
});

check("全屏程序", "vim", "vim：备用屏、颜色、退出后恢复原屏幕", async (page) => {
  await openHost(page);
  await runAndWait(page, "echo before-vim");
  await run(page, "vim -u NONE -c 'syntax on' /etc/passwd");
  await waitScreen(page, /root:x:0:0/, { all: false });
  await page.screenshot({ path: join(outDir, "vim.png") });
  await page.keyboard.type(":q!");
  await page.keyboard.press("Enter");
  await waitScreen(page, /before-vim/, { all: false });
  return "进出 vim 正常，原屏幕恢复";
});

check("全屏程序", "tmux", "tmux：状态栏、Ctrl+B % 分屏、窗口大小随终端变化", async (page) => {
  await openHost(page);
  const name = `e2e${Date.now() % 100000}`;
  await run(page, `tmux -f /dev/null new -s ${name}`);
  await waitScreen(page, new RegExp(`\\[${name}\\]`), { all: false });
  await page.keyboard.press("Control+B");
  await page.keyboard.type("%");
  await page.waitForTimeout(500);
  await run(page, "tmux list-panes | wc -l");
  await waitScreen(page, /[│|]2\s*$|^2\s*$/m, { all: false });
  await page.screenshot({ path: join(outDir, "tmux.png") });
  await run(page, `tmux kill-session -t ${name}`);
  await waitScreen(page, /exited|keyuser@/);
  return "状态栏显示，分出两个窗格";
});

check("全屏程序", "tmux-control-mode", "tmux 集成（iTerm2 的 tmux -CC）：窗口成为标签页，在应用里分屏就在 tmux 里多一个窗格；分离后会话还在，再接入又回来", async (page) => {
  await openHost(page);
  const name = `cc${Date.now() % 100000}`;
  const waitPanes = (n) => page.waitForFunction((count) => [...window.__anixopsE2eTerminals.keys()].filter((key) => key.startsWith("tmux:")).length === count, n, { timeout: 20000 });
  // A tmux that is too old for the integration (< 3.2) would only print a note; the e2e image has 3.3a.
  await run(page, `tmux -f /dev/null -CC new -A -s ${name}`);
  await waitPanes(1);
  await page.waitForFunction(() => document.querySelectorAll("[role=tab]").length >= 2);
  await waitScreen(page, /keyuser@/, { index: -1 });
  // Split in the app: tmux gets a second pane, the layout comes back as two terminals.
  await page.keyboard.press(isMacRun ? "Meta+D" : "Control+Shift+D");
  await waitPanes(2);
  await waitScreen(page, /keyuser@/, { index: -1 });
  const count = await remoteOutput(page, "tmux list-panes | wc -l");
  if (count !== "2") throw new Error(`tmux list-panes 报告 ${count} 个窗格，应为 2`);
  // Typing reaches the focused pane only (send-keys), and its output comes back.
  const sum = await remoteOutput(page, "echo $((6*7))");
  if (sum !== "42") throw new Error(`窗格里的命令输出是 ${JSON.stringify(sum)}`);
  await page.screenshot({ path: join(outDir, "tmux-control-mode.png") });
  // Detach: the tabs go, the session stays on the host, the gateway is a shell again.
  await page.getByRole("tab").first().click();
  await page.getByRole("button", { name: "分离 tmux" }).click();
  await waitPanes(0);
  await page.waitForFunction(() => document.querySelectorAll("[role=tab]").length === 1);
  const listed = await remoteOutput(page, "tmux ls");
  if (!listed.includes(name)) throw new Error(`分离后 tmux 会话不在了：${listed}`);
  // Attach again: the same two panes come back.
  await run(page, `tmux -f /dev/null -CC new -A -s ${name}`);
  await waitPanes(2);
  const again = await remoteOutput(page, "tmux list-panes | wc -l");
  if (again !== "2") throw new Error(`重新接入后有 ${again} 个窗格，应为 2`);
  await page.getByRole("tab").first().click();
  await page.getByRole("button", { name: "分离 tmux" }).click();
  await waitPanes(0);
  await remoteOutput(page, `tmux kill-session -t ${name}`);
  return "两个窗格，分离后会话仍在，重新接入恢复";
});

check("全屏程序", "htop", "htop/btop：全屏 TUI 正确绘制（鼠标点击见另一线程）", async (page) => {
  await openHost(page);
  await run(page, "htop");
  await waitScreen(page, /F1Help/, { all: false });
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(outDir, "htop.png") });
  await page.keyboard.press("q");
  return "htop 正常绘制";
});

check("标签与分屏", "close-busy", "关掉还在运行程序的标签前先确认，空闲的直接关（iTerm2、macOS 终端）", async (page) => {
  await openHost(page);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await run(page, "less /etc/passwd");
  await waitScreen(page, /root:/);
  await page.keyboard.press(isMacRun ? "Meta+W" : "Control+Shift+W");
  const dialog = page.getByRole("alertdialog");
  await dialog.waitFor({ timeout: 2000 }).catch(() => { throw new Error("关闭运行 less 的标签没有确认"); });
  const title = (await dialog.innerText()).split("\n")[0];
  await dialog.getByRole("button", { name: "取消" }).click();
  await dialog.waitFor({ state: "detached" });
  if ((await page.getByRole("tab").count()) !== 1) throw new Error("取消后标签不见了");
  await page.locator(".xterm-screen").last().click();
  await page.keyboard.press("q");
  await page.waitForTimeout(300);
  await page.keyboard.press(isMacRun ? "Meta+W" : "Control+Shift+W");
  await page.waitForTimeout(500);
  if (await dialog.count()) throw new Error("空闲的 shell 关闭时也要确认");
  if (await page.getByRole("tab").count()) throw new Error("空闲标签没有关掉");
  if (errors.length) throw new Error(`页面报错：${errors.join("；")}`);
  return `运行 less 时询问「${title}」，空闲时直接关闭`;
});

check("窗口", "resize", "窗口变化后远端 stty size 跟着变", async (page) => {
  await openHost(page);
  await page.setViewportSize({ width: 900, height: 560 });
  // The side panes refit after a resize (the monitor folds in a narrow
  // window), so the size settles in steps: wait until it holds still.
  const size = () => term(page, (t) => `${t.rows} ${t.cols}`);
  let settled = await size();
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(250);
    const next = await size();
    if (next === settled && i > 2) break;
    settled = next;
  }
  // The shell sees the size the terminal has now.
  let text = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    text = await remoteOutput(page, "stty size");
    if (text === (await size())) return `stty size = ${text}`;
    await page.waitForTimeout(500);
  }
  throw new Error(`stty size ${text}，终端是 ${await size()}`);
});

check("字体", "zoom", "Ctrl+=/Ctrl+-/Ctrl+0（⌘+/⌘-/⌘0）放大、缩小、复位字号", async (page) => {
  await openHost(page);
  const before = await term(page, (t) => t.options.fontSize);
  await page.keyboard.press(`${mod}+Equal`);
  await page.waitForTimeout(300);
  const bigger = await term(page, (t) => t.options.fontSize);
  await page.keyboard.press(`${mod}+Minus`);
  await page.keyboard.press(`${mod}+Minus`);
  await page.waitForTimeout(300);
  const smaller = await term(page, (t) => t.options.fontSize);
  await page.keyboard.press(`${mod}+Digit0`);
  await page.waitForTimeout(300);
  const reset = await term(page, (t) => t.options.fontSize);
  if (!(bigger > before && smaller < before && reset === before)) throw new Error(`字号 ${before} → ${bigger} → ${smaller} → ${reset}`);
  return `字号 ${before} → ${bigger} → ${smaller} → ${reset}`;
});

check("字体", "ctrl-wheel-zoom", "Ctrl+滚轮缩放字号（Windows Terminal、WezTerm）", async (page) => {
  if (isMacRun) return "macOS 无此习惯";
  await openHost(page);
  const before = await term(page, (t) => t.options.fontSize);
  const box = await page.locator(".xterm-screen").last().boundingBox();
  await page.mouse.move(box.x + 100, box.y + 100);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await page.waitForTimeout(300);
  const after = await term(page, (t) => t.options.fontSize);
  await page.keyboard.press("Control+Digit0");
  if (!(after > before)) throw new Error(`字号 ${before} → ${after}`);
  return `字号 ${before} → ${after}`;
});

check("字体", "ligatures", "连字：Fira Code、Cascadia Code 等字体把 => != 显示成连字（Windows Terminal、WezTerm、iTerm2）", async (page) => {
  await page.getByRole("button", { name: "设置" }).click();
  await page.locator('[data-settings-nav="terminal"]').click();
  await page.getByRole("switch", { name: "连字" }).click();
  await page.getByRole("button", { name: "主机", exact: true }).click();
  await openHost(page);
  await run(page, "clear; echo '=> != -> === <= >='");
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(outDir, "ligatures.png") });
  const renderer = await page.evaluate(() => {
    const screen = document.querySelector(".terminal-ligatures .xterm-rows");
    return screen ? getComputedStyle(screen).fontVariantLigatures : null;
  });
  if (!renderer || !/common-ligatures/.test(renderer)) throw new Error(`连字样式未生效：${renderer}`);
  return `DOM 渲染，font-variant-ligatures: ${renderer}`;
});

check("标签与分屏", "split", "Ctrl+Shift+D 分屏后新窗格也连上同一主机", async (page) => {
  await openHost(page);
  await page.keyboard.press(isMacRun ? "Meta+D" : "Control+Shift+D");
  await page.waitForFunction(() => window.__anixopsE2eTerminals.size >= 2);
  await waitScreen(page, /keyuser@/, { index: -1 });
  await page.screenshot({ path: join(outDir, "split.png") });
  return "两个窗格各有一个会话";
});

check("标签与分屏", "split-active-pane", "分屏时一眼看出活动窗格：活动窗格有边框、其余变暗，生产标记只在标签上（Windows Terminal、iTerm2）", async (page) => {
  await openHost(page, "prod-db");
  if (!(await page.locator("[data-env-edge]").count())) throw new Error("单窗格时没有生产色条");
  await page.keyboard.press(isMacRun ? "Meta+D" : "Control+Shift+D");
  await page.waitForFunction(() => window.__anixopsE2eTerminals.size >= 2);
  await waitScreen(page, /keyuser@/, { index: -1 });
  const counts = async () => ({
    active: await page.locator("[data-pane-active]").count(),
    dim: await page.locator("[data-pane-dim]").count(),
    edge: await page.locator("[data-env-edge]").count(),
  });
  let now = await counts();
  if (now.active !== 1 || now.dim !== 1) throw new Error(`活动边框 ${now.active} 个，变暗 ${now.dim} 个`);
  if (now.edge) throw new Error("分屏时窗格上仍有生产色条，和活动窗格混在一起");
  const first = page.locator(".group\\/pane").first();
  const firstWasActive = (await first.locator("[data-pane-active]").count()) === 1;
  const other = firstWasActive ? page.locator(".group\\/pane").nth(1) : first;
  await other.locator(".xterm-screen").click();
  await page.waitForTimeout(200);
  if (!(await other.locator("[data-pane-active]").count())) throw new Error("点另一个窗格后活动边框没有跟过去");
  return "活动窗格有边框、另一个变暗，点哪个哪个变活动；生产标记只在标签";
});

check("标签与分屏", "tab-switch", "Ctrl+Tab / Ctrl+Shift+Tab 切换标签", async (page) => {
  await openHost(page, "prod-web-01");
  await openHost(page, "staging-api");
  const activeBefore = await page.getByRole("tab", { selected: true }).innerText();
  await page.keyboard.press("Control+Tab");
  await page.waitForTimeout(300);
  const activeAfter = await page.getByRole("tab", { selected: true }).innerText();
  if (activeBefore === activeAfter) throw new Error(`Ctrl+Tab 没有切换（停在 ${activeBefore}）`);
  await page.keyboard.press("Control+Shift+Tab");
  await page.waitForTimeout(300);
  const back = await page.getByRole("tab", { selected: true }).innerText();
  if (back !== activeBefore) throw new Error("Ctrl+Shift+Tab 没有切回");
  return `${activeBefore.split("\n")[0]} ⇄ ${activeAfter.split("\n")[0]}`;
});


check("标签与分屏", "duplicate-tab", "标签右键“复制标签”再开一个同主机会话（Windows Terminal、Termius、MobaXterm）", async (page) => {
  await openHost(page);
  await page.getByRole("tab").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "复制标签" }).click();
  await page.waitForFunction(() => window.__anixopsE2eOpened.length >= 2, null, { timeout: 15000 });
  await waitScreen(page, /keyuser@/, { index: -1 });
  const count = await page.getByRole("tab").count();
  if (count !== 2) throw new Error(`标签数 ${count}`);
  return "两个标签，各自一个会话";
});

check("标签与分屏", "open-host-new-tab", "同一主机再开一个标签（主机右键“在新标签中打开”）", async (page) => {
  await openHost(page);
  await revealHosts(page);
  await page.getByRole("button", { name: /prod-web-01/ }).first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "在新标签中打开" }).click();
  await page.waitForFunction(() => window.__anixopsE2eOpened.length >= 2, null, { timeout: 15000 });
  const count = await page.getByRole("tab").count();
  if (count !== 2) throw new Error(`标签数 ${count}`);
  return "同一主机两个标签";
});

check("标签与分屏", "tab-drag", "拖动标签调整顺序", async (page) => {
  await openHost(page, "prod-web-01");
  await openHost(page, "staging-api");
  const names = async () => (await page.getByRole("tab").allInnerTexts()).map((text) => text.split("\n")[0]);
  const before = await names();
  await page.getByRole("tab").nth(1).dragTo(page.getByRole("tab").nth(0));
  await page.waitForTimeout(300);
  const after = await names();
  if (after[0] !== before[1]) throw new Error(`顺序 ${before.join(",")} → ${after.join(",")}`);
  return `${before.join(" | ")} → ${after.join(" | ")}`;
});

check("标签与分屏", "tab-groups", "标签页分组（iTerm2 3.7、Chrome）：Ctrl+单击选多个标签，右键“添加到新分组”，点分组名折叠（显示标签数），再点展开；折叠时当前标签不会被藏起来", async (page) => {
  await openHost(page, "prod-web-01");
  await openHost(page, "staging-api");
  await openHost(page, "prod-db");
  const tabs = page.getByRole("tab");
  await tabs.nth(0).click();
  await tabs.nth(1).click({ modifiers: ["Control"] });
  await tabs.nth(1).click({ button: "right" });
  await page.getByRole("menuitem", { name: "添加到新分组" }).click();
  await page.getByRole("textbox", { name: "分组名称" }).fill("Prod");
  await page.keyboard.press("Enter");
  const chip = page.locator("[data-group]").first();
  await chip.waitFor();
  if (!(await chip.getAttribute("aria-label")).includes("2 个标签页")) throw new Error(`分组：${await chip.getAttribute("aria-label")}`);
  // Fold the group the tab in front is in: the front tab moves out, nothing active is hidden.
  await tabs.nth(0).click();
  await chip.click();
  await page.waitForTimeout(300);
  if ((await page.getByRole("tab").count()) !== 1) throw new Error("折叠后应只剩一个标签");
  if ((await page.getByRole("tab", { selected: true }).count()) !== 1) throw new Error("当前标签被折叠藏起来了");
  await chip.click();
  if ((await page.getByRole("tab").count()) !== 3) throw new Error("展开后应有三个标签");
  // Drag the loose tab onto the chip: it joins the group.
  await page.getByRole("tab").nth(2).dragTo(chip);
  await page.waitForTimeout(300);
  if (!(await chip.getAttribute("aria-label")).includes("3 个标签页")) throw new Error("拖到分组名上没有加入分组");
  return "分组、折叠（当前标签移出）、展开、拖入分组都正常";
});

check("标签与分屏", "tab-rename", "给标签改名：双击标签名或右键“重命名标签”（Windows Terminal、iTerm2、MobaXterm）", async (page) => {
  await openHost(page);
  await page.getByRole("tab").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "重命名标签" }).click();
  const field = page.getByRole("textbox", { name: "重命名标签" });
  await field.fill("数据库主库");
  await field.press("Enter");
  await page.getByRole("tab", { name: /数据库主库/ }).waitFor({ timeout: 3000 });
  // Escape keeps the name.
  await page.getByText("数据库主库").dblclick();
  await page.getByRole("textbox", { name: "重命名标签" }).fill("不要");
  await page.getByRole("textbox", { name: "重命名标签" }).press("Escape");
  await page.waitForTimeout(200);
  if ((await page.getByRole("tab", { name: /数据库主库/ }).count()) !== 1) throw new Error("Esc 没有保留原名");
  return "右键或双击改名，回车确认，Esc 取消";
});

check("会话", "login-refused-reconnect", "服务器要求改用别的用户（云主机拒绝 root）：说明原因，点「重新连接」按钮能重连", async (page) => {
  // clouduser: the server prints "Please login as the user debian" and exits 142.
  page.sshHost = "e2e-cloud";
  await revealHosts(page);
  await page.getByRole("button", { name: /prod-web-01/ }).first().dblclick();
  await page.locator(".xterm-screen").last().waitFor();
  await waitScreen(page, /Please login as the user "debian"/, { timeout: 35000 });
  await page.getByText("服务器要求以 debian 用户登录").waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "编辑主机" }).waitFor({ timeout: 2000 });
  await page.screenshot({ path: join(outDir, "login-refused.png") });
  // A real click on the card's button: xterm's own layers must not cover it.
  await page.getByRole("button", { name: "重新连接", exact: true }).click({ timeout: 5000 });
  await page.waitForFunction(() => window.__anixopsE2eOpened.length >= 2, null, { timeout: 15000 });
  await waitScreen(page, /已重新连接[\s\S]*Please login as the user "debian"/);
  return "提示改用 debian，按钮点得到，重连成功";
});

check("会话", "exit-reconnect", "会话结束后显示原因，按回车重新连接", async (page) => {
  await openHost(page);
  await run(page, "exit");
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(outDir, "exit.png") });
  await page.locator(".xterm-screen").last().click();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.__anixopsE2eOpened.length >= 2, null, { timeout: 15000 });
  await waitScreen(page, /logout[\s\S]*keyuser@/);
  await page.waitForTimeout(500);
  // The new session starts below the old output; nothing of the old screen
  // may show through under the new prompt.
  const lines = (await screen(page, { all: true })).split("\n");
  const prompt = lines.findLastIndex((line) => /keyuser@/.test(line));
  const below = lines.slice(prompt + 1).filter((line) => line.trim());
  if (below.length) throw new Error(`新会话的提示符下面还残留旧内容：${JSON.stringify(below.slice(0, 2))}`);
  return "回车后重新连上，屏幕干净";
});

check("会话", "reconnect-divider", "重新连接后出现一行淡色分隔线，说明这是新的 shell；首次连接没有", async (page) => {
  await openHost(page);
  if (/重新连接/.test(await screen(page, { all: true }))) throw new Error("首次连接不该有分隔线");
  await run(page, "exit");
  await page.waitForTimeout(800);
  await page.locator(".xterm-screen").last().click();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.__anixopsE2eOpened.length >= 2, null, { timeout: 15000 });
  await waitScreen(page, /── 已重新连接 · \d\d:\d\d · 新的 shell ──\s*\n[\s\S]*keyuser@/);
  return "重连后有分隔线";
});

check("会话", "keep-session-tmux", "保留会话（tmux）：断开后重连回到同一屏幕，之前的输出还在", async (page) => {
  await page.evaluate(() => localStorage.setItem("anixops.keepSession.v1", JSON.stringify({ 1: "tmux" })));
  await openHost(page);
  const mark = `kept-${Date.now() % 100000}`;
  await waitScreen(page, /\[anixops\]/, { all: false });
  await runAndWait(page, `echo ${mark.slice(0, 5)}''${mark.slice(5)}`, mark);
  // Detach: the shell the attach replaced ends, the tmux session stays.
  await page.keyboard.press("Control+B");
  await page.keyboard.type("d");
  await page.waitForTimeout(800);
  await page.locator(".xterm-screen").last().click();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.__anixopsE2eOpened.length >= 2, null, { timeout: 15000 });
  // tmux switches to the alternate screen at once; the divider stays on the main one.
  await waitScreen(page, /正在尝试进入 tmux/, { normal: true });
  await waitScreen(page, new RegExp(mark), { all: false });
  await run(page, "tmux kill-session -t anixops");
  return "重连回到同一个 tmux 会话，之前的输出还在";
});

check("性能", "bulk-output", "大量输出（20 万行）不卡死，几秒内结束", async (page) => {
  await openHost(page);
  const started = Date.now();
  await runAndWait(page, "seq 1 200000", null, { timeout: 40000 });
  const seconds = (Date.now() - started) / 1000;
  if (seconds > 30) throw new Error(`用了 ${seconds.toFixed(1)} 秒`);
  return `${seconds.toFixed(1)} 秒`;
});


// ---- Files (SFTP) --------------------------------------------------------

/** Makes a fresh folder on the server with a few files, from the terminal. */
async function remoteFixture(page) {
  const dir = `/tmp/e2e-files-${Math.random().toString(36).slice(2, 8)}`;
  await runAndWait(
    page,
    `mkdir -p ${dir}/sub && printf 'hello\\n' > ${dir}/a.txt && head -c 300000 /dev/urandom > ${dir}/big.bin && touch ${dir}/.hidden && cd ${dir}`,
  );
  return dir;
}

/** Opens the files pane of the active tab and goes to `dir`. */
async function openFilesAt(page, dir) {
  await page.keyboard.press(isMacRun ? "Meta+Shift+E" : "Control+Shift+E");
  const pane = page.getByRole("complementary", { name: "文件" });
  const path = pane.getByRole("textbox", { name: "路径" });
  await path.waitFor({ timeout: 15000 });
  await path.fill(dir);
  await path.press("Enter");
  await pane.getByRole("listbox", { name: dir, exact: true }).waitFor({ timeout: 15000 });
  return pane;
}

check("文件", "sftp-browse", "打开文件面板列出远端目录：文件夹在前，显示大小、时间、权限（Termius、FinalShell、MobaXterm）", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  const list = pane.getByRole("listbox", { name: dir });
  await list.getByRole("option", { name: /a\.txt/ }).waitFor();
  const names = await list.getByRole("option").allInnerTexts();
  await page.screenshot({ path: join(outDir, "sftp-browse.png") });
  return names.map((n) => n.replace(/\s+/g, " ")).join(" / ");
});

/** The listbox of the shown folder and one row of it. */
const filesList = (pane, dir) => pane.getByRole("listbox", { name: dir, exact: true });
const fileRow = (pane, name) => pane.locator(`[role=option][data-name="${name}"]`);


check("文件", "sftp-navigate", "双击文件夹进入，“上级目录”和 Backspace 返回（FinalShell、MobaXterm、WinSCP）", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  await fileRow(pane, "sub").dblclick();
  await filesList(pane, `${dir}/sub`).waitFor({ timeout: 10000 });
  await pane.getByRole("button", { name: "上级目录" }).click();
  await filesList(pane, dir).waitFor({ timeout: 10000 });
  await fileRow(pane, "a.txt").click();
  await page.keyboard.press("Backspace");
  const up = await filesList(pane, "/tmp").waitFor({ timeout: 3000 }).then(() => true, () => false);
  if (!up) throw new Error("双击、上级目录可用；在列表里按 Backspace 不会回到上级目录");
  return "双击进入 sub，上级目录返回，Backspace 返回 /tmp";
});

check("文件", "sftp-upload", "上传本地文件到当前目录，完成后列表里出现，内容一致", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const local = join(localDir, `upload-${Date.now()}.txt`);
  await writeFile(local, "uploaded from the e2e test\n".repeat(5000));
  const pane = await openFilesAt(page, dir);
  await page.evaluate((path) => window.__anixopsE2eUploads.push(path), local);
  await pane.getByRole("button", { name: "上传" }).click();
  const name = local.split("/").pop();
  await fileRow(pane, name).waitFor({ timeout: 15000 });
  const sum = await remoteOutput(page, `md5sum < ${dir}/${name} | cut -c1-32`);
  const { createHash } = await import("node:crypto");
  const { readFile } = await import("node:fs/promises");
  const expected = createHash("md5").update(await readFile(local)).digest("hex");
  if (sum !== expected) throw new Error(`远端 md5 ${sum}，本地 ${expected}`);
  await page.screenshot({ path: join(outDir, "sftp-upload.png") });
  return `${name}（130 KB）上传后 md5 一致，列表自动刷新`;
});

check("文件", "sftp-download", "下载文件到本地“下载”文件夹，传输列表显示进度和完成", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  const row = fileRow(pane, "big.bin");
  await row.hover();
  await row.getByRole("button", { name: "下载" }).click();
  await pane.getByText("完成", { exact: true }).first().waitFor({ timeout: 20000 });
  const { stat } = await import("node:fs/promises");
  const size = (await stat(join(downloadsDir, "big.bin"))).size;
  if (size !== 300000) throw new Error(`本地文件 ${size} 字节`);
  return "big.bin 300000 字节，传输列表显示完成";
});

check("文件", "sftp-mkdir-rename-delete", "新建文件夹、F2 重命名、Delete 删除（带确认），远端随之改变", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  await pane.getByRole("button", { name: "新建文件夹" }).click();
  await pane.getByPlaceholder("文件夹名称").fill("made-here");
  await pane.getByPlaceholder("文件夹名称").press("Enter");
  await fileRow(pane, "made-here").waitFor({ timeout: 10000 });
  await fileRow(pane, "a.txt").click();
  await page.keyboard.press("F2");
  const input = pane.getByPlaceholder(/新名称/);
  await input.fill("renamed.txt");
  await input.press("Enter");
  await fileRow(pane, "renamed.txt").waitFor({ timeout: 10000 });
  await fileRow(pane, "renamed.txt").click();
  await page.keyboard.press("Delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "删除" }).click();
  await fileRow(pane, "renamed.txt").waitFor({ state: "detached", timeout: 10000 });
  const listing = await remoteOutput(page, `ls ${dir}`);
  if (!/made-here/.test(listing) || /a\.txt|renamed/.test(listing)) throw new Error(`远端：${listing}`);
  return `远端现在：${listing.replace(/\s+/g, " ")}`;
});

check("文件", "sftp-chmod", "属性里改权限（八进制或勾选），远端 ls -l 随之改变", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  await fileRow(pane, "a.txt").click();
  await page.keyboard.press("Alt+Enter");
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("八进制").fill("750");
  await dialog.getByRole("button", { name: "应用" }).click();
  await dialog.waitFor({ state: "detached", timeout: 10000 });
  const mode = await remoteOutput(page, `stat -c %a ${dir}/a.txt`);
  if (mode !== "750") throw new Error(`远端权限 ${mode}`);
  return "a.txt → 750";
});

check("文件", "sftp-multi-select", "Ctrl+点击多选、Shift+点击连选，批量下载", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  await fileRow(pane, ".hidden").click();
  await fileRow(pane, "big.bin").click({ modifiers: ["Shift"] });
  const text = await pane.getByText(/已选 \d+ 项/).innerText();
  if (text !== "已选 3 项") throw new Error(text);
  await fileRow(pane, "a.txt").click({ modifiers: [isMacRun ? "Meta" : "Control"] });
  const after = await pane.getByText(/已选 \d+ 项/).innerText();
  if (after !== "已选 2 项") throw new Error(`Ctrl+点击取消一项后：${after}`);
  return "Shift 连选 3 项，Ctrl 取消 1 项";
});

check("文件", "sftp-path", "路径栏输入 ~、绝对路径、文件路径都能打开（FinalShell、WinSCP）", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  const path = pane.getByRole("textbox", { name: "路径" });
  await path.fill("~");
  await path.press("Enter");
  await filesList(pane, "/home/keyuser").waitFor({ timeout: 10000 });
  await path.fill(`${dir}/a.txt`);
  await path.press("Enter");
  await filesList(pane, dir).waitFor({ timeout: 10000 });
  const selected = await fileRow(pane, "a.txt").getAttribute("aria-selected");
  if (selected !== "true") throw new Error("输入文件路径后没有选中该文件");
  return "~ → /home/keyuser；文件路径打开其目录并选中";
});

check("文件", "sftp-follow-osc7", "终端报告当前目录（OSC 7，fish、Fedora/Ubuntu 的 VTE 配置会发）时，文件面板可以跟随（Windows Terminal、WezTerm、iTerm2 都读 OSC 7）", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  // What /etc/profile.d/vte.sh makes bash send before each prompt.
  await runAndWait(page, `PROMPT_COMMAND='printf "\\033]7;file://%s%s\\033\\\\" "$HOSTNAME" "$PWD"'`);
  const pane = await openFilesAt(page, dir);
  const follow = pane.getByRole("button", { name: "跟随终端目录" });
  if ((await follow.getAttribute("aria-pressed")) !== "true") await follow.click();
  await page.locator(".xterm-screen").last().click();
  await runAndWait(page, `cd ${dir}/sub`);
  const followed = await filesList(pane, `${dir}/sub`).waitFor({ timeout: 4000 }).then(() => true, () => false);
  if (!followed) throw new Error("终端 cd 后文件面板没有跟过去（OSC 7 没有被读取）");
  return "开启跟随后，终端 cd sub，文件面板随之打开 sub";
});

check("文件", "sftp-follow-integration", "没开 Shell 集成时点“跟随终端目录”，可以直接为这台主机开启；重连后跟随（FinalShell 默认就跟随）", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  await pane.getByRole("button", { name: "跟随终端目录" }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.waitFor({ timeout: 3000 }).catch(() => {
    throw new Error("没开 Shell 集成时，跟随按钮点了没反应，只能去主机设置里找开关");
  });
  await dialog.getByRole("button", { name: "开启" }).click();
  await pane.getByText(/已为这台主机开启 Shell 集成/).waitFor({ timeout: 5000 });
  // The next connection has the integration (the bridge's host stands in for the saved one).
  await page.evaluate(() => (window.__anixopsE2eIntegration = true));
  await page.getByRole("button", { name: "关闭标签页" }).first().click();
  await openHost(page);
  // Typing before the integration script is in place makes the session skip
  // it (as for a person who starts typing at once), so wait for its mark.
  await waitIntegrated(page);
  await openFilesAt(page, dir);
  const pane2 = page.getByRole("complementary", { name: "文件" });
  await page.locator(".xterm-screen").last().click();
  await runAndWait(page, `cd ${dir}/sub`);
  const followed = await filesList(pane2, `${dir}/sub`).waitFor({ timeout: 6000 }).then(() => true, () => false);
  if (!followed) throw new Error("开启 Shell 集成并重连后，文件面板仍不跟随");
  return "确认开启 → 重连 → 终端 cd sub，文件面板随之打开 sub";
});

check("文件", "sftp-many-tabs", "同一台服务器开 12 个标签后，文件面板和下载照常可用（OpenSSH 每个连接最多 10 个会话；Termius、FinalShell 不受影响）", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  for (let i = 1; i < 12; i++) {
    await page.getByRole("tab").first().click({ button: "right" });
    await page.getByRole("menuitem", { name: "复制标签" }).click();
    await page.waitForFunction((n) => window.__anixopsE2eOpened.length >= n, i + 1, { timeout: 15000 });
  }
  await waitScreen(page, /keyuser@/, { index: -1 });
  const pane = await openFilesAt(page, dir);
  await fileRow(pane, "a.txt").waitFor({ timeout: 10000 });
  const row = fileRow(pane, "big.bin");
  await row.hover();
  await row.getByRole("button", { name: "下载" }).click();
  await pane.getByText("完成", { exact: true }).first().waitFor({ timeout: 20000 });
  return "12 个终端时文件面板照常打开、下载";
});

check("文件", "sftp-double-click", "双击文件用编辑器打开，保存后传回（FinalShell、MobaXterm、WinSCP；设置里可改成下载）", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  await fileRow(pane, "a.txt").dblclick();
  const editing = pane.getByRole("region", { name: "正在编辑" });
  const opened = await editing.getByText("a.txt").waitFor({ timeout: 10000 }).then(() => true, () => false);
  if (!opened) throw new Error("双击文件没有用编辑器打开");
  return "a.txt 出现在“正在编辑”里";
});

check("文件", "sftp-double-click-binary", "双击二进制文件（压缩包、程序、图片）直接下载，不用编辑器打开，免得卡住", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  await fileRow(pane, "big.bin").dblclick();
  await pane.getByText("完成", { exact: true }).first().waitFor({ timeout: 20000 });
  const editing = await pane.getByRole("region", { name: "正在编辑" }).getByText("big.bin").count();
  if (editing) throw new Error("big.bin 被当成文本用编辑器打开了");
  await fileRow(pane, "big.bin").click({ button: "right" });
  const edit = await page.getByRole("menuitem", { name: /编辑/ }).count();
  await page.keyboard.press("Escape");
  if (edit) throw new Error("二进制文件的右键菜单里还有“编辑”");
  return "big.bin 双击后下载完成，右键菜单没有“编辑”";
});

check("文件", "sftp-cancel", "大文件传输可以取消，状态显示已取消", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  await runAndWait(page, `head -c 400000000 /dev/zero > ${dir}/huge.bin`);
  const pane = await openFilesAt(page, dir);
  const row = fileRow(pane, "huge.bin");
  await row.hover();
  await row.getByRole("button", { name: "下载" }).click();
  await pane.getByRole("button", { name: "取消传输" }).click({ timeout: 5000 });
  await pane.getByText("已取消").waitFor({ timeout: 10000 });
  return "取消后显示“已取消”";
});

check("文件", "sftp-resume", "传输中途取消后点“继续”，从断点接着传，最终文件与服务器一致", async (page) => {
  try {
    await openHost(page);
    const dir = await remoteFixture(page);
    await runAndWait(page, `seq 1 45000000 > ${dir}/resume.txt`, null, { timeout: 90000 });
    const pane = await openFilesAt(page, dir);
    const row = fileRow(pane, "resume.txt");
    await row.hover();
    await row.getByRole("button", { name: "下载" }).click();
    // Cancel once some of it has arrived.
    await pane.getByText(/\d+%/).first().waitFor({ timeout: 15000 });
    await pane.getByRole("button", { name: "取消传输" }).click({ timeout: 5000 });
    await pane.getByText("已取消").waitFor({ timeout: 10000 });
    await pane.getByRole("button", { name: "继续" }).click({ timeout: 5000 });
    await pane.getByText("完成", { exact: true }).first().waitFor({ timeout: 120000 });
    const { createHash } = await import("node:crypto");
    const { readFile, rm } = await import("node:fs/promises");
    const localFile = join(downloadsDir, "resume.txt");
    let local;
    try {
      local = createHash("sha256").update(await readFile(localFile)).digest("hex");
    } finally {
      // ~375 MB: never left in the results that CI publishes.
      await rm(localFile, { force: true });
    }
    const remote = await remoteOutput(page, `sha256sum < ${dir}/resume.txt | cut -c1-64`);
    await run(page, `rm -f ${dir}/resume.txt`);
    if (local !== remote) throw new Error(`继续后本地 sha256 ${local}，服务器 ${remote}`);
    const noted = await pane.getByText(/已从 .* 继续|已从头开始/).count();
    return `继续后 sha256 一致${noted ? "（行内显示了续传说明）" : ""}`;
  } finally {
    // The download is ~375 MB: never leave it or its partial in the results CI publishes.
    const { readdir, rm } = await import("node:fs/promises");
    for (const name of await readdir(downloadsDir).catch(() => [])) {
      if (name.includes("resume.txt")) await rm(join(downloadsDir, name), { force: true });
    }
  }
});

check("文件", "sftp-verify", "传输完成后可点“校验”比较本地与服务器的 SHA-256，显示一致", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  const row = fileRow(pane, "a.txt");
  await row.hover();
  await row.getByRole("button", { name: "下载" }).click();
  await pane.getByText("完成", { exact: true }).first().waitFor({ timeout: 20000 });
  await pane.getByRole("button", { name: "校验" }).click();
  await pane.getByText("SHA-256 一致").waitFor({ timeout: 15000 });
  return "校验显示“SHA-256 一致”";
});

check("文件", "sftp-context-menu", "在文件上右键弹出菜单：下载、重命名、属性、删除、复制路径（FinalShell、MobaXterm）", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  await fileRow(pane, "a.txt").click({ button: "right" });
  const menu = page.getByRole("menu");
  await menu.waitFor({ timeout: 3000 });
  const items = (await menu.getByRole("menuitem").allInnerTexts()).map((s) => s.split("\n")[0].trim());
  await page.screenshot({ path: join(outDir, "sftp-context-menu.png") });
  const missing = ["下载", "重命名", "属性", "删除", "复制路径"].filter((name) => !items.includes(name));
  if (missing.length) throw new Error(`右键菜单缺少：${missing.join("、")}（现有：${items.join("、")}）`);
  return items.join("、");
});

check("文件", "sftp-sort", "点列头按名称、大小、修改时间排序（FinalShell、MobaXterm、WinSCP）", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  const header = pane.getByRole("button", { name: /^大小/ });
  if (!(await header.count())) throw new Error("没有可点的列头，只能按名称排");
  await header.click();
  const names = await pane.locator("[role=option]").evaluateAll((rows) => rows.map((r) => r.dataset.name));
  return names.join(" / ");
});

check("文件", "sftp-hidden", "可以隐藏或显示以 . 开头的文件（Termius、MobaXterm、WinSCP）", async (page) => {
  await openHost(page);
  const dir = await remoteFixture(page);
  const pane = await openFilesAt(page, dir);
  const toggle = pane.getByRole("button", { name: /隐藏文件/ });
  if (!(await toggle.count())) throw new Error("没有显示/隐藏隐藏文件的开关");
  await toggle.click();
  const shown = await fileRow(pane, ".hidden").count();
  await toggle.click();
  const back = await fileRow(pane, ".hidden").count();
  if (shown === back) throw new Error("开关不起作用");
  return "开关切换 .hidden 的显示";
});

// ---- Connections and forwards --------------------------------------------

check("连接管理", "host-double-click", "单击主机只选中，双击或回车才连接（Termius、FinalShell、MobaXterm）；设置里可改成单击连接", async (page) => {
  const row = page.getByRole("button", { name: /prod-web-01/ }).first();
  await row.click();
  await page.waitForTimeout(800);
  if (await page.getByRole("tab").count()) throw new Error("单击就连接了");
  await row.press("Enter");
  await page.locator(".xterm-screen").last().waitFor({ timeout: 5000 });
  await waitScreen(page, /keyuser@/, { timeout: 35000 });
  return "单击选中不连接，回车连接；双击连接见其余各项";
});

check("连接管理", "new-host-form", "新建主机：地址和凭据在前、其余收进“高级”，保存后在列表里选中新主机，“保存并连接”直接打开（Termius）", async (page) => {
  const newHost = async () => {
    await page.getByRole("button", { name: "添加主机" }).click();
    await page.getByRole("menuitem", { name: /新建主机/ }).click();
    return page.getByRole("dialog");
  };
  let dialog = await newHost();
  const address = dialog.getByLabel("主机", { exact: true });
  if (!(await address.evaluate((el) => el === document.activeElement))) throw new Error("打开后焦点不在地址栏");
  const top = async (locator) => (await locator.first().boundingBox())?.y ?? Infinity;
  const credentials = dialog.getByRole("button", { name: "登录凭据" });
  if ((await top(credentials)) > (await top(dialog.getByLabel("名称"))))
    throw new Error("凭据排在名称后面");
  const password = dialog.getByLabel("保存密码", { exact: true });
  if (await password.isVisible()) throw new Error("新建主机时应收起凭据");
  await credentials.press("Enter");
  await password.fill("preview-only");
  await credentials.click();
  await credentials.click();
  if ((await password.inputValue()) !== "preview-only") throw new Error("折叠凭据时丢失了输入");
  await password.fill("");
  await credentials.click();
  if (await dialog.getByLabel("跳板机").isVisible()) throw new Error("跳板机等高级项没有折叠");
  await address.fill("e2e-saved.example");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  const row = page.locator('[data-host-row][aria-description]', { hasText: "e2e-saved.example" }).first();
  await row.waitFor({ timeout: 3000 });
  const shown = await row.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const list = el.closest(".overflow-y-auto").getBoundingClientRect();
    return box.top >= list.top && box.bottom <= list.bottom && el.className.includes("bg-fill-2");
  });
  if (!shown) throw new Error("保存后新主机没有在列表里选中并滚到可见");
  dialog = await newHost();
  await dialog.getByLabel("主机", { exact: true }).fill("e2e-connect.example");
  await dialog.getByRole("button", { name: "保存并连接" }).click();
  await dialog.waitFor({ state: "detached" });
  await page.locator(".xterm-screen").last().waitFor({ timeout: 5000 });
  await waitScreen(page, /keyuser@/, { timeout: 35000 });
  return "焦点在地址栏，凭据在名称前，高级项折叠；保存后新主机选中可见；保存并连接直接连上";
});

check("连接管理", "host-new-session", "Ctrl+单击或中键单击主机，在已打开的旁边再开一个会话（浏览器、Windows Terminal 复制标签）", async (page) => {
  await openHost(page, "prod-web-01");
  await revealHosts(page);
  const row = page.getByRole("button", { name: /prod-web-01/ }).first();
  await row.click({ modifiers: [isMacRun ? "Meta" : "Control"] });
  await page.waitForFunction(() => window.__anixopsE2eTerminals.size >= 2, null, { timeout: 5000 }).catch(() => {
    throw new Error("Ctrl+单击没有开新会话");
  });
  await revealHosts(page);
  await page.getByRole("button", { name: /prod-web-01/ }).first().click({ button: "middle" });
  await page.waitForFunction(() => window.__anixopsE2eTerminals.size >= 3, null, { timeout: 5000 }).catch(() => {
    throw new Error("中键单击没有开新会话");
  });
  return `prod-web-01 共 ${await page.getByRole("tab").count()} 个标签`;
});

check("连接管理", "quick-connect", "在主机搜索框输入 user@host:port 回车直接连接（Termius、MobaXterm、Tabby 的快速连接）", async (page) => {
  const search = page.getByRole("textbox", { name: "搜索主机" });
  await search.fill("keyuser@10.20.30.40:2200");
  const row = page.getByRole("button", { name: /连接到 keyuser@10\.20\.30\.40:2200/ });
  if (!(await row.count())) throw new Error("搜索框里输入地址只显示“没有匹配的主机”，不能直接连接");
  await search.press("Enter");
  await page.locator(".xterm-screen").last().waitFor();
  await waitScreen(page, /keyuser@/);
  const tab = await page.getByRole("tab").first().innerText();
  return `回车后打开标签“${tab.split("\n")[0]}”并连上`;
});

check("连接管理", "quick-connect-saved", "粘贴已有主机的 SSH 命令，侧栏和命令面板都优先使用已保存的配置", async (page) => {
  const query = "ssh deploy@10.0.1.11";
  await page.keyboard.press(`${mod}+Shift+K`);
  const palette = page.getByRole("combobox");
  await palette.fill(query);
  const selected = page.getByRole("option", { selected: true });
  if (!/prod-web-01/.test(await selected.innerText())) throw new Error("命令面板没有选中已保存的主机");
  await palette.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  const search = page.getByRole("textbox", { name: "搜索主机" });
  await search.fill(query);
  if (await page.locator("[data-host-row]").count() !== 1) throw new Error("粘贴命令后应只有一个已保存的主机");
  await search.press("Enter");
  await page.locator(".xterm-screen").last().waitFor();
  await waitScreen(page, /keyuser@/);
  if (!/prod-web-01/.test(await page.getByRole("tab").first().innerText())) throw new Error("打开的不是已保存的主机");
  return "两处都匹配 prod-web-01，没有新增临时连接";
});

check("连接管理", "search-enter", "搜索主机后回车连接第一个结果（Termius、Royal TSX）", async (page) => {
  const search = page.getByRole("textbox", { name: "搜索主机" });
  await search.fill("staging");
  await search.press("Enter");
  const opened = await page.locator(".xterm-screen").first().waitFor({ timeout: 4000 }).then(() => true, () => false);
  if (!opened) throw new Error("回车没有反应");
  const tab = await page.getByRole("tab").first().innerText();
  if (!/staging-api/.test(tab)) throw new Error(`打开了 ${tab}`);
  return "回车打开 staging-api";
});

check("连接管理", "duplicate-host", "主机右键“复制主机”，得到设置相同的新主机（Termius、MobaXterm、FinalShell）", async (page) => {
  await page.getByRole("button", { name: /prod-web-02/ }).first().click({ button: "right" });
  const item = page.getByRole("menuitem", { name: "复制主机" });
  if (!(await item.count())) throw new Error(`主机菜单没有“复制主机”（现有：${(await page.getByRole("menuitem").allInnerTexts()).map((s) => s.split("\n")[0]).join("、")}）`);
  await item.click();
  const dialog = page.getByRole("dialog");
  const name = await dialog.getByLabel("名称").first().inputValue();
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("button", { name: new RegExp(name) }).first().waitFor({ timeout: 3000 });
  return `新主机“${name}”，地址相同`;
});

/** A port nothing listens on. */
async function freePort() {
  const { createServer } = await import("node:net");
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** The first bytes a TCP server sends (an SSH server's banner). */
async function banner(port, { socks = null } = {}) {
  const { connect } = await import("node:net");
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let data = Buffer.alloc(0);
    let stage = socks ? "greet" : "data";
    const timer = setTimeout(() => (socket.destroy(), reject(new Error("no answer"))), 5000);
    socket.on("connect", () => socks && socket.write(Buffer.from([5, 1, 0])));
    socket.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
      if (stage === "greet" && data.length >= 2) {
        data = data.subarray(2);
        stage = "connect";
        const host = Buffer.from(socks.host);
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([socks.port >> 8, socks.port & 255])]));
      }
      if (stage === "connect" && data.length >= 10) {
        if (data[1] !== 0) return (clearTimeout(timer), socket.destroy(), reject(new Error(`SOCKS reply ${data[1]}`)));
        data = data.subarray(10);
        stage = "data";
      }
      if (stage === "data" && data.includes(10)) {
        clearTimeout(timer);
        socket.destroy();
        resolve(data.toString().split("\n")[0].trim());
      }
    });
    socket.on("error", (error) => (clearTimeout(timer), reject(error)));
  });
}

/** The port the e2e server's sshd listens on, as the shell sees it. */
async function serverSshPort(page) {
  await openHost(page);
  const text = await remoteOutput(page, "echo ${SSH_CONNECTION##* }");
  return Number(text.trim());
}

/** Creates a forward through the form and turns it on. */
async function createTunnel(page, { name, kind, bindPort, targetHost, targetPort }) {
  await page.getByRole("button", { name: "端口转发", exact: true }).click();
  await page.getByRole("button", { name: "新建隧道" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("名称").fill(name);
  await dialog.getByLabel("经由主机").selectOption({ label: /prod-web-01/ }).catch(async () => {
    const value = await dialog.locator("select option", { hasText: "prod-web-01" }).first().getAttribute("value");
    await dialog.getByLabel("经由主机").selectOption(value);
  });
  await dialog.getByText({ local: "本地", remote: "远程", dynamic: "SOCKS" }[kind], { exact: true }).click();
  await dialog.getByLabel(kind === "remote" ? "服务器端口" : "本机端口").fill(String(bindPort));
  if (kind !== "dynamic") {
    await dialog.getByLabel("目标主机").fill(targetHost);
    await dialog.getByLabel("目标端口").fill(String(targetPort));
  }
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("switch", { name }).click();
  const row = page.locator("[data-context-row]", { has: page.getByRole("switch", { name }) });
  await row.getByText("运行中").waitFor({ timeout: 10000 }).catch(async () => {
    throw new Error(`隧道没有运行：${(await row.innerText()).replace(/\s+/g, " ")}`);
  });
}

check("端口转发", "forward-local", "本地转发（-L）：打开后本机端口直通服务器那边的目标，关掉后端口释放", async (page) => {
  const sshPort = await serverSshPort(page);
  const port = await freePort();
  await createTunnel(page, { name: "e2e-local", kind: "local", bindPort: port, targetHost: "127.0.0.1", targetPort: sshPort });
  const text = await banner(port);
  if (!/^SSH-2\.0-/.test(text)) throw new Error(`本机 ${port} 读到：${text}`);
  await page.getByRole("switch", { name: "e2e-local" }).click();
  await page.waitForTimeout(800);
  const closed = await banner(port).then(() => false, () => true);
  if (!closed) throw new Error("关掉后端口还在转发");
  await page.screenshot({ path: join(outDir, "forward-local.png") });
  return `127.0.0.1:${port} → 服务器 127.0.0.1:${sshPort}，读到 ${text.slice(0, 20)}…；关掉后端口释放`;
});

check("端口转发", "forward-socks", "动态转发（-D，SOCKS5）：浏览器或工具经它访问服务器那边", async (page) => {
  const sshPort = await serverSshPort(page);
  const port = await freePort();
  await createTunnel(page, { name: "e2e-socks", kind: "dynamic", bindPort: port });
  const text = await banner(port, { socks: { host: "127.0.0.1", port: sshPort } });
  if (!/^SSH-2\.0-/.test(text)) throw new Error(`SOCKS 读到：${text}`);
  return `SOCKS5 127.0.0.1:${port} → 服务器 127.0.0.1:${sshPort}`;
});

check("端口转发", "forward-remote", "远程转发（-R）：服务器上的端口直通本机的服务", async (page) => {
  const { createServer } = await import("node:net");
  const local = createServer((socket) => socket.end("hello-from-local\n"));
  const localPort = await new Promise((resolve) => local.listen(0, "127.0.0.1", () => resolve(local.address().port)));
  try {
    await openHost(page);
    const remotePort = 20000 + Math.floor(Math.random() * 20000);
    await createTunnel(page, { name: "e2e-remote", kind: "remote", bindPort: remotePort, targetHost: "127.0.0.1", targetPort: localPort });
    // Back to the session: with a session open the host list floats over the
    // terminal (and covers it), so Esc puts it away again.
    await page.getByRole("button", { name: "主机", exact: true }).click();
    if (await page.locator("main[inert]").count()) {
      await page.keyboard.press("Escape");
      await page.locator("main[inert]").waitFor({ state: "detached", timeout: 2000 });
    }
    const text = await remoteOutput(page, `exec 3<>/dev/tcp/127.0.0.1/${remotePort} && head -1 <&3; exec 3<&-`);
    if (!/hello-from-local/.test(text)) throw new Error(`服务器上读到：${text}`);
    return `服务器 127.0.0.1:${remotePort} → 本机 ${localPort}`;
  } finally {
    local.close();
  }
});

// ---- Settings ------------------------------------------------------------

check("设置", "settings-search", "设置可以搜索，只留下匹配的项（Windows Terminal、VS Code、Termius）", async (page) => {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const search = page.getByRole("textbox", { name: "搜索设置" });
  if (!(await search.count())) throw new Error("设置没有搜索框，只能在侧栏里一项项往下翻");
  await search.fill("连字");
  await page.getByText("连字", { exact: true }).waitFor({ timeout: 2000 });
  const themeShown = await page.getByText("主题", { exact: true }).isVisible().catch(() => false);
  if (themeShown) throw new Error("搜“连字”时仍显示“主题”");
  await page.screenshot({ path: join(outDir, "settings-search.png") });
  await search.fill("没有这一项");
  await page.getByText("没有匹配的设置").waitFor({ timeout: 2000 });
  await search.fill("终端");
  const rows = await page.locator("[data-settings-row]").count();
  return `搜“连字”只剩连字；搜“终端”显示终端组 ${rows} 项；搜不到时提示`;
});

check("设置", "settings-live", "改字号立刻作用到已打开的终端，不用重连（Windows Terminal、iTerm2）", async (page) => {
  await openHost(page);
  const before = await term(page, (t) => t.options.fontSize);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.locator('[data-settings-nav="terminal"]').click();
  await page.getByRole("button", { name: "字号 +" }).click();
  await page.getByRole("button", { name: "字号 +" }).click();
  await page.waitForTimeout(300);
  const after = await term(page, (t) => t.options.fontSize);
  if (after !== before + 2) throw new Error(`字号 ${before} → ${after}`);
  return `字号 ${before} → ${after}，会话不断`;
});

check("设置", "terminal-scheme", "浅色应用里终端默认深色，可改浅色或跟随应用，立刻生效（iTerm2、Windows Terminal、Termius）", async (page) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openHost(page);
  const luminance = (hex) => {
    const full = hex.length === 4 ? `#${[...hex.slice(1)].map((c) => c + c).join("")}` : hex;
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(full.slice(i, i + 2), 16));
    if ([r, g, b].some(Number.isNaN)) throw new Error(`读不出颜色 ${hex}`);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const terminalBg = () => term(page, (t) => t.options.theme.background);
  const paneBg = () =>
    page.evaluate(() => getComputedStyle(document.querySelector(".xterm").closest(".bg-bg")).backgroundColor);
  const dark = await terminalBg();
  if (luminance(dark) > 60) throw new Error(`浅色应用里终端背景是 ${dark}`);
  if (!/rgb\(0, 0, 0\)/.test(await paneBg())) throw new Error(`终端四周留白不是深色：${await paneBg()}`);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.locator('[data-settings-nav="terminal"]').click();
  await page.getByRole("radio", { name: "跟随应用" }).click();
  await page.waitForTimeout(300);
  const app = await terminalBg();
  if (luminance(app) < 200) throw new Error(`选了跟随应用，终端背景仍是 ${app}`);
  return `默认 ${dark}，跟随应用后 ${app}`;
});

// ---- Run -----------------------------------------------------------------

const results = [];
for (const item of checks) {
  if (only && !only.has(item.name)) continue;
  const page = await newPage();
  let result;
  const started = Date.now();
  try {
    const note = await item.fn(page);
    result = { ...item, ok: true, note: note ?? "" };
  } catch (error) {
    result = { ...item, ok: false, note: String(error?.message ?? error).split("\n")[0], detail: String(error?.stack ?? error) };
  }
  if (page.errors.length) result.pageErrors = page.errors;
  await page.screenshot({ path: join(outDir, `${item.name}.png`) }).catch(() => {});
  result.seconds = (Date.now() - started) / 1000;
  delete result.fn;
  results.push(result);
  console.log(`${result.ok ? "PASS" : "FAIL"} ${item.name} (${result.seconds.toFixed(1)}s) ${result.note}`);
  if (!result.ok && process.env.VERBOSE) console.log(result.detail);
  for (const id of await page.evaluate(() => window.__anixopsE2eOpened).catch(() => [])) send({ op: "close", id });
  for (const id of await page.evaluate(() => [...window.__anixopsE2eSftp]).catch(() => []))
    send({ op: "request", seq: ++seq, kind: "sftp.close", payload: { sftp_id: id } });
  await page.context().close();
}
await browser.close();
bridge.stdin.end();
bridge.kill();

const rows = results.map((r) => `| ${r.area} | \`${r.name}\` | ${r.mainstream} | ${r.ok ? "✅" : "❌"} ${r.note.replace(/\|/g, "\\|")} |`);
await writeFile(
  join(outDir, "report.md"),
  `| 方面 | 检查 | 主流终端 | 结果 |\n|---|---|---|---|\n${rows.join("\n")}\n`,
);
await writeFile(join(outDir, "report.json"), JSON.stringify(results, null, 2));
const sorted = [...openTimes].sort((a, b) => a - b);
if (sorted.length)
  console.log(
    `session opens: ${sorted.length}, median ${sorted[Math.floor(sorted.length / 2)]} ms, slowest ${sorted.at(-1)} ms, over 5 s: ${sorted.filter((ms) => ms > 5000).length}`,
  );
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} passed`);
if (failed.length && !process.env.REPORT_ONLY) process.exit(1);
