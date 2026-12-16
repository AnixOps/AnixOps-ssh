/* Named, coloured tab groups (iTerm2 3.7, Chrome). A group is a run of
   neighbouring tabs with a name and a colour; it can fold into one chip.
   The functions are pure: they take the tabs in order (each with the group
   it is in) and the groups, and return new ones. Whatever they return keeps
   the rules the tab bar relies on:

   - the tabs of a group are next to each other;
   - a group with no tab is gone;
   - the active tab is never hidden: folding the group it is in moves the
     active tab out first, and picking a tab inside a folded group unfolds it. */

import type { TabActivity } from "./tabStatus";
import { strongest } from "./tabStatus";

/** Chart tokens of the design system (`--chart-n`); they follow the theme. */
export const GROUP_COLORS = ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "chart-6", "chart-7", "chart-8"] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];

export const isGroupColor = (value: unknown): value is GroupColor => GROUP_COLORS.includes(value as GroupColor);

/** Longest group name kept. */
export const MAX_GROUP_NAME = 40;
/** Groups at most, so the tab bar cannot be filled with chips. */
export const MAX_GROUPS = 24;

export interface TabGroup {
  id: string;
  name: string;
  color: GroupColor;
  collapsed: boolean;
}

export interface GroupedTab {
  key: string;
  groupId?: string | null;
}

export interface GroupState<T extends GroupedTab = GroupedTab> {
  tabs: T[];
  groups: TabGroup[];
}

export const cleanName = (name: string): string => name.trim().replace(/\s+/g, " ").slice(0, MAX_GROUP_NAME);

/** The first colour no group uses, else the one used least. */
export function nextColor(groups: readonly TabGroup[]): GroupColor {
  const counts = new Map<GroupColor, number>(GROUP_COLORS.map((color) => [color, 0]));
  for (const group of groups) counts.set(group.color, (counts.get(group.color) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => a[1] - b[1])[0][0];
}

/** Puts every group's tabs together (at the first one's place), and drops
 *  groups with no tab and references to groups that are gone. */
export function normalize<T extends GroupedTab>(state: GroupState<T>): GroupState<T> {
  const known = new Set(state.groups.map((group) => group.id));
  const tabs = state.tabs.map((tab) => (tab.groupId && !known.has(tab.groupId) ? { ...tab, groupId: null } : tab));
  const placed = new Set<string>();
  const ordered: T[] = [];
  for (const tab of tabs) {
    if (!tab.groupId) ordered.push(tab);
    else if (!placed.has(tab.groupId)) {
      placed.add(tab.groupId);
      ordered.push(...tabs.filter((other) => other.groupId === tab.groupId));
    }
  }
  const used = new Set(ordered.map((tab) => tab.groupId).filter(Boolean));
  return { tabs: ordered, groups: state.groups.filter((group) => used.has(group.id)) };
}

/** Takes `keys` out of the tabs; returns them (in tab order) and the rest. */
function take<T extends GroupedTab>(tabs: T[], keys: ReadonlySet<string>): { taken: T[]; rest: T[] } {
  return { taken: tabs.filter((tab) => keys.has(tab.key)), rest: tabs.filter((tab) => !keys.has(tab.key)) };
}

/** A new group with these tabs, placed where the first of them was. */
export function createGroup<T extends GroupedTab>(
  state: GroupState<T>,
  keys: readonly string[],
  group: Omit<TabGroup, "collapsed"> & { collapsed?: boolean },
): GroupState<T> {
  if (state.groups.length >= MAX_GROUPS || state.groups.some((existing) => existing.id === group.id)) return state;
  const wanted = new Set(keys);
  const at = state.tabs.findIndex((tab) => wanted.has(tab.key));
  if (at < 0) return state;
  const { taken, rest } = take(state.tabs, wanted);
  const before = state.tabs.slice(0, at).filter((tab) => !wanted.has(tab.key)).length;
  const moved = taken.map((tab) => ({ ...tab, groupId: group.id }));
  const tabs = [...rest.slice(0, before), ...moved, ...rest.slice(before)];
  return normalize({
    tabs,
    groups: [...state.groups, { id: group.id, name: cleanName(group.name), color: group.color, collapsed: group.collapsed ?? false }],
  });
}

/** Adds tabs to a group, after its last tab. */
export function addToGroup<T extends GroupedTab>(state: GroupState<T>, keys: readonly string[], groupId: string): GroupState<T> {
  if (!state.groups.some((group) => group.id === groupId)) return state;
  const { taken, rest } = take(state.tabs, new Set(keys));
  if (taken.length === 0) return state;
  let last = -1;
  rest.forEach((tab, index) => {
    if (tab.groupId === groupId) last = index;
  });
  const moved = taken.map((tab) => ({ ...tab, groupId }));
  const at = last < 0 ? rest.length : last + 1;
  return normalize({ ...state, tabs: [...rest.slice(0, at), ...moved, ...rest.slice(at)] });
}

/** Takes tabs out of their groups; they stay right after the group they left. */
export function removeFromGroup<T extends GroupedTab>(state: GroupState<T>, keys: readonly string[]): GroupState<T> {
  const wanted = new Set(keys);
  const leaving = state.tabs.filter((tab) => wanted.has(tab.key) && tab.groupId);
  if (leaving.length === 0) return state;
  const out = state.tabs.filter((tab) => !(wanted.has(tab.key) && tab.groupId));
  for (const tab of leaving) {
    let last = -1;
    out.forEach((other, index) => {
      if (other.groupId === tab.groupId) last = index;
    });
    // A group left with no tab disappears, so the tab keeps its own place.
    const at = last < 0 ? Math.min(state.tabs.findIndex((other) => other.key === tab.key), out.length) : last + 1;
    out.splice(at, 0, { ...tab, groupId: null });
  }
  return normalize({ ...state, tabs: out });
}

/** Drags tab `from` onto tab `to`: it takes `to`'s place and joins its group
 *  (or leaves its own when `to` is in none). */
export function moveTab<T extends GroupedTab>(state: GroupState<T>, from: string, to: string): GroupState<T> {
  if (from === to) return state;
  const source = state.tabs.findIndex((tab) => tab.key === from);
  const target = state.tabs.findIndex((tab) => tab.key === to);
  if (source < 0 || target < 0) return state;
  const tabs = [...state.tabs];
  const [moved] = tabs.splice(source, 1);
  tabs.splice(target, 0, { ...moved, groupId: state.tabs[target].groupId ?? null });
  return normalize({ ...state, tabs });
}

export function renameGroup<T extends GroupedTab>(state: GroupState<T>, id: string, name: string): GroupState<T> {
  const clean = cleanName(name);
  return { ...state, groups: state.groups.map((group) => (group.id === id ? { ...group, name: clean } : group)) };
}

export function recolorGroup<T extends GroupedTab>(state: GroupState<T>, id: string, color: GroupColor): GroupState<T> {
  return { ...state, groups: state.groups.map((group) => (group.id === id ? { ...group, color } : group)) };
}

export function ungroup<T extends GroupedTab>(state: GroupState<T>, id: string): GroupState<T> {
  return normalize({
    tabs: state.tabs.map((tab) => (tab.groupId === id ? { ...tab, groupId: null } : tab)),
    groups: state.groups.filter((group) => group.id !== id),
  });
}

export const groupKeys = (state: GroupState, id: string): string[] => state.tabs.filter((tab) => tab.groupId === id).map((tab) => tab.key);

/** Tabs that show: those not inside a folded group. */
export function visibleKeys(state: GroupState): string[] {
  const folded = new Set(state.groups.filter((group) => group.collapsed).map((group) => group.id));
  return state.tabs.filter((tab) => !tab.groupId || !folded.has(tab.groupId)).map((tab) => tab.key);
}

/** Folds or unfolds a group. Folding the group the active tab is in moves
 *  the active tab to the nearest one that stays visible (the next, else the
 *  previous); with none left to show, the group stays open. */
export function toggleCollapse<T extends GroupedTab>(
  state: GroupState<T>,
  id: string,
  activeKey: string | null,
): { state: GroupState<T>; activeKey: string | null } {
  const group = state.groups.find((candidate) => candidate.id === id);
  if (!group) return { state, activeKey };
  if (group.collapsed) {
    return { state: { ...state, groups: state.groups.map((other) => (other.id === id ? { ...other, collapsed: false } : other)) }, activeKey };
  }
  const folded: GroupState<T> = { ...state, groups: state.groups.map((other) => (other.id === id ? { ...other, collapsed: true } : other)) };
  const active = state.tabs.find((tab) => tab.key === activeKey);
  if (!active || active.groupId !== id) return { state: folded, activeKey };
  const visible = new Set(visibleKeys(folded));
  const at = state.tabs.findIndex((tab) => tab.key === activeKey);
  const next = state.tabs.slice(at + 1).find((tab) => visible.has(tab.key)) ?? [...state.tabs.slice(0, at)].reverse().find((tab) => visible.has(tab.key));
  return next ? { state: folded, activeKey: next.key } : { state, activeKey };
}

/** Unfolds the group a tab is in, so the tab picked is on screen. */
export function expandFor<T extends GroupedTab>(state: GroupState<T>, key: string): GroupState<T> {
  const groupId = state.tabs.find((tab) => tab.key === key)?.groupId;
  const group = state.groups.find((candidate) => candidate.id === groupId);
  if (!group?.collapsed) return state;
  return { ...state, groups: state.groups.map((other) => (other.id === group.id ? { ...other, collapsed: false } : other)) };
}

export type StripItem =
  | { type: "tab"; key: string; groupId: string | null }
  | { type: "group"; group: TabGroup; count: number; /** The most urgent status among the tabs of a folded group. */ activity: TabActivity | undefined };

/** What the tab bar draws, in order: a chip before each group's tabs, and
 *  the tabs of folded groups left out. */
export function stripItems(state: GroupState, activity: (key: string) => TabActivity | undefined): StripItem[] {
  const items: StripItem[] = [];
  const seen = new Set<string>();
  for (const tab of state.tabs) {
    const group = tab.groupId ? state.groups.find((candidate) => candidate.id === tab.groupId) : undefined;
    if (!group) {
      items.push({ type: "tab", key: tab.key, groupId: null });
      continue;
    }
    if (!seen.has(group.id)) {
      seen.add(group.id);
      const members = state.tabs.filter((other) => other.groupId === group.id);
      items.push({ type: "group", group, count: members.length, activity: group.collapsed ? strongest(members.map((member) => activity(member.key))) : undefined });
    }
    if (!group.collapsed) items.push({ type: "tab", key: tab.key, groupId: group.id });
  }
  return items;
}

/** The tabs a click selects: Shift+click takes the range from the anchor,
 *  Ctrl/⌘+click toggles one, a plain click selects none. */
export function selectTabs(
  order: readonly string[],
  selected: readonly string[],
  anchor: string | null,
  clicked: string,
  mode: "toggle" | "range" | "none",
): string[] {
  if (mode === "none") return [];
  if (mode === "toggle") {
    const set = new Set(selected.length === 0 && anchor ? [anchor] : selected);
    if (!set.delete(clicked)) set.add(clicked);
    return order.filter((key) => set.has(key));
  }
  const from = order.indexOf(anchor ?? clicked);
  const to = order.indexOf(clicked);
  if (from < 0 || to < 0) return [clicked];
  const [low, high] = from < to ? [from, to] : [to, from];
  return order.slice(low, high + 1);
}

/* What is saved with the layout, so groups come back with the tabs. */

export interface SavedGroup {
  id: string;
  name: string;
  color: GroupColor;
  collapsed: boolean;
}

export function parseGroups(value: unknown): SavedGroup[] {
  if (!Array.isArray(value)) return [];
  const out: SavedGroup[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const group = item as Partial<SavedGroup>;
    if (typeof group.id !== "string" || typeof group.name !== "string" || !isGroupColor(group.color)) continue;
    if (out.some((existing) => existing.id === group.id)) continue;
    out.push({ id: group.id, name: cleanName(group.name), color: group.color, collapsed: group.collapsed === true });
    if (out.length >= MAX_GROUPS) break;
  }
  return out;
}
