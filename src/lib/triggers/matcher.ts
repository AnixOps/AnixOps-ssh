import {
  compileRule,
  examined,
  looksLikeSecretPrompt,
  MAX_MATCHES_PER_LINE,
  MAX_RULES,
  MAX_SENDS_PER_MINUTE,
  SLOW_MATCH_MS,
  THROTTLE_MS,
  type TriggerRule,
} from "./rules";

/** One match of a rule in a line. */
export interface TriggerHit {
  rule: TriggerRule;
  /** Offsets in the examined text. */
  start: number;
  end: number;
  text: string;
  /** The action must not run now: the rule fired less than a second ago, the
   *  terminal sent too much, or the line asks for a secret. */
  held: boolean;
}

export interface MatcherClock {
  /** Milliseconds, monotonic. */
  now(): number;
}

const systemClock: MatcherClock = { now: () => (typeof performance === "undefined" ? Date.now() : performance.now()) };

/**
 * Applies the rules to one line of decoded output at a time, within the
 * limits in rules.ts: at most {@link MAX_RULES} rules, 4 KiB of a line,
 * {@link MAX_MATCHES_PER_LINE} matches per rule and line, and one
 * notification, reply or bell per rule and second. A rule that takes too long
 * once is switched off until the rules change.
 */
export class TriggerMatcher {
  private compiled: { rule: TriggerRule; regex: RegExp }[] = [];
  private lastFired = new Map<string, number>();
  private sends: number[] = [];
  private slow = new Set<string>();

  constructor(
    rules: readonly TriggerRule[] = [],
    private readonly clock: MatcherClock = systemClock,
    private readonly onSlow: (rule: TriggerRule, ms: number) => void = () => {},
  ) {
    this.setRules(rules);
  }

  setRules(rules: readonly TriggerRule[]) {
    this.compiled = [];
    for (const rule of rules) {
      if (this.compiled.length >= MAX_RULES) break;
      if (!rule.enabled) continue;
      const regex = compileRule(rule);
      if (regex) this.compiled.push({ rule, regex });
    }
    this.slow.clear();
  }

  get size(): number {
    return this.compiled.length;
  }

  /** Rules that were switched off for taking too long. */
  slowRules(): string[] {
    return [...this.slow];
  }

  scan(line: string): TriggerHit[] {
    const text = examined(line);
    if (text.trim() === "") return [];
    const hits: TriggerHit[] = [];
    for (const { rule, regex } of this.compiled) {
      if (this.slow.has(rule.id)) continue;
      const began = this.clock.now();
      let found = 0;
      regex.lastIndex = 0;
      for (let match = regex.exec(text); match !== null && found < MAX_MATCHES_PER_LINE; match = regex.exec(text)) {
        if (match[0] === "") {
          regex.lastIndex += 1;
          continue;
        }
        found += 1;
        hits.push({ rule, start: match.index, end: match.index + match[0].length, text: match[0], held: false });
      }
      const took = this.clock.now() - began;
      if (took >= SLOW_MATCH_MS) {
        this.slow.add(rule.id);
        this.onSlow(rule, took);
      }
    }
    return this.hold(hits, text);
  }

  /** Marks the hits whose action must wait, and records the ones that run. */
  private hold(hits: TriggerHit[], line: string): TriggerHit[] {
    const now = this.clock.now();
    this.sends = this.sends.filter((at) => now - at < 60_000);
    const fired = new Set<string>();
    for (const hit of hits) {
      const { action, id } = hit.rule;
      if (action !== "notify" && action !== "sendText" && action !== "bell") continue;
      if (fired.has(id) || now - (this.lastFired.get(id) ?? -Infinity) < THROTTLE_MS) {
        hit.held = true;
        continue;
      }
      // An automatic reply never answers a question about a secret, whatever the rule says.
      if (action === "sendText" && (looksLikeSecretPrompt(line) || this.sends.length >= MAX_SENDS_PER_MINUTE)) {
        hit.held = true;
        continue;
      }
      fired.add(id);
      this.lastFired.set(id, now);
      if (action === "sendText") this.sends.push(now);
    }
    return hits;
  }
}

/** For the rule editor's test field: which rules match which lines of a sample. No limits on time, only on size. */
export function testRules(rules: readonly TriggerRule[], sample: string): Map<string, string[]> {
  const matcher = new TriggerMatcher(rules.map((rule) => ({ ...rule, enabled: true })), { now: () => 0 });
  const result = new Map<string, string[]>();
  for (const line of sample.split(/\r?\n/).slice(0, 200)) {
    for (const hit of matcher.scan(line)) {
      const list = result.get(hit.rule.id) ?? [];
      if (list.length < 5) list.push(line.length > 200 ? `${line.slice(0, 200)}…` : line);
      result.set(hit.rule.id, list);
    }
  }
  return result;
}
