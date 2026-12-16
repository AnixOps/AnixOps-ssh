import { describe, expect, it } from "vitest";
import {
  GROUP_COLORS,
  MAX_GROUPS,
  MAX_GROUP_NAME,
  addToGroup,
  createGroup,
  expandFor,
  groupKeys,
  moveTab,
  nextColor,
  normalize,
  parseGroups,
  recolorGroup,
  removeFromGroup,
  renameGroup,
  selectTabs,
  stripItems,
  toggleCollapse,
  ungroup,
  visibleKeys,
  type GroupState,
  type GroupedTab,
} from "./tabGroups";

const tabs = (...keys: string[]): GroupedTab[] => keys.map((key) => ({ key, groupId: null }));
const state = (...keys: string[]): GroupState => ({ tabs: tabs(...keys), groups: [] });
const order = (s: GroupState) => s.tabs.map((tab) => `${tab.key}${tab.groupId ? `:${tab.groupId}` : ""}`);
const green = { id: "g1", name: "Prod", color: GROUP_COLORS[6] };

describe("tab group reducer", () => {
  it("creates a group where the first selected tab was, tabs side by side", () => {
    const s = createGroup(state("a", "b", "c", "d", "e"), ["b", "d"], green);
    expect(order(s)).toEqual(["a", "b:g1", "d:g1", "c", "e"]);
    expect(s.groups).toEqual([{ ...green, collapsed: false }]);
  });

  it("adds tabs to a group after its last tab", () => {
    let s = createGroup(state("a", "b", "c", "d"), ["a", "b"], green);
    s = addToGroup(s, ["d"], "g1");
    expect(order(s)).toEqual(["a:g1", "b:g1", "d:g1", "c"]);
    expect(addToGroup(s, ["c"], "missing")).toBe(s);
  });

  it("moves a tab between groups", () => {
    let s = createGroup(state("a", "b", "c", "d"), ["a", "b"], green);
    s = createGroup(s, ["c", "d"], { id: "g2", name: "Dev", color: GROUP_COLORS[1] });
    s = addToGroup(s, ["a"], "g2");
    expect(order(s)).toEqual(["b:g1", "c:g2", "d:g2", "a:g2"]);
  });

  it("removes tabs from a group; they stay beside it, and an empty group disappears", () => {
    let s = createGroup(state("a", "b", "c"), ["a", "b"], green);
    s = removeFromGroup(s, ["a"]);
    expect(order(s)).toEqual(["b:g1", "a", "c"]);
    s = removeFromGroup(s, ["b"]);
    expect(s.groups).toEqual([]);
    expect(order(s)).toEqual(["b", "a", "c"]);
  });

  it("dragging a tab onto a grouped tab joins the group, onto a loose tab leaves it", () => {
    let s = createGroup(state("a", "b", "c", "d"), ["b", "c"], green);
    expect(order(moveTab(s, "d", "b"))).toEqual(["a", "d:g1", "b:g1", "c:g1"]);
    s = moveTab(s, "b", "d");
    expect(order(s)).toEqual(["a", "c:g1", "d", "b"].map((x) => x));
    expect(moveTab(s, "a", "a")).toBe(s);
    expect(moveTab(s, "a", "zzz")).toBe(s);
  });

  it("keeps the tabs of a group together whatever is dragged", () => {
    let s = createGroup(state("a", "b", "c", "d", "e"), ["b", "c"], green);
    s = moveTab(s, "a", "c");
    const positions = s.tabs.map((tab, index) => (tab.groupId ? index : -1)).filter((index) => index >= 0);
    expect(positions[positions.length - 1] - positions[0]).toBe(positions.length - 1);
  });

  it("renames, recolours and ungroups", () => {
    let s = createGroup(state("a", "b"), ["a", "b"], green);
    s = renameGroup(s, "g1", `  ${"x".repeat(100)}  `);
    expect(s.groups[0].name).toHaveLength(MAX_GROUP_NAME);
    s = recolorGroup(s, "g1", "chart-4");
    expect(s.groups[0].color).toBe("chart-4");
    s = ungroup(s, "g1");
    expect(s.groups).toEqual([]);
    expect(order(s)).toEqual(["a", "b"]);
  });

  it("limits the number of groups", () => {
    let s = state(...Array.from({ length: MAX_GROUPS + 3 }, (_, i) => `t${i}`));
    for (let i = 0; i < MAX_GROUPS + 2; i++) s = createGroup(s, [`t${i}`], { id: `g${i}`, name: `G${i}`, color: nextColor(s.groups) });
    expect(s.groups).toHaveLength(MAX_GROUPS);
  });

  it("picks unused colours first", () => {
    const s = createGroup(state("a"), ["a"], { id: "g", name: "A", color: GROUP_COLORS[0] });
    expect(nextColor(s.groups)).toBe(GROUP_COLORS[1]);
  });

  it("normalises dangling groups and scattered members", () => {
    const messy: GroupState = {
      tabs: [{ key: "a", groupId: "g1" }, { key: "b", groupId: null }, { key: "c", groupId: "g1" }, { key: "d", groupId: "gone" }],
      groups: [{ ...green, collapsed: false }, { id: "empty", name: "E", color: "chart-2", collapsed: false }],
    };
    const fixed = normalize(messy);
    expect(order(fixed)).toEqual(["a:g1", "c:g1", "b", "d"]);
    expect(fixed.groups.map((group) => group.id)).toEqual(["g1"]);
  });
});

describe("collapsing groups keeps the active tab visible", () => {
  const base = createGroup(state("a", "b", "c", "d"), ["b", "c"], green);

  it("folds a group without the active tab", () => {
    const result = toggleCollapse(base, "g1", "a");
    expect(result.activeKey).toBe("a");
    expect(visibleKeys(result.state)).toEqual(["a", "d"]);
    expect(groupKeys(result.state, "g1")).toEqual(["b", "c"]);
  });

  it("moves the active tab out to the next visible one (else the previous)", () => {
    expect(toggleCollapse(base, "g1", "b").activeKey).toBe("d");
    expect(toggleCollapse(base, "g1", "c").activeKey).toBe("d");
    const atEnd = createGroup(state("a", "b", "c"), ["b", "c"], green);
    expect(toggleCollapse(atEnd, "g1", "c").activeKey).toBe("a");
  });

  it("does not fold the only visible tabs away", () => {
    const all = createGroup(state("a", "b"), ["a", "b"], green);
    const result = toggleCollapse(all, "g1", "a");
    expect(result.state.groups[0].collapsed).toBe(false);
    expect(result.activeKey).toBe("a");
  });

  it("unfolds on a second toggle and when a hidden tab is picked", () => {
    const folded = toggleCollapse(base, "g1", "a").state;
    expect(toggleCollapse(folded, "g1", "a").state.groups[0].collapsed).toBe(false);
    expect(expandFor(folded, "c").groups[0].collapsed).toBe(false);
    expect(expandFor(folded, "a")).toBe(folded);
  });

  it("draws a chip before the group's tabs, and a count with the most urgent status when folded", () => {
    const open = stripItems(base, () => undefined);
    expect(open.map((item) => (item.type === "group" ? `[${item.group.name}]` : item.key))).toEqual(["a", "[Prod]", "b", "c", "d"]);
    const folded = toggleCollapse(base, "g1", "a").state;
    const items = stripItems(folded, (key) => (key === "b" ? "done" : key === "c" ? "error" : undefined));
    expect(items.map((item) => (item.type === "group" ? `[${item.group.name}]` : item.key))).toEqual(["a", "[Prod]", "d"]);
    const chip = items[1];
    expect(chip.type === "group" && chip.count).toBe(2);
    expect(chip.type === "group" && chip.activity).toBe("error");
    const openChip = open[1];
    expect(openChip.type === "group" && openChip.activity).toBeUndefined();
  });
});

describe("selecting tabs", () => {
  const keys = ["a", "b", "c", "d", "e"];
  it("toggles with Ctrl/Cmd and starts from the active tab", () => {
    expect(selectTabs(keys, [], "b", "d", "toggle")).toEqual(["b", "d"]);
    expect(selectTabs(keys, ["b", "d"], "b", "d", "toggle")).toEqual(["b"]);
  });
  it("takes the range from the anchor with Shift, either way", () => {
    expect(selectTabs(keys, [], "b", "d", "range")).toEqual(["b", "c", "d"]);
    expect(selectTabs(keys, [], "d", "a", "range")).toEqual(["a", "b", "c", "d"]);
    expect(selectTabs(keys, [], null, "c", "range")).toEqual(["c"]);
  });
  it("a plain click clears", () => {
    expect(selectTabs(keys, ["a", "b"], "a", "c", "none")).toEqual([]);
  });
});

describe("saved groups", () => {
  it("reads what is valid and drops the rest", () => {
    const parsed = parseGroups([
      { id: "g1", name: " Prod ", color: "chart-3", collapsed: true },
      { id: "g1", name: "dup", color: "chart-3" },
      { id: "g2", name: "bad colour", color: "red" },
      { id: 3, name: "x", color: "chart-1" },
      "junk",
    ]);
    expect(parsed).toEqual([{ id: "g1", name: "Prod", color: "chart-3", collapsed: true }]);
    expect(parseGroups("nope")).toEqual([]);
    expect(parseGroups(Array.from({ length: 100 }, (_, i) => ({ id: `g${i}`, name: "n", color: "chart-1" })))).toHaveLength(MAX_GROUPS);
  });
});
