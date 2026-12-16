import { useEffect, useState, type RefObject } from "react";

/** The narrowest a terminal gets beside the side panes: about 56 columns at
 *  the default font size, enough for a prompt and a command. */
export const TERMINAL_MIN_WIDTH = 440;
/** Width of the folded monitor (MonitorPane's rail). */
export const MONITOR_RAIL_WIDTH = 52;
/** Width of the files pane (`w-100`). */
export const FILES_WIDTH = 400;
/** Width of the toolbelt (`w-80`). It and the files pane share one place, so only one is open. */
export const TOOLBELT_WIDTH = 320;

export interface WorkspaceFit {
  /** The monitor shows as its rail although the user left it open. */
  monitorRail: boolean;
  /** The files pane floats over the terminal instead of taking width. */
  filesOverlay: boolean;
  /** The toolbelt floats over the terminal instead of taking width. */
  toolbeltOverlay: boolean;
}

/** Decides how the side panes of a tab fit in `width` px so the terminal
 *  keeps at least TERMINAL_MIN_WIDTH: first the monitor folds to its rail,
 *  then the files pane floats over the terminal. Nothing is remembered; a
 *  wider window gets the panes back as the user left them. */
export function fitWorkspace({
  width,
  monitor,
  filesOpen,
  toolbeltOpen = false,
  cellWidth = 8,
}: {
  width: number;
  monitor: { open: boolean; collapsed: boolean; width: number };
  filesOpen: boolean;
  toolbeltOpen?: boolean;
  cellWidth?: number;
}): WorkspaceFit {
  const fit = { monitorRail: false, filesOverlay: false, toolbeltOverlay: false };
  // Not measured yet (a hidden tab): keep the user's layout.
  if (width <= 0) return fit;
  const files = filesOpen ? FILES_WIDTH : toolbeltOpen ? TOOLBELT_WIDTH : 0;
  let side = monitor.open ? (monitor.collapsed ? MONITOR_RAIL_WIDTH : monitor.width) : 0;
  // Fold the monitor before compressing a terminal between two side panes.
  // Leave room for the terminal padding and scrollbar. Keep the smaller hard
  // floor for overlays, so both the prompt and files remain usable side by side.
  const preferred = files ? Math.max(TERMINAL_MIN_WIDTH, Math.ceil(80 * cellWidth) + 32) : TERMINAL_MIN_WIDTH;
  if (width - side - files >= preferred) return fit;
  if (monitor.open && !monitor.collapsed) {
    fit.monitorRail = true;
    side = MONITOR_RAIL_WIDTH;
  }
  if (width - side - files < TERMINAL_MIN_WIDTH) {
    if (filesOpen) fit.filesOverlay = true;
    else if (toolbeltOpen) fit.toolbeltOverlay = true;
  }
  return fit;
}

/** The content width of an element, kept current with a ResizeObserver. */
export function useElementWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}
