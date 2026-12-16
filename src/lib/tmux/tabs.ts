/* tmux windows as app tabs. `desiredTabs` says which tabs tmux's state calls
   for; `syncTmuxTabs` brings the open tabs to that, touching nothing else. */

import { leaves, type PaneNode, type PaneState } from "../panes";
import { cellPanes } from "./layout";
import { toPaneTree, type SplitInfo } from "./layout";
import type { GatewayState } from "./registry";
import { tmuxKey } from "./ids";

export interface TmuxTabInfo {
  gateway: string;
  window: string;
  /** The pane tmux had focused when this tab last took focus from it. */
  activePane: string | null;
  splits: SplitInfo[];
}

export interface DesiredTab {
  key: string;
  hostId: string | null;
  title: string;
  tree: PaneNode;
  focused: string;
  zoomed: boolean;
  tmux: TmuxTabInfo;
}

export function desiredTabs(states: readonly GatewayState[]): DesiredTab[] {
  const out: DesiredTab[] = [];
  for (const state of states) {
    if (state.snapshot.phase !== "ready") continue;
    for (const window of state.snapshot.windows) {
      const { tree, splits } = toPaneTree(window.root, window.id, (pane) => tmuxKey(state.gateway, pane));
      const panes = cellPanes(window.root).map((cell) => tmuxKey(state.gateway, cell.pane as string));
      const wanted = window.activePane ? tmuxKey(state.gateway, window.activePane) : null;
      out.push({
        key: tmuxKey(state.gateway, window.id),
        hostId: state.hostId,
        title: window.name || window.id,
        tree,
        focused: wanted && panes.includes(wanted) ? wanted : panes[0],
        zoomed: window.zoomed,
        tmux: { gateway: state.gateway, window: window.id, activePane: window.activePane, splits },
      });
    }
  }
  return out;
}

/** The window tmux has in front, per gateway (a tab key). */
export function activeWindowKeys(states: readonly GatewayState[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const state of states) {
    if (state.snapshot.phase === "ready" && state.snapshot.activeWindow) {
      out[state.gateway] = tmuxKey(state.gateway, state.snapshot.activeWindow);
    }
  }
  return out;
}

interface TabLike {
  key: string;
  title: string;
  panes: PaneState;
  tmux?: TmuxTabInfo;
}

export interface SyncResult<T> {
  tabs: T[];
  created: string[];
  changed: boolean;
}

/** Adds tabs for new windows (right after their gateway's tab), updates
 *  titles and layouts, and removes tabs whose window is gone. Tabs that
 *  need no change keep their identity. */
export function syncTmuxTabs<T extends TabLike>(tabs: T[], desired: DesiredTab[], make: (d: DesiredTab) => T): SyncResult<T> {
  const byKey = new Map(desired.map((d) => [d.key, d]));
  const created: string[] = [];
  let changed = false;
  const next: T[] = [];
  for (const tab of tabs) {
    if (!tab.tmux) {
      next.push(tab);
      continue;
    }
    const want = byKey.get(tab.key);
    if (!want) {
      changed = true;
      continue;
    }
    byKey.delete(tab.key);
    const tree = JSON.stringify(tab.panes.tree) === JSON.stringify(want.tree) ? tab.panes.tree : want.tree;
    const present = leaves(tree);
    // Focus follows tmux only when tmux's own idea changed.
    let focused = tab.panes.focused;
    if (want.tmux.activePane !== tab.tmux.activePane || !present.includes(focused)) focused = want.focused;
    const maximised = want.zoomed ? focused : null;
    const same =
      tree === tab.panes.tree &&
      focused === tab.panes.focused &&
      maximised === tab.panes.maximised &&
      tab.title === want.title &&
      JSON.stringify(tab.tmux) === JSON.stringify(want.tmux);
    if (same) next.push(tab);
    else {
      changed = true;
      next.push({ ...tab, title: want.title, tmux: want.tmux, panes: { tree, focused, maximised } });
    }
  }
  for (const want of desired) {
    if (!byKey.has(want.key)) continue;
    const tab = make(want);
    created.push(tab.key);
    changed = true;
    // After the gateway's tab, or after the last tab of the same gateway.
    let at = -1;
    next.forEach((existing, index) => {
      if (existing.tmux?.gateway === want.tmux.gateway || leaves(existing.panes.tree).includes(want.tmux.gateway)) at = index;
    });
    if (at < 0) next.push(tab);
    else next.splice(at + 1, 0, tab);
  }
  return { tabs: changed ? next : tabs, created, changed };
}
