/* The gateways in use, as a small store for React: which terminals run
   `tmux -CC` right now and what tmux told them. */

import { useSyncExternalStore } from "react";
import type { TmuxGateway } from "./gateway";
import type { TmuxSnapshot } from "./driver";

export interface GatewayState {
  gateway: string;
  hostId: string | null;
  snapshot: TmuxSnapshot;
}

interface Entry {
  gateway: TmuxGateway;
  hostId: string | null;
  stopDriver: (() => void) | null;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let state: readonly GatewayState[] = [];

function rebuild(): void {
  const next: GatewayState[] = [];
  for (const [key, entry] of entries) {
    const driver = entry.gateway.driver;
    if (driver) next.push({ gateway: key, hostId: entry.hostId, snapshot: driver.snapshot() });
  }
  const same =
    next.length === state.length &&
    next.every((item, i) => item.gateway === state[i].gateway && item.snapshot === state[i].snapshot);
  if (same) return;
  state = next;
  for (const listener of [...listeners]) listener();
}

/** Makes a gateway known; call the result when its terminal goes away. */
export function registerGateway(gateway: TmuxGateway, hostId: string | null): () => void {
  const entry: Entry = { gateway, hostId, stopDriver: null };
  entries.set(gateway.key, entry);
  const attach = () => {
    entry.stopDriver?.();
    entry.stopDriver = gateway.driver ? gateway.driver.subscribe(rebuild) : null;
    rebuild();
  };
  const stopStart = gateway.onStart(attach);
  const stopEnd = gateway.onEnd(() => {
    entry.stopDriver?.();
    entry.stopDriver = null;
    rebuild();
  });
  return () => {
    stopStart();
    stopEnd();
    entry.stopDriver?.();
    if (entries.get(gateway.key) === entry) entries.delete(gateway.key);
    rebuild();
  };
}

export function tmuxGatewayFor(key: string): TmuxGateway | null {
  return entries.get(key)?.gateway ?? null;
}

export function tmuxStates(): readonly GatewayState[] {
  return state;
}

export function subscribeTmux(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useTmuxStates(): readonly GatewayState[] {
  return useSyncExternalStore(subscribeTmux, tmuxStates, tmuxStates);
}

/** The state of one gateway terminal, null while it is not in control mode. */
export function useTmuxGateway(key: string): GatewayState | null {
  const all = useTmuxStates();
  return all.find((item) => item.gateway === key) ?? null;
}
