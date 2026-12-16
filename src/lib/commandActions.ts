import { copyText } from "./backend";
import type { TerminalCommands } from "./shellIntegration/attach";
import { typeable } from "./shellIntegration/commands";

/* What the palette, the toolbelt and the terminal's menu do with a command
   the shell reported. Each takes the terminal's `commands` and the id of the
   command (`lastId()` for "the last one"), and says whether it did anything. */

/** Copies the command's output; false when it printed nothing or scrolled away. */
export async function copyOutput(commands: TerminalCommands, id: number | null): Promise<boolean> {
  if (id === null) return false;
  const text = commands.output(id);
  if (text === null || text === "") return false;
  await copyText(text);
  return true;
}

export async function copyCommand(commands: TerminalCommands, id: number | null): Promise<boolean> {
  const entry = id === null ? undefined : commands.list().find((candidate) => candidate.id === id);
  if (!entry) return false;
  await copyText(entry.command);
  return true;
}

/** Whether the command may be typed into the terminal again. */
export function canType(commands: TerminalCommands, id: number): boolean {
  const entry = commands.list().find((candidate) => candidate.id === id);
  return entry !== undefined && typeable(entry);
}

