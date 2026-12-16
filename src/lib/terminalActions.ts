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

/** Paths waiting for a files pane that is not open yet, by host id. */
const pending = new Map<string, string>();
const filesListeners = new Set<(hostId: string) => void>();
const takers = new Map<string, (path: string) => void>();

/** Shows a path from the output in the files pane of this host (opening the pane first). */
export function requestOpenInFiles(hostId: string, path: string): void {
  const taker = takers.get(hostId);
  if (taker) taker(path);
  else pending.set(hostId, path);
  for (const listener of filesListeners) listener(hostId);
}

/** The app opens the pane of the host's tab. */
export function onOpenInFilesRequested(handler: (hostId: string) => void): () => void {
  filesListeners.add(handler);
  return () => void filesListeners.delete(handler);
}

/** A files pane that is ready takes what was asked for it, now and later. */
export function takeOpenInFiles(hostId: string, taker: (path: string) => void): () => void {
  takers.set(hostId, taker);
  const waiting = pending.get(hostId);
  if (waiting !== undefined) {
    pending.delete(hostId);
    taker(waiting);
  }
  return () => {
    if (takers.get(hostId) === taker) takers.delete(hostId);
  };
}
