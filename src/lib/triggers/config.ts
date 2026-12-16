import {
  ACTIONS,
  HIGHLIGHT_COLORS,
  MAX_HOST_RULES,
  MAX_NAME,
  MAX_PATTERN,
  MAX_RULES,
  MAX_SEND_TEXT,
  newRule,
  RULE_STATUSES,
  type TriggerRule,
} from "./rules";

/** What the bell does when the tab is in the background. */
export type BellAlert = "off" | "badge" | "notify";

export interface AlertPrefs {
  /** Notify when a command that ran this long finishes while its tab is out of sight. */
  longCommand: boolean;
  longCommandSeconds: number;
  /** Notifications the remote side asks for (OSC 9, OSC 777). */
  remote: boolean;
  bell: BellAlert;
}

export interface HostTriggers {
  /** Also apply the global rules (the default). */
  useGlobal: boolean;
  /** This host's own rules, checked after the global ones. */
  rules: TriggerRule[];
}

export interface TriggerConfig {
  version: 1;
  rules: TriggerRule[];
  /** By host id. Kept on this device; not part of a host's synced data. */
  hosts: Record<string, HostTriggers>;
  alerts: AlertPrefs;
}

export const MIN_LONG_SECONDS = 1;
export const MAX_LONG_SECONDS = 86_400;
export const MAX_HOSTS_WITH_RULES = 500;

export const defaultAlerts: AlertPrefs = { longCommand: true, longCommandSeconds: 10, remote: true, bell: "badge" };

export function defaultConfig(): TriggerConfig {
  return { version: 1, rules: [], hosts: {}, alerts: { ...defaultAlerts } };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number, fallback = "") => (typeof value === "string" ? value.slice(0, max) : fallback);
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;

function sanitizeRule(raw: unknown, index: number): TriggerRule | null {
  if (!isObject(raw)) return null;
  const base = newRule(text(raw.id, 64) || `rule-${index}`);
  return {
    ...base,
    name: text(raw.name, MAX_NAME),
    pattern: text(raw.pattern, MAX_PATTERN + 1),
    ignoreCase: typeof raw.ignoreCase === "boolean" ? raw.ignoreCase : base.ignoreCase,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : base.enabled,
    action: oneOf(raw.action, ACTIONS, base.action),
    color: oneOf(raw.color, HIGHLIGHT_COLORS, base.color),
    fill: oneOf(raw.fill, ["text", "background"] as const, base.fill),
    status: oneOf(raw.status, RULE_STATUSES, base.status),
    text: text(raw.text, MAX_SEND_TEXT + 1),
    pressEnter: typeof raw.pressEnter === "boolean" ? raw.pressEnter : base.pressEnter,
    confirmed: raw.confirmed === true,
  };
}

function sanitizeRules(raw: unknown, max: number): TriggerRule[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const rules: TriggerRule[] = [];
  for (const [index, item] of raw.entries()) {
    if (rules.length >= max) break;
    const rule = sanitizeRule(item, index);
    if (!rule || seen.has(rule.id)) continue;
    seen.add(rule.id);
    rules.push(rule);
  }
  return rules;
}

/** Reads what the store returned (or nothing) into a config that is safe to use. */
export function sanitizeConfig(raw: unknown): TriggerConfig {
  const config = defaultConfig();
  if (!isObject(raw)) return config;
  config.rules = sanitizeRules(raw.rules, MAX_RULES);
  if (isObject(raw.hosts)) {
    for (const [hostId, value] of Object.entries(raw.hosts).slice(0, MAX_HOSTS_WITH_RULES)) {
      if (!isObject(value)) continue;
      config.hosts[hostId] = { useGlobal: value.useGlobal !== false, rules: sanitizeRules(value.rules, MAX_HOST_RULES) };
    }
  }
  if (isObject(raw.alerts)) {
    const seconds = Number(raw.alerts.longCommandSeconds);
    config.alerts = {
      longCommand: typeof raw.alerts.longCommand === "boolean" ? raw.alerts.longCommand : defaultAlerts.longCommand,
      longCommandSeconds: Number.isFinite(seconds) ? Math.min(MAX_LONG_SECONDS, Math.max(MIN_LONG_SECONDS, Math.round(seconds))) : defaultAlerts.longCommandSeconds,
      remote: typeof raw.alerts.remote === "boolean" ? raw.alerts.remote : defaultAlerts.remote,
      bell: oneOf(raw.alerts.bell, ["off", "badge", "notify"] as const, defaultAlerts.bell),
    };
  }
  return config;
}

/** The rules that apply to a host's terminals: the global ones unless the host opted out, then its own. */
export function effectiveRules(config: TriggerConfig, hostId: string | null): TriggerRule[] {
  const own = hostId ? config.hosts[hostId] : undefined;
  const rules = [...(own && !own.useGlobal ? [] : config.rules), ...(own?.rules ?? [])];
  return rules.slice(0, MAX_RULES);
}

/** A new rule id that is not taken in `rules`. */
export function freshRuleId(rules: readonly TriggerRule[]): string {
  const taken = new Set(rules.map((rule) => rule.id));
  for (let attempt = 0; ; attempt += 1) {
    const id = `rule-${Date.now().toString(36)}${attempt === 0 ? "" : attempt}`;
    if (!taken.has(id)) return id;
  }
}

/** Moves the rule at `from` one place up or down. */
export function moveRule<T>(list: readonly T[], from: number, by: -1 | 1): T[] {
  const to = from + by;
  if (from < 0 || from >= list.length || to < 0 || to >= list.length) return [...list];
  const next = [...list];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}
