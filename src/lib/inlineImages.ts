import type { IImageAddonOptions } from "@xterm/addon-image";

/* Inline images (iTerm2's `imgcat` protocol, OSC 1337 File=, and sixel) through
   the official @xterm/addon-image. The addon decodes in a worker and keeps the
   pictures in memory, so every one of its limits is set here, on purpose:
   output from a host is not trusted to be small. */

/** Pixels of one picture (4096 x 4096); a larger one is dropped, the cursor does not move. */
export const IMAGE_PIXEL_LIMIT = 4096 * 4096;
/** Megabytes of decoded pictures kept; the oldest go first and leave a placeholder. */
export const IMAGE_STORAGE_MB = 64;
/** A sixel sequence larger than this many bytes is dropped while it arrives. */
export const SIXEL_SIZE_LIMIT = 10_000_000;
/** An `imgcat` sequence (base64 included) larger than this many bytes is dropped. */
export const IIP_SIZE_LIMIT = 10_000_000;
export const SIXEL_PALETTE_LIMIT = 256;

/** The addon's options, with all limits. Both protocols are on together: the setting turns the whole addon on or off. */
export function imageAddonOptions(): IImageAddonOptions {
  return {
    // Size reports (CSI 14/16/18 t) let `imgcat` and `chafa` fit a picture to the window.
    enableSizeReports: true,
    pixelLimit: IMAGE_PIXEL_LIMIT,
    storageLimit: IMAGE_STORAGE_MB,
    showPlaceholder: true,
    sixelSupport: true,
    sixelScrolling: true,
    sixelPaletteLimit: SIXEL_PALETTE_LIMIT,
    sixelSizeLimit: SIXEL_SIZE_LIMIT,
    iipSupport: true,
    iipSizeLimit: IIP_SIZE_LIMIT,
  };
}

/** Bytes of RGBA the storage may hold at most, for a test or a message. */
export function storageBytes(options: IImageAddonOptions): number {
  return (options.storageLimit ?? 0) * 1024 * 1024;
}
