import { ImageAddon } from "@xterm/addon-image";
import type { Terminal } from "@xterm/xterm";
import { imageAddonOptions } from "./inlineImages";

/** Inline images for a terminal that is already open; `apply` follows the setting. */
export function inlineImages(terminal: Terminal, enabled: boolean): { apply(on: boolean): void; dispose(): void } {
  let addon: ImageAddon | null = null;
  const apply = (on: boolean) => {
    if (on && !addon) {
      try {
        const created = new ImageAddon(imageAddonOptions());
        terminal.loadAddon(created);
        addon = created;
      } catch (error) {
        // A terminal without images is still a terminal.
        console.error(error);
        addon = null;
      }
    } else if (!on && addon) {
      addon.dispose();
      addon = null;
    }
  };
  apply(enabled);
  return { apply, dispose: () => apply(false) };
}
