import { describe, expect, it } from "vitest";
import { parseTmuxKey, tmuxKey } from "./ids";

describe("tmux keys", () => {
  it("round trips panes and windows", () => {
    expect(parseTmuxKey(tmuxKey("pane-3", "%12"))).toEqual({ gateway: "pane-3", id: "%12" });
    expect(parseTmuxKey(tmuxKey("pane-3", "@4"))).toEqual({ gateway: "pane-3", id: "@4" });
  });

  it("rejects what is not a tmux key", () => {
    for (const key of ["pane-3", "tmux:", "tmux:pane-3", "tmux:pane-3:12", "tmux::%1", "tmux:pane-3:%x"]) {
      expect(parseTmuxKey(key), key).toBeNull();
    }
  });
});
