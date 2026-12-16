import { describe, expect, it } from "vitest";
import { MAX_BODY, MAX_REMOTE_OSC, MAX_TITLE, RateLimit, cleanNotificationText, parseOsc777, parseOsc9 } from "./remoteNotify";
import { parseIntegrationOsc } from "../shellIntegration/osc";

describe("OSC 9", () => {
  it("takes the payload as the message", () => {
    expect(parseOsc9("Build finished")).toEqual({ title: "", body: "Build finished" });
    expect(parseOsc9("a;b;c")).toEqual({ title: "", body: "a;b;c" });
  });

  it("ignores ConEmu's numbered subcommands (progress, folder)", () => {
    expect(parseOsc9("4;1;50")).toBeNull();
    expect(parseOsc9("9;C:\\\\work")).toBeNull();
    expect(parseOsc9("4")).toBeNull();
  });

  it("is null for an empty or blank message", () => {
    expect(parseOsc9("")).toBeNull();
    expect(parseOsc9("   \t ")).toBeNull();
    expect(parseOsc9("\u0007\u001b")).toBeNull();
  });

  it("strips control characters and cuts a long message", () => {
    expect(parseOsc9("hel\u001b[31mlo\u0000\nworld")?.body).toBe("hel [31mlo world");
    const long = parseOsc9("x".repeat(1000));
    expect([...(long?.body ?? "")]).toHaveLength(MAX_BODY);
    expect(long?.body.endsWith("…")).toBe(true);
  });

  it("drops an oversized sequence whole", () => {
    expect(parseOsc9("x".repeat(MAX_REMOTE_OSC + 1))).toBeNull();
    expect(parseOsc9("x".repeat(MAX_REMOTE_OSC))).not.toBeNull();
  });
});

describe("OSC 777", () => {
  it("reads notify;title;body", () => {
    expect(parseOsc777("notify;Deploy;All 3 hosts updated")).toEqual({ title: "Deploy", body: "All 3 hosts updated" });
  });

  it("keeps semicolons in the body", () => {
    expect(parseOsc777("notify;Title;a;b;c")).toEqual({ title: "Title", body: "a;b;c" });
  });

  it("accepts a title alone, or a body alone", () => {
    expect(parseOsc777("notify;Only a title")).toEqual({ title: "Only a title", body: "" });
    expect(parseOsc777("notify;;only a body")).toEqual({ title: "", body: "only a body" });
  });

  it("ignores other subcommands and malformed input", () => {
    expect(parseOsc777("precmd")).toBeNull();
    expect(parseOsc777("notify")).toBeNull();
    expect(parseOsc777("notify;")).toBeNull();
    expect(parseOsc777("notify;;")).toBeNull();
    expect(parseOsc777("")).toBeNull();
    expect(parseOsc777("Notify;a;b")).toBeNull();
  });

  it("limits the title and the body, and drops an oversized sequence", () => {
    const note = parseOsc777(`notify;${"t".repeat(500)};${"b".repeat(500)}`);
    expect([...(note?.title ?? "")]).toHaveLength(MAX_TITLE);
    expect([...(note?.body ?? "")]).toHaveLength(MAX_BODY);
    expect(parseOsc777(`notify;a;${"x".repeat(MAX_REMOTE_OSC)}`)).toBeNull();
  });
});

describe("cleanNotificationText", () => {
  it("removes bidi overrides and C1 controls and folds whitespace", () => {
    expect(cleanNotificationText("a\u202Eb\u0085c   d\t\te", 100)).toBe("a b c d e");
  });

  it("counts characters, not UTF-16 units, when cutting", () => {
    const text = "😀".repeat(10);
    expect([...cleanNotificationText(text, 5)]).toHaveLength(5);
  });
});

describe("RateLimit", () => {
  it("lets three through in a window, then more once it has passed", () => {
    const limit = new RateLimit(3, 10_000);
    expect([0, 1, 2, 3].map((at) => limit.take(at * 1000))).toEqual([true, true, true, false]);
    expect(limit.take(9_999)).toBe(false);
    expect(limit.take(10_000)).toBe(true);
  });
});

describe("OSC 6973 status", () => {
  it("reads the four statuses and clear", () => {
    for (const status of ["running", "waiting", "done", "error", "clear"]) {
      expect(parseIntegrationOsc(`status=${status}`)).toEqual({ kind: "status", status });
    }
  });

  it("tolerates case and blanks", () => {
    expect(parseIntegrationOsc("status= Waiting ")).toEqual({ kind: "status", status: "waiting" });
  });

  it("ignores unknown values, an empty value and oversized junk", () => {
    expect(parseIntegrationOsc("status=")).toBeNull();
    expect(parseIntegrationOsc("status=busy")).toBeNull();
    expect(parseIntegrationOsc("status=done;extra")).toEqual({ kind: "status", status: "done" });
    expect(parseIntegrationOsc(`status=${"x".repeat(100000)}`)).toBeNull();
    expect(parseIntegrationOsc("status")).toBeNull();
  });

  it("leaves the shell integration kinds alone", () => {
    expect(parseIntegrationOsc("A")).toEqual({ kind: "promptStart" });
    expect(parseIntegrationOsc("D;2")).toEqual({ kind: "commandEnd", exitCode: 2 });
  });
});
