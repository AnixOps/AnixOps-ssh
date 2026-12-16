import type { TerminalCommands } from "./shellIntegration/attach";

/** Open terminals by tab key, so other panels can paste into them. */
export interface TerminalTarget {
  /** Pastes text (bracketed when the shell asks for it); `run` presses Enter after. */
  send(text: string, run: boolean): void;
  /** Raw input to the session, as if typed here (no echo, no focus change). */
  write(data: string): void;
  /** The last `maxLines` lines of the screen and scrollback as plain text (for MCP clients). */
  readText(maxLines: number): string;
  /** Pastes text without running it or taking focus. */
  paste(text: string): void;
  /** Pastes as a person would (Ctrl+Shift+V): the multi-line confirmation applies, and it is recorded in the paste history. */
  pasteChecked?(text: string): void;
  /** The program in the pane turned on bracketed paste: a pasted newline does not run anything. */
  bracketedPaste?(): boolean;
  connected(): boolean;
  /** Gives the terminal the keyboard focus. */
  focus(): void;
  /** Arms or disarms "alert when this command finishes" (iTerm2's Alert on next mark). */
  setAlertNext?(on: boolean): void;
  /** What closing would interrupt: the running command (shell integration),
   *  "" for a full-screen program, null when the shell is idle or unknown. */
  busy(): string | null;
  /** The commands the shell reported (marks, history, folders); see the toolbelt. */
  commands?: TerminalCommands;
  /** Enters copy mode (a keyboard cursor over the buffer), or leaves it. */
  toggleCopyMode(): void;
  /** Types `tmux -CC` into the shell (tmux control mode); false when it cannot start here. */
  startTmux?(): boolean;
  /** Whether this terminal is a gateway in tmux control mode now. */
  tmuxActive?(): boolean;
  /** Leaves tmux control mode; the session stays on the host. */
  detachTmux?(): void;
  /** Ends the tab's session (closing the tab); unmounting alone only detaches. */
  close(): void;
}

const terminals = new Map<string, TerminalTarget>();

export function registerTerminal(key: string, target: TerminalTarget): () => void {
  terminals.set(key, target);
  return () => {
    if (terminals.get(key) === target) terminals.delete(key);
  };
}

export function terminalFor(key: string | null): TerminalTarget | undefined {
  return key ? terminals.get(key) : undefined;
}

export function connectedTerminals(): TerminalTarget[] {
  return [...terminals.values()].filter((target) => target.connected());
}

/** Puts the keyboard back in a terminal (after a panel or overlay closes). */
export function focusTerminal(key: string | null): void {
  // After the closing panel has left the page (and the page under it stopped
  // being inert) and its own focus handling ran: two frames.
  window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
    // Someone is typing elsewhere (a rename field, a search box that opened
    // meanwhile): leave them there.
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.isContentEditable) return;
    if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && !active.classList.contains("xterm-helper-textarea")) return;
    terminalFor(key)?.focus();
  }));
}
