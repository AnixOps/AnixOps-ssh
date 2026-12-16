import { describe, expect, it, vi } from "vitest";
import { attachCommand, claimSlot, hostKeepSession, keepSessionName, reconnectDivider, setHostKeepSession } from "./keepSession";

// The strings module reads the page's language when it loads; there is no page here.
vi.hoisted(() => {
  const store = new Map<string, string>();
  Object.assign(globalThis, {
    window: { location: { search: "?lang=en" } },
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    },
  });
});

describe("keep session", () => {
  it("names the first terminal like the touch app and numbers the rest", () => {
    expect(keepSessionName(1)).toBe("anixops");
    expect(keepSessionName(2)).toBe("anixops-2");
  });

  it("hands out the lowest free slot and reuses released ones", () => {
    const a = claimSlot("h1");
    const b = claimSlot("h1");
    expect([a.slot, b.slot]).toEqual([1, 2]);
    expect(claimSlot("h2").slot).toBe(1);
    a.release();
    expect(claimSlot("h1").slot).toBe(1);
  });

  it("types an exec guarded by a presence check, with a leading space", () => {
    const tmux = attachCommand("tmux", "anixops");
    expect(tmux.startsWith(" command -v tmux")).toBe(true);
    expect(tmux).toContain("exec tmux new -A -s anixops");
    expect(tmux.endsWith("\r")).toBe(true);
    expect(attachCommand("screen", "anixops-2")).toContain("exec screen -dRR anixops-2");
  });

  it("enters tmux control mode without exec, so the shell is still there after a detach", () => {
    const cc = attachCommand("tmux-cc", "anixops");
    expect(cc).toContain("command -v tmux");
    expect(cc).toContain("&& tmux -CC new -A -s anixops ||");
    expect(cc).not.toContain("exec");
    expect(cc.endsWith("\r")).toBe(true);
    expect(reconnectDivider(new Date(2026, 0, 2, 14, 32), "tmux-cc", true)).toContain("tmux");
    setHostKeepSession("hcc", "tmux-cc");
    expect(hostKeepSession("hcc")).toBe("tmux-cc");
  });

  it("only claims what is known about the new connection", () => {
    const at = new Date(2026, 0, 2, 14, 32);
    const fresh = reconnectDivider(at, "off", true);
    expect(fresh.startsWith("\x1b[2m")).toBe(true);
    expect(fresh).toContain("14:32");
    expect(fresh).not.toContain("{");
    expect(fresh.endsWith("\x1b[0m\r\n")).toBe(true);
    expect(fresh).toContain("new shell");
    expect(fresh).not.toContain("ended");
    expect(reconnectDivider(at, "tmux", true)).toContain("trying to attach to tmux");
    expect(reconnectDivider(at, "screen", true)).toContain("trying to attach to screen");
    expect(reconnectDivider(at, "tmux", false)).not.toMatch(/Reconnected|tmux|shell/);
  });

  it("remembers the choice per host", () => {
    expect(hostKeepSession("hx")).toBe("off");
    setHostKeepSession("hx", "screen");
    expect(hostKeepSession("hx")).toBe("screen");
    setHostKeepSession("hx", "off");
    expect(hostKeepSession("hx")).toBe("off");
  });
});
