import type { Webview } from "@tauri-apps/api/webview";

// GTK also sends links as text/uri-list. Wry can pass an undecoded URL or
// a relative name through as a path. Reject the whole drop in that case.
function localPaths(paths: string[]): boolean {
  return paths.length > 0 && paths.every((path) => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path) && !path.includes("\0"));
}

export function bindFileDrop(
  pane: HTMLElement,
  webview: Pick<Webview, "onDragDropEvent">,
  highlight: (over: boolean) => void,
  upload: (paths: string[]) => void,
) {
  let disposed = false;
  let files = false;
  // WebKitGTK asks the DOM whether it can drop, even for native drags.
  // The window guard answers "none" unless this pane claims the event first.
  // GTK can omit "Files" from types, so use the native enter event as well.
  const blocked = () => pane.closest('[inert], [hidden], [aria-hidden="true"]') !== null;
  const accept = (event: DragEvent) => {
    const data = event.dataTransfer;
    if (blocked() || !data || (!files && !data.types.includes("Files"))) return;
    event.preventDefault();
    if (event.type === "dragover") data.dropEffect = "copy";
  };
  pane.addEventListener("dragover", accept);
  pane.addEventListener("drop", accept);

  // Only Tauri supplies local paths and starts transfers. A DOM drop must
  // neither start a second upload nor navigate the webview.
  const unlisten = webview.onDragDropEvent(({ payload }) => {
    if (disposed) return;
    if (payload.type === "leave") {
      files = false;
      highlight(false);
      return;
    }
    // Wry 0.57 forwards GTK widget coordinates and Cocoa points unchanged.
    // Only WebView2 reports physical client pixels. Hit-test the topmost
    // element so a dialog covering the pane cannot receive uploads behind it.
    const doc = pane.ownerDocument;
    const win = doc.defaultView;
    const scale = win && /Win/.test(win.navigator.platform) ? win.devicePixelRatio : 1;
    const { x, y } = payload.position;
    const inside = !blocked() && pane.contains(doc.elementFromPoint(x / scale, y / scale));
    if (payload.type === "drop") {
      files = false;
      highlight(false);
      if (inside && localPaths(payload.paths)) upload(payload.paths);
    } else {
      if (payload.type === "enter") files = localPaths(payload.paths);
      highlight(files && inside);
    }
  });
  return () => {
    disposed = true;
    pane.removeEventListener("dragover", accept);
    pane.removeEventListener("drop", accept);
    highlight(false);
    void unlisten.then((stop) => stop()).catch(console.error);
  };
}
