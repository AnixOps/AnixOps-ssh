import { describe, expect, it } from "vitest";
import { checkEditable, editConflict, clearableTransfer, isBinaryName, isEditableName, MAX_EDIT_BYTES } from "./remoteEdit";
import { followTarget, clearTerminalCwd, onTerminalCwd, publishTerminalCwd, terminalCwd } from "./terminalCwd";

describe("editConflict", () => {
  it("detects different bytes of equal length in the same displayed minute", () => {
    expect(editConflict("old", { status: "mismatch", files: 0, remoteSha256: "new" })).toBe("changed");
    expect(editConflict("old", { status: "mismatch", files: 0, remoteSha256: "old" })).toBe("same");
  });
  it("requires confirmation for recovered, unavailable and incomplete evidence", () => {
    expect(editConflict(null, { status: "mismatch", files: 0, remoteSha256: "new" })).toBe("unknown");
    expect(editConflict("old", { status: "mismatch", files: 0 })).toBe("unknown");
    expect(editConflict("old", { status: "unavailable", files: 0 })).toBe("unknown");
    expect(editConflict("old", { status: "match", files: 0, unverified: 1 })).toBe("unknown");
    expect(editConflict("old", null)).toBe("gone");
  });
  it("does not overwrite identical bytes after a retry", () => {
    expect(editConflict(null, { status: "match", files: 1 })).toBe("synced");
  });
});

describe("clearableTransfer", () => {
  it("clears only successful transfers", () => {
    expect(clearableTransfer({ state: "done" })).toBe(true);
    expect(clearableTransfer({ state: "done", verify: { status: "match", files: 1 } })).toBe(true);
    for (const state of ["failed", "cancelled", "running", "queued"]) expect(clearableTransfer({ state })).toBe(false);
    expect(clearableTransfer({ state: "done", verifying: true })).toBe(false);
    expect(clearableTransfer({ state: "done", verifyError: "offline" })).toBe(false);
    expect(clearableTransfer({ state: "done", verify: { status: "mismatch", files: 0 } })).toBe(false);
    expect(clearableTransfer({ state: "done", verify: { status: "unavailable", files: 0 } })).toBe(false);
  });
});

describe("checkEditable", () => {
  it("refuses folders and files over 20 MB", () => {
    expect(checkEditable({ kind: "directory", size: 0 })).toBe("not-file");
    expect(checkEditable({ kind: "file", size: MAX_EDIT_BYTES + 1 })).toBe("too-large");
    expect(checkEditable({ kind: "file", size: MAX_EDIT_BYTES })).toBe("ok");
    expect(checkEditable({ kind: "symlink", size: 5 })).toBe("ok");
  });
  it("refuses binaries by name, and leaves unknown names to the content check", () => {
    expect(checkEditable({ kind: "file", size: 5, name: "backup.tar.gz" })).toBe("binary");
    expect(checkEditable({ kind: "file", size: 5, name: "nginx.conf" })).toBe("ok");
    expect(isBinaryName("LOGO.PNG")).toBe(true);
    expect(isBinaryName("libssl.so.3")).toBe(true);
    expect(isBinaryName("app.exe")).toBe(true);
    expect(isBinaryName("Dockerfile")).toBe(false);
    expect(isBinaryName(".zip")).toBe(false);
    expect(isBinaryName("notes.md")).toBe(false);
  });
  it("only takes names that survive as local file names", () => {
    expect(isEditableName("nginx.conf")).toBe(true);
    expect(isEditableName("my file (1).txt")).toBe(true);
    expect(isEditableName("a:b")).toBe(false);
    expect(isEditableName("..")).toBe(false);
    expect(isEditableName("a\\b")).toBe(false);
  });
});

describe("followTarget", () => {
  const on = { integration: true, cwd: "/srv/app" };
  it("moves to the terminal's folder when it differs", () => {
    expect(followTarget({ enabled: true, state: on, shown: "/home/me" })).toBe("/srv/app");
  });
  it("stays when already there, off, or without integration", () => {
    expect(followTarget({ enabled: true, state: on, shown: "/srv/app" })).toBeNull();
    expect(followTarget({ enabled: false, state: on, shown: "/" })).toBeNull();
    expect(followTarget({ enabled: true, state: { integration: false, cwd: "/x" }, shown: "/" })).toBeNull();
    expect(followTarget({ enabled: true, state: { integration: true, cwd: undefined }, shown: "/" })).toBeNull();
  });
  it("ignores a trailing slash and a relative report", () => {
    expect(followTarget({ enabled: true, state: { integration: true, cwd: "/srv/app/" }, shown: "/srv/app" })).toBeNull();
    expect(followTarget({ enabled: true, state: { integration: true, cwd: "/" }, shown: "/srv" })).toBe("/");
    expect(followTarget({ enabled: true, state: { integration: true, cwd: "src" }, shown: "/" })).toBeNull();
  });
});

describe("terminal folder reports", () => {
  it("tells listeners and forgets a closed terminal", () => {
    const seen: (string | undefined)[] = [];
    const stop = onTerminalCwd("host-a", (state) => seen.push(state.cwd));
    const first = Symbol("a");
    const second = Symbol("b");
    publishTerminalCwd("host-a", first, { integration: true, cwd: "/one" });
    publishTerminalCwd("host-a", second, { integration: true, cwd: "/two" });
    clearTerminalCwd("host-a", first); // no longer the reporting terminal
    expect(terminalCwd("host-a").cwd).toBe("/two");
    clearTerminalCwd("host-a", second);
    expect(terminalCwd("host-a")).toEqual({ integration: false, cwd: undefined });
    stop();
    expect(seen).toEqual(["/one", "/two", undefined]);
  });
});
