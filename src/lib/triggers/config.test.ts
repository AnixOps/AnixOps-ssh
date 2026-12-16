import { describe, expect, it } from "vitest";
import { MAX_LONG_SECONDS, defaultConfig, effectiveRules, freshRuleId, moveRule, sanitizeConfig } from "./config";
import { highlightColors } from "./highlight";
import { MAX_HOST_RULES, MAX_RULES, newRule } from "./rules";

describe("sanitizeConfig", () => {
  it("falls back to the defaults for nothing or junk", () => {
    expect(sanitizeConfig(null)).toEqual(defaultConfig());
    expect(sanitizeConfig("x")).toEqual(defaultConfig());
    expect(sanitizeConfig([])).toEqual(defaultConfig());
  });

  it("defaults: 10 seconds, remote on, bell as a badge", () => {
    expect(defaultConfig().alerts).toEqual({ longCommand: true, longCommandSeconds: 10, remote: true, bell: "badge" });
  });

  it("keeps good rules, drops junk and duplicate ids, caps the count", () => {
    const rules = [
      { id: "a", name: "A", pattern: "x", action: "notify" },
      { id: "a", pattern: "dup" },
      null,
      5,
      ...Array.from({ length: 100 }, (_, index) => ({ id: `r${index}`, pattern: "p" })),
    ];
    const config = sanitizeConfig({ rules });
    expect(config.rules).toHaveLength(MAX_RULES);
    expect(config.rules[0]).toMatchObject({ id: "a", name: "A", action: "notify", enabled: true, ignoreCase: true });
    expect(config.rules.filter((rule) => rule.id === "a")).toHaveLength(1);
  });

  it("repairs unknown values and never trusts a send confirmation that is not true", () => {
    const config = sanitizeConfig({ rules: [{ id: "a", pattern: "x", action: "explode", color: "pink", fill: 3, status: "?", confirmed: "yes", text: 5 }] });
    expect(config.rules[0]).toMatchObject({ action: "highlight", color: "danger", fill: "text", status: "waiting", confirmed: false, text: "" });
  });

  it("clamps the alert settings", () => {
    expect(sanitizeConfig({ alerts: { longCommandSeconds: 0 } }).alerts.longCommandSeconds).toBe(1);
    expect(sanitizeConfig({ alerts: { longCommandSeconds: 1e9 } }).alerts.longCommandSeconds).toBe(MAX_LONG_SECONDS);
    expect(sanitizeConfig({ alerts: { longCommandSeconds: "abc" } }).alerts.longCommandSeconds).toBe(10);
    expect(sanitizeConfig({ alerts: { bell: "loud" } }).alerts.bell).toBe("badge");
    expect(sanitizeConfig({ alerts: { bell: "notify", remote: false, longCommand: false } }).alerts).toMatchObject({ bell: "notify", remote: false, longCommand: false });
  });

  it("reads host lists with their own cap", () => {
    const config = sanitizeConfig({
      hosts: { h1: { useGlobal: false, rules: Array.from({ length: 40 }, (_, index) => ({ id: `r${index}`, pattern: "p" })) }, h2: "x" },
    });
    expect(config.hosts.h1.rules).toHaveLength(MAX_HOST_RULES);
    expect(config.hosts.h1.useGlobal).toBe(false);
    expect(config.hosts.h2).toBeUndefined();
  });
});

describe("effectiveRules", () => {
  const global = [newRule("g", { pattern: "g" })];
  const config = { ...defaultConfig(), rules: global, hosts: { a: { useGlobal: true, rules: [newRule("a1", { pattern: "a" })] }, b: { useGlobal: false, rules: [newRule("b1", { pattern: "b" })] } } };

  it("is the global rules for a local shell or an unknown host", () => {
    expect(effectiveRules(config, null).map((rule) => rule.id)).toEqual(["g"]);
    expect(effectiveRules(config, "zzz").map((rule) => rule.id)).toEqual(["g"]);
  });

  it("adds the host's rules after the global ones, or replaces them", () => {
    expect(effectiveRules(config, "a").map((rule) => rule.id)).toEqual(["g", "a1"]);
    expect(effectiveRules(config, "b").map((rule) => rule.id)).toEqual(["b1"]);
  });
});

describe("helpers", () => {
  it("moves a rule one place and stays put at the ends", () => {
    expect(moveRule([1, 2, 3], 1, -1)).toEqual([2, 1, 3]);
    expect(moveRule([1, 2, 3], 1, 1)).toEqual([1, 3, 2]);
    expect(moveRule([1, 2, 3], 0, -1)).toEqual([1, 2, 3]);
    expect(moveRule([1, 2, 3], 2, 1)).toEqual([1, 2, 3]);
  });

  it("makes ids that are not taken", () => {
    const taken = [newRule(freshRuleId([]))];
    expect(freshRuleId(taken)).not.toBe(taken[0].id);
  });

  it("colours a highlight from the terminal theme, text or background", () => {
    const theme = { red: "var(--a)", green: "var(--b)", background: "var(--c)" };
    expect(highlightColors({ color: "danger", fill: "text" }, theme)).toEqual({ foregroundColor: "var(--a)" });
    expect(highlightColors({ color: "success", fill: "background" }, theme)).toEqual({ backgroundColor: "var(--b)", foregroundColor: "var(--c)" });
    expect(highlightColors({ color: "violet", fill: "text" }, theme)).toEqual({});
  });
});
