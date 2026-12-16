/**
 * Trigger rules: what a rule is, which patterns are accepted, and the limits
 * that keep a rule from hurting the terminal or the server.
 *
 * Matching runs in the frontend on the decoded text of the terminal's lines
 * (see scanner.ts), never on the raw byte stream.
 */

/** Rules a person can keep (global), and in one host's own list. */
export const MAX_RULES = 64;
export const MAX_HOST_RULES = 16;
/** Only this many characters of a line are examined. */
export const MAX_LINE = 4096;
export const MAX_PATTERN = 200;
export const MAX_NAME = 60;
export const MAX_SEND_TEXT = 200;
/** Highlights, notifications and replies one rule makes from one line. */
export const MAX_MATCHES_PER_LINE = 8;
/** `notify`, `sendText` and `bell` fire at most once in this time per rule. */
export const THROTTLE_MS = 1000;
/** All automatic replies together, per terminal, in one minute. */
export const MAX_SENDS_PER_MINUTE = 20;
/** A rule whose single match attempt takes this long is switched off for the session. */
export const SLOW_MATCH_MS = 25;
/** Unbounded repetitions (`*`, `+`, `{n,}`) one pattern may contain. */
export const MAX_REPEATS = 5;

export const ACTIONS = ["highlight", "notify", "status", "sendText", "bell"] as const;
export type TriggerAction = (typeof ACTIONS)[number];

/** Highlight colours: the terminal palette, which is made of design tokens. */
export const HIGHLIGHT_COLORS = ["danger", "warning", "success", "accent", "cyan", "violet"] as const;
export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number];
export type HighlightFill = "text" | "background";

export const RULE_STATUSES = ["running", "waiting", "done", "error"] as const;
export type RuleStatus = (typeof RULE_STATUSES)[number];

export interface TriggerRule {
  id: string;
  name: string;
  pattern: string;
  ignoreCase: boolean;
  enabled: boolean;
  action: TriggerAction;
  /** highlight */
  color: HighlightColor;
  fill: HighlightFill;
  /** status */
  status: RuleStatus;
  /** sendText: what is typed, and whether Enter follows. */
  text: string;
  pressEnter: boolean;
  /** sendText only runs after the person confirmed that it types into the server. */
  confirmed: boolean;
}

export type RuleProblem =
  | "namePattern"
  | "emptyPattern"
  | "patternTooLong"
  | "badRegex"
  | "matchesEmpty"
  | "nested"
  | "backreference"
  | "tooManyRepeats"
  | "sendEmpty"
  | "sendTooLong"
  | "sendControl"
  | "sendNotConfirmed"
  | "sendPassword";

export function newRule(id: string, patch: Partial<TriggerRule> = {}): TriggerRule {
  return {
    id,
    name: "",
    pattern: "",
    ignoreCase: true,
    enabled: true,
    action: "highlight",
    color: "danger",
    fill: "text",
    status: "waiting",
    text: "",
    pressEnter: true,
    confirmed: false,
    ...patch,
  };
}

/**
 * Pattern safety. A JavaScript regular expression cannot be interrupted, so
 * the danger is closed off before it runs:
 *
 * - a group that is repeated without an upper bound (`*`, `+`, `{n,}`, or
 *   `{n,m}` with m over 10) must not contain another unbounded repetition or
 *   an alternation: `(a+)+`, `(a|aa)*`, `(.*x)*` are refused;
 * - back-references (`\1`, `\k<n>`) are refused;
 * - at most {@link MAX_REPEATS} unbounded repetitions in total (`.*a.*b.*`
 *   stays quadratic, not worse);
 * - the pattern is at most {@link MAX_PATTERN} characters and a line is cut
 *   to {@link MAX_LINE}.
 *
 * It is conservative: `(?:foo|bar)+` is refused too, `(?:foo|bar)` alone and
 * `foo|bar` are fine. On top of that, the matcher measures each rule and
 * switches off one whose single attempt takes {@link SLOW_MATCH_MS}.
 */
export function patternSafety(pattern: string): "nested" | "backreference" | "tooManyRepeats" | null {
  type Frame = { unbounded: boolean; alternation: boolean };
  const stack: Frame[] = [{ unbounded: false, alternation: false }];
  let repeats = 0;
  /** The quantifier that starts at `at`, if any. */
  const quantifier = (at: number): { unbounded: boolean; length: number } | null => {
    const char = pattern[at];
    if (char === "*" || char === "+") return { unbounded: true, length: 1 };
    if (char === "?") return { unbounded: false, length: 1 };
    if (char !== "{") return null;
    const match = /^\{(\d+)(?:(,)(\d*))?\}/.exec(pattern.slice(at, at + 16));
    if (!match) return null;
    const max = match[2] ? (match[3] === "" ? Infinity : Number(match[3])) : Number(match[1]);
    return { unbounded: max > 10, length: match[0].length };
  };
  let i = 0;
  /** An atom ended at `end`; returns where the next one starts and whether it repeats without bound. */
  const finishAtom = (end: number): boolean => {
    const q = quantifier(end + 1);
    i = end + 1;
    if (!q) return false;
    i += q.length;
    // A lazy or possessive modifier.
    if (pattern[i] === "?" && q.length > 0) i += 1;
    return q.unbounded;
  };
  while (i < pattern.length) {
    const char = pattern[i];
    let unbounded = false;
    if (char === "\\") {
      const next = pattern[i + 1] ?? "";
      if (/[1-9]/.test(next) || (next === "k" && pattern[i + 2] === "<")) return "backreference";
      unbounded = finishAtom(i + 1);
    } else if (char === "[") {
      let end = i + 1;
      if (pattern[end] === "^") end += 1;
      if (pattern[end] === "]") end += 1;
      while (end < pattern.length && pattern[end] !== "]") end += pattern[end] === "\\" ? 2 : 1;
      unbounded = finishAtom(Math.min(end, pattern.length - 1));
    } else if (char === "(") {
      stack.push({ unbounded: false, alternation: false });
      const prefix = /^\(\?(?:[:=!]|<[=!]|<[A-Za-z_$][\w$]*>)/.exec(pattern.slice(i, i + 40));
      i += prefix ? prefix[0].length : 1;
      continue;
    } else if (char === ")") {
      const frame = stack.length > 1 ? (stack.pop() as Frame) : { unbounded: false, alternation: false };
      unbounded = finishAtom(i);
      if (unbounded && (frame.unbounded || frame.alternation)) return "nested";
      if (frame.unbounded) stack[stack.length - 1].unbounded = true;
    } else if (char === "|") {
      stack[stack.length - 1].alternation = true;
      i += 1;
      continue;
    } else {
      unbounded = finishAtom(i);
    }
    if (unbounded) {
      repeats += 1;
      stack[stack.length - 1].unbounded = true;
    }
  }
  return repeats > MAX_REPEATS ? "tooManyRepeats" : null;
}

/**
 * Text that asks for a secret. An automatic reply must never answer one, and
 * a rule that would is refused. Covers password, passphrase, passcode, PIN,
 * secret, token, one-time and verification codes, in English and Chinese.
 */
export function looksLikeSecretPrompt(text: string): boolean {
  return /pass\s?(word|phrase|code|wd)|\bpin\b|\bpwd\b|secret|token|credential|one[- ]time|\botp\b|\b[23]fa\b|\bmfa\b|verification code|security code|密码|口令|密钥|秘钥|验证码|动态码|令牌|安全码/i.test(text);
}

/** Prompts a send-text rule is tried against; if its pattern matches any of
 *  them, the rule is refused. The list errs towards more prompts. */
export const SECRET_PROMPT_SAMPLES = [
  "Password:",
  "password: ",
  "[sudo] password for deploy: ",
  "deploy@10.0.1.11's password: ",
  "Enter passphrase for key '/home/deploy/.ssh/id_ed25519': ",
  "Enter passphrase: ",
  "Current password:",
  "(current) UNIX password: ",
  "New password:",
  "Retype new password:",
  "Password for 'https://deploy@github.com': ",
  "Enter PIN for 'PIV Card': ",
  "Verification code: ",
  "Enter your 2FA token: ",
  "One-time password (OTP): ",
  "Enter MFA code: ",
  "Enter vault secret: ",
  "密码：",
  "请输入口令：",
  "请输入验证码：",
];

function compileUnchecked(pattern: string, ignoreCase: boolean, global: boolean): RegExp | null {
  try {
    return new RegExp(pattern, `${global ? "g" : ""}${ignoreCase ? "i" : ""}`);
  } catch {
    return null;
  }
}

/** The first thing wrong with `rule`, or null when it can be saved and run. */
export function ruleProblem(rule: TriggerRule): RuleProblem | null {
  if (rule.pattern.trim() === "") return "emptyPattern";
  if (rule.pattern.length > MAX_PATTERN) return "patternTooLong";
  const safety = patternSafety(rule.pattern);
  if (safety) return safety;
  const regex = compileUnchecked(rule.pattern, rule.ignoreCase, false);
  if (!regex) return "badRegex";
  if (regex.test("")) return "matchesEmpty";
  if (rule.action === "sendText") {
    if (rule.text === "") return "sendEmpty";
    if (rule.text.length > MAX_SEND_TEXT) return "sendTooLong";
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f-\u009f]/.test(rule.text)) return "sendControl";
    if (!rule.confirmed) return "sendNotConfirmed";
    if (looksLikeSecretPrompt(rule.pattern)) return "sendPassword";
    const strict = compileUnchecked(rule.pattern, false, false);
    const loose = compileUnchecked(rule.pattern, true, false);
    for (const sample of SECRET_PROMPT_SAMPLES) {
      if (strict?.test(sample) || loose?.test(sample)) return "sendPassword";
    }
  }
  return null;
}

/** A regular expression for `rule`, or null when it is not allowed to run. */
export function compileRule(rule: TriggerRule): RegExp | null {
  if (ruleProblem(rule) !== null) return null;
  return compileUnchecked(rule.pattern, rule.ignoreCase, true);
}

/** Everything the matcher needs, trimmed to the limits: enabled, valid rules only. */
export function runnableRules(rules: readonly TriggerRule[]): TriggerRule[] {
  return rules.filter((rule) => rule.enabled && ruleProblem(rule) === null).slice(0, MAX_RULES);
}

/** The text of `line` that rules look at. */
export function examined(line: string): string {
  return line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line;
}
