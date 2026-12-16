import { AnimatePresence, MotionConfig } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AskpassDialog } from "@/components/app/AskpassDialog";
import { McpHost } from "@/components/app/McpHost";
import { HostKeyDialog } from "@/components/app/HostKeyDialog";
import { VaultUnlockDialog } from "@/components/app/VaultUnlockDialog";
import { CommandPalette, type PaneAction } from "@/components/app/CommandPalette";
import { DeepLinkHandler } from "@/components/app/DeepLinkHandler";
import { FilesPane } from "@/components/app/FilesPane";
import { Toolbelt } from "@/components/app/Toolbelt";
import { MonitorPane } from "@/components/app/MonitorPane";
import { BroadcastBar } from "@/components/app/PaneOverlays";
import { monitorOpenByDefault, rememberMonitorOpen, useMonitorLayout } from "@/lib/monitorPrefs";
import {
  focusModeByDefault,
  rememberFocusMode,
  rememberSidebarHidden,
  rememberSidebarPinned,
  sidebarHiddenByDefault,
  sidebarPinnedByDefault,
} from "@/lib/sidebarPrefs";
import { fitWorkspace, useElementWidth } from "@/lib/workspaceFit";
import { ForwardsPanel } from "@/components/app/ForwardsPanel";
import { HostEditor, type HostPrefill } from "@/components/app/HostEditor";
import { HostList } from "@/components/app/HostList";
import { ImportDialog } from "@/components/app/ImportDialog";
import { IconRail, type NavKey } from "@/components/app/IconRail";
import { EmptyWorkspace } from "@/components/app/Placeholders";
import { SettingsNav, SettingsPage, type SettingsSection } from "@/components/app/SettingsPanel";
import { SnippetsPanel } from "@/components/app/SnippetsPanel";
import { TeamVaults } from "@/components/app/TeamVaults";
import { TabBar, type Tab } from "@/components/app/TabBar";
import { PaneArea } from "@/components/app/PaneArea";
import { Composer } from "@/components/app/Composer";
import { NotesPanel } from "@/components/app/NotesPanel";
import { PasteHistory } from "@/components/app/PasteHistory";
import { useTabGroups } from "@/components/app/useTabGroups";
import { startHotkeyWindow } from "@/lib/hotkeyWindow";
import { closePasteHistory, openPasteHistory, productivityState, pruneComposers, setComposer, setNotesOpen, toggleComposer, toggleNotes, useProductivity } from "@/lib/productivityUi";
import { parseGroups } from "@/lib/tabGroups";
import type { SessionStatus } from "@/components/app/TerminalView";
import { ShortcutList } from "@/components/app/ShortcutList";
import { ConfirmProvider } from "@/components/ui/confirm";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/form";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  isTauri,
  listSessions,
  loadHosts,
  onHostsChanged,
  setFavorite,
  sshStatus,
  deleteHost,
  type Host,
  type HostsSnapshot,
  type SshStatus,
} from "@/lib/backend";
import { adhocId, formatTarget, parseAdhocId, type Target } from "@/lib/quickConnect";
import { CloseGuardBridge, confirmClose } from "@/components/app/closeGuard";
import { BroadcastGuardBridge, guardedToggleGlobal, guardedToggleTab } from "@/components/app/useBroadcastGuard";
import { participants, scopeOf, setBroadcastScope, setPanes, setProductionTabs, useBroadcast } from "@/lib/broadcast";
import { environmentsById, isProduction } from "@/lib/environment";
import { onHostEditRequested } from "@/lib/hostEditUi";
import { t } from "@/lib/i18n";
import { serialHosts } from "@/lib/serialUi";
import { loadLayout, planRestore, saveLayout, setWindowLabel } from "@/lib/layoutStore";
import {
  closeInState,
  cycleFocus,
  deserialize,
  focusPane,
  initialState,
  leaves,
  moveFocus,
  resizeSplit,
  serialize,
  splitFocused,
  toggleMaximise,
  type Axis,
  type Direction,
  type PaneState,
} from "@/lib/panes";
import { loadSettings } from "@/lib/settings";
import { setNotificationClickHandler } from "@/lib/alerts";
import { loadTriggerConfig } from "@/lib/triggers/store";
import { FirstRunPrompt } from "@/components/app/FirstRunPrompt";
import { appShortcut, inTerminal, type AppShortcut } from "@/lib/shortcuts";
import { focusTerminal, terminalFor } from "@/lib/terminals";
import type { BridgeDeps } from "@/lib/mcpBridge";
import { onOpenInFilesRequested, onQuickConnectRequested } from "@/lib/terminalActions";
import { activeWindowKeys, desiredTabs, syncTmuxTabs, type DesiredTab } from "@/lib/tmux/tabs";
import { parseTmuxKey } from "@/lib/tmux/ids";
import { tmuxGatewayFor, useTmuxStates } from "@/lib/tmux/registry";
import { cn } from "@/lib/utils";

let nextTab = 1;
let nextPane = 1;
const newPaneId = () => `pane-${nextPane++}`;

const connecting: SessionStatus = { state: "connecting" };

/** A tab's status is that of its focused pane. */
function withStatus(tab: Tab): Tab {
  return { ...tab, status: tab.paneStatus[tab.panes.focused] ?? connecting };
}

function newTab(hostId: string | null, title: string, color: string | null, panes?: PaneState): Tab {
  const state = panes ?? initialState(newPaneId());
  return {
    key: `tab-${nextTab++}`,
    hostId,
    title,
    color,
    status: connecting,
    panes: state,
    paneStatus: {},
    restored: {},
    filesOpen: false,
    filesMounted: false,
    monitorOpen: hostId !== null && monitorOpenByDefault(),
  };
}

const focusShortcuts: Partial<Record<AppShortcut, Direction>> = {
  "focus-left": "left",
  "focus-right": "right",
  "focus-up": "up",
  "focus-down": "down",
};

export function App() {
  const [nav, setNavKey] = useState<NavKey>("hosts");
  // Settings is a page over the workspace (its list in the sidebar); Esc on
  // it goes back to the section that was open before.
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [settingsQuery, setSettingsQuery] = useState("");
  const previousNav = useRef<NavKey>("hosts");
  // The sidebar can be hidden so the terminal gets the whole window. Unless it
  // is pinned, opening a session hides it (as Termius gives the window to the
  // terminal); the rail or Ctrl+B then shows it over the terminal ("peek"),
  // without resizing the terminal, until a host is opened or Esc.
  const [sidebarHidden, setSidebarHidden] = useState(sidebarHiddenByDefault);
  const hideSidebar = useCallback((hidden: boolean) => {
    rememberSidebarHidden(hidden);
    setSidebarHidden(hidden);
  }, []);
  const [sidebarPinned, setSidebarPinnedState] = useState(sidebarPinnedByDefault);
  const setSidebarPinned = useCallback((pinned: boolean) => {
    rememberSidebarPinned(pinned);
    setSidebarPinnedState(pinned);
  }, []);
  const [peek, setPeek] = useState(false);
  // Read by the callbacks below, which are made before the tabs exist.
  const hasTabsRef = useRef(false);
  const activePaneRef = useRef<string | null>(null);
  // Focus mode leaves only the tabs and the terminal (no rail, no sidebar);
  // going to a section ends it.
  const [focusMode, setFocusModeState] = useState(focusModeByDefault);
  const setFocusMode = useCallback((on: boolean) => {
    rememberFocusMode(on);
    setFocusModeState(on);
  }, []);
  /** Shows the sidebar: beside the terminal when pinned or with no session
   *  (and for settings, a page of its own), otherwise over it. */
  const revealSidebar = useCallback(
    (key: NavKey) => {
      if (key === "settings" || sidebarPinned || !hasTabsRef.current) {
        hideSidebar(false);
        setPeek(false);
      } else {
        // Coming from settings, which docked it: back over the terminal.
        if (nav === "settings") hideSidebar(true);
        if (sidebarHidden || nav === "settings") setPeek(true);
      }
    },
    [hideSidebar, nav, sidebarHidden, sidebarPinned],
  );
  const setNav = useCallback(
    (key: NavKey) => {
      setNavKey((current) => {
        if (current !== "settings") previousNav.current = current;
        return key;
      });
      revealSidebar(key);
      setFocusMode(false);
    },
    [revealSidebar, setFocusMode],
  );
  /** Leaving settings for the section before it: an unpinned sidebar makes
   *  way for the sessions again. */
  const closeSettings = useCallback(() => {
    setNavKey(previousNav.current);
    if (hasTabsRef.current && !sidebarPinned) hideSidebar(true);
    // Back to typing where the user was (K6), not on the rail's gear.
    focusTerminal(activePaneRef.current);
  }, [hideSidebar, sidebarPinned]);
  /** Ctrl+B and choosing the open section: a docked sidebar folds away; a
   *  hidden one comes back over the terminal while sessions are open (beside
   *  it on the settings page, which has no terminal). */
  const toggleSidebar = useCallback(() => {
    if (!sidebarHidden) hideSidebar(true);
    else if (hasTabsRef.current && nav !== "settings") setPeek((open) => !open);
    else hideSidebar(false);
  }, [hideSidebar, nav, sidebarHidden]);
  /** The rail's pin button: docks the sidebar for good, or unpins and folds it. */
  const togglePin = useCallback(() => {
    if (sidebarHidden || !sidebarPinned) {
      setSidebarPinned(true);
      hideSidebar(false);
      setPeek(false);
    } else {
      setSidebarPinned(false);
      if (hasTabsRef.current) hideSidebar(true);
    }
  }, [hideSidebar, setSidebarPinned, sidebarHidden, sidebarPinned]);
  const chooseNav = useCallback(
    (key: NavKey) => (key === nav ? toggleSidebar() : setNav(key)),
    [nav, setNav, toggleSidebar],
  );
  const [snapshot, setSnapshot] = useState<HostsSnapshot>({ hosts: [], groups: [], warnings: [] });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const tabGroups = useTabGroups(tabs, setTabs, activeKey, setActiveKey);
  const productivity = useProductivity();
  // undefined: closed; null: a new host.
  const [editing, setEditing] = useState<Host | null | undefined>(undefined);
  /** A new host being created starts as a serial port. */
  const [newSerial, setNewSerial] = useState(false);
  // A failed connect card asks for the editor of its host.
  const hostsForEdit = useRef(snapshot.hosts);
  hostsForEdit.current = snapshot.hosts;
  useEffect(
    () =>
      onHostEditRequested((hostId) => {
        const host = hostsForEdit.current.find((candidate) => candidate.id === hostId);
        if (!host) return;
        setNewSerial(false);
        setEditing(host);
      }),
    [],
  );
  /** Values for the host being created from an unsaved connection. */
  const [prefill, setPrefill] = useState<HostPrefill | undefined>(undefined);
  /** Tabs of unsaved connections that no longer offer "save as host". */
  const [savedAdhoc, setSavedAdhoc] = useState<Set<string>>(new Set());
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [status, setStatus] = useState<SshStatus | null>(null);

  const checkSsh = useCallback(() => {
    setStatus(null);
    sshStatus().then(setStatus).catch(console.error);
  }, []);

  useEffect(() => {
    loadSettings().catch((reason) => setLoadError(String(reason)));
    void loadTriggerConfig();
    checkSsh();
  }, [checkSsh]);
  const searchRef = useRef<HTMLInputElement>(null);
  // The hotkey window (Settings → General) brings the app forward: the terminal gets the keyboard.
  useEffect(() => startHotkeyWindow(() => focusTerminal(activePaneRef.current)), []);
  // Side panes give way before the terminal gets too narrow (workspaceFit.ts).
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [cellWidth, setCellWidth] = useState(8);
  const workspaceWidth = useElementWidth(workspaceRef);
  const monitorLayout = useMonitorLayout();

  const [revealHost, setRevealHost] = useState<{ id: string } | null>(null);
  const reload = useCallback(
    () =>
      loadHosts()
        .then((next) => {
          setSnapshot(next);
          setLoadError(null);
          return next;
        })
        .catch((reason) => {
          setLoadError(String(reason));
          return null;
        }),
    [],
  );

  // Hosts saved or deleted from another window refresh this list too.
  useEffect(() => onHostsChanged(reload), [reload]);

  const toggleFavorite = useCallback(
    (host: Host) => {
      setFavorite(host.id, !host.favorite)
        .then(reload)
        .catch((reason) => setLoadError(String(reason)));
    },
    [reload],
  );

  const removeHost = useCallback(
    (host: Host) => {
      deleteHost(host.id)
        .then(reload)
        .catch((reason) => setLoadError(String(reason)));
    },
    [reload],
  );

  const addTab = useCallback((hostId: string | null, title: string, color: string | null) => {
    const tab = newTab(hostId, title, color);
    setTabs((current) => [...current, tab]);
    setActiveKey(tab.key);
    return tab;
  }, []);

  // Clicking a host focuses its open tab; a new session needs a closed tab.
  const openHost = useCallback(
    (host: Host) => {
      const existing = tabs.find((tab) => tab.hostId === host.id);
      if (existing) setActiveKey(existing.key);
      else addTab(host.id, host.name, host.color);
    },
    [tabs, addTab],
  );

  // An address typed in the palette or confirmed from a link: no saved host.
  const quickConnect = useCallback(
    (target: Target) => {
      const hostId = adhocId(target);
      const existing = tabs.find((tab) => tab.hostId === hostId);
      if (existing) setActiveKey(existing.key);
      else addTab(hostId, formatTarget(target), null);
    },
    [tabs, addTab],
  );

  // What the MCP server may ask about the open terminals (McpHost). Read
  // through refs so the handlers always see the current tabs.
  const mcpRef = useRef({ tabs, hosts: snapshot.hosts, addTab });
  mcpRef.current = { tabs, hosts: snapshot.hosts, addTab };
  const mcpDeps = useMemo<BridgeDeps>(
    () => ({
      tabs: () =>
        mcpRef.current.tabs.map((tab) => ({
          hostId: tab.hostId,
          title: tab.title,
          paneIds: leaves(tab.panes.tree),
          paneConnected: (paneId) => tab.paneStatus[paneId]?.state === "connected",
        })),
      hostName: (hostId) => mcpRef.current.hosts.find((host) => host.id === hostId)?.name ?? null,
      terminal: (paneId) => terminalFor(paneId),
      openHost: (hostId) => {
        const { tabs: open, hosts, addTab: add } = mcpRef.current;
        const existing = open.find((tab) => tab.hostId === hostId);
        if (existing) return leaves(existing.panes.tree)[0] ?? null;
        const host = hosts.find((candidate) => candidate.id === hostId);
        if (!host) return null;
        return leaves(add(host.id, host.name, host.color).panes.tree)[0] ?? null;
      },
    }),
    [],
  );

  const saveAdhoc = useCallback((tab: Tab) => {
    const target = tab.hostId ? parseAdhocId(tab.hostId) : null;
    if (!target) return;
    setPrefill({
      name: target.host,
      fields: {
        alias: null,
        hostname: target.host,
        username: target.user,
        port: target.port,
        proxyJump: null,
        notes: "",
        shellIntegration: false,
      },
    });
    setNewSerial(false);
    setEditing(null);
    setAdhocTab(tab.key);
  }, []);
  const [adhocTab, setAdhocTab] = useState<string | null>(null);

  // A new host with another's settings (its saved secrets are not copied).
  const duplicateHost = useCallback((host: Host) => {
    setPrefill({
      name: t.hostCopyName.replace("{name}", host.name),
      fields: host.fields,
      groupId: host.groupId,
      tags: host.tags,
      color: host.color,
      environment: host.environment ?? null,
    });
    setNewSerial(false);
    setEditing(null);
    setAdhocTab(null);
  }, []);

  const openLocal = useCallback(() => addTab(null, t.localTerminal, null), [addTab]);

  // Another session like a tab's, in a new tab next to the others.
  const duplicateTab = useCallback(
    (key: string) => {
      const tab = tabs.find((candidate) => candidate.key === key);
      if (tab) addTab(tab.hostId, tab.title, tab.color);
    },
    [tabs, addTab],
  );
  const openHostInNewTab = useCallback((host: Host) => addTab(host.id, host.name, host.color), [addTab]);
  const renameTab = useCallback((key: string, title: string) => {
    setTabs((current) => current.map((tab) => (tab.key === key ? { ...tab, title } : tab)));
  }, []);
  const startSerialHost = useCallback(() => {
    setNav("hosts");
    setNewSerial(true);
    setEditing(null);
  }, []);

  // Sessions that outlived a window reload come back with the layout they had,
  // once. Sessions the saved layout does not know come back as tabs of their own.
  const restored = useRef(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    if (isTauri) setWindowLabel(getCurrentWindow().label);
    Promise.all([reload(), listSessions()])
      .then(([hosts, live]) => {
        const saved = loadLayout();
        const plan = planRestore(saved, live);
        if (plan.tabs.length === 0) return;
        const byId = new Map((hosts?.hosts ?? []).map((host) => [host.id, host]));
        const restoredTabs = plan.tabs.map((planned) => {
          const host = planned.hostId ? byId.get(planned.hostId) : undefined;
          const { tree, sessions } = deserialize(planned.tree, newPaneId);
          const order = leaves(tree);
          const state: PaneState = {
            tree,
            focused: order[planned.focused] ?? order[0],
            maximised: planned.maximised === null ? null : (order[planned.maximised] ?? null),
          };
          const title =
            host?.name ??
            (planned.hostId
              ? planned.hostId.replace(/^ssh-config:/, "").replace(/^adhoc:/, "").replace(/:22$/, "")
              : t.localTerminal);
          const tab = newTab(planned.hostId, title, host?.color ?? null, state);
          tab.restored = Object.fromEntries(
            Object.entries(sessions).filter((entry): entry is [string, string] => entry[1] !== null),
          );
          tab.groupId = planned.group ?? null;
          tab.filesOpen = planned.filesOpen && planned.hostId !== null;
          tab.filesMounted = tab.filesOpen;
          return tab;
        });
        // Keep tabs the user opened while this was loading.
        tabGroups.setGroups(parseGroups(saved?.groups));
        setTabs((current) => [...restoredTabs, ...current]);
        setActiveKey((current) => current ?? restoredTabs[plan.active ?? 0].key);
      })
      .catch((reason) => console.error(reason))
      .finally(() => setReady(true));
  }, [reload]);

  // The daemon's session behind each pane, kept for the saved layout.
  const sessionIds = useRef(new Map<string, string>());
  const persistRef = useRef<() => void>(() => {});
  persistRef.current = () => {
    if (!ready) return;
    // tmux windows are rebuilt from tmux itself; only real sessions are saved.
    const own = tabs.filter((tab) => !tab.tmux);
    saveLayout({
      version: 1,
      ...(tabGroups.groups.length > 0 ? { groups: tabGroups.groups } : {}),
      active: Math.max(0, own.findIndex((tab) => tab.key === activeKey)),
      tabs: own.map((tab) => {
        const order = leaves(tab.panes.tree);
        return {
          hostId: tab.hostId,
          ...(tab.groupId ? { group: tab.groupId } : {}),
          filesOpen: tab.filesOpen,
          tree: serialize(tab.panes.tree, (id) => sessionIds.current.get(id) ?? tab.restored[id] ?? null),
          focused: Math.max(0, order.indexOf(tab.panes.focused)),
          maximised: tab.panes.maximised === null ? null : order.indexOf(tab.panes.maximised),
        };
      }),
    });
  };
  useEffect(() => persistRef.current(), [tabs, activeKey, ready, tabGroups.groups]);
  const onSession = useCallback((paneId: string, sessionId: string) => {
    sessionIds.current.set(paneId, sessionId);
    persistRef.current();
  }, []);

  // Broadcast needs to know which panes belong to which tab.
  useEffect(() => {
    setPanes(new Map(tabs.map((tab) => [tab.key, leaves(tab.panes.tree)])));
  }, [tabs]);
  // The environment of each tab's saved host, so a change in the editor shows at once.
  const environments = useMemo(() => environmentsById(snapshot.hosts), [snapshot.hosts]);
  const viewTabs = useMemo(
    () => tabs.map((tab) => (tab.hostId && environments.has(tab.hostId) ? { ...tab, environment: environments.get(tab.hostId) } : tab)),
    [tabs, environments],
  );
  useEffect(() => {
    setProductionTabs(
      new Map(viewTabs.filter((tab) => isProduction(tab.environment)).map((tab) => [tab.key, tab.title])),
    );
  }, [viewTabs]);
  const broadcast = useBroadcast();

  const dropTab = useCallback(
    (key: string) => {
      const closing = tabs.find((tab) => tab.key === key);
      for (const pane of closing ? leaves(closing.panes.tree) : []) {
        terminalFor(pane)?.close();
        sessionIds.current.delete(pane);
      }
      // A tmux window leaves when tmux says it is gone (kill-pane was sent above).
      if (closing?.tmux) return;
      const index = tabs.findIndex((tab) => tab.key === key);
      const next = tabs.filter((tab) => tab.key !== key);
      setTabs(next);
      if (key === activeKey) setActiveKey(next[Math.min(index, next.length - 1)]?.key ?? null);
    },
    [tabs, activeKey],
  );

  // The tab menu's "close other tabs" and "close tabs to the right": `keep` stays open and active.
  const dropTabs = useCallback(
    (keys: string[], keep: string) => {
      const closing = new Set(keys);
      for (const tab of tabs) {
        if (!closing.has(tab.key)) continue;
        for (const pane of leaves(tab.panes.tree)) {
          terminalFor(pane)?.close();
          sessionIds.current.delete(pane);
        }
      }
      setTabs(tabs.filter((tab) => !closing.has(tab.key) || tab.tmux));
      if (activeKey === null || closing.has(activeKey)) setActiveKey(keep);
    },
    [tabs, activeKey],
  );

  // A close that has to ask first finishes on the tabs as they are then.
  const latestClose = useRef({ dropTab, dropTabs });
  latestClose.current = { dropTab, dropTabs };
  const panesOf = useCallback(
    (keys: string[]) => tabs.filter((tab) => keys.includes(tab.key)).flatMap((tab) => leaves(tab.panes.tree)),
    [tabs],
  );
  const closeTab = useCallback(
    (key: string) => {
      void confirmClose(panesOf([key])).then((ok) => ok && latestClose.current.dropTab(key));
    },
    [panesOf],
  );
  const closeTabs = useCallback(
    (keys: string[], keep: string) => {
      void confirmClose(panesOf(keys)).then((ok) => ok && latestClose.current.dropTabs(keys, keep));
    },
    [panesOf],
  );

  // Closing a whole tab group: asks first when something still runs in it (closeGuard).
  const dropMany = useCallback(
    (keys: string[]) => {
      const closing = new Set(keys);
      for (const tab of tabs) {
        if (!closing.has(tab.key)) continue;
        for (const pane of leaves(tab.panes.tree)) {
          terminalFor(pane)?.close();
          sessionIds.current.delete(pane);
        }
      }
      const remaining = tabs.filter((tab) => !closing.has(tab.key));
      setTabs(remaining);
      if (activeKey === null || closing.has(activeKey)) {
        const first = tabs.findIndex((tab) => closing.has(tab.key));
        setActiveKey(remaining[Math.min(Math.max(first, 0), remaining.length - 1)]?.key ?? null);
      }
    },
    [tabs, activeKey],
  );
  const latestDropMany = useRef(dropMany);
  latestDropMany.current = dropMany;
  const closeGroup = useCallback(
    (id: string) => {
      const keys = tabGroups.keysOf(id);
      void confirmClose(panesOf(keys)).then((ok) => ok && latestDropMany.current(keys));
    },
    [panesOf, tabGroups],
  );

  // Stable so terminals do not restart their sessions when the app re-renders.
  const updateStatus = useCallback((paneId: string, status: SessionStatus) => {
    setTabs((current) =>
      current.map((tab) =>
        leaves(tab.panes.tree).includes(paneId)
          ? withStatus({ ...tab, paneStatus: { ...tab.paneStatus, [paneId]: status } })
          : tab,
      ),
    );
  }, []);

  const updatePanes = useCallback((key: string, change: (state: PaneState) => PaneState) => {
    setTabs((current) =>
      current.map((tab) => (tab.key === key ? withStatus({ ...tab, panes: change(tab.panes) }) : tab)),
    );
  }, []);

  // A clicked notification brings its terminal forward (where the platform reports clicks).
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  useEffect(() => {
    setNotificationClickHandler((paneId) => {
      const tab = tabsRef.current.find((candidate) => leaves(candidate.panes.tree).includes(paneId));
      if (!tab) return;
      setActiveKey(tab.key);
      updatePanes(tab.key, (state) => focusPane(state, paneId));
    });
    return () => setNotificationClickHandler(null);
  }, [updatePanes]);

  // tmux control mode: the windows tmux reports become tabs, and follow it.
  const tmuxStates = useTmuxStates();
  useEffect(() => {
    const desired = desiredTabs(tmuxStates);
    setTabs((current) => {
      const make = (want: DesiredTab): Tab => {
        const gatewayTab = current.find((tab) => leaves(tab.panes.tree).includes(want.tmux.gateway));
        const tab = newTab(want.hostId, want.title, gatewayTab?.color ?? null, {
          tree: want.tree,
          focused: want.focused,
          maximised: want.zoomed ? want.focused : null,
        });
        tab.key = want.key;
        tab.tmux = want.tmux;
        tab.monitorOpen = false;
        return tab;
      };
      const result = syncTmuxTabs(current, desired, make);
      return result.changed ? result.tabs : current;
    });
  }, [tmuxStates]);
  // The window tmux brings to the front is the tab in front, unless the user is elsewhere.
  const shownWindow = useRef<Record<string, string>>({});
  useEffect(() => {
    const active = activeWindowKeys(tmuxStates);
    for (const gateway of Object.keys(shownWindow.current)) if (!(gateway in active)) delete shownWindow.current[gateway];
    for (const [gateway, key] of Object.entries(active)) {
      if (shownWindow.current[gateway] === key) continue;
      if (!tabs.some((tab) => tab.key === key)) continue;
      shownWindow.current[gateway] = key;
      const here = tabs.find((tab) => tab.key === activeKey);
      if (!here || here.tmux?.gateway === gateway || leaves(here.panes.tree).includes(gateway)) setActiveKey(key);
    }
  }, [tmuxStates, tabs, activeKey]);
  // The other way round: a tab brought to the front brings its window to the front in tmux.
  useEffect(() => {
    const ref = activeKey ? parseTmuxKey(activeKey) : null;
    if (ref?.id.startsWith("@")) tmuxGatewayFor(ref.gateway)?.driver?.selectWindow(ref.id);
  }, [activeKey]);

  const splitActive = useCallback(
    (axis: Axis) => {
      const tab = tabsRef.current.find((candidate) => candidate.key === activeKey);
      if (tab?.tmux) {
        // tmux makes the pane and tells us the layout.
        const focused = parseTmuxKey(tab.panes.focused);
        if (focused) tmuxGatewayFor(tab.tmux.gateway)?.driver?.splitPane(focused.id, axis);
      } else if (activeKey) updatePanes(activeKey, (state) => splitFocused(state, axis, newPaneId(), `split-${nextPane++}`));
    },
    [activeKey, updatePanes],
  );

  const dropPane = useCallback(
    (key: string, paneId: string) => {
      const tab = tabs.find((candidate) => candidate.key === key);
      if (!tab) return;
      if (leaves(tab.panes.tree).length < 2) return dropTab(key);
      terminalFor(paneId)?.close();
      sessionIds.current.delete(paneId);
      // A tmux pane goes when tmux reports the new layout.
      if (tab.tmux) return;
      setTabs((current) =>
        current.map((candidate) => {
          if (candidate.key !== key) return candidate;
          const panes = closeInState(candidate.panes, paneId);
          if (!panes) return candidate;
          const { [paneId]: _gone, ...paneStatus } = candidate.paneStatus;
          return withStatus({ ...candidate, panes, paneStatus });
        }),
      );
    },
    [tabs, dropTab],
  );
  const latestDropPane = useRef(dropPane);
  latestDropPane.current = dropPane;
  const closePane = useCallback((key: string, paneId: string) => {
    void confirmClose([paneId]).then((ok) => ok && latestDropPane.current(key, paneId));
  }, []);

  const setFilesOpen = useCallback((key: string, filesOpen: boolean) => {
    // The files pane and the toolbelt share one place beside the terminal.
    setTabs((current) =>
      current.map((tab) => (tab.key === key && tab.hostId ? { ...tab, filesOpen, filesMounted: true, toolbeltOpen: filesOpen ? false : tab.toolbeltOpen } : tab)),
    );
  }, []);
  const setToolbeltOpen = useCallback((key: string, toolbeltOpen: boolean) => {
    setTabs((current) => current.map((tab) => (tab.key === key ? { ...tab, toolbeltOpen, filesOpen: toolbeltOpen ? false : tab.filesOpen } : tab)));
  }, []);
  const toggleToolbelt = useCallback(
    (key?: string) => {
      const tab = tabs.find((candidate) => candidate.key === (key ?? activeKey));
      if (!tab) return;
      setToolbeltOpen(tab.key, !tab.toolbeltOpen);
      if (tab.toolbeltOpen) focusTerminal(tab.panes.focused);
    },
    [tabs, activeKey, setToolbeltOpen],
  );
  // The terminal's smart-selection menu: connect to an address, show a path.
  useEffect(() => onQuickConnectRequested(quickConnect), [quickConnect]);
  useEffect(
    () =>
      onOpenInFilesRequested((paneId, path) => {
        setTabs((current) =>
          current.map((tab) =>
            tab.hostId && leaves(tab.panes.tree).includes(paneId)
              ? { ...tab, filesOpen: true, filesMounted: true, toolbeltOpen: false, filesRequest: { path } }
              : tab,
          ),
        );
      }),
    [],
  );

  const setMonitorOpen = useCallback((key: string, monitorOpen: boolean) => {
    rememberMonitorOpen(monitorOpen);
    setTabs((current) => current.map((tab) => (tab.key === key && tab.hostId ? { ...tab, monitorOpen } : tab)));
  }, []);

  const toggleMonitor = useCallback(() => {
    const tab = tabs.find((candidate) => candidate.key === activeKey);
    if (!tab) return;
    setMonitorOpen(tab.key, !tab.monitorOpen);
    // The monitor only shows things: the keyboard stays with the terminal.
    focusTerminal(tab.panes.focused);
  }, [tabs, activeKey, setMonitorOpen]);

  const toggleFiles = useCallback(() => {
    const tab = tabs.find((candidate) => candidate.key === activeKey);
    if (!tab) return;
    setFilesOpen(tab.key, !tab.filesOpen);
    if (tab.filesOpen) focusTerminal(tab.panes.focused);
  }, [tabs, activeKey, setFilesOpen]);

  const activeTab = tabs.find((tab) => tab.key === activeKey);
  // Without a tab there is nothing to focus on: the window shows as usual.
  const focused = focusMode && tabs.length > 0;
  const settingsOpen = nav === "settings" && !focused;
  const hasTabs = tabs.length > 0;
  hasTabsRef.current = hasTabs;
  activePaneRef.current = activeTab?.panes.focused ?? null;
  const modalOpenRef = useRef(false);
  // When the control that had the keyboard goes away (a palette, a panel or a
  // menu closes) and nothing else takes it, it goes back to the terminal, as
  // in Windows Terminal and iTerm2, instead of to nowhere.
  useEffect(() => {
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget) return;
      window.requestAnimationFrame(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        if (modalOpenRef.current || document.querySelector("[aria-modal='true']")) return;
        terminalFor(activePaneRef.current)?.focus();
      });
    };
    document.addEventListener("focusout", onFocusOut);
    return () => document.removeEventListener("focusout", onFocusOut);
  }, []);
  // Beside the workspace, or over it (peek), or not at all.
  const sidebarDocked = !focused && (!sidebarHidden || !hasTabs);
  const peeking = !focused && !sidebarDocked && peek;
  modalOpenRef.current = settingsOpen || peeking;
  // A new session hides an unpinned sidebar; closing the last one shows it.
  const tabCount = useRef(tabs.length);
  useEffect(() => {
    const before = tabCount.current;
    tabCount.current = tabs.length;
    if (tabs.length > before) {
      setPeek(false);
      if (!sidebarPinned && !sidebarHidden) hideSidebar(true);
    } else if (tabs.length === 0 && before > 0) hideSidebar(false);
  }, [tabs.length, sidebarPinned, sidebarHidden, hideSidebar]);
  // Going to a tab (a host that was already open) also ends the peek.
  useEffect(() => setPeek(false), [activeKey]);
  // The keyboard goes with the sidebar when it comes over the terminal: its
  // search field, or its first control (Esc then puts it away).
  const sidebarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!peeking) return;
    const frame = window.requestAnimationFrame(() => {
      const panel = sidebarRef.current;
      if (!panel || panel.contains(document.activeElement)) return;
      panel.querySelector<HTMLElement>("input, button, [tabindex='0']")?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [peeking, nav]);
  const endPeek = useCallback(() => {
    setPeek(false);
    focusTerminal(activeTab?.panes.focused ?? null);
  }, [activeTab]);
  /** The SSH host a tab's monitor reads; null for local shells and serial ports. */
  const monitorHost = (hostId: string | null): Host | null => {
    const host = hostId ? snapshot.hosts.find((candidate) => candidate.id === hostId) : undefined;
    return host && !host.fields.serial ? host : null;
  };
  const activePane = activeTab?.panes.focused ?? null;

  const paneAction = useCallback(
    (action: PaneAction) => {
      if (!activeTab) return;
      if (action === "split-right") splitActive("row");
      else if (action === "split-down") splitActive("col");
      else if (action === "close-pane") closePane(activeTab.key, activeTab.panes.focused);
      else if (action === "focus-next") updatePanes(activeTab.key, (state) => cycleFocus(state, 1));
      else if (action === "focus-previous") updatePanes(activeTab.key, (state) => cycleFocus(state, -1));
      else if (action === "toggle-maximise") updatePanes(activeTab.key, toggleMaximise);
      else if (action === "copy-mode") terminalFor(activeTab.panes.focused)?.toggleCopyMode();
      else if (action === "toggle-broadcast-tab") guardedToggleTab(activeTab.key);
      else guardedToggleGlobal(activeTab.key);
    },
    [activeTab, splitActive, closePane, updatePanes],
  );

  // The composer docks under the tab's terminal; closing it gives the keyboard back to the terminal.
  const toggleComposerFor = useCallback((tab: Tab) => {
    const open = productivityState().composers.has(tab.key);
    toggleComposer(tab.key);
    if (open) focusTerminal(tab.panes.focused);
  }, []);
  useEffect(() => pruneComposers(tabs.map((tab) => tab.key)), [tabs]);
  // A tab's notes open over its terminal, whichever tab was in front.
  const openNotesFor = useCallback((key: string) => {
    setActiveKey(key);
    setNotesOpen(true);
  }, []);

  const focusSearch = useCallback(() => {
    setNav("hosts");
    window.requestAnimationFrame(() => searchRef.current?.focus());
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const shortcut = appShortcut(event);
      const here = inTerminal(event);
      if (shortcut === "search-hosts") setPaletteOpen(true);
      else if (shortcut === "shortcut-list") setShortcutsOpen(true);
      else if (shortcut === "settings") setNav("settings");
      else if (shortcut === "go-hosts") setNav("hosts");
      else if (shortcut === "go-forwards") setNav("forwards");
      else if (shortcut === "go-snippets") setNav("snippets");
      else if (shortcut === "go-team") setNav("team");
      else if (shortcut === "import") setImporting(true);
      else if (shortcut === "new-host") setEditing(null);
      // In a terminal "find" is the terminal's own; elsewhere it finds a host.
      else if (shortcut === "find" && !here) focusSearch();
      else if (shortcut === "find") return;
      else if ((shortcut === "next-tab" || shortcut === "prev-tab") && tabs.length > 1 && activeKey) {
        // Tabs folded into a group are skipped; picking one from the bar unfolds it.
        const shown = tabGroups.visible();
        const index = shown.indexOf(activeKey);
        const step = shortcut === "next-tab" ? 1 : -1;
        if (shown.length > 1 && index >= 0) setActiveKey(shown[(index + step + shown.length) % shown.length]);
      } else if (shortcut === "toggle-sidebar") {
        if (focusMode) setFocusMode(false);
        else toggleSidebar();
      } else if (shortcut === "toggle-focus") setFocusMode(!focusMode);
      else if (shortcut === "new-local") openLocal();
      // Closing acts on the focused pane first; the last pane closes the tab.
      else if (shortcut === "close-tab" && activeTab) closePane(activeTab.key, activeTab.panes.focused);
      else if (shortcut === "toggle-files") toggleFiles();
      else if (shortcut === "toggle-toolbelt") toggleToolbelt();
      else if (shortcut === "paste-history" && activeTab) openPasteHistory();
      else if (shortcut === "composer" && activeTab) toggleComposerFor(activeTab);
      else if (shortcut === "session-notes" && activeTab) toggleNotes();
      else if (shortcut === "split-right") paneAction("split-right");
      else if (shortcut === "split-down") paneAction("split-down");
      else if (shortcut === "toggle-broadcast") paneAction("toggle-broadcast-tab");
      else if (shortcut === "toggle-maximise") paneAction("toggle-maximise");
      // Inside a terminal the terminal itself enters copy mode.
      else if (shortcut === "copy-mode") {
        if (here) return;
        paneAction("copy-mode");
      }
      else if (shortcut && focusShortcuts[shortcut]) {
        const direction = focusShortcuts[shortcut];
        if (activeKey && direction) updatePanes(activeKey, (state) => moveFocus(state, direction));
      } else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeKey, activeTab, closePane, focusMode, focusSearch, openLocal, paneAction, setFocusMode, setNav, tabGroups, tabs, toggleComposerFor, toggleFiles, toggleToolbelt, toggleSidebar, updatePanes]);

  return (
    <MotionConfig reducedMotion="user">
    <TooltipProvider delayDuration={500}>
    <ConfirmProvider>
      <BroadcastGuardBridge />
      <CloseGuardBridge />
      <div className="relative flex h-full">
        <FirstRunPrompt />
        {!focused && (
          <IconRail
            active={nav}
            sidebarHidden={!sidebarDocked && !peeking}
            pinned={sidebarPinned && sidebarDocked}
            onChange={chooseNav}
            onTogglePin={hasTabs ? togglePin : undefined}
            onFocusMode={hasTabs ? () => setFocusMode(true) : undefined}
          />
        )}
        {peeking && (
          // Over the terminal: a click outside puts the sidebar away again.
          <div aria-hidden className="absolute inset-y-0 right-0 left-16 z-20" onPointerDown={endPeek} />
        )}
        {/* Switching sections is immediate in a desktop window (M9). */}
        <div
          key={nav}
          ref={sidebarRef}
          className={cn("flex shrink-0", peeking && "absolute inset-y-0 left-16 z-30 bg-bg shadow-3")}
          hidden={!sidebarDocked && !peeking}
          onKeyDown={
            peeking
              ? (event) => {
                  if (event.key === "Escape" && !event.defaultPrevented) {
                    event.preventDefault();
                    endPeek();
                  }
                }
              : undefined
          }
        >
        {nav === "hosts" ? (
          <HostList
            hosts={snapshot.hosts}
            groups={snapshot.groups}
            selectedId={activeTab?.hostId ?? null}
            onOpen={openHost}
            onOpenNew={openHostInNewTab}
            onDuplicate={duplicateHost}
            onQuickConnect={quickConnect}
            onEdit={(host) => {
              setNewSerial(false);
              setEditing(host);
            }}
            onToggleFavorite={toggleFavorite}
            onDelete={removeHost}
            onImport={() => setImporting(true)}
            onNewSerial={startSerialHost}
            searchRef={searchRef}
            reveal={revealHost}
          />
        ) : nav === "snippets" ? (
          <SnippetsPanel activeKey={activePane} />
        ) : nav === "forwards" ? (
          <ForwardsPanel hosts={snapshot.hosts} />
        ) : nav === "team" ? (
          <TeamVaults />
        ) : (
          <SettingsNav
            section={settingsSection}
            query={settingsQuery}
            onSection={setSettingsSection}
            onQuery={setSettingsQuery}
          />
        )}
        </div>
        <div className="relative flex min-w-0 flex-1">
        {settingsOpen && (
          <SettingsPage
            section={settingsSection}
            query={settingsQuery}
            showPicker={!sidebarDocked}
            onSection={setSettingsSection}
            onClose={closeSettings}
            status={status}
            onRecheck={checkSsh}
            onDataChanged={reload}
          />
        )}
        {/* Under the settings page, or the sidebar over them, the sessions
            keep their size and output but take no focus or keys. */}
        <main className="flex min-w-0 flex-1 flex-col bg-bg" inert={settingsOpen || peeking}>
          {tabs.length > 0 && (
            <TabBar
              tabs={viewTabs}
              activeKey={activeKey}
              onSelect={setActiveKey}
              onPick={(key) => focusTerminal(tabs.find((tab) => tab.key === key)?.panes.focused ?? null)}
              onClose={closeTab}
              onCloseMany={closeTabs}
              onDuplicate={duplicateTab}
              onMove={tabGroups.move}
              onRename={renameTab}
              onNew={openLocal}
              onNewTmuxWindow={
                activeTab?.tmux
                  ? () => tmuxGatewayFor(activeTab.tmux!.gateway)?.driver?.newWindow()
                  : undefined
              }
              serialHosts={serialHosts(snapshot.hosts)}
              onOpenHost={openHost}
              onNewSerial={startSerialHost}
              onToggleFiles={toggleFiles}
              monitorAvailable={monitorHost(activeTab?.hostId ?? null) !== null}
              onToggleMonitor={toggleMonitor}
              onToggleToolbelt={toggleToolbelt}
              onSplit={splitActive}
              onExitFocus={focused ? () => setFocusMode(false) : undefined}
              groups={tabGroups.groups}
              onCreateGroup={tabGroups.create}
              onAddToGroup={tabGroups.addTo}
              onRemoveFromGroup={tabGroups.removeFrom}
              onMoveToGroup={tabGroups.moveToGroup}
              onToggleGroup={tabGroups.toggle}
              onEditGroup={tabGroups.edit}
              onUngroup={tabGroups.ungroup}
              onCloseGroup={closeGroup}
              onNotes={openNotesFor}
            />
          )}
          {loadError && (
            <Notice className="m-4">
              {t.loadFailed}: {loadError}
            </Notice>
          )}
          {activeTab?.hostId?.startsWith("adhoc:") &&
            activeTab.status.state === "connected" &&
            !savedAdhoc.has(activeTab.key) && (
              <div className="flex items-center gap-3 border-b px-4 py-2">
                <p className="min-w-0 flex-1 truncate text-callout text-label-2">{t.adhocNotSaved}</p>
                <Button variant="quiet" size="sm" onClick={() => saveAdhoc(activeTab)}>
                  {t.saveAsHost}
                </Button>
              </div>
            )}
          {activeTab && scopeOf(broadcast, activeTab.key) && (
            <BroadcastBar
              scope={scopeOf(broadcast, activeTab.key)!}
              count={participants(broadcast, broadcast.panes, activeTab.key).length}
              onStop={() => setBroadcastScope(activeTab.key, null)}
            />
          )}
          <div ref={workspaceRef} className="relative min-h-0 flex-1">
            {tabs.map((tab) => {
              const host = monitorHost(tab.hostId);
              const fit = fitWorkspace({
                width: workspaceWidth,
                cellWidth,
                monitor: { open: Boolean(host && tab.monitorOpen), ...monitorLayout },
                filesOpen: Boolean(tab.hostId && tab.filesMounted && tab.filesOpen),
                toolbeltOpen: Boolean(tab.toolbeltOpen),
              });
              return (
              <div key={tab.key} className="relative flex h-full" hidden={tab.key !== activeKey}>
                {host && tab.monitorOpen && (
                  <MonitorPane
                    host={host}
                    visible
                    active={tab.key === activeKey}
                    forceRail={fit.monitorRail}
                    onClose={() => setMonitorOpen(tab.key, false)}
                  />
                )}
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <div className="flex min-h-0 min-w-0 flex-1">
                <PaneArea
                  onCellWidth={setCellWidth}
                  tabKey={tab.key}
                  hostId={tab.hostId}
                  environment={tab.hostId ? environments.get(tab.hostId) ?? null : null}
                  hostName={tab.title}
                  state={tab.panes}
                  restored={tab.restored}
                  active={tab.key === activeKey}
                  broadcast={broadcast}
                  onFocus={(paneId) => {
                    if (tab.tmux && paneId !== tab.panes.focused) {
                      const ref = parseTmuxKey(paneId);
                      if (ref) tmuxGatewayFor(ref.gateway)?.driver?.selectPane(ref.id);
                    }
                    updatePanes(tab.key, (state) => focusPane(state, paneId));
                  }}
                  onResize={(splitId, ratio) => {
                    const split = tab.tmux?.splits.find((candidate) => candidate.id === splitId);
                    if (tab.tmux && split) {
                      // tmux owns the layout: ask for the size, the new layout comes back.
                      tmuxGatewayFor(tab.tmux.gateway)?.driver?.resizePane(split.target, split.axis, ratio * split.total - 0.5);
                    } else updatePanes(tab.key, (state) => ({ ...state, tree: resizeSplit(state.tree, splitId, ratio) }));
                  }}
                  onClosePane={(paneId) => closePane(tab.key, paneId)}
                  onToggleMaximise={() => updatePanes(tab.key, toggleMaximise)}
                  onStatus={updateStatus}
                  onSession={onSession}
                />
                </div>
                {productivity.composers.has(tab.key) && (
                  <Composer
                    tabKey={tab.key}
                    paneId={tab.panes.focused}
                    hostName={tab.title}
                    environment={tab.hostId ? environments.get(tab.hostId) ?? null : null}
                    onClose={() => {
                      setComposer(tab.key, false);
                      focusTerminal(tab.panes.focused);
                    }}
                  />
                )}
                </div>
                {tab.toolbeltOpen && (
                  <Toolbelt
                    paneKey={tab.panes.focused}
                    hostId={tab.hostId}
                    hostName={tab.title}
                    environment={tab.hostId ? environments.get(tab.hostId) ?? null : null}
                    overlay={fit.toolbeltOverlay}
                    onClose={() => setToolbeltOpen(tab.key, false)}
                  />
                )}
                {tab.hostId && tab.filesMounted && (
                  <FilesPane
                    paneId={tab.panes.focused}
                    request={tab.filesRequest}
                    hostId={tab.hostId}
                    visible={tab.filesOpen}
                    overlay={fit.filesOverlay}
                    active={tab.key === activeKey && tab.filesOpen}
                    onClose={() => setFilesOpen(tab.key, false)}
                  />
                )}
              </div>
              );
            })}
            {activeTab && productivity.notes && (
              <NotesPanel
                noteId={activeTab.hostId ?? "local"}
                hostName={activeTab.title}
                boundsRef={workspaceRef}
                onClose={() => {
                  setNotesOpen(false);
                  focusTerminal(activeTab.panes.focused);
                }}
              />
            )}
            {!activeTab && <EmptyWorkspace
                onOpenLocal={openLocal}
                onNewHost={() => {
                  setPrefill(undefined);
                  setNewSerial(false);
                  setEditing(null);
                }}
                onImport={() => setImporting(true)}
                hostCount={snapshot.hosts.length}
                status={status}
              />}
          </div>
        </main>
        </div>
      </div>
      <AnimatePresence>
      {editing !== undefined && (
        <HostEditor
          host={editing}
          groups={snapshot.groups}
          serial={newSerial}
          prefill={prefill}
          onCancel={() => {
            setEditing(undefined);
            setPrefill(undefined);
          }}
          onDone={(saved) => {
            setEditing(undefined);
            if (prefill && adhocTab) setSavedAdhoc((current) => new Set(current).add(adhocTab));
            setPrefill(undefined);
            void reload().then((next) => {
              if (!saved) return;
              const host = next?.hosts.find((candidate) => candidate.id === saved.id);
              // The new host is picked in the list, and opened when asked to.
              setRevealHost({ id: saved.id });
              if (saved.connect && host) openHost(host);
            });
          }}
        />
      )}
      </AnimatePresence>
      <AnimatePresence>
      {importing && (
        <ImportDialog groups={snapshot.groups} onChanged={reload} onClose={() => setImporting(false)} />
      )}
      </AnimatePresence>
      <AnimatePresence>
      {paletteOpen && (
        <CommandPalette
          hosts={snapshot.hosts}
          activeKey={activePane}
          activeHostTab={Boolean(activeTab?.hostId)}
          onClose={() => setPaletteOpen(false)}
          onOpenHost={openHost}
          onQuickConnect={quickConnect}
          onOpenLocal={openLocal}
          onNewHost={() => {
            setPrefill(undefined);
            setNewSerial(false);
            setEditing(null);
          }}
          onImport={() => setImporting(true)}
          onToggleFiles={toggleFiles}
          onToggleMonitor={monitorHost(activeTab?.hostId ?? null) ? toggleMonitor : undefined}
          onToggleToolbelt={() => toggleToolbelt()}
          onPaneAction={paneAction}
          paneCount={activeTab ? leaves(activeTab.panes.tree).length : 0}
          maximised={activeTab?.panes.maximised != null}
          tabBroadcast={activeTab ? broadcast.tabs.has(activeTab.key) : false}
          globalBroadcast={broadcast.global}
          onNav={setNav}
          onShortcutList={() => setShortcutsOpen(true)}
          onPasteHistory={activeTab ? openPasteHistory : undefined}
          onComposer={activeTab ? () => toggleComposerFor(activeTab) : undefined}
          onNotes={activeTab ? toggleNotes : undefined}
        />
      )}
      </AnimatePresence>
      <AnimatePresence>
      {productivity.pasteHistory && (
        <PasteHistory
          onClose={() => {
            closePasteHistory();
            focusTerminal(activePane);
          }}
          onPaste={(text) => {
            terminalFor(activePane)?.pasteChecked?.(text);
            focusTerminal(activePane);
          }}
        />
      )}
      </AnimatePresence>
      <DeepLinkHandler onOpenHost={openHost} onQuickConnect={quickConnect} onError={setLoadError} />
      <AskpassDialog />
      <McpHost deps={mcpDeps} />
      <HostKeyDialog />
      <VaultUnlockDialog />
      <AnimatePresence>{shortcutsOpen && <ShortcutList onClose={() => setShortcutsOpen(false)} />}</AnimatePresence>
    </ConfirmProvider>
    </TooltipProvider>
    </MotionConfig>
  );
}
