import { ChevronDown, ChevronUp, ClipboardCopy, Clock, Columns3, Copy, PanelRight, TextSelect, type LucideIcon } from "lucide-react";
import { copyCommand, copyOutput } from "./commandActions";
import { t } from "./i18n";
import { settings, updateSettings } from "./settings";
import { shortcutHint } from "./shortcutTable";
import type { TerminalTarget } from "./terminals";

/** What the command palette adds for command marks, the toolbelt and
 *  timestamps. Marks-dependent entries need the shell integration to be
 *  active; the toolbelt (which explains the integration) and the two display
 *  switches are always offered for a terminal. */
export interface MarkEntry {
  id: string;
  title: string;
  subtitle: string;
  icon: LucideIcon;
  run: () => void;
}

export function markEntries(terminal: TerminalTarget | undefined, onToggleToolbelt: () => void): MarkEntry[] {
  if (!terminal) return [];
  const commands = terminal.commands;
  const onOff = (on: boolean) => (on ? t.on : t.off);
  const entries: MarkEntry[] = [
    { id: "toolbelt", title: t.toolbelt, subtitle: shortcutHint("toggle-toolbelt"), icon: PanelRight, run: onToggleToolbelt },
    {
      id: "command-marks",
      title: t.terminalCommandMarks,
      subtitle: onOff(settings().terminalCommandMarks),
      icon: Columns3,
      run: () => void updateSettings({ terminalCommandMarks: !settings().terminalCommandMarks }).catch(console.error),
    },
    {
      id: "timestamps",
      title: t.terminalTimestamps,
      subtitle: onOff(settings().terminalTimestamps),
      icon: Clock,
      run: () => void updateSettings({ terminalTimestamps: !settings().terminalTimestamps }).catch(console.error),
    },
  ];
  if (!commands?.integrated()) return entries;
  const last = () => commands.lastId();
  return [
    { id: "prompt-previous", title: t.promptPrevious, subtitle: shortcutHint("prev-prompt"), icon: ChevronUp, run: () => void commands.jump("previous") },
    { id: "prompt-next", title: t.promptNext, subtitle: shortcutHint("next-prompt"), icon: ChevronDown, run: () => void commands.jump("next") },
    { id: "copy-last-output", title: t.commandLastCopyOutput, subtitle: "", icon: ClipboardCopy, run: () => void copyOutput(commands, last()).catch(console.error) },
    {
      id: "select-last-output",
      title: t.commandLastSelectOutput,
      subtitle: "",
      icon: TextSelect,
      run: () => {
        const id = last();
        if (id !== null) commands.selectOutput(id);
      },
    },
    { id: "copy-last-command", title: t.commandLastCopy, subtitle: "", icon: Copy, run: () => void copyCommand(commands, last()).catch(console.error) },
    ...entries,
  ];
}
