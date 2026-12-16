import {
  ArrowLeftRight,
  CornerDownLeft,
  Columns2,
  Download,
  History,
  Keyboard,
  NotebookPen,
  SquarePen,
  Settings,
  FolderOpen,
  TextCursorInput,
  Activity,
  Maximize2,
  Minimize2,
  Plus,
  Zap,
  Radio,
  RadioTower,
  Rows2,
  SkipBack,
  SkipForward,
  X,
  Search,
  Server,
  SquareCode,
  SquareTerminal,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { NavKey } from "@/components/app/IconRail";
import { Overlay } from "@/components/ui/overlay";
import {
  loadSnippets,
  loadTunnels,
  startTunnel,
  stopTunnel,
  type Host,
  type Snippet,
  type Tunnel,
} from "@/lib/backend";
import { t } from "@/lib/i18n";
import { markEntries } from "@/lib/paletteMarks";
import { formatTarget, resolveQuickConnect, savedFirst, type Target } from "@/lib/quickConnect";
import { shortcutHint } from "@/lib/shortcutTable";
import { terminalFor } from "@/lib/terminals";
import { tmuxPaletteItems } from "@/components/app/tmuxPalette";
import { describeTunnel } from "@/lib/tunnels";
import { cn } from "@/lib/utils";

export type PaneAction =
  | "split-right"
  | "split-down"
  | "close-pane"
  | "focus-next"
  | "focus-previous"
  | "toggle-maximise"
  | "toggle-broadcast-tab"
  | "toggle-broadcast-all"
  | "copy-mode";

interface PaneEntry {
  id: string;
  title: string;
  icon: LucideIcon;
  hint: string;
  action: PaneAction;
}

interface Item {
  id: string;
  section: string;
  title: string;
  subtitle?: string;
  icon: LucideIcon;
  run: () => void;
}

/** Lower is better; null when `query` is not a subsequence of `text`. */
function score(text: string, query: string): number | null {
  if (!query) return 0;
  const haystack = text.toLowerCase();
  const direct = haystack.indexOf(query);
  if (direct >= 0) return direct;
  let position = -1;
  let gaps = 0;
  for (const char of query) {
    const next = haystack.indexOf(char, position + 1);
    if (next < 0) return null;
    gaps += next - position - 1;
    position = next;
  }
  return 100 + gaps;
}

export function CommandPalette({
  hosts,
  activeKey,
  activeHostTab,
  onClose,
  onOpenHost,
  onQuickConnect,
  onOpenLocal,
  onNewHost,
  onImport,
  onToggleFiles,
  onToggleMonitor,
  onToggleToolbelt,
  onPaneAction,
  paneCount,
  maximised,
  tabBroadcast,
  globalBroadcast,
  onNav,
  onShortcutList,
  onPasteHistory,
  onComposer,
  onNotes,
}: {
  hosts: Host[];
  activeKey: string | null;
  activeHostTab: boolean;
  onClose: () => void;
  onOpenHost: (host: Host) => void;
  /** Opens a terminal to an address that is not saved. */
  onQuickConnect: (target: Target) => void;
  onOpenLocal: () => void;
  onNewHost: () => void;
  onImport: () => void;
  onToggleFiles: () => void;
  /** Set when the active tab is an SSH host the monitor can read. */
  onToggleMonitor?: () => void;
  onToggleToolbelt: () => void;
  onPaneAction: (action: PaneAction) => void;
  /** Panes in the active tab; 0 without one. */
  paneCount: number;
  maximised: boolean;
  tabBroadcast: boolean;
  globalBroadcast: boolean;
  onNav: (nav: NavKey) => void;
  onShortcutList: () => void;
  /** Set while a terminal is in front. */
  onPasteHistory?: () => void;
  onComposer?: () => void;
  onNotes?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<number | null>(null);
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const [tunnels, setTunnels] = useState<Tunnel[]>([]);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    loadSnippets().then(setSnippets).catch(console.error);
    loadTunnels().then(setTunnels).catch(console.error);
  }, []);

  const items = useMemo<Item[]>(() => {
    const terminal = terminalFor(activeKey);
    const actions: Item[] = [
      ...tmuxPaletteItems(terminal, activeKey, t.paletteActions),
      { id: "local", section: t.paletteActions, title: t.openLocal, subtitle: shortcutHint("new-local"), icon: SquareTerminal, run: onOpenLocal },
      { id: "new-host", section: t.paletteActions, title: t.newHost, subtitle: shortcutHint("new-host"), icon: Plus, run: onNewHost },
      { id: "import-hosts", section: t.paletteActions, title: t.importHosts, subtitle: shortcutHint("import"), icon: Download, run: onImport },
      ...(activeHostTab
        ? [{ id: "files", section: t.paletteActions, title: t.toggleFiles, subtitle: shortcutHint("toggle-files"), icon: FolderOpen, run: onToggleFiles }]
        : []),
      ...markEntries(terminal, onToggleToolbelt).map((entry): Item => ({ ...entry, section: t.paletteActions })),
      ...(onToggleMonitor
        ? [{ id: "monitor", section: t.paletteActions, title: t.toggleMonitor, subtitle: "", icon: Activity, run: onToggleMonitor }]
        : []),
      ...(onPasteHistory ? [{ id: "paste-history", section: t.paletteActions, title: t.pasteHistory, subtitle: shortcutHint("paste-history"), icon: History, run: onPasteHistory }] : []),
      ...(onComposer ? [{ id: "composer", section: t.paletteActions, title: t.composer, subtitle: shortcutHint("composer"), icon: SquarePen, run: onComposer }] : []),
      ...(onNotes ? [{ id: "session-notes", section: t.paletteActions, title: t.sessionNotes, subtitle: shortcutHint("session-notes"), icon: NotebookPen, run: onNotes }] : []),
      ...(paneCount > 0
        ? ([
            { id: "split-right", title: t.splitRight, icon: Columns2, hint: shortcutHint("split-right"), action: "split-right" },
            { id: "split-down", title: t.splitDown, icon: Rows2, hint: shortcutHint("split-down"), action: "split-down" },
            ...(paneCount > 1
              ? [
                  { id: "close-pane", title: t.closePane, icon: X, hint: shortcutHint("close-tab"), action: "close-pane" },
                  { id: "focus-next", title: t.focusNextPane, icon: SkipForward, hint: shortcutHint("focus-pane"), action: "focus-next" },
                  { id: "focus-previous", title: t.focusPreviousPane, icon: SkipBack, hint: shortcutHint("focus-pane"), action: "focus-previous" },
                  {
                    id: "maximise",
                    title: maximised ? t.restorePane : t.maximisePane,
                    icon: maximised ? Minimize2 : Maximize2,
                    hint: shortcutHint("toggle-maximise"),
                    action: "toggle-maximise",
                  },
                ]
              : []),
            { id: "copy-mode", title: t.copyMode, icon: TextCursorInput, hint: shortcutHint("copy-mode"), action: "copy-mode" },
            {
              id: "broadcast-tab",
              title: t.broadcastTab,
              icon: Radio,
              hint: `${tabBroadcast ? t.on : t.off} · ${shortcutHint("toggle-broadcast")}`,
              action: "toggle-broadcast-tab",
            },
            {
              id: "broadcast-all",
              title: t.broadcastAll,
              icon: RadioTower,
              hint: globalBroadcast ? t.on : t.off,
              action: "toggle-broadcast-all",
            },
          ] as PaneEntry[]).map(
            (entry): Item => ({
              id: entry.id,
              section: t.paletteActions,
              title: entry.title,
              subtitle: entry.hint,
              icon: entry.icon,
              run: () => onPaneAction(entry.action),
            }),
          )
        : []),
      { id: "nav-forwards", section: t.paletteActions, title: t.navForwards, subtitle: shortcutHint("go-forwards"), icon: ArrowLeftRight, run: () => onNav("forwards") },
      { id: "nav-snippets", section: t.paletteActions, title: t.navSnippets, subtitle: shortcutHint("go-snippets"), icon: SquareCode, run: () => onNav("snippets") },
      { id: "nav-team", section: t.paletteActions, title: t.navTeam, subtitle: shortcutHint("go-team"), icon: Users, run: () => onNav("team") },
      { id: "nav-settings", section: t.paletteActions, title: t.navSettings, subtitle: shortcutHint("settings"), icon: Settings, run: () => onNav("settings") },
      { id: "shortcut-list", section: t.paletteActions, title: t.shortcutList, subtitle: shortcutHint("shortcut-list"), icon: Keyboard, run: onShortcutList },
    ];
    return [
      ...hosts.map((host) => ({
        id: `host-${host.id}`,
        section: t.navHosts,
        title: host.name,
        subtitle: host.target,
        icon: Server,
        run: () => onOpenHost(host),
      })),
      ...(terminal
        ? snippets.map((snippet) => ({
            id: `snippet-${snippet.id}`,
            section: t.navSnippets,
            title: snippet.name,
            subtitle: snippet.content,
            icon: SquareCode,
            run: () => terminal.send(snippet.content, true),
          }))
        : []),
      ...tunnels.map((tunnel) => {
        const running = tunnel.status.state === "running" || tunnel.status.state === "starting";
        return {
          id: `tunnel-${tunnel.id}`,
          section: t.navForwards,
          title: `${running ? t.stopTunnel : t.startTunnel} ${tunnel.name}`,
          subtitle: describeTunnel(tunnel),
          icon: ArrowLeftRight,
          run: () => void (running ? stopTunnel(tunnel.id) : startTunnel(tunnel.id)).catch(console.error),
        };
      }),
      ...actions,
    ];
  }, [
    hosts,
    snippets,
    tunnels,
    activeKey,
    activeHostTab,
    paneCount,
    maximised,
    tabBroadcast,
    globalBroadcast,
    onOpenHost,
    onOpenLocal,
    onNewHost,
    onImport,
    onToggleFiles,
    onToggleMonitor,
    onToggleToolbelt,
    onPaneAction,
    onNav,
    onShortcutList,
    onPasteHistory,
    onComposer,
    onNotes,
  ]);

  const normalized = query.trim().toLowerCase();
  const { saved, quick, needsChoice } = useMemo(() => resolveQuickConnect(hosts, query), [hosts, query]);
  const index = selection ?? (needsChoice ? -1 : 0);
  const visible = useMemo(() => {
    const scored = items
      .map((item) => ({ item, score: score(`${item.title} ${item.subtitle ?? ""}`, normalized) }))
      .filter((entry): entry is { item: Item; score: number } => entry.score !== null);
    if (normalized) scored.sort((a, b) => a.score - b.score);
    const ranked = scored.map((entry) => entry.item);
    if (saved.length > 0) {
      const ids = new Set(saved.map((host) => `host-${host.id}`));
      return savedFirst(items.filter((item) => ids.has(item.id)), ranked).slice(0, Math.max(50, saved.length));
    }
    if (quick) {
      const connect: Item = {
        id: "quick-connect",
        section: t.paletteActions,
        title: t.quickConnectTo.replace("{target}", formatTarget(quick)),
        subtitle: t.quickConnectNote,
        icon: Zap,
        run: () => onQuickConnect(quick),
      };
      // A single word is more likely to be a search than a destination.
      if (quick.explicit) ranked.unshift(connect);
      else ranked.push(connect);
    }
    return ranked.slice(0, 50);
  }, [items, normalized, saved, quick, onQuickConnect]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index, query]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  return (
    <Overlay
      label={t.palette}
      placement="top"
      onDismiss={onClose}
      className="flex max-h-[70vh] max-w-xl flex-col overflow-hidden"
    >
        <div className="flex items-center gap-3 border-b px-4">
          <Search className="size-5 shrink-0 text-label-3" strokeWidth={1.5} />
          <input
            autoFocus
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelection(null);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowDown") setSelection(Math.min(index + 1, visible.length - 1));
              else if (event.key === "ArrowUp") setSelection(Math.max(index - 1, 0));
              else if (event.key === "Enter") choose(visible[index]);
              else if (event.key === "Escape") onClose();
              else return;
              event.preventDefault();
            }}
            placeholder={t.palettePlaceholder}
            aria-label={t.palette}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-describedby={needsChoice ? "palette-host-choice" : undefined}
            aria-activedescendant={visible[index] ? `palette-${visible[index].id}` : undefined}
            className="h-14 min-w-0 flex-1 bg-transparent text-body text-label-1 outline-none placeholder:text-label-3"
          />
        </div>
        {needsChoice && (
          <p role="status" id="palette-host-choice" className="px-4 pt-2 text-callout text-label-2">
            {t.chooseSavedHost}
          </p>
        )}
        <div ref={listRef} id="palette-list" role="listbox" className="min-h-0 overflow-y-auto p-2">
          {visible.length === 0 && <p className="px-3 py-6 text-center text-callout text-label-2">{t.paletteEmpty}</p>}
          {visible.map((item, position) => {
            const showSection = !normalized && (position === 0 || visible[position - 1].section !== item.section);
            const Icon = item.icon;
            return (
              <div key={item.id}>
                {showSection && <p className="px-3 pt-2 pb-1 text-callout text-label-3">{item.section}</p>}
                <div
                  id={`palette-${item.id}`}
                  role="option"
                  aria-selected={position === index}
                  data-index={position}
                  onMouseMove={() => setSelection(position)}
                  onClick={() => choose(item)}
                  className={cn(
                    "flex h-11 items-center gap-3 rounded-sm px-3",
                    position === index ? "bg-accent-soft" : undefined,
                  )}
                >
                  <Icon
                    className={cn("size-4 shrink-0", position === index ? "text-(--accent)" : "text-label-2")}
                    strokeWidth={1.5}
                  />
                  <span className="min-w-0 flex-1 truncate text-callout text-label-1">{item.title}</span>
                  {item.subtitle && (
                    <span className="max-w-[45%] truncate font-mono text-callout text-label-3">
                      {item.subtitle}
                    </span>
                  )}
                  {position === index && <CornerDownLeft className="size-4 shrink-0 text-label-3" strokeWidth={1.5} />}
                </div>
              </div>
            );
          })}
        </div>
    </Overlay>
  );
}
