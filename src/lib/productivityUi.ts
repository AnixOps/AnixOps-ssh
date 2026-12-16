/* Which of the productivity panels are open: paste history (one popup), the
   composer (per tab) and session notes (one panel, for the tab in front).
   A small store, so the keyboard shortcut, the palette, a menu and the
   terminal can all open them without passing callbacks through the tree. */

import { useSyncExternalStore } from "react";

export interface ProductivityState {
  pasteHistory: boolean;
  /** Tabs whose composer is open. */
  composers: ReadonlySet<string>;
  notes: boolean;
}

let state: ProductivityState = { pasteHistory: false, composers: new Set(), notes: false };
const listeners = new Set<() => void>();

function set(next: ProductivityState) {
  state = next;
  for (const listener of listeners) listener();
}

export const productivityState = (): ProductivityState => state;

export function useProductivity(): ProductivityState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    productivityState,
  );
}

export const openPasteHistory = () => set({ ...state, pasteHistory: true });
export const closePasteHistory = () => set({ ...state, pasteHistory: false });

export function setComposer(tabKey: string, open: boolean) {
  const composers = new Set(state.composers);
  if (open) composers.add(tabKey);
  else composers.delete(tabKey);
  set({ ...state, composers });
}

export const toggleComposer = (tabKey: string) => setComposer(tabKey, !state.composers.has(tabKey));

/** Closed tabs no longer have a composer. */
export function pruneComposers(tabKeys: readonly string[]) {
  const keep = new Set(tabKeys);
  const composers = new Set([...state.composers].filter((key) => keep.has(key)));
  if (composers.size !== state.composers.size) set({ ...state, composers });
}

export const setNotesOpen = (open: boolean) => set({ ...state, notes: open });
export const toggleNotes = () => set({ ...state, notes: !state.notes });
