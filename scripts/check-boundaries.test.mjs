import { describe, expect, it } from "vitest";
import { checkCargo, checkSource } from "./check-boundaries.mjs";

describe("module boundaries", () => {
  it.each([
    ["src/lib/quickConnect.ts", 'import { App } from "@/App";'],
    ["src/lib/nested/file.ts", 'export * from "../../components/app/FilesPane";'],
    ["src/lib/remoteEdit.ts", 'import { transferVerify } from "./backend.js";'],
    ["src/components/app/FilesPane.tsx", 'void import("@tauri-apps/api/core");'],
    ["src/components/app/HostList.tsx", 'require("../mobile/MobileApp");'],
    ["src/components/ui/button.tsx", 'import type { Tab } from "../app/TabBar";'],
    ["src/components/mobile/MobileApp.tsx", 'export * from "@/components/app/HostEditor";'],
    ["src/lib/proxyUi.ts", 'import { loadHosts } from "./backend";'],
    ["src/lib/keepSession.ts", 'import { settings } from "./settings";'],
    ["src/lib/runtime.ts", 'void import(name);'],
    ["src/lib/runtime.ts", 'require("./" + name);'],
    ["src/lib/runtime.ts", 'import.meta.glob("../components/**/*.tsx");'],
    ["src/lib/terminalCwd.ts", 'import "./previewSession";'],
    ["src/lib/a.ts", 'import { engineDecode } from "./engineDecode.testutil";'],
  ])("reports disallowed imports in %s", (from, source) => {
    expect(checkSource(from, "\n" + source)).toEqual([expect.stringContaining(from + ":2 -> ")]);
  });

  it("permits types, shared controls, approved bridges and comments", () => {
    expect(checkSource("src/lib/quickConnect.ts", 'import { type Host } from "./backend"; // import "@/App"')).toEqual([]);
    expect(checkSource("src/components/mobile/MobileApp.tsx", 'import "@/components/app/AskpassDialog"')).toEqual([]);
    expect(checkSource("src/lib/completion/specs.ts", 'import.meta.glob("../../../completion/specs/*.json");')).toEqual([]);
    expect(checkSource("src/lib/backend.ts", 'import "@tauri-apps/api/core"')).toEqual([]);
  });

  it("rejects new crates, target-specific and renamed dependencies, including build dependencies", () => {
    const packages = [
      { name: "easyssh-engine", dependencies: [
        { name: "easyssh-ssh" },
        { name: "easyssh-server", rename: "shared", target: "cfg(windows)" },
        { name: "tauri", kind: "build" },
      ] },
      { name: "easysshd", dependencies: [{ name: "easyssh-server", kind: "dev" }] },
      { name: "new-crate", dependencies: [] },
    ];
    expect(checkCargo(packages)).toEqual([
      expect.stringContaining("easyssh-engine -> easyssh-server [cfg(windows)]"),
      expect.stringContaining("easyssh-engine -> tauri"),
      expect.stringContaining("new-crate"),
    ]);
  });
});
