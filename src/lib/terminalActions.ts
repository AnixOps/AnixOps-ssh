import { resolvePath } from "./remotePath";
import { terminalCwd } from "./terminalCwd";
import type { Target } from "./quickConnect";

/* Things a terminal asks the rest of the app to do: connect to an address
   found in the output, show a path in the files pane. The terminal does not
   know the tabs or the panes; the app and the pane listen. */

const connectListeners = new Set<(target: Target) => void>();

/** Quick connect to an address that was selected in the output. */
export function requestQuickConnect(target: Target): void {
  for (const listener of connectListeners) listener(target);
}

export function onQuickConnectRequested(handler: (target: Target) => void): () => void {
  connectListeners.add(handler);
  return () => void connectListeners.delete(handler);
}

type OpenPath = (paneId: string, path: string) => void;
const filesListeners = new Set<OpenPath>();

/** Route through the tab owner. A hidden file pane must never consume another tab's request. */
export function requestOpenInFiles(paneId: string, path: string): void {
  // Snapshot the source directory before a focus change, debounce or SFTP open.
  // Tilde expansion needs the server's home, which only the file panel knows.
  const cwd = terminalCwd(paneId).cwd;
  const requested = cwd?.startsWith("/") && /^\.\.?\//.test(path) ? resolvePath(path, cwd, cwd) : path;
  for (const listener of filesListeners) listener(paneId, requested);
}

export function onOpenInFilesRequested(handler: OpenPath): () => void {
  filesListeners.add(handler);
  return () => void filesListeners.delete(handler);
}
