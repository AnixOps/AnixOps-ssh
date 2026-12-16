import type { ReportedStatus } from "./shellIntegration/osc";

/**
 * What a tab says about its terminal at a glance (iTerm2 3.7 "Session
 * Status", "Alert on next mark"). Absent means nothing to say.
 *
 * - running: the shell reported a command that has not finished (or a tool
 *   said `status=running`);
 * - waiting: a trigger or a tool says the terminal waits for the person;
 * - done / error: a command finished (exit 0 / not 0) while the tab was out
 *   of sight; they clear when the person comes back or types.
 */
export type TabActivity = "running" | "waiting" | "done" | "error";

/** Which one a tab shows when its panes disagree: what needs a person first. */
export const ACTIVITY_PRIORITY: readonly TabActivity[] = ["error", "waiting", "done", "running"];

export function strongest(activities: readonly (TabActivity | undefined)[]): TabActivity | undefined {
  for (const activity of ACTIVITY_PRIORITY) if (activities.includes(activity)) return activity;
  return undefined;
}

export interface TabStatusState {
  activity: TabActivity | null;
  /** The next command to finish raises a notification (the tab menu's "Alert when this command finishes"). */
  alertNext: boolean;
  /** When the running command started (ms, caller's clock). */
  startedAt: number | null;
  command: string | null;
}

export const idleStatus: TabStatusState = { activity: null, alertNext: false, startedAt: null, command: null };

export type TabStatusEvent =
  | { type: "commandStart"; at: number; command: string }
  /** `attending`: the tab is in front and the window has the focus. */
  | { type: "commandEnd"; at: number; exitCode: number | null; attending: boolean }
  /** A trigger or `OSC 6973 ; status=` set (or cleared) the status. */
  | { type: "report"; status: ReportedStatus }
  /** The tab came to the front with the window focused. */
  | { type: "attend" }
  /** The person typed in this terminal. */
  | { type: "input" }
  | { type: "alertNext"; on: boolean }
  /** The session ended: nothing is running or waiting any more. */
  | { type: "ended" };

export interface FinishedCommand {
  command: string | null;
  exitCode: number | null;
  /** Whole seconds it ran; null when the start was not seen. */
  seconds: number | null;
}

export interface StatusPrefs {
  /** Notify when a command that ran at least this many seconds finishes out of sight; 0 is off. */
  longCommandSeconds: number;
}

export interface Transition {
  state: TabStatusState;
  /** Set when a notification about a finished command should be raised. */
  notify: FinishedCommand | null;
}

/** The status machine: a pure function, so the rules can be tested without a terminal. */
export function reduceStatus(state: TabStatusState, event: TabStatusEvent, prefs: StatusPrefs): Transition {
  switch (event.type) {
    case "commandStart":
      return { state: { ...state, activity: "running", startedAt: event.at, command: event.command }, notify: null };
    case "commandEnd": {
      // A finish whose start was lost (the delivery line, a reattach) says nothing.
      if (state.startedAt === null) return { state, notify: null };
      const seconds = Math.max(0, Math.round((event.at - state.startedAt) / 1000));
      const finished: FinishedCommand = { command: state.command, exitCode: event.exitCode, seconds };
      const long = prefs.longCommandSeconds > 0 && seconds >= prefs.longCommandSeconds;
      const notify = state.alertNext || (!event.attending && long) ? finished : null;
      const activity: TabActivity | null = event.attending ? null : event.exitCode === 0 || event.exitCode === null ? "done" : "error";
      return { state: { activity, alertNext: false, startedAt: null, command: null }, notify };
    }
    case "report":
      return { state: { ...state, activity: event.status === "clear" ? null : event.status }, notify: null };
    case "attend":
      return { state: state.activity === "running" ? state : { ...state, activity: null }, notify: null };
    case "input":
      return { state: state.activity === "running" || state.activity === null ? state : { ...state, activity: null }, notify: null };
    case "alertNext":
      return { state: { ...state, alertNext: event.on }, notify: null };
    case "ended":
      return {
        state: { ...state, activity: state.activity === "done" || state.activity === "error" ? state.activity : null, startedAt: null, command: null },
        notify: null,
      };
  }
}
