import { describe, expect, it } from "vitest";
import {
  choiceValue,
  exportName,
  formatDuration,
  formatSize,
  hostChoice,
  retentionOptions,
  type LogSettings,
} from "./sessionLogs";

describe("session log helpers", () => {
  const settings: LogSettings = { recordByDefault: false, retentionDays: 30, hosts: { a: true, b: false } };

  it("maps a host's setting to a choice and back", () => {
    expect(hostChoice(settings, "a")).toBe("on");
    expect(hostChoice(settings, "b")).toBe("off");
    expect(hostChoice(settings, "c")).toBe("default");
    expect(choiceValue("on")).toBe(true);
    expect(choiceValue("off")).toBe(false);
    expect(choiceValue("default")).toBeNull();
  });

  it("offers the standard retention choices plus a custom one", () => {
    expect(retentionOptions(30)).toEqual([7, 30, 90, 365, 0]);
    expect(retentionOptions(45)).toEqual([7, 30, 45, 90, 365, 0]);
    expect(retentionOptions(0)).toEqual([7, 30, 90, 365, 0]);
  });

  it("formats durations, sizes and file names", () => {
    expect(formatDuration(900)).toBe("1 s");
    expect(formatDuration(45_000)).toBe("45 s");
    expect(formatDuration(5 * 60_000 + 10_000)).toBe("5 min");
    expect(formatDuration(3_600_000)).toBe("1 h");
    expect(formatDuration(3_600_000 + 2 * 60_000)).toBe("1 h 2 min");
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(2048)).toBe("2.0 KB");
    expect(formatSize(200 * 1024)).toBe("200 KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(exportName({ host: "web 1/prod", startedMs: Date.UTC(2026, 0, 2, 3, 4, 5) })).toBe(
      "web_1_prod-2026-01-02T03-04-05.txt",
    );
  });
});

