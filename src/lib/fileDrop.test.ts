import { describe, expect, it, vi } from "vitest";
import type { DragDropEvent, Webview } from "@tauri-apps/api/webview";
import { bindFileDrop } from "./fileDrop";

function fixture(platform = "Win32") {
  const child = {};
  let hidden = false;
  const pane = Object.assign(new EventTarget(), {
    ownerDocument: {
      defaultView: { devicePixelRatio: 2, navigator: { platform } },
      elementFromPoint: (x: number, y: number) => x >= 10 && x < 50 && y >= 20 && y < 90 ? child : null,
    },
    contains: (node: unknown) => node === child,
    closest: () => hidden ? {} : null,
  }) as unknown as HTMLElement;
  const upload = vi.fn();
  const highlight = vi.fn();
  const stop = vi.fn();
  let resolve!: (stop: () => void) => void;
  let native!: (type: DragDropEvent["type"], paths?: string[], x?: number) => void;
  const webview: Pick<Webview, "onDragDropEvent"> = {
    onDragDropEvent(handler) {
      native = (type, paths = ["/tmp/file"], x = 22) =>
        handler({ event: type, id: 1, payload: { type, paths, position: { x, y: 60 } } as DragDropEvent });
      return new Promise((done) => { resolve = done; });
    },
  };
  const dom = (type: string, types = ["text/uri-list", "text/html"]) => {
    const dataTransfer = { types, dropEffect: "none" };
    const event = Object.assign(new Event(type, { cancelable: true }), { dataTransfer });
    pane.dispatchEvent(event);
    return [event.defaultPrevented, dataTransfer.dropEffect];
  };
  const close = bindFileDrop(pane, webview, highlight, upload);
  return { dom, native, close, upload, highlight, resolve, stop, hide: () => { hidden = true; } };
}

describe("native file drop", () => {
  it("offers copy to WebKitGTK even when Files is hidden and uploads only through Tauri", () => {
    const { native, dom, upload, highlight } = fixture();
    native("enter");
    native("over");
    expect(highlight).toHaveBeenLastCalledWith(true);
    expect(dom("dragover")).toEqual([true, "copy"]);
    expect(dom("drop")[0]).toBe(true);
    expect(upload).not.toHaveBeenCalled();
    native("drop");
    expect(upload).toHaveBeenCalledExactlyOnceWith(["/tmp/file"]);
    expect(dom("dragover")).toEqual([false, "none"]);
    expect(highlight).toHaveBeenLastCalledWith(false);
  });

  it("does not claim links or tab drags, and rejects invalid or mixed path lists", () => {
    const { native, dom, upload } = fixture();
    expect(dom("dragover", ["application/x-tab"])).toEqual([false, "none"]);
    for (const paths of [[], ["/tmp/file", "https://example.com"], ["../file"], ["file://host/share"], ["/x\0y"]]) {
      native("enter", paths);
      expect(dom("dragover")).toEqual([false, "none"]);
      native("drop", paths);
    }
    expect(upload).not.toHaveBeenCalled();
  });

  it("resets on leave, checks physical bounds and accepts Windows drive and share names", () => {
    const { native, dom, upload } = fixture();
    native("enter");
    native("leave");
    expect(dom("dragover")).toEqual([false, "none"]);
    expect(dom("dragover", ["Files"])).toEqual([true, "copy"]);
    const paths = ["C:\\dir\\file", "\\\\server\\share\\file"];
    native("drop", paths, 19);
    native("drop", paths, 100);
    expect(upload).not.toHaveBeenCalled();
    native("drop", paths, 99);
    expect(upload).toHaveBeenCalledExactlyOnceWith(paths);
  });

  it.each(["Linux x86_64", "MacIntel"])("uses logical coordinates on %s and ignores covered panes", (platform) => {
    const { native, dom, upload, hide } = fixture(platform);
    native("drop", ["/a"], 12);
    native("drop", ["/b"], 62);
    hide();
    native("drop", ["/c"], 12);
    expect(dom("dragover", ["Files"])).toEqual([false, "none"]);
    expect(upload).toHaveBeenCalledExactlyOnceWith(["/a"]);
  });

  it("ignores late drops and releases a late listener after the pane closes", async () => {
    const { native, dom, close, resolve, stop, upload } = fixture();
    native("enter");
    close();
    native("drop");
    expect(dom("dragover", ["Files"])).toEqual([false, "none"]);
    expect(upload).not.toHaveBeenCalled();
    resolve(stop);
    await Promise.resolve();
    expect(stop).toHaveBeenCalledOnce();
  });
});
