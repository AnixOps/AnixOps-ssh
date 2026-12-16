/* A small stand-in for a tmux server in control mode: it answers the
   commands the app sends and emits the notifications tmux would. It exists
   for the unit tests and for the browser preview (previewSession.ts); the
   real thing is exercised by scripts/terminal-e2e.mjs. */

import { CONTROL_END, CONTROL_START } from "./protocol";
import { withChecksum, type LayoutCell } from "./layout";

interface FakePane {
  id: number;
  /** What the pane's screen shows (plain lines), for capture-pane. */
  lines: string[];
  cwd: string;
}

interface FakeWindow {
  id: number;
  name: string;
  root: LayoutCell;
  active: number;
  zoomed: boolean;
}

export interface FakeOptions {
  version?: string;
  cols?: number;
  rows?: number;
  sessionName?: string;
  /** Called with everything the server writes (control mode text, "\n" ended lines). */
  out(text: string): void;
}

function leafCell(pane: number, cols: number, rows: number): LayoutCell {
  return { cols, rows, x: 0, y: 0, pane: `%${pane}`, axis: null, children: [] };
}

/** Distributes `cols x rows` over a tree, keeping the shares, and sets positions. */
function fit(node: LayoutCell, cols: number, rows: number, x: number, y: number): void {
  const oldCols = node.cols;
  const oldRows = node.rows;
  node.cols = cols;
  node.rows = rows;
  node.x = x;
  node.y = y;
  if (node.pane !== null) return;
  const horizontal = node.axis === "row";
  const total = horizontal ? cols : rows;
  const oldTotal = horizontal ? oldCols : oldRows;
  const gaps = node.children.length - 1;
  const room = total - gaps;
  const oldRoom = Math.max(1, oldTotal - gaps);
  let at = horizontal ? x : y;
  let used = 0;
  node.children.forEach((child, index) => {
    const last = index === node.children.length - 1;
    const share = horizontal ? child.cols : child.rows;
    const size = last ? room - used : Math.max(1, Math.round((share * room) / oldRoom));
    used += size;
    if (horizontal) fit(child, size, rows, at, y);
    else fit(child, cols, size, x, at);
    at += size + 1;
  });
}

function serialize(node: LayoutCell): string {
  const head = `${node.cols}x${node.rows},${node.x},${node.y}`;
  if (node.pane !== null) return `${head},${node.pane.slice(1)}`;
  const open = node.axis === "row" ? "{" : "[";
  const close = node.axis === "row" ? "}" : "]";
  return `${head}${open}${node.children.map(serialize).join(",")}${close}`;
}

function layoutString(node: LayoutCell): string {
  return withChecksum(serialize(node));
}

function panesOf(node: LayoutCell): number[] {
  return node.pane !== null ? [Number(node.pane.slice(1))] : node.children.flatMap(panesOf);
}

function octal(text: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(text)) {
    out += byte < 32 || byte === 0x5c ? `\\${byte.toString(8).padStart(3, "0")}` : String.fromCharCode(byte);
  }
  return out;
}

export class FakeTmux {
  windows: FakeWindow[] = [];
  panes = new Map<number, FakePane>();
  /** Everything typed into panes, by pane id ("%0"), as text. */
  keys: Record<string, string> = {};
  /** Commands received, in order. */
  log: string[] = [];
  activeWindow = 0;
  clientCols: number;
  clientRows: number;
  attached = true;
  private nextPane = 0;
  private nextWindow = 0;
  private counter = 100;
  private sessionName: string;
  readonly version: string;
  /** Set to make the server stop answering (to test deadlines). */
  silent = false;

  constructor(private options: FakeOptions) {
    this.version = options.version ?? "3.4";
    this.clientCols = options.cols ?? 80;
    this.clientRows = options.rows ?? 24;
    this.sessionName = options.sessionName ?? "anixops";
    this.makeWindow("bash");
  }

  private emit(text: string): void {
    this.options.out(text);
  }

  private line(text: string): void {
    this.emit(`${text}\r\n`);
  }

  private block(lines: string[], ok = true, flags = 1): void {
    const n = this.counter++;
    const time = 1797384000 + n;
    this.line(`%begin ${time} ${n} ${flags}`);
    for (const text of lines) this.line(text);
    this.line(`${ok ? "%end" : "%error"} ${time} ${n} ${flags}`);
  }

  private makeWindow(name: string): FakeWindow {
    const pane = this.nextPane++;
    this.panes.set(pane, { id: pane, lines: [""], cwd: "/home/user" });
    const window: FakeWindow = {
      id: this.nextWindow++,
      name,
      root: leafCell(pane, this.clientCols, this.clientRows),
      active: pane,
      zoomed: false,
    };
    this.windows.push(window);
    return window;
  }

  private window(id: string): FakeWindow | undefined {
    return this.windows.find((w) => `@${w.id}` === id);
  }

  private windowOf(pane: string): FakeWindow | undefined {
    return this.windows.find((w) => panesOf(w.root).includes(Number(pane.slice(1))));
  }

  /** What tmux prints when `tmux -CC new -A` takes over the terminal. */
  start(): void {
    // One piece, as it comes from the terminal when the server starts.
    const first = this.windows[0];
    this.capture(() => {
      this.emit(CONTROL_START);
      this.block([], true, 0);
      this.line(`%window-add @${first.id}`);
      this.line("%sessions-changed");
      this.line(`%session-changed $0 ${this.sessionName}`);
      this.pane(`%${first.active}`, "\x1b[?2004huser@host:~$ ");
    });
  }

  /** Delivers what `fn` writes as one piece. */
  private capture(fn: () => void): void {
    const out = this.options.out;
    let all = "";
    this.options = { ...this.options, out: (text) => (all += text) };
    try {
      fn();
    } finally {
      this.options = { ...this.options, out };
    }
    if (all) out(all);
  }

  /** Output a pane's program prints. */
  pane(pane: string, text: string): void {
    const state = this.panes.get(Number(pane.slice(1)));
    if (state) state.lines[state.lines.length - 1] += text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    this.line(`%output ${pane} ${octal(text)}`);
  }

  private announceLayout(window: FakeWindow): void {
    const layout = layoutString(window.root);
    this.line(`%layout-change @${window.id} ${layout} ${layout} ${window.zoomed ? "*Z" : "*"}`);
  }

  private listWindows(): string[] {
    return this.windows.map(
      (w) => `@${w.id} ${w.id === this.activeWindow ? 1 : 0} ${w.zoomed ? 1 : 0} %${w.active} ${layoutString(w.root)} ${w.name}`,
    );
  }

  /** One line the app sent. */
  receive(input: string): void {
    if (this.silent || !this.attached) return;
    const text = input.replace(/\r$/, "");
    if (text === "") {
      this.exit();
      return;
    }
    this.log.push(text);
    const [name, ...rest] = text.split(/\s+/);
    const arg = (flag: string): string | undefined => {
      const at = rest.indexOf(flag);
      return at >= 0 ? rest[at + 1] : undefined;
    };
    switch (name) {
      case "display-message": {
        const format = text.includes("#{version}")
          ? this.version
          : text.includes("cursor_x")
            ? (() => {
                const pane = this.panes.get(Number((arg("-t") ?? "%0").slice(1)));
                return pane ? `${pane.lines[pane.lines.length - 1].length} ${Math.min(pane.lines.length, this.clientRows) - 1}` : "0 0";
              })()
            : text.includes("pane_in_mode")
              ? "0"
              : "";
        // tmux older than 3.2 has no #{version}: the format expands to nothing.
        this.block([text.includes("#{version}") && this.version === "" ? "" : format]);
        return;
      }
      case "list-windows":
        this.block(this.listWindows());
        return;
      case "refresh-client": {
        const size = arg("-C");
        this.block([]);
        if (size) {
          const m = /^(\d+)x(\d+)$/.exec(size);
          if (m) {
            this.clientCols = Number(m[1]);
            this.clientRows = Number(m[2]);
            for (const w of this.windows) {
              fit(w.root, this.clientCols, this.clientRows, 0, 0);
              this.announceLayout(w);
            }
          }
        }
        return;
      }
      case "capture-pane": {
        const pane = this.panes.get(Number((arg("-t") ?? "%0").slice(1)));
        this.block(pane ? pane.lines.slice() : [], Boolean(pane));
        return;
      }
      case "split-window": {
        const target = arg("-t") ?? "%0";
        const window = this.windowOf(target);
        if (!window) return this.block(["can't find pane"], false);
        const horizontal = rest.includes("-h");
        const created = this.nextPane++;
        this.panes.set(created, { id: created, lines: [""], cwd: "/home/user" });
        const place = (parent: LayoutCell | null, node: LayoutCell): boolean => {
          if (node.pane === target) {
            const total = horizontal ? node.cols : node.rows;
            const first = Math.ceil((total - 1) / 2);
            const second = total - 1 - first;
            const a = { ...node };
            const b = leafCell(created, node.cols, node.rows);
            if (horizontal) {
              a.cols = first;
              b.cols = second;
            } else {
              a.rows = first;
              b.rows = second;
            }
            const axis = horizontal ? "row" : "col";
            if (parent && parent.axis === axis) {
              const at = parent.children.indexOf(node);
              parent.children.splice(at, 1, a, b);
            } else {
              node.axis = axis;
              node.pane = null;
              node.children = [a, b];
            }
            return true;
          }
          return node.children.some((child) => place(node, child));
        };
        place(null, window.root);
        fit(window.root, window.root.cols, window.root.rows, 0, 0);
        window.active = created;
        this.block([]);
        this.line(`%window-pane-changed @${window.id} %${created}`);
        this.announceLayout(window);
        this.pane(`%${created}`, "\x1b[?2004huser@host:~$ ");
        return;
      }
      case "send-keys": {
        const target = arg("-t") ?? "%0";
        const pane = this.panes.get(Number(target.slice(1)));
        this.block([], Boolean(pane));
        if (!pane) return;
        let typed = "";
        if (rest.includes("-H")) {
          const at = rest.indexOf("-H");
          typed = String.fromCharCode(...rest.slice(at + 1).map((h) => parseInt(h, 16)));
        } else {
          const match = /-- '((?:[^']|'\\'')*)'$/.exec(text);
          typed = match ? match[1].replace(/'\\''/g, "'") : "";
        }
        this.keys[target] = (this.keys[target] ?? "") + typed;
        this.pane(target, typed.replace(/\r/g, "\r\n") + (typed.includes("\r") ? "user@host:~$ " : ""));
        return;
      }
      case "kill-pane": {
        const target = arg("-t") ?? "";
        const window = this.windowOf(target);
        if (!window) return this.block(["can't find pane"], false);
        this.block([]);
        this.removePane(window, target);
        return;
      }
      case "kill-window": {
        const window = this.window(arg("-t") ?? "");
        if (!window) return this.block(["can't find window"], false);
        this.block([]);
        this.dropWindow(window);
        return;
      }
      case "new-window": {
        this.block([]);
        const window = this.makeWindow("bash");
        this.line(`%window-add @${window.id}`);
        this.activeWindow = window.id;
        this.line(`%session-window-changed $0 @${window.id}`);
        this.announceLayout(window);
        this.pane(`%${window.active}`, "user@host:~$ ");
        return;
      }
      case "select-pane": {
        const target = arg("-t") ?? "";
        const window = this.windowOf(target);
        this.block([], Boolean(window));
        if (window) {
          window.active = Number(target.slice(1));
          this.line(`%window-pane-changed @${window.id} ${target}`);
        }
        return;
      }
      case "select-window": {
        const window = this.window(arg("-t") ?? "");
        this.block([], Boolean(window));
        if (window) {
          this.activeWindow = window.id;
          this.line(`%session-window-changed $0 @${window.id}`);
        }
        return;
      }
      case "resize-pane":
        this.block([]);
        return;
      case "detach-client":
        this.block([]);
        this.exit();
        return;
      default:
        this.block([`parse error: unknown command: ${name}`], false);
    }
  }

  private removePane(window: FakeWindow, target: string): void {
    const drop = (node: LayoutCell): LayoutCell | null => {
      if (node.pane !== null) return node.pane === target ? null : node;
      node.children = node.children.map(drop).filter((c): c is LayoutCell => c !== null);
      if (node.children.length === 0) return null;
      if (node.children.length === 1) return node.children[0];
      return node;
    };
    const root = drop(window.root);
    if (!root) {
      this.dropWindow(window);
      return;
    }
    window.root = root;
    fit(root, this.clientCols, this.clientRows, 0, 0);
    const left = panesOf(root);
    if (!left.includes(window.active)) {
      window.active = left[0];
      this.line(`%window-pane-changed @${window.id} %${window.active}`);
    }
    this.announceLayout(window);
  }

  private dropWindow(window: FakeWindow): void {
    this.windows = this.windows.filter((w) => w !== window);
    this.line(`%window-close @${window.id}`);
    if (this.windows.length === 0) {
      this.exit();
      return;
    }
    if (this.activeWindow === window.id) {
      this.activeWindow = this.windows[0].id;
      this.line(`%session-window-changed $0 @${this.activeWindow}`);
    }
  }

  exit(): void {
    this.attached = false;
    this.emit(`%exit\r\n${CONTROL_END}`);
  }
}
