/** A directory belongs to one terminal pane. The tab follows its focused pane. */
export interface TerminalCwd {
  /** The shell reported itself, so a folder will be reported. */
  integration: boolean;
  cwd: string | undefined;
}

const none: TerminalCwd = { integration: false, cwd: undefined };
const states = new Map<string, { owner: symbol; state: TerminalCwd }>();
const listeners = new Map<string, Set<(state: TerminalCwd) => void>>();

export function terminalCwd(paneId: string): TerminalCwd {
  return states.get(paneId)?.state ?? none;
}

export function publishTerminalCwd(paneId: string, owner: symbol, state: TerminalCwd): void {
  const previous = states.get(paneId);
  if (previous?.owner === owner && previous.state.cwd === state.cwd && previous.state.integration === state.integration) return;
  states.set(paneId, { owner, state });
  for (const listener of listeners.get(paneId) ?? []) listener(state);
}

/** The terminal closed: its report goes, unless another terminal has taken over. */
export function clearTerminalCwd(paneId: string, owner: symbol): void {
  if (states.get(paneId)?.owner !== owner) return;
  states.delete(paneId);
  for (const listener of listeners.get(paneId) ?? []) listener(none);
}

export function onTerminalCwd(paneId: string, listener: (state: TerminalCwd) => void): () => void {
  let set = listeners.get(paneId);
  if (!set) listeners.set(paneId, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size && listeners.get(paneId) === set) listeners.delete(paneId);
  };
}

/** The folder the pane should show, or null to leave it alone. */
export function followTarget(options: { enabled: boolean; state: TerminalCwd; shown: string }): string | null {
  const { enabled, state, shown } = options;
  if (!enabled || !state.integration || !state.cwd) return null;
  const cwd = state.cwd.length > 1 ? state.cwd.replace(/\/+$/, "") : state.cwd;
  if (!cwd.startsWith("/")) return null;
  return cwd === shown ? null : cwd;
}
