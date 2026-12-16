import { describe, expect, it } from "vitest";
import { fitWorkspace, TERMINAL_MIN_WIDTH, TOOLBELT_WIDTH } from "./workspaceFit";

const monitor = { open: true, collapsed: false, width: 288 };

describe("fitWorkspace", () => {
  it("keeps the user's layout when the terminal has room", () => {
    expect(fitWorkspace({ width: 1440, monitor, filesOpen: true })).toEqual({ monitorRail: false, filesOverlay: false, toolbeltOverlay: false });
  });

  it("reserves 80 measured cells and the scrollbar when both sides are open", () => {
    for (const cellWidth of [7.5, 8, 10]) {
      const width = monitor.width + 400 + 80 * cellWidth + 32;
      expect(fitWorkspace({ width, monitor, filesOpen: true, cellWidth }).monitorRail).toBe(false);
      expect(fitWorkspace({ width: width - 1, monitor, filesOpen: true, cellWidth })).toEqual({
        monitorRail: true, filesOverlay: false, toolbeltOverlay: false,
      });
    }
  });

  it("folds the monitor first", () => {
    // The smallest window: 860 minus the icon rail and the host list.
    expect(fitWorkspace({ width: 508, monitor, filesOpen: false })).toEqual({ monitorRail: true, filesOverlay: false, toolbeltOverlay: false });
  });

  it("floats the files pane when even the rail leaves too little", () => {
    expect(fitWorkspace({ width: 508, monitor, filesOpen: true })).toEqual({ monitorRail: true, filesOverlay: true, toolbeltOverlay: false });
    expect(fitWorkspace({ width: 600, monitor: { ...monitor, open: false }, filesOpen: true })).toEqual({ monitorRail: false, filesOverlay: true, toolbeltOverlay: false });
  });

  it("docks the toolbelt when there is room and floats it when there is not", () => {
    const closed = { ...monitor, open: false };
    expect(fitWorkspace({ width: TERMINAL_MIN_WIDTH + TOOLBELT_WIDTH, monitor: closed, filesOpen: false, toolbeltOpen: true }).toolbeltOverlay).toBe(false);
    expect(fitWorkspace({ width: TERMINAL_MIN_WIDTH + TOOLBELT_WIDTH - 1, monitor: closed, filesOpen: false, toolbeltOpen: true })).toEqual({
      monitorRail: false,
      filesOverlay: false,
      toolbeltOverlay: true,
    });
    // The monitor folds first, as for the files pane.
    expect(fitWorkspace({ width: 508, monitor, filesOpen: false, toolbeltOpen: true })).toEqual({ monitorRail: true, filesOverlay: false, toolbeltOverlay: true });
  });

  it("leaves a folded or closed monitor alone", () => {
    expect(fitWorkspace({ width: 400, monitor: { ...monitor, collapsed: true }, filesOpen: false }).monitorRail).toBe(false);
  });

  it("does nothing before the width is known", () => {
    expect(fitWorkspace({ width: 0, monitor, filesOpen: true })).toEqual({ monitorRail: false, filesOverlay: false, toolbeltOverlay: false });
  });

  it("gives the terminal its minimum exactly at the boundary", () => {
    expect(fitWorkspace({ width: TERMINAL_MIN_WIDTH + 288, monitor, filesOpen: false }).monitorRail).toBe(false);
    expect(fitWorkspace({ width: TERMINAL_MIN_WIDTH + 287, monitor, filesOpen: false }).monitorRail).toBe(true);
  });
});
