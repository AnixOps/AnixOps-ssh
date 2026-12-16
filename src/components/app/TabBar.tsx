import { Activity, Bell, Cable, ChevronDown, Columns2, FolderOpen, LayoutPanelLeft, LoaderCircle, Minimize2, NotebookPen, Plus, Radio, Rows2, SquareTerminal, Unplug, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ContextMenu, Menu, type MenuEntry } from "@/components/ui/menu";
import type { SessionStatus } from "@/components/app/TerminalView";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { EnvBadge } from "@/components/app/EnvBadge";
import { GroupEditor, GroupChip } from "@/components/app/TabGroupUi";
import { useBroadcastGuard } from "@/components/app/useBroadcastGuard";
import { scopeOf, useBroadcast } from "@/lib/broadcast";
import { failureText } from "@/lib/connectFailureText";
import { t } from "@/lib/i18n";
import { exitTitle } from "@/lib/terminalSession";
import { appear } from "@/lib/motion";
import type { Axis, PaneState } from "@/lib/panes";
import { sessionNotes } from "@/lib/sessionNotes";
import { shortcutHint } from "@/lib/shortcutTable";
import { selectTabs, stripItems, type TabGroup } from "@/lib/tabGroups";
import { strongest, type TabActivity } from "@/lib/tabStatus";
import { terminalFor } from "@/lib/terminals";
import { hostColor, type Host, type HostEnvironment } from "@/lib/backend";
import type { TmuxTabInfo } from "@/lib/tmux/tabs";
import { cn } from "@/lib/utils";

/** The drag data type of a tab being reordered. */
const TAB_DRAG = "application/x-anixops-tab";

export interface Tab {
  key: string;
  /** Set on a tab that shows a tmux window (control mode); its panes are tmux's. */
  tmux?: TmuxTabInfo;
  /** null for a local shell. */
  hostId: string | null;
  title: string;
  color: string | null;
  /** The host's environment, filled in by the app from the saved host; absent for a local shell. */
  environment?: HostEnvironment | null;
  /** The focused pane's status. */
  status: SessionStatus;
  /** The pane layout; every pane is its own session. */
  panes: PaneState;
  paneStatus: Record<string, SessionStatus>;
  /** Sessions that outlived a reload, by pane: the view reattaches instead of opening one. */
  restored: Record<string, string>;
  filesOpen: boolean;
  /** A new object for every explicit request, including the same path twice. */
  filesRequest?: { path: string };
  /** Set once the pane has been opened; it then stays mounted so transfers survive closing it. */
  filesMounted: boolean;
  /** The server monitor beside the terminal (SSH hosts only). */
  monitorOpen: boolean;
  /** The toolbelt (commands, folders) beside the terminal; shares its place with the files pane. */
  toolbeltOpen?: boolean;
  /** The tab group this tab is in; the group's tabs sit side by side. */
  groupId?: string | null;
}

export function TabBar({
  tabs,
  activeKey,
  onSelect,
  onPick,
  onClose,
  onCloseMany,
  onDuplicate,
  onRename,
  onMove,
  onNew,
  serialHosts,
  onOpenHost,
  onNewSerial,
  onToggleFiles,
  monitorAvailable,
  onToggleMonitor,
  onToggleToolbelt,
  onSplit,
  onExitFocus,
  groups,
  onCreateGroup,
  onAddToGroup,
  onRemoveFromGroup,
  onMoveToGroup,
  onToggleGroup,
  onEditGroup,
  onUngroup,
  onCloseGroup,
  onNotes,
  onNewTmuxWindow,
}: {
  /** Set while the active tab is a tmux window: the new-tab menu offers a new window there. */
  onNewTmuxWindow?: () => void;
  tabs: Tab[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  /** A tab chosen with the pointer or from the list: its terminal takes the keyboard. */
  onPick?: (key: string) => void;
  onClose: (key: string) => void;
  /** Close several tabs at once; `keep` stays open and becomes active if the active one closes. */
  onCloseMany: (keys: string[], keep: string) => void;
  /** Opens another session like this tab's (same host, or a local shell). */
  onDuplicate: (key: string) => void;
  /** Gives a tab a name of its own (empty keeps the current one). */
  onRename: (key: string, title: string) => void;
  /** Moves tab `from` to where tab `to` is. */
  onMove: (from: string, to: string) => void;
  onNew: () => void;
  /** Saved serial ports, offered in the new-tab menu. */
  serialHosts: Host[];
  onOpenHost: (host: Host) => void;
  onNewSerial: () => void;
  onToggleFiles: () => void;
  /** The active tab is an SSH host the monitor can read. */
  monitorAvailable: boolean;
  onToggleMonitor: () => void;
  /** Opens or closes the toolbelt of a tab. */
  onToggleToolbelt: (key: string) => void;
  onSplit: (axis: Axis) => void;
  /** Shown in focus mode, where the bar is all that is left of the window's chrome. */
  onExitFocus?: () => void;
  groups: TabGroup[];
  /** Makes a group of these tabs; returns its id so the bar can open its editor. */
  onCreateGroup: (keys: string[]) => string;
  onAddToGroup: (keys: string[], groupId: string) => void;
  onRemoveFromGroup: (keys: string[]) => void;
  /** A tab dropped on a group's chip joins it. */
  onMoveToGroup: (key: string, groupId: string) => void;
  /** Folds or unfolds a group. */
  onToggleGroup: (id: string) => void;
  onEditGroup: (id: string, patch: Partial<Pick<TabGroup, "name" | "color">>) => void;
  onUngroup: (id: string) => void;
  onCloseGroup: (id: string) => void;
  /** Opens the session notes of a tab. */
  onNotes: (key: string) => void;
}) {
  const activeTab = tabs.find((tab) => tab.key === activeKey);
  const broadcast = useBroadcast();
  const notes = useSyncExternalStore(sessionNotes.subscribe, sessionNotes.snapshot);
  const hasNote = (hostId: string | null | undefined) => (notes[hostId ?? "local"] ?? "") !== "";
  // Tabs picked with Ctrl/⌘+click or Shift+click, to group or close together.
  const [selected, setSelected] = useState<string[]>([]);
  const [editingGroup, setEditingGroup] = useState<string | null>(null);
  const items = useMemo(
    () => stripItems({ tabs: tabs.map((tab) => ({ key: tab.key, groupId: tab.groupId ?? null })), groups }, (key) => {
      const tab = tabs.find((candidate) => candidate.key === key);
      return tab ? tabActivity(tab) : undefined;
    }),
    [tabs, groups],
  );
  const tabByKey = useMemo(() => new Map(tabs.map((tab) => [tab.key, tab])), [tabs]);
  const groupById = useMemo(() => new Map(groups.map((group) => [group.id, group])), [groups]);
  useEffect(() => {
    setSelected((current) => (current.every((key) => tabByKey.has(key)) ? current : current.filter((key) => tabByKey.has(key))));
  }, [tabByKey]);
  // The right-click menu of a tab: which tab, and where.
  const [menu, setMenu] = useState<{ key: string; at: { x: number; y: number } } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  // The tab whose name is being edited in place.
  const [renaming, setRenamingState] = useState<string | null>(null);
  const renamingRef = useRef<string | null>(null);
  const setRenaming = (key: string | null) => {
    renamingRef.current = key;
    setRenamingState(key);
  };
  const finishRename = (key: string, value: string | null) => {
    // Escape, then the blur of the field going away: only the first counts.
    if (renamingRef.current !== key) return;
    setRenaming(null);
    if (value !== null && value.trim()) onRename(key, value.trim());
  };
  // The strip scrolls sideways when the tabs do not fit: the active tab is
  // always scrolled into view, a mouse wheel scrolls the strip, and a menu
  // at its end lists every tab (as in Windows Terminal and browsers).
  const stripRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const measure = () => setOverflowing(strip.scrollWidth > strip.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    for (const child of Array.from(strip.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [items.length]);
  useEffect(() => {
    if (!activeKey) return;
    // After the tab's appear animation has given it its width.
    const frame = window.requestAnimationFrame(() =>
      stripRef.current
        ?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(activeKey)}"]`)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" }),
    );
    return () => window.cancelAnimationFrame(frame);
  }, [activeKey, items.length, overflowing]);
  const menuIndex = menu ? tabs.findIndex((tab) => tab.key === menu.key) : -1;
  // A tab in a selection acts with the others; any other acts alone.
  const menuTargets = menu ? (selected.includes(menu.key) && selected.length > 1 ? selected : [menu.key]) : [];
  const groupItems = (): MenuEntry[] => {
    const inGroup = menuTargets.some((key) => tabByKey.get(key)?.groupId);
    const entries: MenuEntry[] = [
      {
        key: "group-new",
        label: t.tabGroupAddNew,
        onSelect: () => {
          const id = onCreateGroup(menuTargets);
          if (id) setEditingGroup(id);
          setSelected([]);
        },
      },
      ...groups
        .filter((group) => menuTargets.some((key) => tabByKey.get(key)?.groupId !== group.id))
        .map((group): MenuEntry => ({
          key: `group-${group.id}`,
          label: t.tabGroupAddTo.replace("{name}", group.name || t.tabGroupName),
          onSelect: () => {
            onAddToGroup(menuTargets, group.id);
            setSelected([]);
          },
        })),
    ];
    if (inGroup) entries.push({ key: "group-remove", label: t.tabGroupRemove, onSelect: () => onRemoveFromGroup(menuTargets) });
    return entries;
  };
  const menuItems: MenuEntry[] = menu
    ? [
        { key: "duplicate", label: t.duplicateTab, onSelect: () => onDuplicate(menu.key) },
        { key: "rename", label: t.renameTab, onSelect: () => setRenaming(menu.key) },
        {
          key: "alert-next",
          label: t.tabAlertNext,
          checked: Boolean(tabs[menuIndex]?.status.alertNext),
          disabled: menuIndex < 0 || tabs[menuIndex].status.state !== "connected",
          onSelect: () => {
            const tab = tabs[menuIndex];
            if (tab) terminalFor(tab.panes.focused)?.setAlertNext?.(!tab.status.alertNext);
          },
        },
        {
          key: "toolbelt",
          label: t.toolbelt,
          shortcut: shortcutHint("toggle-toolbelt"),
          checked: Boolean(tabs[menuIndex]?.toolbeltOpen),
          onSelect: () => onToggleToolbelt(menu.key),
        },
        "separator",
        ...groupItems(),
        {
          key: "notes",
          label: t.sessionNotes,
          icon: <NotebookPen />,
          hint: hasNote(tabs[menuIndex]?.hostId) ? t.sessionNotesHas : undefined,
          shortcut: shortcutHint("session-notes"),
          onSelect: () => onNotes(menu.key),
        },
        "separator",
        { key: "close", label: t.closeTab, shortcut: shortcutHint("close-tab"), onSelect: () => onClose(menu.key) },
        {
          key: "close-others",
          label: t.closeOtherTabs,
          disabled: tabs.length < 2,
          onSelect: () => onCloseMany(tabs.filter((tab) => tab.key !== menu.key).map((tab) => tab.key), menu.key),
        },
        {
          key: "close-right",
          label: t.closeTabsToRight,
          disabled: menuIndex < 0 || menuIndex === tabs.length - 1,
          onSelect: () => onCloseMany(tabs.slice(menuIndex + 1).map((tab) => tab.key), menu.key),
        },
      ]
    : [];
  // One Tab stop for the strip; arrows move and select (K7), Delete closes.
  const tabKeys = (event: KeyboardEvent, key: string) => {
    const index = tabs.findIndex((tab) => tab.key === key);
    const to =
      event.key === "ArrowRight" ? index + 1 : event.key === "ArrowLeft" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : null;
    if (event.key === "Delete") onClose(key);
    else if (to !== null && tabs.length > 0) {
      const next = tabs[(to + tabs.length) % tabs.length];
      onSelect(next.key);
      window.requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-tab="${next.key}"]`)?.focus());
    } else return;
    event.preventDefault();
  };
  return (
    // A container: in a narrow window the labelled buttons drop their words
    // (icon, tooltip and accessible name stay) so the tabs keep their room.
    <div className="@container material-bar flex h-11 shrink-0 items-center gap-1 border-b px-2">
      <div
        ref={stripRef}
        role="tablist"
        className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onDragOver={(event) => {
          if (event.target === event.currentTarget && event.dataTransfer.types.includes(TAB_DRAG)) event.preventDefault();
        }}
        onDrop={(event) => {
          // A tab dropped on the empty part of the bar leaves its group.
          const from = event.dataTransfer.getData(TAB_DRAG);
          if (!from || event.target !== event.currentTarget) return;
          event.preventDefault();
          onRemoveFromGroup([from]);
        }}
        onWheel={(event) => {
          // A vertical wheel scrolls the strip sideways.
          if (event.deltaY !== 0 && Math.abs(event.deltaY) > Math.abs(event.deltaX)) event.currentTarget.scrollLeft += event.deltaY;
        }}
      >
        <AnimatePresence initial={false}>
        {items.map((item) => {
          if (item.type === "group") {
            return (
              <GroupChip
                key={`group-${item.group.id}`}
                group={item.group}
                count={item.count}
                activity={item.activity}
                onToggle={() => onToggleGroup(item.group.id)}
                onEdit={() => setEditingGroup(item.group.id)}
                onDropTab={(from) => onMoveToGroup(from, item.group.id)}
                statusDot={<TabStatusDot activity={item.activity} />}
              />
            );
          }
          const tab = tabByKey.get(item.key);
          if (!tab) return null;
          const active = tab.key === activeKey;
          const picked = selected.includes(tab.key);
          const grouped = item.groupId ? groupById.get(item.groupId) : undefined;
          return (
            <motion.div
              key={tab.key}
              {...appear}
              style={grouped ? ({ "--tab-group": `var(--${grouped.color})` } as CSSProperties) : undefined}
              className={cn(
                // Tabs share the strip down to a width that still shows the name;
                // past that the strip scrolls.
                "group relative flex h-8 min-w-36 max-w-52 shrink items-center rounded-sm",
                active ? "bg-bg-elevated text-label-1 shadow-1 ring-1 ring-separator" : "text-label-2 hover:bg-fill-1",
                picked && "bg-accent-soft ring-2 ring-(--accent)",
                // A grouped tab carries its group's colour along its bottom edge.
                grouped && "after:pointer-events-none after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-(--tab-group)",
                // Production is marked by a line along the tab's top edge (and
                // its icon), never by a badge that takes the name's room.
                tab.environment === "production" && "before:absolute before:inset-x-2 before:top-0 before:h-0.5 before:rounded-full before:bg-(--danger)",
              )}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                aria-description={picked ? t.tabGroupSelected.replace("{n}", String(selected.length)) : undefined}
                data-tab={tab.key}
                // Drag a tab along the strip to reorder it.
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.setData(TAB_DRAG, tab.key);
                  event.dataTransfer.effectAllowed = "move";
                }}
                onDragOver={(event) => {
                  if (!event.dataTransfer.types.includes(TAB_DRAG)) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                }}
                onDrop={(event) => {
                  const from = event.dataTransfer.getData(TAB_DRAG);
                  if (!from) return;
                  event.preventDefault();
                  if (from !== tab.key) onMove(from, tab.key);
                }}
                onClick={(event) => {
                  // Ctrl/⌘+click picks tabs to group together, Shift+click the range from the tab in front.
                  const mode = event.shiftKey ? "range" : event.ctrlKey || event.metaKey ? "toggle" : "none";
                  const order = items.flatMap((entry) => (entry.type === "tab" ? [entry.key] : []));
                  setSelected(selectTabs(order, selected, activeKey, tab.key, mode));
                  if (mode !== "none") return;
                  onSelect(tab.key);
                  if (renaming !== tab.key) onPick?.(tab.key);
                }}
                onAuxClick={(event) => event.button === 1 && onClose(tab.key)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({ key: tab.key, at: { x: event.clientX, y: event.clientY } });
                }}
                tabIndex={active ? 0 : -1}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && selected.length > 0) {
                    event.preventDefault();
                    setSelected([]);
                  } else tabKeys(event, tab.key);
                }}
                className="relative flex h-full min-w-0 items-center gap-2 pl-3 text-callout"
              >
                <TabIcon tab={tab} />
                {renaming !== tab.key && (
                  <span
                    className="truncate"
                    title={tabTooltip(tab)}
                    onDoubleClick={() => setRenaming(tab.key)}
                  >
                    {tab.title}
                  </span>
                )}
                <TabStatusDot activity={tabActivity(tab)} />
                {tab.status.bell && !active && (
                  <Bell className="size-3.5 shrink-0 text-warning" strokeWidth={1.5} aria-label={t.bell} />
                )}
                {tab.environment && <EnvBadge environment={tab.environment} iconOnly />}
                {scopeOf(broadcast, tab.key) && (
                  <Radio className="size-4 shrink-0 text-warning" strokeWidth={1.5} aria-label={t.broadcastingTab} />
                )}
              </button>
              {renaming === tab.key && (
                <input
                    aria-label={t.renameTab}
                    defaultValue={tab.title}
                    autoFocus
                    onFocus={(event) => event.currentTarget.select()}
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => {
                      event.stopPropagation();
                      if (event.key === "Enter") finishRename(tab.key, event.currentTarget.value);
                      else if (event.key === "Escape") finishRename(tab.key, null);
                    }}
                    onBlur={(event) => finishRename(tab.key, event.currentTarget.value)}
                    className="mr-1 h-6 w-32 min-w-0 rounded-xs bg-bg px-1 text-callout text-label-1 outline-none ring-1 ring-(--accent)"
                  />
              )}
              <Tooltip label={`${t.closeTab} (${shortcutHint("close-tab")})`}>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={t.closeTab}
                  onClick={() => onClose(tab.key)}
                  className={cn(
                    "relative mx-1 flex size-6 items-center justify-center rounded-xs text-label-3 transition-opacity duration-micro hover:bg-fill-2 hover:text-label-1",
                    !active && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
                  )}
                >
                  <X className="size-4" strokeWidth={1.5} />
                </button>
              </Tooltip>
            </motion.div>
          );
        })}
        </AnimatePresence>
      </div>
      {overflowing && (
        <Menu
          label={t.allTabs}
          icon={<ChevronDown />}
          size="icon"
          align="start"
          items={tabs.map(
            (tab): MenuEntry => ({
              key: tab.key,
              label: tab.groupId && groupById.get(tab.groupId)?.name ? `${groupById.get(tab.groupId)?.name} · ${tab.title}` : tab.title,
              icon: <TabIcon tab={tab} />,
              checked: tab.key === activeKey,
              onSelect: () => {
                onSelect(tab.key);
                onPick?.(tab.key);
              },
            }),
          )}
        />
      )}
      <NewTabMenu serialHosts={serialHosts} onNew={onNew} onOpenHost={onOpenHost} onNewSerial={onNewSerial} onNewTmuxWindow={onNewTmuxWindow} />
      {activeTab && (
        <div className="ml-auto flex items-center gap-0.5">
          <Tooltip label={`${t.splitRight} (${shortcutHint("split-right")})`}>
            <Button variant="quiet" size="icon" aria-label={t.splitRight} onClick={() => onSplit("row")}>
              <Columns2 />
            </Button>
          </Tooltip>
          <Tooltip label={`${t.splitDown} (${shortcutHint("split-down")})`}>
            <Button variant="quiet" size="icon" aria-label={t.splitDown} onClick={() => onSplit("col")}>
              <Rows2 />
            </Button>
          </Tooltip>
          <BroadcastMenu tabKey={activeTab.key} />
        </div>
      )}
      {activeTab?.hostId && monitorAvailable && (
        <Tooltip label={t.toggleMonitor}>
          <Button
            variant="quiet"
            aria-pressed={activeTab.monitorOpen}
            aria-label={t.monitor}
            onClick={onToggleMonitor}
            className={cn(BAR_LABEL_PAD, activeTab.monitorOpen && "bg-accent-soft text-(--accent) hover:bg-accent-soft hover:text-(--accent)")}
          >
            <Activity />
            <span className={BAR_LABEL}>{t.monitor}</span>
          </Button>
        </Tooltip>
      )}
      {activeTab?.hostId && (
        <Tooltip label={`${t.toggleFiles} (${shortcutHint("toggle-files")})`}>
          <Button
            variant="quiet"
            aria-pressed={activeTab.filesOpen}
            aria-label={t.files}
            onClick={onToggleFiles}
            className={cn(BAR_LABEL_PAD, activeTab.filesOpen && "bg-accent-soft text-(--accent) hover:bg-accent-soft hover:text-(--accent)")}
          >
            <FolderOpen />
            <span className={BAR_LABEL}>{t.files}</span>
          </Button>
        </Tooltip>
      )}
      {onExitFocus && (
        <Tooltip label={`${t.exitFocusMode} (${shortcutHint("toggle-focus")})`}>
          <Button variant="quiet" size="icon" aria-label={t.exitFocusMode} onClick={onExitFocus}>
            <Minimize2 />
          </Button>
        </Tooltip>
      )}
      <ContextMenu label={t.tabMenu} at={menu?.at ?? null} items={menuItems} onClose={closeMenu} />
      <AnimatePresence>
        {editingGroup && groupById.get(editingGroup) && (
          <GroupEditor
            group={groupById.get(editingGroup)!}
            onEdit={(patch) => onEditGroup(editingGroup, patch)}
            onUngroup={() => {
              setEditingGroup(null);
              onUngroup(editingGroup);
            }}
            onCloseGroup={() => {
              setEditingGroup(null);
              onCloseGroup(editingGroup);
            }}
            onDone={() => {
              const id = editingGroup;
              setEditingGroup(null);
              window.requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-group="${CSS.escape(id)}"]`)?.focus());
            }}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

/** Words on the bar's buttons show only when the bar is at least 42rem wide;
 *  without them the button is as wide as an icon button. */
const BAR_LABEL = "hidden @2xl:inline";
const BAR_LABEL_PAD = "max-@2xl:w-9 max-@2xl:px-0";

/** The plus button: a local terminal, a saved serial port or a new one. */
function NewTabMenu({
  serialHosts,
  onNew,
  onOpenHost,
  onNewSerial,
  onNewTmuxWindow,
}: {
  onNewTmuxWindow?: () => void;
  serialHosts: Host[];
  onNew: () => void;
  onOpenHost: (host: Host) => void;
  onNewSerial: () => void;
}) {
  const items: MenuEntry[] = [
    ...(onNewTmuxWindow
      ? [{ key: "tmux-window", label: t.tmuxNewWindow, icon: <LayoutPanelLeft />, onSelect: onNewTmuxWindow } as MenuEntry]
      : []),
    { key: "local", label: t.newTab, icon: <SquareTerminal />, shortcut: shortcutHint("new-local"), onSelect: onNew },
    ...(serialHosts.length > 0 ? (["separator"] as MenuEntry[]) : []),
    ...serialHosts.map((host): MenuEntry => ({ key: host.id, label: host.name, icon: <Cable />, onSelect: () => onOpenHost(host) })),
    "separator",
    { key: "new-serial", label: t.newSerialHost, icon: <Plus />, onSelect: onNewSerial },
  ];
  return <Menu label={t.newTabMenu} icon={<Plus />} size="icon" align="start" items={items} />;
}

/** The tab's hover text: its name, the remote program's title, and which SSH
 *  engine runs it (with the reason when it is not the built-in one). */
function tabTooltip(tab: Tab): string {
  const lines = [tab.status.remoteTitle ? `${tab.title} — ${tab.status.remoteTitle}` : tab.title];
  if (tab.tmux) lines.unshift(t.tmuxWindow);
  const engine = tab.hostId !== null && tab.status.state === "connected" ? tab.status.engine : null;
  if (engine) {
    const name = engine.engine === "russh" ? t.engineBuiltin : t.engineOpenssh;
    lines.push(`${t.sshEngineLabel}: ${engine.reason ? `${name} (${engine.reason})` : name}`);
  }
  return lines.join("\n");
}

/** Status is shown as an icon with an accessible label, never colour alone. */
function TabIcon({ tab }: { tab: Tab }) {
  const icon = "size-4 shrink-0";
  if (tab.status.state === "connecting") {
    return (
      <LoaderCircle
        className={cn(icon, "animate-spin text-label-3 motion-reduce:animate-none")}
        strokeWidth={1.5}
        aria-label={t.connecting}
      />
    );
  }
  if (tab.status.state === "reconnecting") {
    return (
      <LoaderCircle
        className={cn(icon, "animate-spin text-label-3 motion-reduce:animate-none")}
        strokeWidth={1.5}
        aria-label={t.reconnecting}
      />
    );
  }
  if (tab.status.state === "exited") {
    const label = tab.status.error ? failureText(tab.status.error).title : exitTitle(tab.status);
    return <Unplug className={cn(icon, "text-label-3")} strokeWidth={1.5} aria-label={label} />;
  }
  if (tab.tmux) {
    return <LayoutPanelLeft className={cn(icon, "text-(--accent)")} strokeWidth={1.5} aria-label={t.tmuxWindow} />;
  }
  if (tab.hostId === null) {
    return <SquareTerminal className={cn(icon, "text-label-2")} strokeWidth={1.5} aria-label={t.connected} />;
  }
  return (
    <span
      role="img"
      aria-label={t.connected}
      className="size-2 shrink-0 rounded-full"
      style={{ backgroundColor: hostColor(tab.color) ?? "var(--accent)" }}
    />
  );
}

/** One labelled control for broadcast input: a menu that says what each
 *  scope does and how many terminals it reaches. Off while there is only
 *  one terminal, since there is nowhere else to send to. */
function BroadcastMenu({ tabKey }: { tabKey: string }) {
  const broadcast = useBroadcast();
  const guard = useBroadcastGuard();
  const scope = scopeOf(broadcast, tabKey);
  const inTab = broadcast.panes.get(tabKey)?.length ?? 0;
  const total = [...broadcast.panes.values()].reduce((sum, ids) => sum + ids.length, 0);
  const items: MenuEntry[] = [
    { key: "off", label: t.broadcastOff, hint: t.broadcastOffHint, checked: scope === null, onSelect: () => void guard.setScope(tabKey, null) },
    {
      key: "tab",
      label: t.broadcastTabItem.replace("{n}", String(inTab)),
      hint: t.broadcastTabHint,
      shortcut: shortcutHint("toggle-broadcast"),
      checked: scope === "tab",
      disabled: inTab < 2 && scope !== "tab",
      onSelect: () => void guard.setScope(tabKey, "tab"),
    },
    {
      key: "global",
      label: t.broadcastAllItem.replace("{n}", String(total)),
      hint: t.broadcastAllHint,
      checked: scope === "global",
      disabled: total < 2 && scope !== "global",
      onSelect: () => void guard.setScope(tabKey, "global"),
    },
  ];
  return (
    <Menu
      label={t.broadcastMenu}
      tooltip={total < 2 && scope === null ? t.broadcastNeedsTwo : t.broadcastMenu}
      icon={<Radio />}
      text={<span className={BAR_LABEL}>{scope ? t.broadcastOnShort : t.broadcast}</span>}
      variant="quiet"
      wide
      disabled={total < 2 && scope === null}
      className={cn(BAR_LABEL_PAD, scope && "bg-warning-soft text-warning hover:bg-warning-soft hover:text-warning")}
      items={items}
    />
  );
}

/** What the tab shows as its status: the most urgent one among its panes. */
export function tabActivity(tab: Tab): TabActivity | undefined {
  return strongest([tab.status.activity, ...Object.values(tab.paneStatus).map((status) => status.activity)]);
}

/** The status dot of a tab (iTerm2's session status). Its shape differs as well
 *  as its colour, and it has a tooltip and an accessible name with the words. */
export function TabStatusDot({ activity }: { activity: TabActivity | undefined }) {
  if (!activity) return null;
  const words = { running: t.statusRunning, waiting: t.statusWaiting, done: t.statusDone, error: t.statusError }[activity];
  const label = t.tabStatusLabel.replace("{status}", words);
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-tab-status={activity}
      className={cn(
        "shrink-0",
        activity === "running" && "size-2 animate-pulse rounded-full bg-(--accent) motion-reduce:animate-none",
        activity === "waiting" && "size-2 rounded-full ring-2 ring-inset ring-(--warning)",
        activity === "done" && "size-2 rounded-full bg-(--success)",
        activity === "error" && "size-2 rotate-45 rounded-xs bg-(--danger)",
      )}
    />
  );
}
