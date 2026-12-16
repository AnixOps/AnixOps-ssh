/* What TerminalView needs of tmux: the gateway side (a terminal that may run
   `tmux -CC`) and the pane side (a terminal that shows one tmux pane). */

import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import type { SessionHandle } from "../backend";
import { t } from "../i18n";
import { trailingDebounce } from "../terminalSession";
import type { ExitReason } from "./driver";
import { TmuxGateway } from "./gateway";
import { parseTmuxKey } from "./ids";
import { registerGateway, tmuxGatewayFor } from "./registry";

/** What to tell the person when control mode did not work out; null when no words are needed. */
export function endNotice(reason: ExitReason, version: string | null): string | null {
  if (reason.kind === "too-old") {
    const v = (version ?? reason.version).trim();
    return v ? t.tmuxTooOld.replace("{version}", v) : t.tmuxTooOldUnknown;
  }
  if (reason.kind === "no-response") return t.tmuxNoResponse;
  if (reason.kind === "stalled") return t.tmuxStalled;
  return null;
}

/** A dim line the host never sees. */
export function localNotice(text: string): string {
  return `\r\n\x1b[2m${text}\x1b[0m\r\n`;
}

export interface GatewayLink {
  gateway: TmuxGateway;
  dispose(): void;
}

/** Makes `terminal`'s session a possible gateway. `text` shows text in the
 *  terminal; `write` types into the session. */
export function linkGateway(options: {
  key: string;
  hostId: string | null;
  terminal: Terminal;
  text: (data: string) => void;
  write: (data: string) => void;
}): GatewayLink {
  const { key, hostId, terminal } = options;
  const gateway = new TmuxGateway(key, { text: options.text, write: options.write });
  const unregister = registerGateway(gateway, hostId);
  // A terminal that is not on screen reports a sliver of a size; start from a usual one.
  gateway.onStart(() =>
    gateway.driver?.setClientSize(terminal.cols >= 20 ? terminal.cols : 80, terminal.rows >= 5 ? terminal.rows : 24),
  );
  gateway.onEnd((reason) => {
    const note = endNotice(reason, null);
    if (note) options.text(localNotice(note));
  });
  return {
    gateway,
    dispose() {
      unregister();
      gateway.dispose();
    },
  };
}

/** Slack the pane container leaves around the text (left/top/bottom of the container class). */
const PAD_X = 4;
const PAD_Y = 8;

export interface PaneLink {
  handle: SessionHandle;
  /** The size tmux gave the pane, applied to the terminal; call it after the view changed. */
  fit(): void;
  dispose(): void;
}

/** Shows one tmux pane in `terminal`: its output is written there, keys and
 *  resizes go back to tmux. Null when the gateway is no longer in control mode. */
export function linkPane(options: {
  key: string;
  terminal: Terminal;
  fit: FitAddon;
  container: HTMLElement;
}): PaneLink | null {
  const ref = parseTmuxKey(options.key);
  const driver = ref ? tmuxGatewayFor(ref.gateway)?.driver : null;
  if (!ref || !driver) return null;
  const { terminal, container } = options;
  const pane = ref.id;

  // The whole window area, in cells, is what tmux lays its panes out in.
  const sendSize = trailingDebounce((cols: number, rows: number) => driver.setClientSize(cols, rows), 60);
  const measure = () => {
    const area = container.closest<HTMLElement>("[data-pane-area]");
    const screen = container.querySelector<HTMLElement>(".xterm-screen");
    if (!area || !screen || terminal.cols < 1 || terminal.rows < 1) return;
    const width = area.clientWidth;
    const height = area.clientHeight;
    const cw = screen.offsetWidth / terminal.cols;
    const ch = screen.offsetHeight / terminal.rows;
    if (width <= 0 || height <= 0 || !(cw > 0) || !(ch > 0)) return;
    sendSize(Math.floor((width - PAD_X * 2) / cw), Math.floor((height - PAD_Y) / ch));
  };
  const apply = () => {
    const info = driver.snapshot().panes[pane];
    if (info && (terminal.cols !== info.cols || terminal.rows !== info.rows)) terminal.resize(info.cols, info.rows);
    measure();
  };
  // fit() is how the view says "my space changed": here that means measuring, not fitting.
  options.fit.fit = apply;
  const stopSnapshot = driver.subscribe(apply);
  const area = container.closest<HTMLElement>("[data-pane-area]");
  const observer = new ResizeObserver(measure);
  if (area) observer.observe(area);

  // The size first: the history that comes with attaching is laid out for it.
  apply();
  const stopOutput = driver.attachPane(pane, (data) => {
    terminal.write(data, () => driver.ack(pane, data.length));
  });
  const handle: SessionHandle = {
    id: options.key,
    // Replies xterm.js makes to the pane's programs are tmux's business, not keys.
    write: (data) => void driver.sendInput(pane, data),
    resize: () => {},
    detach: () => {},
    close: () => driver.killPane(pane),
  };
  return {
    handle,
    fit: apply,
    dispose() {
      sendSize.cancel();
      observer.disconnect();
      stopSnapshot();
      stopOutput();
    },
  };
}

export { parseTmuxKey };
