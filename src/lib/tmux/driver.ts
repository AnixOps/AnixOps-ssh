/* The tmux control mode client, without any I/O of its own: text from the
   gateway terminal goes in through `feed`, command lines come out through
   `options.send`. Everything it keeps is bounded, every command has a
   deadline, and every way out (exit, detach, a stalled server) ends in
   `finish`, which fails what is still pending and leaves nothing waiting. */

import { ControlParser, type ControlEvent } from "./protocol";
import { cellPanes, parseLayout, type LayoutCell } from "./layout";

export const HISTORY_LINES = 2000;
/** Commands sent and not yet answered; more are refused. */
export const MAX_PENDING = 1024;
export const COMMAND_TIMEOUT_MS = 20_000;
export const START_TIMEOUT_MS = 10_000;
export const DETACH_GRACE_MS = 2000;
/** Output handed to a pane and not yet written there: past this the pane is paused. */
export const PAUSE_ABOVE = 256 * 1024;
export const RESUME_BELOW = 32 * 1024;
/** Output kept for a pane that has no terminal yet. */
export const PANE_BACKLOG = 1024 * 1024;
export const MAX_WINDOWS = 256;
export const MAX_PANES = 1024;
/** tmux 3.2 added pause-after, `refresh-client -A` and the `version` format. */
export const MIN_VERSION: readonly [number, number] = [3, 2];

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type ExitReason =
  /** tmux printed %exit (detach, the session ended, the server went away). */
  | { kind: "exit"; text: string }
  | { kind: "too-old"; version: string }
  /** The host never answered like a control mode server. */
  | { kind: "no-response" }
  | { kind: "stalled" }
  /** The gateway session ended under us. */
  | { kind: "closed" };

export interface WindowInfo {
  id: string;
  name: string;
  active: boolean;
  zoomed: boolean;
  /** The pane tmux has focused in this window. */
  activePane: string | null;
  layout: string;
  root: LayoutCell;
}

export interface PaneInfo {
  id: string;
  window: string;
  cols: number;
  rows: number;
  inMode: boolean;
}

export interface TmuxSnapshot {
  /** Bumps on every change. */
  rev: number;
  phase: "starting" | "ready" | "exited";
  session: { id: string; name: string } | null;
  version: string | null;
  windows: WindowInfo[];
  activeWindow: string | null;
  panes: Record<string, PaneInfo>;
  exit: ExitReason | null;
}

export interface CommandResult {
  ok: boolean;
  lines: string[];
}

export interface DriverOptions {
  /** Writes one command line (the newline is added by the transport). */
  send(line: string): void;
  timers?: Timers;
  historyLines?: number;
}

interface Pending {
  line: string;
  done: ((result: CommandResult) => void) | null;
  timer: unknown;
  timedOut: boolean;
}

interface PaneState {
  info: PaneInfo;
  loading: boolean;
  backlog: Uint8Array[];
  backlogBytes: number;
  sink: ((data: Uint8Array) => void) | null;
  inflight: number;
  pausedByUs: boolean;
  pausedByTmux: boolean;
}

const PANE_ID = /^%\d+$/;
const WINDOW_ID = /^@\d+$/;

export function parseVersion(text: string): [number, number] | null {
  const match = /(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

export function versionOk(text: string): boolean {
  const v = parseVersion(text);
  if (!v) return false;
  return v[0] > MIN_VERSION[0] || (v[0] === MIN_VERSION[0] && v[1] >= MIN_VERSION[1]);
}

/** Single-quotes text for tmux's command parser. */
export function quote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

export const LIST_WINDOWS =
  'list-windows -F "#{window_id} #{window_active} #{window_zoomed_flag} #{pane_id} #{window_layout} #{window_name}"';

const encoder = new TextEncoder();

/** The commands that type `text` into a pane: printable text literally
 *  (`-l`, so UTF-8 stays whole), control characters as hex bytes (`-H`). */
export function keyCommands(pane: string, text: string): string[] {
  const out: string[] = [];
  let run = "";
  let hex: string[] = [];
  const flushRun = () => {
    if (run) out.push(`send-keys -t ${pane} -l -- ${quote(run)}`);
    run = "";
  };
  const flushHex = () => {
    if (hex.length) out.push(`send-keys -t ${pane} -H ${hex.join(" ")}`);
    hex = [];
  };
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    if (code < 0x20 || (code >= 0x7f && code < 0xa0)) {
      flushRun();
      for (const byte of encoder.encode(ch)) hex.push(byte.toString(16));
      if (hex.length >= 128) flushHex();
    } else {
      flushHex();
      run += ch;
      if (run.length >= 256) flushRun();
    }
  }
  flushRun();
  flushHex();
  return out;
}

export class TmuxDriver {
  private readonly parser = new ControlParser();
  private readonly timers: Timers;
  private readonly history: number;
  private fifo: Pending[] = [];
  private ready = false;
  private finished = false;
  private rev = 0;
  private version: string | null = null;
  private session: { id: string; name: string } | null = null;
  private windows: WindowInfo[] = [];
  private activeWindow: string | null = null;
  private panes = new Map<string, PaneState>();
  private exitReason: ExitReason | null = null;
  private startTimer: unknown;
  private detachTimer: unknown;
  private stalls = 0;
  private refreshing = false;
  private refreshAgain = false;
  private lastSize = "";
  private dirty = false;
  private cached: TmuxSnapshot | null = null;
  private listeners = new Set<() => void>();
  private exitListeners = new Set<(reason: ExitReason) => void>();

  constructor(private readonly options: DriverOptions) {
    this.timers = options.timers ?? realTimers;
    this.history = options.historyLines ?? HISTORY_LINES;
    // A server that never says anything is not a control mode server.
    this.startTimer = this.timers.set(() => {
      if (!this.ready) this.finish({ kind: "no-response" }, true);
    }, START_TIMEOUT_MS);
  }

  /* Observers */

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  onExit(listener: (reason: ExitReason) => void): () => void {
    if (this.finished && this.exitReason) listener(this.exitReason);
    else this.exitListeners.add(listener);
    return () => void this.exitListeners.delete(listener);
  }

  snapshot(): TmuxSnapshot {
    if (this.cached && this.cached.rev === this.rev) return this.cached;
    const panes: Record<string, PaneInfo> = {};
    for (const [id, pane] of this.panes) panes[id] = pane.info;
    this.cached = {
      rev: this.rev,
      phase: this.finished ? "exited" : this.ready ? "ready" : "starting",
      session: this.session,
      version: this.version,
      windows: this.windows,
      activeWindow: this.activeWindow,
      panes,
      exit: this.exitReason,
    };
    return this.cached;
  }

  private touch(): void {
    this.rev += 1;
    this.dirty = true;
  }

  private publish(): void {
    if (!this.dirty) return;
    this.dirty = false;
    for (const listener of [...this.listeners]) listener();
  }

  /* Input from the gateway */

  feed(text: string): void {
    if (this.finished) return;
    for (const event of this.parser.push(text)) {
      if (this.finished) break;
      this.handle(event);
    }
    this.publish();
  }

  /** After tmux said %exit: the text that came behind it in the last `feed`. */
  takeRest(): string | null {
    return this.parser.takeRest();
  }

  private handle(event: ControlEvent): void {
    switch (event.kind) {
      case "block":
        this.onBlock(event.fromClient, { ok: event.ok, lines: event.lines });
        break;
      case "output":
        this.onOutput(event.pane, event.data);
        break;
      case "window-add":
        if (event.linked) this.refreshWindows();
        break;
      case "window-close":
        if (event.linked) {
          this.windows = this.windows.filter((w) => w.id !== event.window);
          this.syncPanes();
          this.touch();
        }
        break;
      case "window-renamed":
        this.patchWindow(event.window, (w) => ({ ...w, name: event.name }));
        break;
      case "window-pane-changed":
        this.patchWindow(event.window, (w) => ({ ...w, activePane: event.pane }));
        break;
      case "layout-change":
        this.onLayout(event.window, event.layout, event.flags);
        break;
      case "session-changed":
        if (this.session && this.session.id !== event.session) {
          // Another session: its windows replace these.
          this.windows = [];
          this.syncPanes();
        }
        this.session = { id: event.session, name: event.name };
        this.touch();
        this.begin();
        this.refreshWindows();
        break;
      case "session-renamed":
        if (this.session?.id === event.session) {
          this.session = { id: event.session, name: event.name };
          this.touch();
        }
        break;
      case "session-window-changed":
        if (this.session?.id === event.session) this.setActiveWindow(event.window);
        break;
      case "pane-mode-changed":
        this.queryMode(event.pane);
        break;
      case "pause":
        this.onPause(event.pane);
        break;
      case "continue": {
        const pane = this.panes.get(event.pane);
        if (pane) pane.pausedByTmux = false;
        break;
      }
      case "exit":
        this.finish({ kind: "exit", text: event.reason }, false);
        break;
      case "sessions-changed":
      case "oversize":
        break;
    }
  }

  /* Commands */

  /** Sends a command line; `done` hears the reply, a timeout or the end. */
  command(line: string, done?: (result: CommandResult) => void): boolean {
    if (this.finished || line.length > 8192 || /[\r\n]/.test(line) || this.fifo.length >= MAX_PENDING) {
      done?.({ ok: false, lines: [] });
      return false;
    }
    const entry: Pending = { line, done: done ?? null, timer: undefined, timedOut: false };
    entry.timer = this.timers.set(() => this.onTimeout(entry), COMMAND_TIMEOUT_MS);
    this.fifo.push(entry);
    this.options.send(line);
    return true;
  }

  private onTimeout(entry: Pending): void {
    if (this.finished || entry.timedOut) return;
    entry.timedOut = true;
    const done = entry.done;
    entry.done = null;
    done?.({ ok: false, lines: [] });
    this.stalls += 1;
    if (this.stalls >= 3) this.finish({ kind: "stalled" }, true);
  }

  private onBlock(fromClient: boolean, result: CommandResult): void {
    if (!fromClient) {
      // What tmux itself ran (the command that opened the session).
      this.begin();
      return;
    }
    const entry = this.fifo.shift();
    if (!entry) return;
    this.timers.clear(entry.timer);
    if (!entry.timedOut) this.stalls = 0;
    const done = entry.done;
    entry.done = null;
    done?.(result);
  }

  /** The first sign of life: ask for the version, then set up. */
  private begin(): void {
    if (this.ready || this.finished) return;
    this.ready = true;
    this.timers.clear(this.startTimer);
    this.touch();
    this.command('display-message -p "#{version}"', (reply) => {
      const version = reply.lines[0]?.trim() ?? "";
      this.version = version || null;
      if (!reply.ok || !versionOk(version)) {
        this.finish({ kind: "too-old", version }, true);
        return;
      }
      this.touch();
      if (this.lastSize) this.command(`refresh-client -C ${this.lastSize}`);
      this.command("refresh-client -f pause-after=5");
      this.refreshWindows();
      this.publish();
    });
  }

  /* The window list */

  private refreshWindows(): void {
    if (!this.ready || this.finished || !this.version) return;
    if (this.refreshing) {
      this.refreshAgain = true;
      return;
    }
    this.refreshing = true;
    this.command(LIST_WINDOWS, (reply) => {
      this.refreshing = false;
      if (reply.ok) this.applyWindowList(reply.lines);
      if (this.refreshAgain) {
        this.refreshAgain = false;
        this.refreshWindows();
      }
      this.publish();
    });
  }

  private applyWindowList(lines: string[]): void {
    const next: WindowInfo[] = [];
    for (const line of lines) {
      const parts = line.split(" ");
      if (parts.length < 5 || !WINDOW_ID.test(parts[0]) || !PANE_ID.test(parts[3])) continue;
      const root = parseLayout(parts[4]);
      if (!root) continue;
      if (next.length >= MAX_WINDOWS) break;
      next.push({
        id: parts[0],
        name: parts.slice(5).join(" "),
        active: parts[1] === "1",
        zoomed: parts[2] === "1",
        activePane: parts[3],
        layout: parts[4],
        root,
      });
    }
    this.windows = next;
    this.activeWindow = next.find((w) => w.active)?.id ?? this.activeWindow;
    this.syncPanes();
    this.touch();
  }

  private patchWindow(id: string, change: (w: WindowInfo) => WindowInfo): void {
    let found = false;
    this.windows = this.windows.map((w) => {
      if (w.id !== id) return w;
      found = true;
      return change(w);
    });
    if (found) this.touch();
  }

  private setActiveWindow(id: string): void {
    this.activeWindow = id;
    this.windows = this.windows.map((w) => ({ ...w, active: w.id === id }));
    this.touch();
    if (!this.windows.some((w) => w.id === id)) this.refreshWindows();
  }

  private onLayout(window: string, layout: string, flags: string): void {
    const root = parseLayout(layout);
    // A layout that does not check out is not applied; the one before stays.
    if (!root) return;
    const zoomed = flags.includes("Z");
    if (!this.windows.some((w) => w.id === window)) {
      // Not listed yet (the list is on its way, or the window is new).
      this.refreshWindows();
      return;
    }
    this.patchWindow(window, (w) => ({ ...w, layout, root, zoomed }));
    this.syncPanes();
  }

  /* Panes */

  private syncPanes(): void {
    const seen = new Set<string>();
    for (const window of this.windows) {
      for (const leaf of cellPanes(window.root)) {
        const id = leaf.pane as string;
        seen.add(id);
        const existing = this.panes.get(id);
        const info: PaneInfo = {
          id,
          window: window.id,
          cols: leaf.cols,
          rows: leaf.rows,
          inMode: existing?.info.inMode ?? false,
        };
        if (existing) {
          const old = existing.info;
          if (old.window !== info.window || old.cols !== info.cols || old.rows !== info.rows) {
            existing.info = info;
            this.touch();
          }
        } else if (this.panes.size < MAX_PANES) {
          const pane: PaneState = {
            info,
            loading: true,
            backlog: [],
            backlogBytes: 0,
            sink: null,
            inflight: 0,
            pausedByUs: false,
            pausedByTmux: false,
          };
          this.panes.set(id, pane);
          this.touch();
          this.load(pane);
        }
      }
    }
    for (const id of [...this.panes.keys()]) {
      if (!seen.has(id)) {
        this.panes.delete(id);
        this.touch();
      }
    }
  }

  /** The pane's screen so far: its cursor, then its history. Output that
   *  arrives before the history is part of the history and is dropped. */
  private load(pane: PaneState): void {
    const id = pane.info.id;
    let cursor: [number, number] | null = null;
    this.command(`display-message -p -t ${id} "#{cursor_x} #{cursor_y}"`, (reply) => {
      const [x, y] = (reply.lines[0] ?? "").split(" ").map(Number);
      if (reply.ok && Number.isSafeInteger(x) && Number.isSafeInteger(y) && x >= 0 && y >= 0) cursor = [x, y];
    });
    this.command(`capture-pane -p -e -J -S -${this.history} -t ${id}`, (reply) => {
      if (this.panes.get(id) !== pane) return;
      pane.loading = false;
      if (reply.ok && reply.lines.length > 0) {
        const lines = reply.lines.slice();
        // The visible screen is the last `rows` lines; pad when tmux trimmed them.
        while (lines.length < pane.info.rows) lines.push("");
        let text = lines.join("\r\n");
        if (cursor) text += `\x1b[0m\x1b[${cursor[1] + 1};${cursor[0] + 1}H`;
        this.deliver(pane, encoder.encode(text));
      }
      const queued = pane.backlog;
      pane.backlog = [];
      pane.backlogBytes = 0;
      for (const chunk of queued) this.deliver(pane, chunk);
      this.publish();
    });
  }

  private queryMode(id: string): void {
    this.command(`display-message -p -t ${id} "#{pane_in_mode}"`, (reply) => {
      const pane = this.panes.get(id);
      if (!pane || !reply.ok) return;
      const inMode = reply.lines[0]?.trim() === "1";
      if (pane.info.inMode !== inMode) {
        pane.info = { ...pane.info, inMode };
        this.touch();
        this.publish();
      }
    });
  }

  private onOutput(id: string, data: Uint8Array): void {
    const pane = this.panes.get(id);
    if (!pane) return;
    // Still being loaded: this is already in the capture.
    if (pane.loading) return;
    this.deliver(pane, data);
  }

  private deliver(pane: PaneState, data: Uint8Array): void {
    if (pane.sink) {
      pane.inflight += data.length;
      pane.sink(data);
      this.checkFlow(pane);
      return;
    }
    pane.backlog.push(data);
    pane.backlogBytes += data.length;
    while (pane.backlogBytes > PANE_BACKLOG && pane.backlog.length > 1) {
      pane.backlogBytes -= (pane.backlog.shift() as Uint8Array).length;
    }
  }

  /** Connects a terminal to a pane; what the pane printed so far is handed over first. */
  attachPane(id: string, sink: (data: Uint8Array) => void): () => void {
    const pane = this.panes.get(id);
    if (!pane) return () => {};
    pane.sink = sink;
    if (!pane.loading) {
      const queued = pane.backlog;
      pane.backlog = [];
      pane.backlogBytes = 0;
      for (const chunk of queued) this.deliver(pane, chunk);
    }
    return () => {
      if (pane.sink === sink) {
        pane.sink = null;
        // Nothing is counted against a terminal that is gone.
        pane.inflight = 0;
        this.checkFlow(pane);
      }
    };
  }

  /** The terminal has written `bytes` of what it was handed. */
  ack(id: string, bytes: number): void {
    const pane = this.panes.get(id);
    if (!pane) return;
    pane.inflight = Math.max(0, pane.inflight - bytes);
    this.checkFlow(pane);
  }

  private checkFlow(pane: PaneState): void {
    if (this.finished) return;
    const id = pane.info.id;
    if (!pane.pausedByUs && !pane.pausedByTmux && pane.inflight > PAUSE_ABOVE) {
      pane.pausedByUs = true;
      this.command(`refresh-client -A ${quote(`${id}:pause`)}`);
    } else if ((pane.pausedByUs || pane.pausedByTmux) && pane.inflight < RESUME_BELOW) {
      pane.pausedByUs = false;
      pane.pausedByTmux = false;
      this.command(`refresh-client -A ${quote(`${id}:continue`)}`);
    }
  }

  private onPause(id: string): void {
    const pane = this.panes.get(id);
    if (!pane) return;
    pane.pausedByTmux = true;
    this.checkFlow(pane);
  }

  /* Actions */

  /** Types `text` into a pane. False when the queue is full (the rest is dropped). */
  sendInput(pane: string, text: string): boolean {
    if (!PANE_ID.test(pane)) return false;
    for (const line of keyCommands(pane, text)) if (!this.command(line)) return false;
    return true;
  }

  /** The size of the whole window area, in cells. */
  setClientSize(cols: number, rows: number): void {
    const c = Math.min(1000, Math.max(2, Math.floor(cols)));
    const r = Math.min(1000, Math.max(2, Math.floor(rows)));
    const size = `${c}x${r}`;
    if (size === this.lastSize) return;
    this.lastSize = size;
    if (this.ready && this.version) this.command(`refresh-client -C ${size}`);
  }

  splitPane(pane: string, axis: "row" | "col"): void {
    if (PANE_ID.test(pane)) this.command(`split-window -t ${pane} ${axis === "row" ? "-h" : "-v"} -c "#{pane_current_path}"`);
  }

  killPane(pane: string): void {
    if (PANE_ID.test(pane)) this.command(`kill-pane -t ${pane}`);
  }

  killWindow(window: string): void {
    if (WINDOW_ID.test(window)) this.command(`kill-window -t ${window}`);
  }

  newWindow(): void {
    this.command('new-window -c "#{pane_current_path}"');
  }

  selectPane(pane: string): void {
    if (PANE_ID.test(pane)) this.command(`select-pane -t ${pane}`);
  }

  selectWindow(window: string): void {
    if (WINDOW_ID.test(window) && this.activeWindow !== window) this.command(`select-window -t ${window}`);
  }

  resizePane(pane: string, axis: "row" | "col", cells: number): void {
    if (!PANE_ID.test(pane) || !Number.isFinite(cells)) return;
    this.command(`resize-pane -t ${pane} ${axis === "row" ? "-x" : "-y"} ${Math.max(1, Math.round(cells))}`);
  }

  /** Leaves control mode and keeps the session on the server. */
  detach(): void {
    if (this.finished || this.detachTimer !== undefined) return;
    // Still here after a while: an empty line detaches as well.
    this.detachTimer = this.timers.set(() => {
      if (this.finished) return;
      this.options.send("");
      this.detachTimer = this.timers.set(() => this.finish({ kind: "closed" }, false), DETACH_GRACE_MS);
    }, DETACH_GRACE_MS);
    this.command("detach-client");
  }

  /** The gateway session is gone. */
  closed(): void {
    this.finish({ kind: "closed" }, false);
  }

  private finish(reason: ExitReason, leaveControlMode: boolean): void {
    if (this.finished) return;
    this.finished = true;
    this.exitReason = reason;
    this.timers.clear(this.startTimer);
    this.timers.clear(this.detachTimer);
    const pending = this.fifo;
    this.fifo = [];
    // Pending commands hear the failure, so nothing keeps waiting or stays busy.
    for (const entry of pending) {
      this.timers.clear(entry.timer);
      const done = entry.done;
      entry.done = null;
      done?.({ ok: false, lines: [] });
    }
    if (leaveControlMode) this.options.send("");
    for (const pane of this.panes.values()) pane.sink = null;
    this.touch();
    this.publish();
    for (const listener of [...this.exitListeners]) listener(reason);
    this.exitListeners.clear();
  }
}
