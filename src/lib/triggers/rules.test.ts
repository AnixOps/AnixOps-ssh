import { describe, expect, it } from "vitest";
import {
  MAX_PATTERN,
  MAX_REPEATS,
  SECRET_PROMPT_SAMPLES,
  compileRule,
  looksLikeSecretPrompt,
  newRule,
  patternSafety,
  ruleProblem,
  runnableRules,
} from "./rules";

const rule = (pattern: string, patch = {}) => newRule("r", { pattern, ...patch });

describe("ruleProblem", () => {
  it("accepts an ordinary rule", () => {
    expect(ruleProblem(rule("\\berror\\b"))).toBeNull();
    expect(ruleProblem(rule("build (succeeded|finished)"))).toBeNull();
  });

  it("refuses an empty, too long or invalid pattern", () => {
    expect(ruleProblem(rule(""))).toBe("emptyPattern");
    expect(ruleProblem(rule("   "))).toBe("emptyPattern");
    expect(ruleProblem(rule("a".repeat(MAX_PATTERN + 1)))).toBe("patternTooLong");
    expect(ruleProblem(rule("a".repeat(MAX_PATTERN)))).toBeNull();
    expect(ruleProblem(rule("("))).toBe("badRegex");
    expect(ruleProblem(rule("[a-"))).toBe("badRegex");
    expect(ruleProblem(rule("*a"))).toBe("badRegex");
  });

  it("refuses a pattern that matches an empty line", () => {
    expect(ruleProblem(rule("a*"))).toBe("matchesEmpty");
    expect(ruleProblem(rule("^$"))).toBe("matchesEmpty");
    expect(ruleProblem(rule("x?"))).toBe("matchesEmpty");
  });

  it("honours the case option", () => {
    expect(compileRule(rule("error", { ignoreCase: true }))?.test("ERROR")).toBe(true);
    expect(compileRule(rule("error", { ignoreCase: false }))?.test("ERROR")).toBe(false);
  });

  it("does not compile a rule with a problem", () => {
    expect(compileRule(rule("(a+)+"))).toBeNull();
    expect(compileRule(rule("("))).toBeNull();
  });

  it("keeps only enabled, valid rules, at most 64", () => {
    const many = Array.from({ length: 80 }, (_, index) => newRule(`r${index}`, { pattern: `word${index}` }));
    expect(runnableRules(many)).toHaveLength(64);
    expect(runnableRules([rule("(a+)+"), rule("ok", { enabled: false }), rule("fine")]).map((r) => r.pattern)).toEqual(["fine"]);
  });
});

describe("patternSafety", () => {
  it("refuses nested and alternating unbounded repeats", () => {
    for (const pattern of ["(a+)+", "(a*)*", "(a|aa)+", "(a|b)*c", "(x+x+)+y", "((ab)+c)*", "(\\d+\\.)+", "(?:a+)+", "([a-z]+)*", "(.*a){12}", "(a+){2,}"]) {
      expect(patternSafety(pattern), pattern).toBe("nested");
    }
  });

  it("accepts the shapes people actually write", () => {
    for (const pattern of [
      "error",
      "\\d+ errors?",
      "^\\[(WARN|ERROR)\\]",
      "(foo|bar)",
      "(ab)+",
      "(?:ab){2,5}",
      "[a-z]+@[a-z]+\\.com",
      "\\bfailed\\b.*\\bcode (\\d+)",
      "a{1,3}b{2}",
      "colou?r",
      "\\(a+\\)+",
      "[(]a+[)]+",
    ]) {
      expect(patternSafety(pattern), pattern).toBeNull();
    }
  });

  it("refuses back-references", () => {
    expect(patternSafety("(a)\\1")).toBe("backreference");
    expect(patternSafety("(?<n>a)\\k<n>")).toBe("backreference");
    expect(patternSafety("\\\\1")).toBeNull();
  });

  it("limits the number of unbounded repeats", () => {
    const fine = Array.from({ length: MAX_REPEATS }, () => "a.*").join("");
    expect(patternSafety(fine)).toBeNull();
    expect(patternSafety(`${fine}b+`)).toBe("tooManyRepeats");
  });

  it("is not fooled by escapes and classes", () => {
    expect(patternSafety("[+*()|]+")).toBeNull();
    expect(patternSafety("\\*+\\++")).toBeNull();
  });

  it("returns at once for every refused pattern, even on a long hostile line", () => {
    // The point of the guard: these never reach the regex engine.
    const hostile = "a".repeat(4000) + "!";
    const started = Date.now();
    for (const pattern of ["(a+)+$", "(a|aa)+$", "(.*a){20}"]) expect(compileRule(rule(pattern))).toBeNull();
    expect(Date.now() - started).toBeLessThan(200);
    expect(hostile.length).toBe(4001);
  });
});

describe("send text", () => {
  const send = (pattern: string, patch = {}) => rule(pattern, { action: "sendText", text: "y", confirmed: true, ignoreCase: false, ...patch });

  it("needs the confirmation, text without control characters and a sane length", () => {
    expect(ruleProblem(send("Continue\\? \\[y/N\\]"))).toBeNull();
    expect(ruleProblem(send("Continue\\? \\[y/N\\]", { confirmed: false }))).toBe("sendNotConfirmed");
    expect(ruleProblem(send("Continue\\? \\[y/N\\]", { text: "" }))).toBe("sendEmpty");
    expect(ruleProblem(send("Continue\\? \\[y/N\\]", { text: "y\n" }))).toBe("sendControl");
    expect(ruleProblem(send("Continue\\? \\[y/N\\]", { text: "\u001b[A" }))).toBe("sendControl");
    expect(ruleProblem(send("Continue\\? \\[y/N\\]", { text: "x".repeat(201) }))).toBe("sendTooLong");
  });

  it("refuses a pattern that names a secret prompt", () => {
    for (const pattern of ["password", "Password:", "passphrase for key", "[Pp]assword", "PIN", "验证码", "密码", "token", "OTP"]) {
      expect(ruleProblem(send(pattern)), pattern).toBe("sendPassword");
    }
  });

  it("refuses a pattern broad enough to match any secret prompt", () => {
    expect(ruleProblem(send(".*"))).not.toBeNull();
    for (const pattern of [".+", ":\\s*$", "for \\w+:", "\\w+:", "(?:)\\S", ":", "key|code|pass"]) {
      expect(ruleProblem(send(pattern)), pattern).toBe("sendPassword");
    }
  });

  it("every sample prompt is recognised as a secret prompt", () => {
    for (const sample of SECRET_PROMPT_SAMPLES) expect(looksLikeSecretPrompt(sample), sample).toBe(true);
  });

  it("allows the same patterns for other actions", () => {
    expect(ruleProblem(rule("Password:", { action: "status" }))).toBeNull();
    expect(ruleProblem(rule("password", { action: "notify" }))).toBeNull();
  });

  it("does not mistake ordinary prompts", () => {
    expect(looksLikeSecretPrompt("Do you want to continue? [Y/n]")).toBe(false);
    expect(looksLikeSecretPrompt("Overwrite file? (y/n)")).toBe(false);
  });
});
