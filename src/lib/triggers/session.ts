import type { IDecoration, ITheme, Terminal } from "@xterm/xterm";
import { notifyUser } from "../alerts";
import { t } from "../i18n";
import type { IntegrationEvent } from "../shellIntegration/osc";
import { idleStatus, reduceStatus, type FinishedCommand, type TabActivity, type TabStatusEvent, type TabStatusState } from "../tabStatus";
import { effectiveRules, type AlertPrefs, type TriggerConfig } from "./config";
import { highlightColors, MAX_HIGHLIGHTS } from "./highlight";
import { TriggerMatcher } from "./matcher";
import { parseOsc777, parseOsc9, RateLimit, type RemoteNotification } from "./remoteNotify";
import { looksLikeSecretPrompt } from "./rules";
import { BufferScanner, type PlacedHit } from "./scanner";
import { onTriggerConfig, triggerConfig } from "./store";

/** What a terminal view gives this module, and what it may change in the tab. */
export interface SessionEnv {
  tabKey: string;
  hostId: string | null;
  /** The name notifications carry: the host's, or the local terminal's. */
  label(): string;
  /** The tab is in front and the window has the focus. */
  attending(): boolean;
  /** The tab's state changed: its status dot, the armed "alert on next mark", the bell badge. */
  setMeta(patch: { activity?: TabActivity; alertNext?: boolean; bell?: boolean }): void;
  /** True while the session is open and may be typed into. */
  canSend(): boolean;
  /** Types into the session as the person would. */
  send(data: string): void;
  theme(): ITheme;
  /** A rule that took too long was switched off. */
  onSlowRule?(name: string): void;
}

export interface SessionAlerts {
  /** Shell integration and `status=` reports. */
  integrationEvent(event: IntegrationEvent): void;
  /** The terminal rang (BEL, or a rule with the bell action). */
  bell(): void;
  /** The tab came to the front with the window focused. */
  attend(): void;
  /** The session is over. */
  ended(): void;
  setAlertNext(on: boolean): void;
  dispose(): void;
}

/** A tab's remote notifications: three per ten seconds. */
const REMOTE_LIMIT = 3;
const REMOTE_WINDOW_MS = 10_000;
const BELL_WINDOW_MS = 5_000;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Everything a terminal does with triggers, alerts and the tab's status:
 * runs the rules over the decoded lines, listens for OSC 9 and OSC 777, turns
 * shell-integration events into the status dot and "command finished"
 * notifications, and handles the bell.
 */
export function attachSessionAlerts(terminal: Terminal, env: SessionEnv): SessionAlerts {
  let status: TabStatusState = idleStatus;
  const prefs = (): AlertPrefs => triggerConfig().alerts;

  const publishStatus = (next: TabStatusState) => {
    const changed = next.activity !== status.activity || next.alertNext !== status.alertNext;
    status = next;
    if (changed) env.setMeta({ activity: next.activity ?? undefined, alertNext: next.alertNext });
  };

  const finishedNotice = (finished: FinishedCommand) => {
    const command = clip(finished.command?.trim() ?? "", 80);
    void notifyUser({
      title: `${env.label()}: ${t.alertFinishedTitle.replace("{command}", command)}`,
      body: [
        finished.seconds === null ? "" : t.alertFinishedBody.replace("{seconds}", String(finished.seconds)).replace("{code}", finished.exitCode === null ? t.alertFinishedUnknown : String(finished.exitCode)),
      ]
        .filter(Boolean)
        .join(""),
      tabKey: env.tabKey,
    });
  };

  const dispatch = (event: TabStatusEvent) => {
    const alerts = prefs();
    const result = reduceStatus(status, event, { longCommandSeconds: alerts.longCommand ? alerts.longCommandSeconds : 0 });
    publishStatus(result.state);
    if (result.notify) finishedNotice(result.notify);
  };

  // --- bell -------------------------------------------------------------
  const bellLimit = new RateLimit(1, BELL_WINDOW_MS);
  const ringBell = () => {
    const mode = prefs().bell;
    if (mode === "off" || env.attending()) return;
    env.setMeta({ bell: true });
    if (mode === "notify" && bellLimit.take(Date.now())) {
      void notifyUser({ title: env.label(), body: t.alertBellBody, tabKey: env.tabKey });
    }
  };
  const bell = terminal.onBell(ringBell);

  // --- notifications the remote asks for ---------------------------------
  const remoteLimit = new RateLimit(REMOTE_LIMIT, REMOTE_WINDOW_MS);
  const remote = (note: RemoteNotification | null) => {
    if (!note || !prefs().remote || !remoteLimit.take(Date.now())) return;
    // The remote chooses the text, so the host's name comes first: it cannot pose as another host.
    void notifyUser({ title: note.title ? `${env.label()}: ${note.title}` : env.label(), body: note.body, tabKey: env.tabKey });
  };
  const osc9 = terminal.parser.registerOscHandler(9, (data) => (remote(parseOsc9(data)), true));
  const osc777 = terminal.parser.registerOscHandler(777, (data) => (remote(parseOsc777(data)), true));

  // --- triggers ----------------------------------------------------------
  const matcher = new TriggerMatcher(effectiveRules(triggerConfig(), env.hostId), undefined, (rule) => env.onSlowRule?.(rule.name || rule.pattern));
  const scanner = new BufferScanner(terminal, matcher);
  const stopConfig = onTriggerConfig((config: TriggerConfig) => matcher.setRules(effectiveRules(config, env.hostId)));
  const highlights: IDecoration[] = [];

  const highlight = (hit: PlacedHit) => {
    const colors = highlightColors(hit.rule, env.theme());
    for (const piece of hit.pieces) {
      const decoration = terminal.registerDecoration({ marker: piece.marker, x: piece.x, width: piece.width, height: 1, ...colors });
      if (!decoration) continue;
      highlights.push(decoration);
      decoration.onDispose(() => {
        const at = highlights.indexOf(decoration);
        if (at >= 0) highlights.splice(at, 1);
      });
    }
    while (highlights.length > MAX_HIGHLIGHTS) highlights[0].dispose();
  };

  const run = (hit: PlacedHit) => {
    if (hit.held) return;
    const rule = hit.rule;
    switch (rule.action) {
      case "highlight":
        highlight(hit);
        break;
      case "notify":
        void notifyUser({ title: `${env.label()}: ${rule.name.trim() || t.actionNotify}`, body: clip(hit.line.trim(), 240), tabKey: env.tabKey });
        break;
      case "status":
        dispatch({ type: "report", status: rule.status });
        break;
      case "bell":
        ringBell();
        break;
      case "sendText":
        // The matcher already holds secret prompts; this is the second lock.
        if (env.canSend() && rule.confirmed && !looksLikeSecretPrompt(hit.line)) env.send(rule.text + (rule.pressEnter ? "\r" : ""));
        break;
    }
  };

  const parsed = terminal.onWriteParsed(() => {
    if (matcher.size === 0) {
      scanner.scan();
      return;
    }
    for (const hit of scanner.scan()) run(hit);
  });
  // Typing (not the terminal's own replies to the shell) answers a "waiting" status.
  const keys = terminal.onKey(() => {
    if (status.activity === "waiting" || status.activity === "done" || status.activity === "error") dispatch({ type: "input" });
  });

  return {
    integrationEvent(event) {
      if (event.kind === "commandStart") dispatch({ type: "commandStart", at: Date.now(), command: event.command });
      else if (event.kind === "commandEnd") dispatch({ type: "commandEnd", at: Date.now(), exitCode: event.exitCode, attending: env.attending() });
      else if (event.kind === "status") dispatch({ type: "report", status: event.status });
    },
    bell: ringBell,
    attend() {
      env.setMeta({ bell: false });
      dispatch({ type: "attend" });
    },
    ended: () => dispatch({ type: "ended" }),
    setAlertNext: (on) => dispatch({ type: "alertNext", on }),
    dispose() {
      bell.dispose();
      osc9.dispose();
      osc777.dispose();
      parsed.dispose();
      keys.dispose();
      stopConfig();
      scanner.dispose();
      for (const decoration of [...highlights]) decoration.dispose();
    },
  };
}
