import type { ITheme } from "@xterm/xterm";
import type { HighlightColor, TriggerRule } from "./rules";

/** The palette entry each highlight colour takes: the terminal theme is made of design tokens (terminalTheme.ts). */
const PALETTE: Record<HighlightColor, "red" | "yellow" | "green" | "blue" | "cyan" | "magenta"> = {
  danger: "red",
  warning: "yellow",
  success: "green",
  accent: "blue",
  cyan: "cyan",
  violet: "magenta",
};

/** More highlights than this are not kept alive; the oldest go first. */
export const MAX_HIGHLIGHTS = 500;

/** Colours of a highlight decoration: text in the colour, or the colour as a
 *  background with the terminal's own background as the text. */
export function highlightColors(rule: Pick<TriggerRule, "color" | "fill">, theme: ITheme): { foregroundColor?: string; backgroundColor?: string } {
  const colour = theme[PALETTE[rule.color]];
  if (!colour) return {};
  return rule.fill === "background" ? { backgroundColor: colour, foregroundColor: theme.background } : { foregroundColor: colour };
}
