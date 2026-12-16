import { describe, expect, it } from "vitest";
import {
  IIP_SIZE_LIMIT,
  IMAGE_PIXEL_LIMIT,
  IMAGE_STORAGE_MB,
  SIXEL_PALETTE_LIMIT,
  SIXEL_SIZE_LIMIT,
  imageAddonOptions,
  storageBytes,
} from "./inlineImages";

describe("inline image limits", () => {
  const options = imageAddonOptions();

  it("sets every limit the addon offers", () => {
    expect(options.pixelLimit).toBe(IMAGE_PIXEL_LIMIT);
    expect(options.storageLimit).toBe(IMAGE_STORAGE_MB);
    expect(options.sixelSizeLimit).toBe(SIXEL_SIZE_LIMIT);
    expect(options.iipSizeLimit).toBe(IIP_SIZE_LIMIT);
    expect(options.sixelPaletteLimit).toBe(SIXEL_PALETTE_LIMIT);
  });

  it("keeps the limits sensible: a 4K picture fits, memory stays bounded", () => {
    expect(IMAGE_PIXEL_LIMIT).toBeGreaterThanOrEqual(3840 * 2160);
    expect(IMAGE_PIXEL_LIMIT).toBeLessThanOrEqual(8192 * 8192);
    // One picture of the largest size fits the store at least once, but not many times over.
    expect(storageBytes(options)).toBeGreaterThanOrEqual(IMAGE_PIXEL_LIMIT * 4);
    expect(storageBytes(options)).toBeLessThanOrEqual(256 * 1024 * 1024);
    expect(SIXEL_SIZE_LIMIT).toBeLessThanOrEqual(25_000_000);
    expect(IIP_SIZE_LIMIT).toBeLessThanOrEqual(25_000_000);
  });

  it("turns on both protocols and the placeholder for evicted pictures", () => {
    expect(options.sixelSupport && options.iipSupport && options.showPlaceholder).toBe(true);
  });
});
