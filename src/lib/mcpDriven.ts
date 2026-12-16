import { useSyncExternalStore } from "react";

/* Which terminals an AI client acted on in the last few seconds, for the small
   "operated by" dot. In memory; nothing is kept. */

export const DRIVEN_MS = 10_000;

const driven = new Map<string, { client: string; until: number }>();
const listeners = new Set<() => void>();
const timers = new Map<string, number>();

function notify() {
  for (const listener of listeners) listener();
}

/** `client` is "" when the client did not name itself. */
export function markDriven(sessionId: string, client: string, now = Date.now()): void {
  driven.set(sessionId, { client, until: now + DRIVEN_MS });
  window.clearTimeout(timers.get(sessionId));
  timers.set(
    sessionId,
    window.setTimeout(() => {
      driven.delete(sessionId);
      timers.delete(sessionId);
      notify();
    }, DRIVEN_MS),
  );
  notify();
}

export function drivenBy(sessionId: string, now = Date.now()): string | null {
  const entry = driven.get(sessionId);
  return entry && entry.until > now ? entry.client : null;
}

/** The client that acted on this terminal lately (empty text: unnamed), or null. */
export function useDrivenBy(sessionId: string): string | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => drivenBy(sessionId),
  );
}
