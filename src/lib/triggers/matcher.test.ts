import { describe, expect, it } from "vitest";
import { TriggerMatcher, testRules } from "./matcher";
import { MAX_LINE, MAX_MATCHES_PER_LINE, MAX_RULES, MAX_SENDS_PER_MINUTE, THROTTLE_MS, newRule, type TriggerRule } from "./rules";

const clock = () => {
  const time = { now: 0 };
  return { time, source: { now: () => time.now } };
};
const make = (id: string, pattern: string, patch: Partial<TriggerRule> = {}) => newRule(id, { pattern, ...patch });

describe("TriggerMatcher", () => {
  it("returns the matches with their place in the line", () => {
    const matcher = new TriggerMatcher([make("a", "error", { ignoreCase: true })], clock().source);
    const hits = matcher.scan("an ERROR and another error");
    expect(hits.map((hit) => [hit.start, hit.end, hit.text])).toEqual([
      [3, 8, "ERROR"],
      [21, 26, "error"],
    ]);
  });

  it("skips disabled and invalid rules", () => {
    const matcher = new TriggerMatcher(
      [make("a", "error", { enabled: false }), make("b", "(a+)+"), make("c", "("), make("d", "ok")],
      clock().source,
    );
    expect(matcher.size).toBe(1);
    expect(matcher.scan("ok error")).toHaveLength(1);
  });

  it("caps the rules at 64", () => {
    const rules = Array.from({ length: MAX_RULES + 10 }, (_, index) => make(`r${index}`, `w${index}x`));
    expect(new TriggerMatcher(rules, clock().source).size).toBe(MAX_RULES);
  });

  it("examines only the first 4 KiB of a line", () => {
    const matcher = new TriggerMatcher([make("a", "needle")], clock().source);
    expect(matcher.scan("x".repeat(MAX_LINE - 3) + "needle")).toHaveLength(0);
    expect(matcher.scan("needle" + "x".repeat(MAX_LINE * 2))).toHaveLength(1);
  });

  it("caps the matches of one rule in one line", () => {
    const matcher = new TriggerMatcher([make("a", "a")], clock().source);
    expect(matcher.scan("a".repeat(100))).toHaveLength(MAX_MATCHES_PER_LINE);
  });

  it("ignores blank lines", () => {
    expect(new TriggerMatcher([make("a", "\\s+x")], clock().source).scan("   ")).toEqual([]);
  });

  it("lets notify, send and bell fire once per second per rule", () => {
    const { time, source } = clock();
    const matcher = new TriggerMatcher([make("n", "done", { action: "notify" }), make("h", "done", { action: "highlight" })], source);
    const first = matcher.scan("done");
    expect(first.map((hit) => [hit.rule.id, hit.held])).toEqual([["n", false], ["h", false]]);
    time.now = THROTTLE_MS - 1;
    expect(matcher.scan("done").map((hit) => [hit.rule.id, hit.held])).toEqual([["n", true], ["h", false]]);
    time.now = THROTTLE_MS;
    expect(matcher.scan("done")[0].held).toBe(false);
  });

  it("fires a rule only once for several matches in one line", () => {
    const matcher = new TriggerMatcher([make("b", "ring", { action: "bell" })], clock().source);
    expect(matcher.scan("ring ring").map((hit) => hit.held)).toEqual([false, true]);
  });

  it("holds a reply to a line that asks for a secret, whatever the rule says", () => {
    const { time, source } = clock();
    // A rule that was valid when saved, matching a line that turns out to ask for a password.
    const matcher = new TriggerMatcher([make("s", "continue", { action: "sendText", text: "y", confirmed: true, ignoreCase: false })], source);
    expect(matcher.scan("Please continue: enter your password")[0].held).toBe(true);
    time.now = 10_000;
    expect(matcher.scan("Do you want to continue? [Y/n]")[0].held).toBe(false);
  });

  it("allows at most 20 replies a minute", () => {
    const { time, source } = clock();
    const matcher = new TriggerMatcher(
      Array.from({ length: 30 }, (_, index) => make(`s${index}`, `go${index}x`, { action: "sendText", text: "y", confirmed: true })),
      source,
    );
    const held = matcher.scan(Array.from({ length: 30 }, (_, index) => `go${index}x`).join(" ")).filter((hit) => hit.held);
    expect(held).toHaveLength(30 - MAX_SENDS_PER_MINUTE);
    time.now = 61_000;
    expect(matcher.scan("go0x")[0].held).toBe(false);
  });

  it("switches off a rule whose match takes too long, until the rules change", () => {
    const time = { now: 0 };
    // Every call to now() moves the clock 30 ms: each match attempt looks slow.
    const slow: string[] = [];
    const matcher = new TriggerMatcher([make("slow", "x")], { now: () => (time.now += 30) }, (rule) => slow.push(rule.id));
    expect(matcher.scan("x")).toHaveLength(1);
    expect(slow).toEqual(["slow"]);
    expect(matcher.slowRules()).toEqual(["slow"]);
    expect(matcher.scan("x")).toHaveLength(0);
    matcher.setRules([make("slow", "x")]);
    expect(matcher.scan("x")).toHaveLength(1);
  });

  it("scans a long hostile line quickly with the rules that pass the guard", () => {
    const matcher = new TriggerMatcher([make("a", "a.*b.*c"), make("b", "(?:ab){1,5}$")], undefined);
    const started = performance.now();
    matcher.scan("a".repeat(MAX_LINE * 3));
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("testRules", () => {
  it("lists the matching lines of a sample for each rule", () => {
    const rules = [make("e", "error"), make("w", "warn(ing)?"), make("n", "nothing")];
    const found = testRules(rules, "ok\nan error here\nwarning: x\r\nERROR again\n");
    expect([...found.keys()]).toEqual(["e", "w"]);
    expect(found.get("e")).toEqual(["an error here", "ERROR again"]);
    expect(found.get("w")).toEqual(["warning: x"]);
  });

  it("tests a rule that is switched off, and skips one that cannot run", () => {
    const found = testRules([make("a", "x", { enabled: false }), make("b", "(x+)+")], "xxx");
    expect([...found.keys()]).toEqual(["a"]);
  });
});
