import { LayoutPanelLeft, Unplug, type LucideIcon } from "lucide-react";
import { t } from "@/lib/i18n";
import type { TerminalTarget } from "@/lib/terminals";
import { terminalFor } from "@/lib/terminals";
import { parseTmuxKey } from "@/lib/tmux/ids";
import { tmuxGatewayFor } from "@/lib/tmux/registry";

interface PaletteItem {
  id: string;
  section: string;
  title: string;
  subtitle: string;
  icon: LucideIcon;
  run: () => void;
}

/** The tmux entries of the command palette, for the terminal in front. */
export function tmuxPaletteItems(terminal: TerminalTarget | undefined, key: string | null, section: string): PaletteItem[] {
  const ref = key ? parseTmuxKey(key) : null;
  if (ref) {
    // A pane of a tmux window: its gateway is the terminal to detach.
    return [
      { id: "tmux-new-window", section, title: t.tmuxNewWindow, subtitle: "", icon: LayoutPanelLeft, run: () => tmuxGatewayFor(ref.gateway)?.driver?.newWindow() },
      { id: "tmux-detach", section, title: t.tmuxDetach, subtitle: "", icon: Unplug, run: () => terminalFor(ref.gateway)?.detachTmux?.() },
    ];
  }
  if (!terminal?.startTmux) return [];
  if (terminal.tmuxActive?.()) {
    return [{ id: "tmux-detach", section, title: t.tmuxDetach, subtitle: "", icon: Unplug, run: () => terminal.detachTmux?.() }];
  }
  return [{ id: "tmux-start", section, title: t.tmuxStartHere, subtitle: "tmux -CC", icon: LayoutPanelLeft, run: () => void terminal.startTmux?.() }];
}
