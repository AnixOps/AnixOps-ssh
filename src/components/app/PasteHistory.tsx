import { ClipboardPaste, Copy, CornerDownLeft, Search, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Overlay } from "@/components/ui/overlay";
import { t } from "@/lib/i18n";
import { filterEntries, lineCount, pasteHistory, previewOf, type PasteEntry } from "@/lib/pasteHistory";
import { cn } from "@/lib/utils";

/** The paste history popup (iTerm2's Paste History): search, pick, and the
 *  text is pasted into the terminal in front, through the same check as a
 *  paste from the keyboard (a multi-line paste still asks). */
export function PasteHistory({ onClose, onPaste }: { onClose: () => void; onPaste: (text: string) => void }) {
  const entries = useSyncExternalStore(pasteHistory.subscribe, pasteHistory.entries);
  const confirm = useConfirm();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const visible = useMemo(() => filterEntries(entries, query), [entries, query]);

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  // The popup stays on screen while it fades out; a second Enter in that
  // moment must not paste again.
  const chosen = useRef(false);
  const choose = (entry: PasteEntry | undefined) => {
    if (!entry || chosen.current) return;
    chosen.current = true;
    onClose();
    onPaste(entry.text);
  };

  const clear = async () => {
    const count = entries.length;
    onClose();
    const yes = await confirm({
      title: t.pasteHistoryClearTitle.replace("{n}", String(count)),
      body: t.pasteHistoryClearBody,
      verb: t.pasteHistoryClear,
    });
    if (yes) pasteHistory.clear();
  };

  return (
    <Overlay label={t.pasteHistory} placement="top" onDismiss={onClose} className="flex max-h-[70vh] max-w-xl flex-col overflow-hidden">
      <div className="flex items-center gap-3 border-b px-4">
        <Search className="size-5 shrink-0 text-label-3" strokeWidth={1.5} />
        <input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") setIndex((current) => Math.min(current + 1, visible.length - 1));
            else if (event.key === "ArrowUp") setIndex((current) => Math.max(current - 1, 0));
            else if (event.key === "Enter") choose(visible[index]);
            else if (event.key === "Escape") onClose();
            else return;
            event.preventDefault();
          }}
          placeholder={t.pasteHistoryPlaceholder}
          aria-label={t.pasteHistory}
          role="combobox"
          aria-expanded="true"
          aria-controls="paste-history-list"
          aria-activedescendant={visible[index] ? `paste-history-${visible[index].id}` : undefined}
          className="h-14 min-w-0 flex-1 bg-transparent text-body text-label-1 outline-none placeholder:text-label-3"
        />
      </div>
      <div ref={listRef} id="paste-history-list" role="listbox" aria-label={t.pasteHistory} className="min-h-0 overflow-y-auto p-2">
        {visible.length === 0 && (
          <p className="px-3 py-6 text-center text-callout text-label-2">{entries.length === 0 ? t.pasteHistoryEmpty : t.pasteHistoryNoMatch}</p>
        )}
        {visible.map((entry, position) => {
          const lines = lineCount(entry.text);
          const Icon = entry.source === "copy" ? Copy : ClipboardPaste;
          return (
            <div
              key={entry.id}
              id={`paste-history-${entry.id}`}
              role="option"
              aria-selected={position === index}
              data-index={position}
              onMouseMove={() => setIndex(position)}
              onClick={() => choose(entry)}
              className={cn("flex h-11 items-center gap-3 rounded-sm px-3", position === index && "bg-accent-soft")}
            >
              <Icon
                className={cn("size-4 shrink-0", position === index ? "text-(--accent)" : "text-label-2")}
                strokeWidth={1.5}
                aria-label={entry.source === "copy" ? t.pasteHistoryCopied : t.pasteHistoryPasted}
              />
              <span className="min-w-0 flex-1 truncate font-mono text-callout text-label-1">{previewOf(entry.text)}</span>
              {lines > 1 && <span className="shrink-0 text-callout text-label-3">{t.pasteHistoryLines.replace("{n}", String(lines))}</span>}
              {position === index && <CornerDownLeft className="size-4 shrink-0 text-label-3" strokeWidth={1.5} />}
            </div>
          );
        })}
      </div>
      <div className="flex items-center gap-3 border-t px-4 py-2">
        <p className="min-w-0 flex-1 truncate text-callout text-label-3">{t.pasteHistoryCount.replace("{n}", String(entries.length))}</p>
        <Button variant="quiet" size="sm" disabled={entries.length === 0} onClick={() => void clear()}>
          <Trash2 />
          {t.pasteHistoryClear}
        </Button>
      </div>
    </Overlay>
  );
}
