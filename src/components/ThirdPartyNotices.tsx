import { ArrowLeft, ChevronLeft, ChevronRight, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Overlay } from "@/components/ui/overlay";
import { SettingsRow } from "@/components/ui/settings";
import { Tooltip } from "@/components/ui/tooltip";
import { t } from "@/lib/i18n";
import { filterNotices, loadNotices, noticePages, type NoticeLibrary, type NoticeSource } from "@/lib/notices";

// Vite emits local, lazy chunks, including in the desktop and mobile bundles.
// Only opening the reader loads the documents or builds their component index.
async function readBundled(source: NoticeSource) {
  const file = source === "Cargo"
    ? await import("../../notices/Cargo.txt?raw")
    : await import("../../notices/npm.txt?raw");
  return file.default;
}

const perPage = 32;
type Reading = { title: string; pages: string[] };

export function ThirdPartyNoticesRow({ touch = false }: { touch?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <SettingsRow label={t.noticesTitle} hint={t.noticesHint}>
      <Button size={touch ? "lg" : "sm"} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {t.noticesOpen}
      </Button>
      {open && <NoticesDialog onClose={() => setOpen(false)} />}
    </SettingsRow>
  );
}

function NoticesDialog({ onClose }: { onClose: () => void }) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [data, setData] = useState<NoticeLibrary | null>(null);
  const [reading, setReading] = useState<Reading | null>(null);
  const [query, setQuery] = useState("");
  const [listPage, setListPage] = useState(0);
  const [textPage, setTextPage] = useState(0);
  const matches = useMemo(() => filterNotices(data?.entries ?? [], query), [data, query]);
  const opener = useRef<HTMLButtonElement | null>(null);
  const article = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let active = true;
    // Keep the soft keyboard closed until the user chooses to search.
    title.current?.focus({ preventScroll: true });
    loadNotices(readBundled).then(
      (value) => { if (active) setData(value); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [attempt]);

  const read = (button: HTMLButtonElement, title: string, text: string) => {
    opener.current = button;
    setTextPage(0);
    setReading({ title, pages: noticePages(text) });
  };
  useEffect(() => {
    if (reading) article.current?.focus({ preventScroll: true });
    else opener.current?.focus({ preventScroll: true });
  }, [reading]);

  return (
    <Overlay labelledBy="notices-title" onDismiss={onClose} className="flex h-full max-h-176 max-w-3xl flex-col overflow-hidden">
      <header className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
        {reading && (
          <Tooltip label={t.noticesBack}>
            <Button variant="quiet" size="icon-lg" aria-label={t.noticesBack} onClick={() => setReading(null)}>
              <ArrowLeft />
            </Button>
          </Tooltip>
        )}
        <h2 id="notices-title" ref={title} tabIndex={-1} className="min-w-0 flex-1 truncate text-title-3 outline-none" title={reading?.title}>
          {reading?.title ?? t.noticesTitle}
        </h2>
        <Tooltip label={t.close}>
          <Button variant="quiet" size="icon-lg" aria-label={t.close} onClick={onClose}>
            <X />
          </Button>
        </Tooltip>
      </header>
      {!data ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center text-callout text-label-2">
          {failed ? (
            <>
              <p role="alert">{t.noticesFailed}</p>
              <Button size="lg" onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}>{t.retry}</Button>
            </>
          ) : <p role="status">{t.noticesLoading}</p>}
        </div>
      ) : (
        <div hidden={!!reading} className="flex min-h-0 flex-1 flex-col">
          <div className="shrink-0 px-4 pt-3">
            <Input
              type="search"
              className="h-11"
              aria-label={t.noticesSearch}
              placeholder={t.noticesSearch}
              value={query}
              onChange={(event) => { setQuery(event.target.value); setListPage(0); }}
            />
            <div className="flex items-center gap-2 text-callout text-label-2">
              <span className="mr-auto">{t.noticesFull}</span>
              {data.documents.map(({ source, text }) => (
                <Button key={source} variant="quiet" size="lg" className="px-3" onClick={(e) => read(e.currentTarget, source, text)}>
                  {source}
                </Button>
              ))}
            </div>
          </div>
          <ul key={query + ":" + listPage} className="min-h-0 flex-1 divide-y divide-separator overflow-y-auto border-t px-2">
            {matches.length === 0 && <li className="p-4 text-center text-callout text-label-2">{t.noticesEmpty}</li>}
            {matches.slice(listPage * perPage, (listPage + 1) * perPage).map((entry, i) => (
              <li key={i}>
                <Button
                  variant="quiet"
                  size="lg"
                  className="h-auto min-h-11 w-full justify-start rounded-sm px-2 py-2 text-left"
                  onClick={(e) => read(e.currentTarget, entry.name, entry.read())}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-label-1" title={entry.name}>{entry.name}</span>
                    <span className="block truncate text-callout font-normal text-label-2">{entry.source} · {entry.license}</span>
                  </span>
                  <ChevronRight className="text-label-3" />
                </Button>
              </li>
            ))}
          </ul>
          <Pages page={listPage} count={Math.ceil(matches.length / perPage)} setPage={setListPage} />
        </div>
      )}
      {reading && (
        <>
          <div
            ref={article}
            key={textPage}
            role="region"
            aria-labelledby="notices-title"
            tabIndex={0}
            className="selectable min-h-0 flex-1 overflow-y-auto p-4 text-body whitespace-pre-wrap text-label-1 [overflow-wrap:anywhere]"
          >
            {reading.pages[textPage]}
          </div>
          <Pages page={textPage} count={reading.pages.length} setPage={setTextPage} />
        </>
      )}
    </Overlay>
  );
}

function Pages({ page, count, setPage }: { page: number; count: number; setPage: (page: number) => void }) {
  if (count < 2) return null;
  return (
    <div className="flex shrink-0 items-center justify-center gap-3 border-t px-4 py-1">
      <Tooltip label={t.noticesPrev}>
        <Button size="icon-lg" variant="quiet" disabled={!page} aria-label={t.noticesPrev} onClick={() => setPage(page - 1)}>
          <ChevronLeft />
        </Button>
      </Tooltip>
      <span aria-live="polite" className="text-callout text-label-2 tabular-nums">{page + 1} / {count}</span>
      <Tooltip label={t.noticesNext}>
        <Button size="icon-lg" variant="quiet" disabled={page === count - 1} aria-label={t.noticesNext} onClick={() => setPage(page + 1)}>
          <ChevronRight />
        </Button>
      </Tooltip>
    </div>
  );
}
