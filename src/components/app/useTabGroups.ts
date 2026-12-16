import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { Tab } from "@/components/app/TabBar";
import { t } from "@/lib/i18n";
import {
  addToGroup,
  createGroup,
  expandFor,
  groupKeys,
  moveTab,
  nextColor,
  normalize,
  recolorGroup,
  removeFromGroup,
  renameGroup,
  toggleCollapse,
  ungroup,
  visibleKeys,
  MAX_GROUPS,
  type GroupState,
  type TabGroup,
} from "@/lib/tabGroups";

let nextGroup = 1;
const newGroupId = () => `group-${Date.now().toString(36)}-${nextGroup++}`;

/** The tab groups of the window, kept beside the tabs: every change goes through the
 *  reducers of lib/tabGroups.ts, so the tabs of a group stay together and the tab in
 *  front is never folded away. */
export function useTabGroups(
  tabs: Tab[],
  setTabs: Dispatch<SetStateAction<Tab[]>>,
  activeKey: string | null,
  setActiveKey: (key: string | null) => void,
) {
  const [groups, setGroupsState] = useState<TabGroup[]>([]);
  const groupsRef = useRef(groups);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const setGroups = useCallback((next: TabGroup[]) => {
    groupsRef.current = next;
    setGroupsState(next);
  }, []);
  groupsRef.current = groups;

  /** Runs a reducer on the tabs and groups together. The tabs are updated from their
   *  latest value, since a session's status can change them at any moment. */
  const apply = useCallback(
    (op: (state: GroupState<Tab>) => GroupState<Tab>) => {
      const before = groupsRef.current;
      setGroups(op({ tabs: tabsRef.current, groups: before }).groups);
      setTabs((current) => op({ tabs: current, groups: before }).tabs);
    },
    [setGroups, setTabs],
  );

  // A group whose last tab closed goes away.
  useEffect(() => {
    const next = normalize({ tabs, groups: groupsRef.current });
    if (next.groups.length !== groupsRef.current.length) setGroups(next.groups);
  }, [tabs, setGroups]);

  // Picking a tab inside a folded group (a host that is already open, a notification) unfolds it.
  useEffect(() => {
    if (!activeKey) return;
    const state = { tabs, groups };
    const next = expandFor(state, activeKey);
    if (next !== state) setGroups(next.groups);
  }, [activeKey, tabs, groups, setGroups]);

  const create = useCallback(
    (keys: string[]): string => {
      if (groupsRef.current.length >= MAX_GROUPS || keys.length === 0) return "";
      const id = newGroupId();
      apply((state) =>
        createGroup(state, keys, {
          id,
          name: t.tabGroupDefaultName.replace("{n}", String(nextGroup - 1)),
          color: nextColor(state.groups),
        }),
      );
      return id;
    },
    [apply],
  );

  return {
    groups,
    setGroups,
    create,
    addTo: useCallback((keys: string[], id: string) => apply((state) => addToGroup(state, keys, id)), [apply]),
    removeFrom: useCallback((keys: string[]) => apply((state) => removeFromGroup(state, keys)), [apply]),
    move: useCallback((from: string, to: string) => apply((state) => moveTab(state, from, to)), [apply]),
    moveToGroup: useCallback((key: string, id: string) => apply((state) => addToGroup(state, [key], id)), [apply]),
    edit: useCallback(
      (id: string, patch: Partial<Pick<TabGroup, "name" | "color">>) =>
        apply((state) => {
          let next = state;
          if (patch.name !== undefined) next = renameGroup(next, id, patch.name);
          if (patch.color !== undefined) next = recolorGroup(next, id, patch.color);
          return next;
        }),
      [apply],
    ),
    ungroup: useCallback((id: string) => apply((state) => ungroup(state, id)), [apply]),
    /** Folds or unfolds; folding the group the tab in front is in brings another tab forward. */
    toggle: useCallback(
      (id: string) => {
        const result = toggleCollapse({ tabs: tabsRef.current, groups: groupsRef.current }, id, activeKey);
        setGroups(result.state.groups);
        if (result.activeKey !== activeKey) setActiveKey(result.activeKey);
      },
      [activeKey, setActiveKey, setGroups],
    ),
    keysOf: useCallback((id: string) => groupKeys({ tabs: tabsRef.current, groups: groupsRef.current }, id), []),
    /** The tabs that show, in order: what Ctrl+Tab steps through. */
    visible: useCallback(() => visibleKeys({ tabs: tabsRef.current, groups: groupsRef.current }), []),
  };
}
