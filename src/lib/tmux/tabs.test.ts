import { describe, expect, it } from "vitest";
import { FakeTmux } from "./fakeServer";
import { TmuxDriver } from "./driver";
import { activeWindowKeys, desiredTabs, syncTmuxTabs, type TmuxTabInfo } from "./tabs";
import type { GatewayState } from "./registry";
import { initialState, leaves, type PaneState } from "../panes";
import { ManualTimers } from "./testutil";

interface T {
  key: string;
  title: string;
  panes: PaneState;
  tmux?: TmuxTabInfo;
}

function session() {
  const timers = new ManualTimers();
  const queue: string[] = [];
  let feeding = false;
  const driver: TmuxDriver = new TmuxDriver({ send: (l) => server.receive(l), timers });
  const server: FakeTmux = new FakeTmux({
    out: (text) => {
      queue.push(text);
      if (feeding) return;
      feeding = true;
      while (queue.length) driver.feed(queue.shift() as string);
      feeding = false;
    },
  });
  server.start();
  const states = (): GatewayState[] => [{ gateway: "pane-1", hostId: "h1", snapshot: driver.snapshot() }];
  return { driver, server, states };
}

const make = (d: { key: string; title: string; tree: PaneState["tree"]; focused: string; tmux: TmuxTabInfo }): T => ({
  key: d.key,
  title: d.title,
  panes: { tree: d.tree, focused: d.focused, maximised: null },
  tmux: d.tmux,
});

describe("tmux windows as tabs", () => {
  it("makes a tab per window with the panes as the layout tree", () => {
    const { driver, states } = session();
    driver.splitPane("%0", "row");
    const desired = desiredTabs(states());
    expect(desired).toHaveLength(1);
    expect(desired[0].key).toBe("tmux:pane-1:@0");
    expect(desired[0].hostId).toBe("h1");
    expect(leaves(desired[0].tree)).toEqual(["tmux:pane-1:%0", "tmux:pane-1:%1"]);
    // tmux's active pane is the new one.
    expect(desired[0].focused).toBe("tmux:pane-1:%1");
    expect(desired[0].tmux.splits).toHaveLength(1);
  });

  it("adds tabs after the gateway's tab and leaves other tabs alone", () => {
    const { states, driver } = session();
    driver.newWindow();
    const gateway: T = { key: "tab-1", title: "host", panes: initialState("pane-1") };
    const other: T = { key: "tab-2", title: "other", panes: initialState("pane-7") };
    const result = syncTmuxTabs([gateway, other], desiredTabs(states()), make);
    expect(result.tabs.map((t) => t.key)).toEqual(["tab-1", "tmux:pane-1:@0", "tmux:pane-1:@1", "tab-2"]);
    expect(result.tabs[0]).toBe(gateway);
    expect(result.tabs[3]).toBe(other);
    expect(result.created).toEqual(["tmux:pane-1:@0", "tmux:pane-1:@1"]);
  });

  it("is a no-op when nothing changed", () => {
    const { states } = session();
    const first = syncTmuxTabs<T>([{ key: "tab-1", title: "h", panes: initialState("pane-1") }], desiredTabs(states()), make);
    const again = syncTmuxTabs(first.tabs, desiredTabs(states()), make);
    expect(again.changed).toBe(false);
    expect(again.tabs).toBe(first.tabs);
  });

  it("follows a split, a rename and tmux's focus, and keeps the user's focus otherwise", () => {
    const { states, driver } = session();
    let tabs = syncTmuxTabs<T>([{ key: "tab-1", title: "h", panes: initialState("pane-1") }], desiredTabs(states()), make).tabs;
    driver.splitPane("%0", "col");
    driver.feed("%window-renamed @0 logs\r\n");
    tabs = syncTmuxTabs(tabs, desiredTabs(states()), make).tabs;
    const tab = tabs[1];
    expect(tab.title).toBe("logs");
    expect(leaves(tab.panes.tree)).toHaveLength(2);
    expect(tab.panes.focused).toBe("tmux:pane-1:%1");
    // The user clicks the first pane; an unrelated change must not take focus back.
    tabs = tabs.map((t, i) => (i === 1 ? { ...t, panes: { ...t.panes, focused: "tmux:pane-1:%0" } } : t));
    driver.feed("%window-renamed @0 logs2\r\n");
    tabs = syncTmuxTabs(tabs, desiredTabs(states()), make).tabs;
    expect(tabs[1].panes.focused).toBe("tmux:pane-1:%0");
    expect(tabs[1].title).toBe("logs2");
    // The click told tmux (select-pane); tmux then moves its focus elsewhere: the app follows.
    driver.feed("%window-pane-changed @0 %0\r\n");
    tabs = syncTmuxTabs(tabs, desiredTabs(states()), make).tabs;
    driver.feed("%window-pane-changed @0 %1\r\n");
    tabs = syncTmuxTabs(tabs, desiredTabs(states()), make).tabs;
    expect(tabs[1].panes.focused).toBe("tmux:pane-1:%1");
  });

  it("maximises the pane of a zoomed window", () => {
    const { states, driver } = session();
    let tabs = syncTmuxTabs<T>([{ key: "tab-1", title: "h", panes: initialState("pane-1") }], desiredTabs(states()), make).tabs;
    driver.feed("%layout-change @0 b25d,80x24,0,0,0 b25d,80x24,0,0,0 *Z\r\n");
    tabs = syncTmuxTabs(tabs, desiredTabs(states()), make).tabs;
    expect(tabs[1].panes.maximised).toBe("tmux:pane-1:%0");
  });

  it("removes the tabs of a window that closed and of a gateway that ended", () => {
    const { states, driver } = session();
    driver.newWindow();
    let tabs = syncTmuxTabs<T>([{ key: "tab-1", title: "h", panes: initialState("pane-1") }], desiredTabs(states()), make).tabs;
    expect(tabs).toHaveLength(3);
    driver.killWindow("@1");
    tabs = syncTmuxTabs(tabs, desiredTabs(states()), make).tabs;
    expect(tabs.map((t) => t.key)).toEqual(["tab-1", "tmux:pane-1:@0"]);
    tabs = syncTmuxTabs(tabs, desiredTabs([]), make).tabs;
    expect(tabs.map((t) => t.key)).toEqual(["tab-1"]);
  });

  it("names the window tmux has in front", () => {
    const { states, driver } = session();
    driver.newWindow();
    expect(activeWindowKeys(states())).toEqual({ "pane-1": "tmux:pane-1:@1" });
    expect(activeWindowKeys([])).toEqual({});
  });

  it("makes no tabs before the session is ready", () => {
    const timers = new ManualTimers();
    const driver = new TmuxDriver({ send: () => {}, timers });
    expect(desiredTabs([{ gateway: "pane-1", hostId: null, snapshot: driver.snapshot() }])).toEqual([]);
  });
});
