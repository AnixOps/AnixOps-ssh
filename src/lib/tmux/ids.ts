/* Names of the app's panes and tabs that stand for tmux's. A tmux pane is a
   pane of the app whose id says where it lives: `tmux:<gateway>:%3`, a tmux
   window a tab `tmux:<gateway>:@1`; the gateway is the id of the terminal
   that runs `tmux -CC`. */

export interface TmuxRef {
  gateway: string;
  /** "%3" for a pane, "@1" for a window. */
  id: string;
}

export function tmuxKey(gateway: string, id: string): string {
  return `tmux:${gateway}:${id}`;
}

export function parseTmuxKey(key: string): TmuxRef | null {
  if (!key.startsWith("tmux:")) return null;
  const at = key.lastIndexOf(":");
  if (at <= 5) return null;
  const id = key.slice(at + 1);
  if (!/^[%@]\d+$/.test(id)) return null;
  return { gateway: key.slice(5, at), id };
}
