import { NotebookPen, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { t } from "@/lib/i18n";
import { MAX_NOTE_BYTES, clampNote, noteBytes, sessionNotes } from "@/lib/sessionNotes";

interface Frame {
  x: number;
  y: number;
  w: number;
  h: number;
}

const FRAME_KEY = "anixops-ssh:notes-frame";
const MIN_W = 240;
const MIN_H = 160;
const DEFAULT: Frame = { x: -1, y: 12, w: 340, h: 260 };

/** Keeps a frame inside the area: never smaller than the minimum, never off an edge. */
export function fitFrame(frame: Frame, width: number, height: number): Frame {
  const w = Math.min(Math.max(frame.w, MIN_W), Math.max(MIN_W, width - 16));
  const h = Math.min(Math.max(frame.h, MIN_H), Math.max(MIN_H, height - 16));
  // x of -1 means "against the right edge", the first place the panel shows.
  const x = frame.x < 0 ? width - w - 12 : frame.x;
  return { x: Math.min(Math.max(x, 0), Math.max(0, width - w)), y: Math.min(Math.max(frame.y, 0), Math.max(0, height - h)), w, h };
}

function loadFrame(): Frame {
  try {
    const value = JSON.parse(window.localStorage.getItem(FRAME_KEY) ?? "null") as Partial<Frame> | null;
    if (value && [value.x, value.y, value.w, value.h].every((n) => typeof n === "number" && Number.isFinite(n))) return value as Frame;
  } catch {
    // Fall through to the default place.
  }
  return DEFAULT;
}

/** Notes about the host in front (iTerm2 3.7 session notes): a small panel
 *  over the terminal that can be dragged and resized. The text is kept on this
 *  device only, per host. */
export function NotesPanel({
  noteId,
  hostName,
  boundsRef,
  onClose,
}: {
  /** Whose notes: the host id, or "local" for a local shell. */
  noteId: string;
  hostName: string;
  /** The area the panel floats in. */
  boundsRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const notes = useSyncExternalStore(sessionNotes.subscribe, sessionNotes.snapshot);
  const value = notes[noteId] ?? "";
  const [notice, setNotice] = useState<string | null>(null);
  const [frame, setFrame] = useState<Frame>(loadFrame);
  const [area, setArea] = useState({ width: 800, height: 400 });
  const areaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const element = boundsRef.current;
    if (!element) return;
    const measure = () => setArea({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [boundsRef]);
  useEffect(() => setNotice(null), [noteId]);
  useEffect(() => {
    areaRef.current?.focus();
  }, []);

  const shown = fitFrame(frame, area.width, area.height);
  const remember = (next: Frame) => {
    setFrame(next);
    try {
      window.localStorage.setItem(FRAME_KEY, JSON.stringify(next));
    } catch {
      // The place is only a convenience.
    }
  };

  /** Drag the header to move, or the corner to resize: the pointer is captured, so it can leave the handle. */
  const drag = (mode: "move" | "resize") => (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const start = { x: event.clientX, y: event.clientY, frame: shown };
    let latest = shown;
    const move = (next: PointerEvent) => {
      const dx = next.clientX - start.x;
      const dy = next.clientY - start.y;
      latest = fitFrame(
        mode === "move" ? { ...start.frame, x: start.frame.x + dx, y: start.frame.y + dy } : { ...start.frame, w: start.frame.w + dx, h: start.frame.h + dy },
        area.width,
        area.height,
      );
      setFrame(latest);
    };
    const end = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", end);
      target.removeEventListener("pointercancel", end);
      remember(latest);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", end);
    target.addEventListener("pointercancel", end);
  };

  const change = (text: string) => {
    const clamped = clampNote(text);
    setNotice(clamped !== text ? t.sessionNotesFull : null);
    if (!sessionNotes.set(noteId, clamped)) setNotice(t.sessionNotesLimit);
  };

  const used = noteBytes(value);
  return (
    <section
      role="dialog"
      aria-label={t.sessionNotesFor.replace("{host}", hostName)}
      data-notes-panel
      style={{ left: shown.x, top: shown.y, width: shown.w, height: shown.h }}
      className="absolute z-dropdown flex flex-col overflow-hidden rounded-md bg-bg-elevated shadow-3 ring-1 ring-separator"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header
        onPointerDown={drag("move")}
        aria-label={t.sessionNotesMove}
        className="flex h-9 shrink-0 cursor-grab touch-none items-center gap-2 border-b pl-3 pr-1 select-none active:cursor-grabbing"
      >
        <NotebookPen className="size-4 shrink-0 text-label-2" strokeWidth={1.5} />
        <h2 className="min-w-0 flex-1 truncate text-callout font-medium">{t.sessionNotesFor.replace("{host}", hostName)}</h2>
        <Tooltip label={`${t.sessionNotesClose} (Esc)`}>
          <Button variant="quiet" size="icon-sm" aria-label={t.sessionNotesClose} onPointerDown={(event) => event.stopPropagation()} onClick={onClose}>
            <X />
          </Button>
        </Tooltip>
      </header>
      <textarea
        ref={areaRef}
        value={value}
        spellCheck={false}
        aria-label={t.sessionNotes}
        placeholder={t.sessionNotesPlaceholder}
        onChange={(event) => change(event.target.value)}
        className="min-h-0 w-full flex-1 resize-none bg-transparent px-3 py-2 font-mono text-callout text-label-1 outline-none placeholder:font-sans placeholder:text-label-3"
      />
      <footer className="shrink-0 border-t px-3 py-1.5 pr-6">
        <p className={used >= MAX_NOTE_BYTES ? "text-callout text-warning" : "text-callout text-label-3"}>
          {t.sessionNotesSize.replace("{used}", `${Math.max(used > 0 ? 0.1 : 0, Math.round((used / 1024) * 10) / 10)} KiB`)}
        </p>
        <p className="text-callout text-label-3">{notice ?? t.sessionNotesLocalOnly}</p>
      </footer>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t.sessionNotesResize}
        onPointerDown={drag("resize")}
        className="absolute right-0 bottom-0 size-4 cursor-nwse-resize touch-none"
      >
        <span aria-hidden className="absolute right-1 bottom-1 size-2 border-r-2 border-b-2 border-label-3" />
      </div>
    </section>
  );
}
