import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Cable, CaseSensitive, ChevronDown, ChevronUp, ClipboardCopy, ClipboardPaste, Copy, Eraser, FolderOpen, History, LoaderCircle, Pencil, Regex, RotateCw, Search, SquareArrowOutUpRight, TextSelect, Unplug, WholeWord, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CompletionPopup, type PopupPlacement } from "@/components/app/CompletionPopup";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ContextMenu, type MenuEntry } from "@/components/ui/menu";
import { PasteConfirm, BroadcastBadge } from "@/components/app/PaneOverlays";
import { environmentName, environmentTone, isProduction } from "@/lib/environment";
import { TransferSheet } from "@/components/app/TransferSheet";
import { Tooltip } from "@/components/ui/tooltip";
import {
  attachSession,
  copyText,
  isVaultLocked,
  loadHosts,
  openFiles,
  openExternal,
  openSession,
  openUrl,
  pasteText,
  type FilesHandle,
  type HostEnvironment,
  type SessionEvent,
  type SessionHandle,
  type SshEngine,
} from "@/lib/backend";
import {
  beginRetry,
  decideRetry,
  nextRetry,
  nudgeRetry,
  reconnectOutput,
  retryNow,
  secondsLeft,
  type RetryPlan,
} from "@/lib/autoReconnect";
import { isSerialPermissionError } from "@/lib/serialUi";
import { requestVaultUnlock } from "@/lib/vaultUi";
import { CompletionController, type ViewState } from "@/lib/completion/controller";
import { completionPrefs, commandHistory, onCompletionPrefs } from "@/lib/completion/prefs";
import { createPathLister } from "@/lib/completion/remotePaths";
import { commandNames, loadSpec } from "@/lib/completion/specs";
import { lastLines } from "@/lib/terminalText";
import { useDrivenBy } from "@/lib/mcpDriven";
import { copyCommand, copyOutput } from "@/lib/commandActions";
import { hostKeyOf, recordDir } from "@/lib/recentDirs";
import { attachShellIntegration, type ShellIntegrationHandle } from "@/lib/shellIntegration/attach";
import { attachSessionAlerts, type SessionAlerts } from "@/lib/triggers/session";
import type { TabActivity } from "@/lib/tabStatus";
import { clearTerminalCwd, publishTerminalCwd } from "@/lib/terminalCwd";
import { ShellIntegrationLineSource } from "@/lib/shellIntegration/lineSource";
import { pasteHistory, looksLikeSecretPrompt } from "@/lib/pasteHistory";
import { openPasteHistory } from "@/lib/productivityUi";
import { pasteNeedsConfirm, type BroadcastScope, targetsFor } from "@/lib/broadcast";
import { failureText } from "@/lib/connectFailureText";
import { requestHostEdit } from "@/lib/hostEditUi";
import { t } from "@/lib/i18n";
import { duration, ease, enter, leave } from "@/lib/motion";
import { animationFrameSchedule, OutputBuffer } from "@/lib/outputBuffer";
import { onSettings, settings } from "@/lib/settings";
import { appShortcut, isMac } from "@/lib/shortcuts";
import { shortcutHint } from "@/lib/shortcutTable";
import { capabilityReply, mouseTrackingRequest, parseOsc52, sanitizeTitle, shouldOpenLink } from "@/lib/terminalInput";
import { binaryInput } from "@/lib/terminalBytes";
import { registerTerminal, terminalFor } from "@/lib/terminals";
import { disposeTerminal, liveTerminalOptions, terminalOptions, UNICODE_VERSION } from "@/lib/terminalOptions";
import { attachCommand, claimSlot, hostKeepSession, keepSessionName, reconnectDivider } from "@/lib/keepSession";
import {
  exitTitle,
  requestedLoginUser,
  RESIZE_DEBOUNCE_MS,
  TERMINAL_RESET,
  trailingDebounce,
  type SessionEnd,
} from "@/lib/terminalSession";
import { searchDecorations, terminalFont, terminalTheme, useTerminalScheme } from "@/lib/terminalTheme";
import { createTerminalTransfer } from "@/lib/terminalTransferFiles";
import { copyModeKey, copySelection as copyModeSelection, scrollTopFor, startCopyMode, type CopyBuffer, type CopyEffect, type CopyState } from "@/lib/copyMode";
import { addressOf, smartActions, smartTokenAtCell, type BufferLike, type SmartToken } from "@/lib/smartSelection";
import { requestOpenInFiles, requestQuickConnect } from "@/lib/terminalActions";
import { inlineImages } from "@/lib/terminalImages";
import { TmuxGatewayPanel } from "@/components/app/TmuxGatewayPanel";
import { linkGateway, linkPane, localNotice } from "@/lib/tmux/terminalLink";
import { parseTmuxKey } from "@/lib/tmux/ids";
import { tmuxGatewayFor, useTmuxGateway } from "@/lib/tmux/registry";
import { cn } from "@/lib/utils";

/** Font zoom stays within what stays legible and fits a window. */
const MIN_FONT_SIZE = 6;
const MAX_FONT_SIZE = 48;

/** The SSH engine a session runs on, and why. */
export interface EngineInfo {
  engine: SshEngine;
  reason: string | null;
}

/** What the remote side said about itself during one session. */
export interface SessionMeta {
  /** The window title the remote program set (OSC 0/2), sanitized. */
  remoteTitle?: string;
  /** The bell rang while the pane was not in front. */
  bell?: boolean;
  /** What the tab says at a glance: a command runs, the terminal waits, a command finished out of sight. */
  activity?: TabActivity;
  /** "Alert when this command finishes" is armed. */
  alertNext?: boolean;
}

export type SessionStatus = (
  | { state: "connecting" }
  | { state: "connected"; engine?: EngineInfo }
  /** The connection to the background daemon dropped; the session is re-attached when it is back. */
  | { state: "reconnecting" }
  | ({ state: "exited"; error?: string } & SessionEnd)
) &
  SessionMeta;

export function TerminalView({
  tabKey,
  hostId,
  sessionId,
  active,
  onStatus,
  onSession,
  onCellWidth,
  broadcast = null,
  environment = null,
  hostName = "",
  split,
}: {
  tabKey: string;
  hostId: string | null;
  /** The host's environment: production and staging get a coloured top edge, production asks before a multi-line paste. */
  environment?: HostEnvironment | null;
  hostName?: string;
  /** A live session to reattach to instead of opening a new one. */
  sessionId?: string;
  active: boolean;
  onStatus: (key: string, status: SessionStatus) => void;
  /** Reports the daemon session behind this view, so a layout can be restored. */
  onCellWidth?: (width: number) => void;
  onSession?: (key: string, sessionId: string) => void;
  /** Set while this pane receives broadcast input; shows the indicator. */
  broadcast?: BroadcastScope;
  /** One of several panes in a tab: "active" gets an accent border, "inactive"
   *  is dimmed (Windows Terminal, iTerm2). The environment then shows on the
   *  tab only, so its edge is never taken for the active pane. */
  split?: "active" | "inactive";
}) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // The pane around the terminal takes the terminal's scheme (dark by default).
  useTerminalScheme(wrapperRef);
  const controllerRef = useRef<CompletionController | null>(null);
  const [completion, setCompletion] = useState<{ view: ViewState; placement: PopupPlacement } | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const sessionRef = useRef<SessionHandle | null>(null);
  const startRef = useRef<() => void>(() => {});
  const cancelAutoRef = useRef<() => void>(() => {});
  /** The next automatic attempt, or "gaveup" once the retries ran out. */
  const [autoRetry, setAutoRetry] = useState<RetryPlan | "gaveup" | null>(null);
  const [status, setStatus] = useState<SessionStatus>({ state: "connecting" });
  /** Set while the session is over, so Enter reconnects instead of typing. */
  const endedRef = useRef(false);
  /** Set when the server ended the session asking for another account. */
  const [loginUser, setLoginUser] = useState<{ user: string; instead: string } | null>(null);
  const integrationRef = useRef<ShellIntegrationHandle | null>(null);
  /** The AI client (over MCP) that acted on this terminal in the last seconds. */
  const drivenBy = useDrivenBy(tabKey);
  /** A pane of a tmux window (control mode): no session of its own, tmux feeds it. */
  const tmuxPane = parseTmuxKey(tabKey) !== null;
  /** Set while this terminal is the gateway running `tmux -CC`. */
  const tmuxGateway = useTmuxGateway(tabKey);
  const [gatewayShown, setGatewayShown] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [results, setResults] = useState<{ index: number; count: number } | null>(null);
  const [badPattern, setBadPattern] = useState(false);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [pendingPaste, setPendingPaste] = useState<{ text: string; count: number } | null>(null);
  const productionRef = useRef(isProduction(environment));
  productionRef.current = isProduction(environment);
  const pasteRef = useRef<(text: string, all: boolean) => void>(() => {});
  /** rz/sz: output goes through it, and it takes the terminal over while a transfer runs. */
  const transfer = useMemo(createTerminalTransfer, []);
  useEffect(() => () => transfer.dispose(), [transfer]);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  /** The token under a right-click, whose actions lead the menu. */
  const [smart, setSmart] = useState<SmartToken | null>(null);
  /** The command whose prompt or output was right-clicked (shell integration). */
  const [commandHit, setCommandHit] = useState<number | null>(null);
  /** Copy mode: the keyboard cursor's box in the pane, null while it is off. */
  const [copyUi, setCopyUi] = useState<{ selecting: boolean; cursor: { left: number; top: number; width: number; height: number } | null } | null>(null);
  /** What the find bar's Enter does in copy mode: the search direction `/` or `?` chose. */
  const copyApiRef = useRef<{ active: () => boolean; redraw: () => void; searchFrom: () => void; searchDone: () => void } | null>(null);
  const copySearchBackwardRef = useRef(false);
  const copySearchRef = useRef<(forward: boolean) => void>(() => {});
  const actionsRef = useRef({ copy: () => {}, paste: () => {}, clear: () => {} });
  const metaRef = useRef<SessionMeta>({});
  const alertsRef = useRef<SessionAlerts | null>(null);
  const hostNameRef = useRef(hostName);
  hostNameRef.current = hostName;
  const statusRef = useRef<SessionStatus>({ state: "connecting" });
  const activeRef = useRef(active);
  activeRef.current = active;

  const report = useCallback(
    (next: SessionStatus) => {
      endedRef.current = next.state === "exited";
      if (endedRef.current) alertsRef.current?.ended();
      const full = { ...next, ...metaRef.current };
      statusRef.current = full;
      setStatus(full);
      onStatus(tabKey, full);
    },
    [onStatus, tabKey],
  );
  const updateMeta = useCallback(
    (patch: SessionMeta) => {
      metaRef.current = { ...metaRef.current, ...patch };
      report(statusRef.current);
    },
    [report],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;

    const terminal = new Terminal(terminalOptions(settings(), { fontFamily: terminalFont(), theme: terminalTheme() }));
    const fit = new FitAddon();
    const search = new SearchAddon();
    terminal.loadAddon(fit);
    terminal.loadAddon(search);
    // Links open with Ctrl-click (⌘-click), so a plain click still selects.
    const openLink = (event: MouseEvent, uri: string) => {
      if (shouldOpenLink(uri, event, isMac)) void openUrl(uri).catch(console.error);
    };
    const linkHover = {
      hover: () => (container.title = t.openLinkHint.replace("{key}", isMac ? "⌘" : "Ctrl")),
      leave: () => container.removeAttribute("title"),
    };
    terminal.loadAddon(new WebLinksAddon(openLink, linkHover));
    // OSC 8 hyperlinks (ls --hyperlink, gcc, systemd, delta, lazygit) follow
    // the same rule; xterm.js's default would ask with a browser dialog.
    terminal.options.linkHandler = { activate: openLink, ...linkHover };
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = UNICODE_VERSION;
    terminal.open(container);
    // The terminal end-to-end test reads the buffer it renders; never set in the app.
    const e2eTerminals = (window as { __anixopsE2eTerminals?: Map<string, Terminal> }).__anixopsE2eTerminals;
    e2eTerminals?.set(tabKey, terminal);
    // Headless test browsers have no usable WebGL, so automation uses the DOM renderer.
    // `?webgl=1` keeps WebGL under automation, for the terminal end-to-end test.
    // Ligatures need the DOM renderer too: WebGL draws each cell on its own,
    // while the browser shapes a run of text in the DOM (see index.css).
    const webglAllowed = !navigator.webdriver || new URLSearchParams(window.location.search).has("webgl");
    let webgl: WebglAddon | null = null;
    const applyRenderer = (ligatures: boolean) => {
      container.classList.toggle("terminal-ligatures", ligatures);
      if (ligatures && webgl) {
        webgl.dispose();
        webgl = null;
      } else if (!ligatures && !webgl && webglAllowed) {
        try {
          const addon = new WebglAddon();
          addon.onContextLoss(() => {
            addon.dispose();
            if (webgl === addon) webgl = null;
          });
          terminal.loadAddon(addon);
          webgl = addon;
        } catch {
          // The DOM renderer is the fallback when WebGL is unavailable.
        }
      }
    };
    applyRenderer(settings().terminalLigatures);
    // Pictures (imgcat, sixel) after the renderer, so the addon's layers sit on the screen the renderer drew.
    const images = inlineImages(terminal, settings().terminalInlineImages);
    fit.fit();
    // Output is written once per frame. The daemon protocol has no flow
    // control to pause reads, so this only coalesces (see outputBuffer.ts).
    const output = new OutputBuffer({
      write: (data, done) => terminal.write(data, done),
      schedule: animationFrameSchedule,
    });
    const searchResults = search.onDidChangeResults(({ resultIndex, resultCount }) =>
      setResults({ index: resultIndex, count: resultCount }),
    );

    // Command completion: follows what is typed and shows a list at the cursor.
    let files: FilesHandle | null = null;
    let hostNames: Promise<string[]> | null = null;
    const cursorOf = () => {
      const active = terminal.buffer.active;
      return { x: active.cursorX, y: active.cursorY, absoluteY: active.baseY + active.cursorY, cols: terminal.cols };
    };
    // Keystrokes until the host's shell reports itself through the opt-in
    // shell integration; from then on the shell's own command lines and cwd.
    const lineSource = new ShellIntegrationLineSource(() => {
      const cursor = cursorOf();
      return { x: cursor.x, y: cursor.absoluteY, cols: cursor.cols };
    });
    // Triggers, the bell, OSC 9 / 777 and the tab's status dot.
    const alerts = attachSessionAlerts(terminal, {
      tabKey,
      hostId,
      label: () => hostNameRef.current || t.localTerminal,
      attending: () => activeRef.current && document.hasFocus(),
      setMeta: updateMeta,
      canSend: () => sessionRef.current !== null && !endedRef.current,
      send: (data) => sessionRef.current?.write(data),
      theme: () => terminalTheme(),
      onSlowRule: (name) => console.warn(t.ruleSlow.replace("{name}", name)),
    });
    alertsRef.current = alerts;
    const onWindowFocus = () => activeRef.current && alerts.attend();
    window.addEventListener("focus", onWindowFocus);
    const integration = attachShellIntegration(
      terminal,
      lineSource,
      (event) => alerts.integrationEvent(event),
      { marks: settings().terminalCommandMarks, timestamps: settings().terminalTimestamps },
    );
    // The folders this host's terminals visit, for the toolbelt's recent list.
    let lastDir: string | undefined;
    lineSource.onChange(() => {
      const dir = lineSource.cwd();
      if (dir && dir !== lastDir) recordDir(hostKeyOf(hostId), (lastDir = dir));
    });
    // The files pane can follow this terminal's folder.
    const cwdOwner = Symbol("terminal");
    if (hostId) {
      // A folder comes from the integration script or a plain OSC 7 report.
      lineSource.onChange(() =>
        publishTerminalCwd(tabKey, cwdOwner, { integration: lineSource.isActive() || lineSource.cwd() !== undefined, cwd: lineSource.cwd() }),
      );
    }
    integrationRef.current = integration;
    const controller = new CompletionController({
      source: lineSource,
      hostId,
      history: commandHistory,
      deps: {
        loadSpec,
        commandNames,
        history: commandHistory,
        paths: hostId
          ? createPathLister(async () => {
              const opened = await openFiles(hostId);
              if (disposed) opened.close();
              files = opened;
              return opened;
            })
          : undefined,
        hostNames: () =>
          (hostNames ??= loadHosts()
            .then((snapshot) =>
              [...new Set(snapshot.hosts.flatMap((host) => [host.fields.alias ?? host.fields.hostname, host.name]))].filter(Boolean),
            )
            .catch(() => [])),
      },
      cursor: cursorOf,
      write: (data) => sessionRef.current?.write(data),
      enabled: () => completionPrefs().enabled,
    });
    controllerRef.current = controller;
    const stopView = controller.subscribe((view) => {
      const wrapper = wrapperRef.current;
      const screen = container.querySelector<HTMLElement>(".xterm-screen");
      if (!view.popup || !wrapper || !screen) {
        setCompletion(null);
        return;
      }
      const box = wrapper.getBoundingClientRect();
      const grid = screen.getBoundingClientRect();
      const cellW = grid.width / terminal.cols;
      const cellH = grid.height / terminal.rows;
      const lineTop = grid.top - box.top + view.cursor.y * cellH;
      const left = Math.max(8, Math.min(grid.left - box.left + view.cursor.x * cellW, box.width - 336));
      const below = box.height - (lineTop + cellH);
      const placement: PopupPlacement =
        below < 290 && lineTop > below ? { left, bottom: box.height - lineTop + 2 } : { left, top: lineTop + cellH + 2 };
      setCompletion({ view, placement });
    });
    const stopPrefs = onCompletionPrefs(() => controller.outputParsed());
    const writeParsed = terminal.onWriteParsed(() => controller.outputParsed());
    const bufferChange = terminal.buffer.onBufferChange((buffer) => controller.setAlternateScreen(buffer.type === "alternate"));
    transfer.bind({
      // Through the frame buffer, so passed-through output stays in order.
      write: (text) => output.push(text),
      send: (text) => {
        const session = sessionRef.current;
        return session?.writeAsync ? session.writeAsync(text) : session?.write(text);
      },
    });
    terminalRef.current = terminal;
    fitRef.current = fit;
    searchRef.current = search;
    // tmux control mode: this terminal may become the gateway (its output is
    // routed by the link), or it is one pane of a tmux window.
    const tmuxLink = tmuxPane
      ? null
      : linkGateway({
          key: tabKey,
          hostId,
          terminal,
          text: (data) => transfer.feed(data),
          write: (data) => sessionRef.current?.write(data),
        });
    // A deliberate detach is not undone by the next reconnect.
    let tmuxDetached = false;

    // Font zoom for this view only (Windows Terminal, iTerm2): a step from the
    // size in Settings, which Ctrl+0 / ⌘0 goes back to.
    let zoomSteps = 0;
    const zoomedSize = (base: number) => Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, base + zoomSteps));
    const zoom = (direction: 1 | -1 | 0) => {
      const base = settings().terminalFontSize;
      zoomSteps = direction === 0 ? 0 : zoomedSize(base + direction) - base;
      terminal.options.fontSize = zoomedSize(base);
      if (container.clientWidth > 0) fit.fit();
    };
    // Ctrl+wheel (⌘+wheel on macOS) zooms, instead of scrolling or zooming the page.
    const onZoomWheel = (event: WheelEvent) => {
      if (!(isMac ? event.metaKey : event.ctrlKey) || event.deltaY === 0) return;
      event.preventDefault();
      event.stopPropagation();
      zoom(event.deltaY < 0 ? 1 : -1);
    };
    container.addEventListener("wheel", onZoomWheel, { capture: true, passive: false });

    // Copy mode: a keyboard cursor over the buffer (iTerm2 Copy Mode, tmux
    // copy-mode-vi). The reducer is in lib/copyMode.ts; this applies it.
    let copy: CopyState | null = null;
    const copyBuffer = (): CopyBuffer => {
      const buffer = terminal.buffer.active;
      const cache = new Map<number, string[]>();
      return {
        length: buffer.length,
        cols: terminal.cols,
        rows: terminal.rows,
        cells(row) {
          let cells = cache.get(row);
          if (!cells) {
            const line = buffer.getLine(row);
            cells = [];
            for (let x = 0; x < terminal.cols; x += 1) {
              const cell = line?.getCell(x);
              cells.push(cell && cell.getWidth() === 0 ? "" : cell?.getChars() || " ");
            }
            cache.set(row, cells);
          }
          return cells;
        },
      };
    };
    const placeCopyCursor = () => {
      const wrapper = wrapperRef.current;
      const screen = container.querySelector<HTMLElement>(".xterm-screen");
      if (!copy || !wrapper || !screen) return setCopyUi(null);
      const box = wrapper.getBoundingClientRect();
      const grid = screen.getBoundingClientRect();
      const cellW = grid.width / terminal.cols;
      const cellH = grid.height / terminal.rows;
      const row = copy.y - terminal.buffer.active.viewportY;
      const wide = terminal.buffer.active.getLine(copy.y)?.getCell(copy.x + 1)?.getWidth() === 0;
      setCopyUi({
        selecting: copy.select !== "none",
        cursor:
          row < 0 || row >= terminal.rows
            ? null
            : { left: grid.left - box.left + copy.x * cellW, top: grid.top - box.top + row * cellH, width: cellW * (wide ? 2 : 1), height: cellH },
      });
    };
    const showCopyState = () => {
      if (!copy) return;
      const buffer = copyBuffer();
      const selection = copyModeSelection(copy, buffer);
      if (selection) terminal.select(selection.col, selection.row, selection.length);
      else terminal.clearSelection();
      const top = terminal.buffer.active.viewportY;
      const wanted = scrollTopFor(copy.y, top, terminal.rows);
      if (wanted !== top) terminal.scrollToLine(wanted);
      placeCopyCursor();
    };
    const enterCopyMode = () => {
      const buffer = copyBuffer();
      const active = terminal.buffer.active;
      const selected = terminal.hasSelection() ? terminal.getSelectionPosition() : undefined;
      // From the selection's start when there is one, else from the shell's cursor.
      copy = startCopyMode(selected ? { x: selected.start.x, y: selected.start.y } : { x: active.cursorX, y: active.baseY + active.cursorY }, buffer);
      terminal.clearSelection();
      terminal.focus();
      showCopyState();
    };
    const exitCopyMode = () => {
      if (!copy) return;
      copy = null;
      terminal.clearSelection();
      setCopyUi(null);
      terminal.focus();
    };
    const copyEffect = (effect: CopyEffect) => {
      if (effect.type === "exit") exitCopyMode();
      else if (effect.type === "copy") {
        const text = terminal.getSelection();
        if (text) {
          pasteHistory.record(text, "copy");
          void copyText(text).catch(console.error);
        }
        exitCopyMode();
      } else if (effect.type === "search") {
        copySearchBackwardRef.current = effect.direction === "backward";
        setFindOpen(true);
        window.requestAnimationFrame(() => findInputRef.current?.select());
      } else {
        // n repeats in the direction of the last search, N goes the other way.
        copySearchRef.current(copySearchBackwardRef.current === effect.reverse);
      }
    };
    copyApiRef.current = {
      active: () => copy !== null,
      redraw: showCopyState,
      // The search starts at the copy cursor: one cell is selected there for the addon to continue from.
      searchFrom: () => copy && terminal.select(copy.x, copy.y, 1),
      // The cursor moves to the match the search selected; a visual selection is redrawn from it.
      searchDone: () => {
        const found = terminal.getSelectionPosition();
        if (copy && found) copy = { ...copy, x: found.start.x, y: found.start.y };
        showCopyState();
      },
    };
    const copyViewUpdate = [terminal.onScroll(() => copy && placeCopyCursor()), terminal.onResize(() => copy && placeCopyCursor())];
    const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "AltGraph", "Dead", "Process"]);
    const copyKeyEvent = (event: KeyboardEvent) => {
      if (!copy || event.type !== "keydown") return;
      event.preventDefault();
      if (MODIFIER_KEYS.has(event.key) || event.metaKey || event.altKey) return;
      const step = copyModeKey(copy, { key: event.key, ctrl: event.ctrlKey }, copyBuffer());
      if (!step.handled) return;
      copy = step.state;
      if (step.effect) copyEffect(step.effect);
      showCopyState();
    };

    // The key the list took on keydown; its keypress and keyup are dropped too.
    let swallowed: string | null = null;
    terminal.attachCustomKeyEventHandler((event) => {
      if (copy) {
        // Copy mode takes every key, so nothing is typed on the host. The
        // app's own shortcuts (tabs, panes, the list) still work.
        const shortcut = event.type === "keydown" ? appShortcut(event) : null;
        if (shortcut === "copy-mode") {
          event.preventDefault();
          exitCopyMode();
          return false;
        }
        if (!shortcut) {
          copyKeyEvent(event);
          return false;
        }
      }
      if (event.type === "keydown") {
        if (controller.handleKey(event)) {
          event.preventDefault();
          swallowed = event.key;
          return false;
        }
      } else if (swallowed !== null && event.key === swallowed) {
        if (event.type === "keyup") swallowed = null;
        return false;
      }
      // Windows Terminal keys (a setting, on by default on Windows): Ctrl+C
      // copies when text is selected and is ^C otherwise; Ctrl+V pastes.
      if (
        !isMac &&
        event.type === "keydown" &&
        event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        !event.metaKey &&
        settings().terminalCtrlCopyPaste
      ) {
        const key = event.code === "KeyC" || event.key.toLowerCase() === "c" ? "c" : event.code === "KeyV" || event.key.toLowerCase() === "v" ? "v" : null;
        if (key === "c" && terminal.hasSelection()) {
          event.preventDefault();
          copySelection();
          terminal.clearSelection();
          return false;
        }
        if (key === "v") {
          event.preventDefault();
          actionsRef.current.paste();
          return false;
        }
      }
      const shortcut = appShortcut(event);
      if (!shortcut) return true;
      event.preventDefault();
      if (shortcut === "zoom-in" || shortcut === "zoom-out" || shortcut === "zoom-reset") {
        zoom(shortcut === "zoom-in" ? 1 : shortcut === "zoom-out" ? -1 : 0);
      } else if (shortcut === "copy") {
        const selection = terminal.getSelection();
        if (selection) {
          pasteHistory.record(selection, "copy");
          void copyText(selection);
        }
      } else if (shortcut === "paste") {
        void pasteText().then((text) => text && routePaste(text));
      } else if (shortcut === "copy-mode") {
        enterCopyMode();
      } else if (shortcut === "find") {
        setFindOpen(true);
        window.requestAnimationFrame(() => findInputRef.current?.select());
      } else if (shortcut === "clear-terminal") {
        // ⌘K on macOS: the screen and the scrollback; the prompt line stays.
        terminal.clear();
      } else if (shortcut === "prev-prompt" || shortcut === "next-prompt") {
        integration.jump(shortcut === "prev-prompt" ? "previous" : "next");
      }
      // Other shortcuts are handled by the app's window listener.
      return false;
    });
    // Broadcast: what the user types here also goes to the other panes in
    // scope. xterm's own replies to the shell arrive through onData as well,
    // so only data produced inside a key or input event is mirrored.
    let typing = false;
    let typingTimer: number | undefined;
    const markTyping = () => {
      typing = true;
      window.clearTimeout(typingTimer);
      typingTimer = window.setTimeout(() => (typing = false), 0);
    };
    const typingEvents = ["keydown", "keypress", "input", "compositionend"];
    for (const type of typingEvents) container.addEventListener(type, markTyping, true);
    const receivers = () => targetsFor(tabKey, (id) => terminalFor(id)?.connected() ?? false);
    terminal.onData((data) => {
      if (endedRef.current) {
        // Like PuTTY-style clients: Enter on an ended session starts it again.
        if (data === "\r") startRef.current();
        return;
      }
      // Typing (not xterm's own replies to the host) is held back in copy mode.
      if (copy && typing) return;
      // The pane's programs ask tmux, not this view; only typing goes through.
      if (tmuxPane && !typing) return;
      if (transfer.input(data)) return;
      controller.input(data);
      sessionRef.current?.write(data);
      if (typing) for (const id of receivers()) terminalFor(id)?.write(data);
    });
    // Mouse reports in the original X10 encoding (Vim, mc and others that do
    // not ask for SGR) arrive as binary; they go to this pane only.
    const binary = terminal.onBinary((data) => {
      if (endedRef.current || transfer.input(data)) return;
      sessionRef.current?.write(binaryInput(data));
    });
    // "Let programs use the mouse" off: requests to turn on mouse tracking are
    // dropped, so a click always selects. The last one is remembered, to be
    // applied if the setting is turned back on while the program runs.
    let requestedMouse: number | null = null;
    let localMouseWrites = 0;
    const mouseOn = terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      const request = mouseTrackingRequest(params);
      if (request.mode === null) return false;
      if (localMouseWrites === 0) requestedMouse = request.mode;
      return request.only && !settings().terminalMouseReporting;
    });
    const mouseOff = terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      if (localMouseWrites === 0 && mouseTrackingRequest(params).mode !== null) requestedMouse = null;
      return false;
    });
    const writeMouseMode = (sequence: string) => {
      localMouseWrites += 1;
      terminal.write(sequence, () => (localMouseWrites -= 1));
    };
    let mouseReporting = settings().terminalMouseReporting;
    const stopMouseSetting = onSettings((next) => {
      if (next.terminalMouseReporting === mouseReporting) return;
      mouseReporting = next.terminalMouseReporting;
      if (!mouseReporting && terminal.modes.mouseTrackingMode !== "none") writeMouseMode("\x1b[?1000l");
      else if (mouseReporting && requestedMouse !== null) writeMouseMode(`\x1b[?${requestedMouse}h`);
    });
    const pasteEverywhere = (text: string, all: boolean) => {
      terminal.paste(text);
      if (all) for (const id of receivers()) terminalFor(id)?.paste(text);
      terminal.focus();
    };
    pasteRef.current = pasteEverywhere;
    // One pane: ask before a multi-line paste the shell would run line by
    // line (no bracketed paste), unless that was turned off.
    const singleNeedsConfirm = (text: string) =>
      pasteNeedsConfirm(text, 0, {
        bracketedPaste: terminal.modes.bracketedPasteMode,
        warnMultiline: settings().terminalWarnMultilinePaste,
        production: productionRef.current,
      });
    // What the person pastes is kept in the paste history, except at a
    // password prompt (the cursor line asks for a secret).
    const recordPaste = (text: string) => {
      const buffer = terminal.buffer.active;
      const line = buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) ?? "";
      pasteHistory.record(text, "paste", { secret: looksLikeSecretPrompt(line) });
    };
    function routePaste(text: string) {
      if (copy) return;
      recordPaste(text);
      const count = receivers().length;
      if (count === 0 ? singleNeedsConfirm(text) : pasteNeedsConfirm(text, count)) setPendingPaste({ text, count });
      else if (count === 0) terminal.paste(text);
      else pasteEverywhere(text, true);
    }
    const onPaste = (event: ClipboardEvent) => {
      if (copy) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const text = event.clipboardData?.getData("text") ?? "";
      if (!text) return;
      if (receivers().length === 0 && !singleNeedsConfirm(text)) {
        recordPaste(text);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      routePaste(text);
    };
    container.addEventListener("paste", onPaste, true);

    const copySelection = () => {
      const selection = terminal.getSelection();
      if (selection) {
        pasteHistory.record(selection, "copy");
        void copyText(selection).catch(console.error);
      }
    };
    actionsRef.current = {
      copy: copySelection,
      paste: () => void pasteText().then((text) => text && routePaste(text)),
      clear: () => terminal.clear(),
    };
    // Copy on select: once the mouse is released, not on every move of a drag.
    const onMouseUp = (event: MouseEvent) => {
      if (event.button === 0 && settings().terminalCopyOnSelect && terminal.hasSelection()) copySelection();
    };
    container.addEventListener("mouseup", onMouseUp);
    // Right-click: the menu, or (as in PuTTY and Windows Terminal) copy the
    // selection if there is one and paste otherwise.
    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      // A program that has the mouse (mc, Vim, tmux menus) gets the right
      // button; Shift-right-click still opens ours, as in Windows Terminal.
      if (terminal.modes.mouseTrackingMode !== "none" && !event.shiftKey && !(isMac && event.altKey)) return;
      if (settings().terminalRightClick === "paste") {
        if (terminal.hasSelection()) {
          copySelection();
          terminal.clearSelection();
        } else actionsRef.current.paste();
      } else setMenuAt({ x: event.clientX, y: event.clientY });
    };
    container.addEventListener("contextmenu", onContextMenu);

    // Smart selection (iTerm2): a quadruple click selects the token under the
    // pointer; a right-click on one adds its actions to the menu. Ctrl-click
    // stays the link's, double and triple click stay word and line.
    const bufferLike = (): BufferLike => terminal.buffer.active;
    const tokenAt = (event: MouseEvent) => {
      const screen = container.querySelector<HTMLElement>(".xterm-screen");
      if (!screen) return null;
      const grid = screen.getBoundingClientRect();
      const col = Math.floor((event.clientX - grid.left) / (grid.width / terminal.cols));
      const line = Math.floor((event.clientY - grid.top) / (grid.height / terminal.rows));
      if (col < 0 || col >= terminal.cols || line < 0 || line >= terminal.rows) return null;
      return smartTokenAtCell(bufferLike(), col, terminal.buffer.active.viewportY + line, terminal.cols);
    };
    const onSmartClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.detail !== 4) return;
      if (terminal.modes.mouseTrackingMode !== "none" && !event.shiftKey) return;
      const hit = tokenAt(event);
      if (!hit) return;
      terminal.select(hit.selection.col, hit.selection.row, hit.selection.length);
      if (settings().terminalCopyOnSelect) copySelection();
    };
    container.addEventListener("mouseup", onSmartClick);
    const smartMenu = (event: MouseEvent) => {
      // The command under the pointer, for "copy this command's output".
      const grid = container.querySelector<HTMLElement>(".xterm-screen")?.getBoundingClientRect();
      const row = grid ? Math.floor((event.clientY - grid.top) / (grid.height / terminal.rows)) : -1;
      setCommandHit(row >= 0 && row < terminal.rows ? integration.commandAtLine(terminal.buffer.active.viewportY + row) : null);
      // Selected text keeps the plain menu (its Copy is the selection's).
      if (terminal.hasSelection() || settings().terminalRightClick === "paste") return setSmart(null);
      if (terminal.modes.mouseTrackingMode !== "none" && !event.shiftKey && !(isMac && event.altKey)) return setSmart(null);
      const hit = tokenAt(event);
      if (hit) terminal.select(hit.selection.col, hit.selection.row, hit.selection.length);
      setSmart(hit?.token ?? null);
    };
    container.addEventListener("contextmenu", smartMenu, true);

    // XTGETTCAP: Neovim and others ask whether 24-bit colour and undercurl work.
    const capabilities = terminal.parser.registerDcsHandler({ intermediates: "+", final: "q" }, (data) => {
      terminal.input(capabilityReply(data), false);
      return true;
    });
    // OSC 52: remote programs (tmux, Vim) may write the clipboard, never read it.
    const osc52 = terminal.parser.registerOscHandler(52, (data) => {
      if (settings().terminalOsc52) {
        const text = parseOsc52(data);
        if (text !== null) void copyText(text).catch(console.error);
      }
      return true;
    });
    const titleChange = terminal.onTitleChange((title) => updateMeta({ remoteTitle: sanitizeTitle(title) || undefined }));
    // The view fits at once; the session hears the size once dragging
    // settles, so the remote app redraws once instead of on every frame.
    const sendResize = trailingDebounce(
      (cols: number, rows: number) => sessionRef.current?.resize(cols, rows),
      RESIZE_DEBOUNCE_MS,
    );
    terminal.onResize(({ cols, rows }) => sendResize(cols, rows));

    // Automatic reconnect: a lost connection is retried with backoff, but
    // only after a session that was open, and never past a question the
    // user had to answer (password, passphrase, host key).
    let everConnected = false;
    // Keep session: the tmux/screen name stays with this view across reconnects.
    const keepSlot = hostId ? claimSlot(hostId) : null;
    let connectedAt: number | undefined;
    let generation = 0;
    let closing = false;
    let plan: RetryPlan | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopTimer = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const schedule = (next: RetryPlan) => {
      plan = next;
      stopTimer();
      setAutoRetry(next);
      timer = setTimeout(() => {
        timer = undefined;
        runStart(true);
      }, Math.max(0, next.dueAt - Date.now()));
    };
    const onEnded = (end: SessionEnd & { error?: string }, prompted: boolean) => {
      const decision = decideRetry(end, {
        enabled: settings().terminalAutoReconnect && !closing,
        remote: hostId !== null,
        wasConnected: everConnected,
        prompted,
      });
      if (!decision.retry) {
        plan = null;
        setAutoRetry(null);
        return;
      }
      const now = Date.now();
      // A session that held for a while starts a fresh chain; one that dropped
      // again at once keeps counting, so a flapping link still backs off.
      const stable = connectedAt !== undefined && now - connectedAt >= 10_000;
      const next = plan && !stable ? nextRetry(plan, now) : beginRetry(now);
      if (next) schedule(next);
      else {
        plan = null;
        setAutoRetry("gaveup");
      }
    };
    const onOnline = () => {
      if (plan && timer !== undefined) schedule(nudgeRetry(Date.now()));
    };
    const onVisible = () => {
      if (document.visibilityState === "visible" && plan && timer !== undefined) schedule(retryNow(plan, Date.now()));
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    cancelAutoRef.current = () => {
      stopTimer();
      plan = null;
      setAutoRetry(null);
    };

    // Only the first start may reattach; "Reconnect" opens a fresh session.
    let reattach = sessionId;
    const start = () => {
      const mine = ++generation;
      const current = () => !disposed && !closing && mine === generation;
      metaRef.current = {};
      setLoginUser(null);
      report({ state: "connecting" });
      // A session reattached after a reload replays old output, which may hold
      // half of a control mode stream: only a session started now is a gateway.
      const gatewayLive = reattach === undefined;
      let opened = false;
      let connected = false;
      let exited = false;
      connectedAt = undefined;
      let prompted = false;
      const kept = hostId && !reattach ? hostKeepSession(hostId) : "off";
      const attach = kept === "tmux-cc" && tmuxDetached ? "off" : kept;
      const feed = (data: string) => {
        if (tmuxLink && gatewayLive) tmuxLink.gateway.feed(data);
        else transfer.feed(data);
      };
      const reconnect = everConnected && hostId && !reattach
        ? reconnectOutput((confirmed) => terminal.write("\r\n" + reconnectDivider(new Date(), attach, confirmed)), feed)
        : null;
      const up = () => {
        connected = true;
        everConnected = true;
        connectedAt = Date.now();
        setAutoRetry(null);
      };
      // Known once the session is open; the first output may come sooner.
      let engine: EngineInfo | undefined;
      // The end of this session's output, read once it exits.
      let tail = "";
      const onEvent = (event: SessionEvent) => {
        if (!current()) return;
        if (event.kind === "prompted") {
          // Only this open's channel can mark it. An open rejection may
          // reach the web view before its final channel notification.
          prompted = true;
          if (exited && timer !== undefined) cancelAutoRef.current();
          return;
        }
        if (exited) return;
        if (event.kind === "data") {
          tail = (tail + event.data).slice(-512);
          if (reconnect) reconnect.data(event.data);
          else feed(event.data);
          // Output (including a startup error) can arrive before open settles.
          if (opened && !connected && tail) {
            up();
            report({ state: "connected", engine });
          }
        } else if (event.kind === "reconnecting") {
          report({ state: "reconnecting" });
        } else if (event.kind === "resumed") {
          up();
          report({ state: "connected", engine });
          // The view may have been resized while the link was down.
          sessionRef.current?.resize(terminal.cols, terminal.rows);
        } else {
          exited = true;
          reconnect?.ended();
          tmuxLink?.gateway.reset();
          transfer.cancel();
          sessionRef.current = null;
          // Only what this session printed last: a cloud image's "log in
          // as debian" note is the whole output before the exit.
          setLoginUser(requestedLoginUser(tail));
          report({ state: "exited", code: event.code, reason: event.reason, signal: event.signal });
          onEnded({ code: event.code, reason: event.reason, signal: event.signal }, prompted);
        }
      };
      const attaching = reattach;
      reattach = undefined;
      // The size the session is opened with; the view may change it before the session is up.
      const openedCols = terminal.cols;
      const openedRows = terminal.rows;
      (attaching
        ? attachSession(attaching, onEvent)
        : openSession(hostId, terminal.cols, terminal.rows, onEvent)
      )
        .then((session) => {
          if (!current()) {
            // A session nobody ever saw is closed. A live one is left alone:
            // the next view's own attach replaces this one's.
            if (!attaching) session.close();
          } else if (!exited) {
            opened = true;
            sessionRef.current = session;
            reconnect?.opened(session.engine);
            onSession?.(tabKey, session.id);
            // A resize while the session was still opening had nobody to go to
            // (the sidebar folding away on connect is one): catch up, or the shell
            // wraps its command line at the old width.
            if (!attaching && (terminal.cols !== openedCols || terminal.rows !== openedRows)) session.resize(terminal.cols, terminal.rows);
            // Enter the multiplexer on a fresh shell (a reattached one is
            // already there). Typed once per shell, never replayed input.
            if (attach !== "off" && keepSlot) {
              session.write(attachCommand(attach, keepSessionName(keepSlot.slot)));
            }
            if (session.engine) engine = { engine: session.engine, reason: session.engineReason ?? null };
            if (attaching) {
              // The replay was produced for whatever size the session had.
              session.resize(terminal.cols, terminal.rows);
            }
            // Built-in SSH confirms a shell. A launched PTY also needs output.
            if (!connected && (attaching || session.engine === "russh" || tail)) {
              up();
              report({ state: "connected", engine });
            }
          }
        })
        .catch((reason) => {
          if (!current() || exited) return;
          exited = true;
          reconnect?.ended();
          if (isVaultLocked(reason)) requestVaultUnlock();
          report({ state: "exited", code: null, error: String(reason) });
          onEnded({ code: null, error: String(reason) }, prompted);
        });
    };
    const unregister = registerTerminal(tabKey, {
      send(text, run) {
        terminal.paste(text);
        if (run) {
          controller.input("\r");
          sessionRef.current?.write("\r");
        }
        terminal.focus();
      },
      write: (data) => sessionRef.current?.write(data),
      readText(maxLines) {
        const buffer = terminal.buffer.active;
        return lastLines(buffer, buffer.baseY + buffer.cursorY, maxLines);
      },
      paste: (text) => terminal.paste(text),
      pasteChecked: (text) => routePaste(text),
      bracketedPaste: () => terminal.modes.bracketedPasteMode,
      connected: () => sessionRef.current !== null,
      focus: () => terminal.focus(),
      setAlertNext: (on) => alerts.setAlertNext(on),
      toggleCopyMode: () => (copy ? exitCopyMode() : enterCopyMode()),
      commands: integration,
      startTmux() {
        const session = sessionRef.current;
        if (!tmuxLink || !session || tmuxLink.gateway.active) return false;
        // Typing the command into a running program would send it there.
        if (integrationRef.current?.running() || terminal.buffer.active.type === "alternate") {
          output.push(localNotice(t.tmuxBusy));
          return false;
        }
        tmuxDetached = false;
        session.write(attachCommand("tmux-cc", keepSlot ? keepSessionName(keepSlot.slot) : "anixops"));
        return true;
      },
      tmuxActive: () => Boolean(tmuxLink?.gateway.active),
      detachTmux() {
        tmuxDetached = true;
        tmuxLink?.gateway.detach();
      },
      busy() {
        if (!sessionRef.current) return null;
        // The gateway is only the pipe: its windows are the tabs that matter.
        if (tmuxLink?.gateway.active) return null;
        const command = integrationRef.current?.running();
        if (command) return command.length > 40 ? `${command.slice(0, 39)}…` : command;
        // vim, htop, less, tmux: the alternate screen means a program owns the terminal.
        return terminal.buffer.active.type === "alternate" ? "" : null;
      },
      close() {
        closing = true;
        stopTimer();
        sessionRef.current?.close();
        sessionRef.current = null;
      },
    });
    const runStart = (auto: boolean) => {
      stopTimer();
      if (!auto) {
        plan = null;
        setAutoRetry(null);
      }
      // Undo modes the old session left on (alternate screen, mouse
      // reporting, bracketed paste) before the new one starts.
      output.flush();
      // A failed automatic attempt should not add another blank line.
      terminal.write(TERMINAL_RESET + (everConnected && hostId ? "" : "\r\n"), () => {
        // xterm parses writes in order. Clear the old shell's state after
        // its last OSC reports and before the new session's first output.
        if (!disposed) integration.resetSession();
      });
      start();
      if (!auto && activeRef.current) terminal.focus();
    };
    startRef.current = () => runStart(false);
    const paneLink = tmuxPane ? linkPane({ key: tabKey, terminal, fit, container }) : null;
    if (paneLink) {
      sessionRef.current = paneLink.handle;
      report({ state: "connected" });
    } else if (tmuxPane) {
      // The gateway is gone already; the tab goes with it.
      report({ state: "exited", code: null, reason: "disconnected" });
    } else start();

    const observer = new ResizeObserver(() => {
      if (container.clientWidth > 0 && container.clientHeight > 0) fit.fit();
    });
    observer.observe(container);
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    const updateTheme = () => (terminal.options.theme = terminalTheme());
    scheme.addEventListener("change", updateTheme);
    const stopSettings = onSettings((next) => {
      terminal.options.fontSize = zoomedSize(next.terminalFontSize);
      Object.assign(terminal.options, liveTerminalOptions(next, terminalFont()));
      applyRenderer(next.terminalLigatures);
      images.apply(next.terminalInlineImages);
      integration.display({ marks: next.terminalCommandMarks, timestamps: next.terminalTimestamps });
      updateTheme();
      if (container.clientWidth > 0) fit.fit();
    });

    return () => {
      disposed = true;
      paneLink?.dispose();
      tmuxLink?.dispose();
      keepSlot?.release();
      transfer.cancel();
      transfer.bind(null);
      stopTimer();
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
      cancelAutoRef.current = () => {};
      unregister();
      stopView();
      stopPrefs();
      integration.dispose();
      if (hostId) clearTerminalCwd(tabKey, cwdOwner);
      integrationRef.current = null;
      writeParsed.dispose();
      searchResults.dispose();
      output.dispose();
      bufferChange.dispose();
      controller.dispose();
      controllerRef.current = null;
      (files as FilesHandle | null)?.close();
      setCompletion(null);
      for (const type of typingEvents) container.removeEventListener(type, markTyping, true);
      container.removeEventListener("paste", onPaste, true);
      container.removeEventListener("mouseup", onMouseUp);
      container.removeEventListener("contextmenu", onContextMenu);
      container.removeEventListener("contextmenu", smartMenu, true);
      container.removeEventListener("mouseup", onSmartClick);
      for (const listener of copyViewUpdate) listener.dispose();
      copyApiRef.current = null;
      copy = null;
      setCopyUi(null);
      container.removeEventListener("wheel", onZoomWheel, { capture: true });
      osc52.dispose();
      capabilities.dispose();
      binary.dispose();
      mouseOn.dispose();
      mouseOff.dispose();
      stopMouseSetting();
      titleChange.dispose();
      window.removeEventListener("focus", onWindowFocus);
      alerts.dispose();
      alertsRef.current = null;
      window.clearTimeout(typingTimer);
      sendResize.cancel();
      scheme.removeEventListener("change", updateTheme);
      stopSettings();
      observer.disconnect();
      // Detach only: ending the session is closeTab's job, so that a reload
      // (or this effect re-running) leaves it running in the daemon.
      sessionRef.current?.detach();
      sessionRef.current = null;
      e2eTerminals?.delete(tabKey);
      images.dispose();
      disposeTerminal(terminal);
      terminalRef.current = null;
    };
  }, [hostId, onSession, report, sessionId, tabKey, transfer, updateMeta]);

  useEffect(() => {
    if (!active) return;
    if (document.hasFocus()) alertsRef.current?.attend();
    const frame = window.requestAnimationFrame(() => {
      fitRef.current?.fit();
      terminalRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, updateMeta]);

  // A different font or zoom changes the pixel budget for 80 columns.
  // Observe only the focused terminal. Measuring must never restart a session.
  useEffect(() => {
    const terminal = terminalRef.current;
    const screen = terminal?.element?.querySelector(".xterm-screen");
    if (!active || !terminal || !screen || !onCellWidth) return;
    const observer = new ResizeObserver(() => {
      const width = screen.getBoundingClientRect().width;
      if (width > 0 && terminal.cols > 0) onCellWidth(Math.round((width / terminal.cols) * 10) / 10);
    });
    observer.observe(screen);
    return () => observer.disconnect();
  }, [active, hostId, sessionId, onCellWidth]);

  // The badge strip changes the usable height.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => fitRef.current?.fit());
    return () => window.cancelAnimationFrame(frame);
  }, [broadcast]);

  // The gateway terminal, when shown, echoes the control stream (for debugging).
  useEffect(() => {
    const gateway = tmuxGatewayFor(tabKey);
    if (gateway) gateway.debug = gatewayShown;
    return () => {
      if (gateway) gateway.debug = false;
    };
  }, [gatewayShown, tabKey, tmuxGateway !== null]);

  const find = (forward: boolean, incremental = false) => {
    const search = searchRef.current;
    if (!search) return;
    if (!query) {
      search.clearDecorations();
      setResults(null);
      setBadPattern(false);
      return;
    }
    const options = { caseSensitive, wholeWord, regex, incremental, decorations: searchDecorations() };
    try {
      setBadPattern(false);
      if (forward) search.findNext(query, options);
      else search.findPrevious(query, options);
    } catch {
      // An unfinished regular expression while typing.
      setBadPattern(true);
      setResults(null);
    }
  };

  // Copy mode searches from the keyboard cursor and moves it to the match.
  copySearchRef.current = (forward) => {
    const api = copyApiRef.current;
    if (!api?.active() || !query) return;
    api.searchFrom();
    find(forward);
    api.searchDone();
  };

  // Highlights follow the text and the toggles as they change.
  useEffect(() => {
    if (!findOpen) return;
    find(true, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findOpen, query, caseSensitive, wholeWord, regex]);

  const closeFind = () => {
    setFindOpen(false);
    setResults(null);
    searchRef.current?.clearDecorations();
    // In copy mode the incremental match is let go: the cursor and its selection come back.
    copyApiRef.current?.redraw();
    terminalRef.current?.focus();
  };

  const closeMenu = useCallback(() => {
    setMenuAt(null);
    setSmart(null);
    setCommandHit(null);
    terminalRef.current?.focus();
  }, []);
  /** What the token under the right-click offers (iTerm2's smart selection actions). */
  const smartItems: MenuEntry[] = (() => {
    if (!smart) return [];
    const copyLabel = { url: t.smartCopyLink, path: t.smartCopyPath, ipv4: t.smartCopyAddress, ipv6: t.smartCopyAddress, hostport: t.smartCopyAddress }[smart.kind as string] ?? t.smartCopyToken;
    const address = addressOf(smart);
    const entries: MenuEntry[] = [];
    for (const action of smartActions(smart)) {
      if (action === "open-url") {
        entries.push({ key: "smart-open", label: t.smartOpenLink, icon: <SquareArrowOutUpRight />, onSelect: () => void openUrl(smart.text).catch(console.error) });
      } else if (action === "open-in-files") {
        // Only a remote host has a files pane.
        if (hostId) entries.push({ key: "smart-files", label: t.smartOpenInFiles, icon: <FolderOpen />, onSelect: () => requestOpenInFiles(tabKey, smart.text) });
      } else if (action === "quick-connect" && address) {
        const target = { user: null, host: address.host, port: address.port ?? 22 };
        entries.push({
          key: "smart-connect",
          label: t.smartQuickConnect.replace("{target}", `${address.host}${address.port ? `:${address.port}` : ""}`),
          icon: <Cable />,
          onSelect: () => requestQuickConnect(target),
        });
      } else if (action === "copy") {
        entries.push({ key: "smart-copy", label: copyLabel, icon: <Copy />, onSelect: () => void copyText(smart.text).catch(console.error) });
      }
    }
    return entries.length > 0 ? [...entries, "separator"] : [];
  })();
  /** What a right-click inside a command's prompt or output offers (iTerm2 marks). */
  const commandItems: MenuEntry[] = (() => {
    const commands = terminalFor(tabKey)?.commands;
    if (commandHit === null || !commands) return [];
    return [
      "separator",
      { key: "cmd-output", label: t.commandCopyOutput, icon: <ClipboardCopy />, onSelect: () => void copyOutput(commands, commandHit).catch(console.error) },
      { key: "cmd-select", label: t.commandSelectOutput, icon: <TextSelect />, onSelect: () => void commands.selectOutput(commandHit) },
      { key: "cmd-copy", label: t.commandCopy, icon: <Copy />, onSelect: () => void copyCommand(commands, commandHit).catch(console.error) },
      "separator",
    ];
  })();
  const menuItems: MenuEntry[] = [
    ...smartItems,
    {
      key: "copy",
      label: t.copy,
      icon: <Copy />,
      shortcut: shortcutHint("copy"),
      disabled: !terminalRef.current?.hasSelection(),
      onSelect: () => actionsRef.current.copy(),
    },
    {
      key: "paste",
      label: t.paste,
      icon: <ClipboardPaste />,
      shortcut: shortcutHint("paste"),
      onSelect: () => actionsRef.current.paste(),
    },
    {
      key: "paste-history",
      label: t.pasteHistory,
      icon: <History />,
      shortcut: shortcutHint("paste-history"),
      onSelect: openPasteHistory,
    },
    {
      key: "select-all",
      label: t.selectAll,
      icon: <TextSelect />,
      onSelect: () => terminalRef.current?.selectAll(),
    },
    ...commandItems,
    {
      key: "find",
      label: t.find,
      icon: <Search />,
      shortcut: shortcutHint("find", "terminal"),
      onSelect: () => {
        setFindOpen(true);
        window.requestAnimationFrame(() => findInputRef.current?.select());
      },
    },
    "separator",
    { key: "clear", label: t.clearTerminal, icon: <Eraser />, onSelect: () => actionsRef.current.clear() },
  ];

  const tone = environmentTone(environment);
  return (
    <div ref={wrapperRef} className="relative h-full min-w-0 flex-1 bg-bg">
      {/* Broadcasting reserves a strip below the text for its badge. */}
      {/* `isolate`: xterm's layers carry z-indexes up to 10 (its transparent
          link layer covers the whole screen); kept inside their own stacking
          context, every card below (session ended, reconnecting, paste) sits
          above them and gets its clicks. */}
      <div
        ref={containerRef}
        className={cn(
          "absolute right-0 isolate",
          // A tmux pane sits tight: the window's cells are counted across all of them.
          tmuxPane ? "top-1 left-1" : tmuxGateway ? "top-12 left-3" : "top-2 left-3",
          broadcast ? "bottom-9" : tmuxPane ? "bottom-1" : "bottom-2",
        )}
      />
      {tmuxGateway && (
        <TmuxGatewayPanel
          snapshot={tmuxGateway.snapshot}
          showTerminal={gatewayShown}
          onToggleTerminal={() => setGatewayShown((shown) => !shown)}
          onDetach={() => terminalFor(tabKey)?.detachTmux?.()}
        />
      )}
      {broadcast && <BroadcastBadge scope={broadcast} />}
      {split === "inactive" && <div aria-hidden data-pane-dim className="pointer-events-none absolute inset-0 z-sticky bg-bg/40" />}
      {split === "active" && (
        <div aria-hidden data-pane-active className="pointer-events-none absolute inset-0 z-sticky ring-2 ring-(--accent) ring-inset" />
      )}
      {tone && !split && (
        <div
          role="img"
          aria-label={t.envBadgeAria.replace("{env}", environmentName(environment!))}
          data-env-edge={environment}
          className={cn("pointer-events-none absolute inset-x-0 top-0 z-sticky h-1", tone === "danger" ? "bg-danger" : "bg-warning")}
        />
      )}
      {copyUi?.cursor && (
        <div
          aria-hidden
          data-copy-cursor
          style={copyUi.cursor}
          className="pointer-events-none absolute z-sticky rounded-xs bg-(--accent) opacity-60 ring-1 ring-(--accent)"
        />
      )}
      <AnimatePresence>
        {copyUi && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 z-dropdown flex justify-start px-4">
            <motion.div
              role="status"
              data-copy-mode-pill
              aria-label={t.copyModeAria}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0, transition: enter }}
              exit={{ opacity: 0, y: 6, transition: leave }}
              className="min-w-0 max-w-full truncate rounded-sm bg-bg-elevated px-2.5 py-1 text-callout font-medium text-label-1 shadow-2 ring-1 ring-separator"
            >
              {copyUi.selecting ? t.copyModePillSelecting : t.copyModePill}
            </motion.div>
          </div>
        )}
      </AnimatePresence>
      <ContextMenu
        label={t.terminalMenu}
        at={menuAt}
        items={menuItems}
        onClose={closeMenu}
      />
      {pendingPaste && (
        <PasteConfirm
          count={pendingPaste.count}
          lines={pendingPaste.text.split(/\r\n|\r|\n/).filter(Boolean).length}
          production={isProduction(environment) ? hostName : undefined}
          onChoose={(all) => {
            const { text } = pendingPaste;
            setPendingPaste(null);
            if (all !== null) pasteRef.current(text, all);
            else terminalRef.current?.focus();
          }}
        />
      )}

      <TransferSheet transfer={transfer} />

      {completion?.view.popup && (
        <CompletionPopup
          popup={completion.view.popup}
          placement={completion.placement}
          onHover={(index) => controllerRef.current?.highlight(index)}
          onPick={(index) => {
            const item = completion.view.popup?.items[index];
            if (item) controllerRef.current?.accept(item);
            terminalRef.current?.focus();
          }}
        />
      )}

      {drivenBy !== null && (
        <div className="absolute top-3 right-4 z-dropdown">
          <Tooltip label={t.mcpDrivenBy.replace("{client}", drivenBy || t.mcpUnknownClient)}>
            <span
              role="img"
              aria-label={t.mcpDrivenBy.replace("{client}", drivenBy || t.mcpUnknownClient)}
              data-mcp-driven
              className="block size-2 rounded-full bg-(--accent) ring-4 ring-(--accent)/20"
            />
          </Tooltip>
        </div>
      )}

      <AnimatePresence>
      {findOpen && (
        <motion.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0, transition: { duration: duration.toggle, ease: ease.emphasized } }}
          exit={{ opacity: 0, y: -6, transition: leave }}
          style={{ right: drivenBy !== null ? "2.25rem" : "1rem" }}
          onKeyDown={(event) => event.key === "Escape" && closeFind()}
          className="material-bar absolute top-3 z-dropdown flex items-center gap-1 rounded-sm p-1 shadow-2 ring-1 ring-separator"
        >
          <Input
            ref={findInputRef}
            // Focus on mount: the shortcut's requestAnimationFrame can run before
            // the bar renders, and keys typed then would reach the shell.
            autoFocus
            onFocus={(event) => event.currentTarget.select()}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && copyApiRef.current?.active()) {
                // `/` searches forward, `?` backward; Shift+Enter turns it round. The bar closes, the cursor sits on the match.
                copySearchRef.current(copySearchBackwardRef.current === event.shiftKey);
                closeFind();
              } else if (event.key === "Enter") find(!event.shiftKey);
            }}
            placeholder={t.find}
            aria-label={t.find}
            aria-invalid={badPattern || undefined}
            className={cn("h-7 w-44", badPattern && "text-danger")}
          />
          <ToggleButton label={t.findCaseSensitive} on={caseSensitive} onClick={() => setCaseSensitive((on) => !on)}>
            <CaseSensitive />
          </ToggleButton>
          <ToggleButton label={t.findWholeWord} on={wholeWord} onClick={() => setWholeWord((on) => !on)}>
            <WholeWord />
          </ToggleButton>
          <ToggleButton label={t.findRegex} on={regex} onClick={() => setRegex((on) => !on)}>
            <Regex />
          </ToggleButton>
          <span aria-live="polite" className="min-w-12 px-1 text-center text-callout tabular-nums text-label-2">
            {findCount(query, results)}
          </span>
          <IconButton label={t.findPrevious} onClick={() => find(false)}>
            <ChevronUp />
          </IconButton>
          <IconButton label={t.findNext} onClick={() => find(true)}>
            <ChevronDown />
          </IconButton>
          <IconButton label={t.closeFind} onClick={closeFind}>
            <X />
          </IconButton>
        </motion.div>
      )}
      </AnimatePresence>

      <AnimatePresence>
      {status.state === "reconnecting" && (
        <div className="pointer-events-none absolute inset-x-0 bottom-6 flex justify-center px-4">
          <motion.div
            role="status"
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1, transition: enter }}
            exit={{ opacity: 0, y: 8, transition: leave }}
            className="flex items-center gap-2 rounded-md bg-bg-elevated px-3 py-2 shadow-3"
          >
            <LoaderCircle
              className="size-4 shrink-0 animate-spin text-label-2 motion-reduce:animate-none"
              strokeWidth={1.5}
            />
            <p className="text-callout font-medium text-label-1">{t.reconnecting}</p>
          </motion.div>
        </div>
      )}
      </AnimatePresence>

      <AnimatePresence>
      {status.state === "exited" && (
        <div className="pointer-events-none absolute inset-x-0 bottom-6 flex justify-center px-4">
          <motion.div
            role="status"
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1, transition: enter }}
            exit={{ opacity: 0, y: 8, transition: leave }}
            className="pointer-events-auto flex max-w-xl flex-wrap items-center gap-3 rounded-md bg-bg-elevated px-4 py-3 shadow-3"
          >
            <Unplug className="size-5 shrink-0 text-label-2" strokeWidth={1.5} />
            {/* The words keep 12rem; the buttons wrap under them in a narrow pane. */}
            <div className="min-w-0 grow basis-48">
              {status.error && !isSerialPermissionError(status.error) ? (
                <ConnectFailureText error={status.error} />
              ) : loginUser ? (
                <>
                  <p className="text-callout font-medium text-label-1">
                    {t.loginAsOtherUser.replace("{user}", loginUser.user)}
                  </p>
                  <p className="selectable break-words text-callout text-label-2">
                    {t.loginAsOtherUserHint.replaceAll("{user}", loginUser.user).replace("{instead}", loginUser.instead)}
                  </p>
                </>
              ) : (
                <>
                  <p className="text-callout font-medium text-label-1">
                    {status.error ? t.sessionFailed : exitTitle(status)}
                  </p>
                  <p className="selectable line-clamp-4 break-words text-callout text-label-2">
                    {status.error
                      ? t.serialPermissionDenied
                      : autoRetry === "gaveup"
                        ? t.autoReconnectGaveUp
                        : hostId
                          ? t.enterToReconnect
                          : t.enterToReopen}
                  </p>
                </>
              )}
              {autoRetry && autoRetry !== "gaveup" && <AutoReconnectCountdown plan={autoRetry} />}
            </div>
            <Button variant="primary" size="sm" onClick={() => startRef.current()}>
              <RotateCw />
              {autoRetry && autoRetry !== "gaveup" ? t.autoReconnectNow : hostId ? t.reconnect : t.reopen}
            </Button>
            {autoRetry && autoRetry !== "gaveup" && (
              <Button variant="secondary" size="sm" onClick={() => cancelAutoRef.current()}>
                {t.autoReconnectCancel}
              </Button>
            )}
            {loginUser && hostId && !status.error && (
              <Button variant="secondary" size="sm" onClick={() => requestHostEdit(hostId)}>
                <Pencil />
                {t.editHost}
              </Button>
            )}
            {(() => {
              const action = status.error ? failureAction(status.error, hostId) : null;
              return action && (
                <Button variant="secondary" size="sm" onClick={action.run}>
                  {action.label}
                </Button>
              );
            })()}
            {hostId && (
              <Button variant="secondary" size="sm" onClick={() => void openExternal(hostId)}>
                <SquareArrowOutUpRight />
                {t.openExternal}
              </Button>
            )}
          </motion.div>
        </div>
      )}
      </AnimatePresence>
    </div>
  );
}

/** The button that fixes the stage: the host editor (for the key, address or port), or the vault dialog. */
function failureAction(error: string, hostId: string | null): { label: string; run: () => void } | null {
  const { stage } = failureText(error);
  if (stage === "vault") return { label: t.vaultUnlock, run: requestVaultUnlock };
  if (!hostId || stage === "cancelled") return null;
  return { label: stage === "auth" ? t.failChooseKey : t.editHost, run: () => requestHostEdit(hostId) };
}

/** The staged explanation of a failed connect, with the engine's own text behind a disclosure. */
function ConnectFailureText({ error }: { error: string }) {
  const { title, hint } = failureText(error);
  const [open, setOpen] = useState(false);
  return (
    <>
      <p className="text-callout font-medium text-label-1">{title}</p>
      {hint && <p className="selectable break-words text-callout text-label-2">{hint}</p>}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="mt-1 inline-flex items-center gap-1 rounded-xs text-callout text-label-2 hover:text-label-1"
      >
        <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} strokeWidth={1.5} />
        {open ? t.failHideDetails : t.failShowDetails}
      </button>
      {open && (
        <div className="mt-1 flex items-start gap-1">
          <pre className="selectable max-h-32 min-w-0 grow overflow-auto whitespace-pre-wrap break-words rounded-xs bg-fill-1 px-2 py-1 font-mono text-callout text-label-2">
            {error}
          </pre>
          <Tooltip label={t.failCopyDetails}>
            <Button variant="quiet" size="icon-sm" aria-label={t.failCopyDetails} onClick={() => void copyText(error).catch(console.error)}>
              <Copy />
            </Button>
          </Tooltip>
        </div>
      )}
    </>
  );
}

/** "Reconnecting in 4s (attempt 2)", counting down each second. */
function AutoReconnectCountdown({ plan }: { plan: RetryPlan }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [plan]);
  return (
    <p className="text-callout text-label-2" aria-live="polite">
      {t.autoReconnectIn.replace("{seconds}", String(secondsLeft(plan, now))).replace("{attempt}", String(plan.attempt))}
    </p>
  );
}

function IconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip label={label}>
      <Button variant="quiet" size="icon-sm" aria-label={label} onClick={onClick}>
        {children}
      </Button>
    </Tooltip>
  );
}

/** "3/17" for the current match, the count alone when it is unknown (past the addon's limit), or "No results". */
function findCount(query: string, results: { index: number; count: number } | null): string {
  if (!query || !results) return "";
  if (results.count === 0) return t.findNoMatch;
  return results.index < 0 ? `${results.count}+` : `${results.index + 1}/${results.count}`;
}

function ToggleButton({
  label,
  on,
  onClick,
  children,
}: {
  label: string;
  on: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip label={label}>
      <Button
        variant="quiet"
        size="icon-sm"
        aria-label={label}
        aria-pressed={on}
        onClick={onClick}
        className={cn(on && "bg-accent-soft text-accent hover:text-accent")}
      >
        {children}
      </Button>
    </Tooltip>
  );
}
