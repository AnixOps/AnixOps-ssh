/* Which view of the toolbelt was open last: one choice per device. Browser
   storage can be missing (private mode, tests), so access is guarded. */

export type ToolbeltView = "history" | "dirs";

const KEY = "anixops-ssh.toolbelt-view";

export function toolbeltView(): ToolbeltView {
  try {
    return window.localStorage.getItem(KEY) === "dirs" ? "dirs" : "history";
  } catch {
    return "history";
  }
}

export function rememberToolbeltView(view: ToolbeltView): void {
  try {
    window.localStorage.setItem(KEY, view);
  } catch {
    // Not remembered.
  }
}
