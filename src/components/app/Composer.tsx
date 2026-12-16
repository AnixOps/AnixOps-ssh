import { Radio, SendHorizontal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Tooltip } from "@/components/ui/tooltip";
import { participants, scopeOf, targetsFor, useBroadcast } from "@/lib/broadcast";
import { checkComposition, planSend, pushHistory, runsManyLines, splitLines, stepHistory } from "@/lib/composer";
import { isProduction } from "@/lib/environment";
import { t } from "@/lib/i18n";
import { isMac } from "@/lib/shortcuts";
import { settings } from "@/lib/settings";
import { terminalFor } from "@/lib/terminals";
import type { HostEnvironment } from "@/lib/backend";
import { cn } from "@/lib/utils";

/** Sent compositions, newest first; shared by every composer in this window. */
let sentHistory: string[] = [];

const sendKey = isMac ? "⌘↵" : "Ctrl+Enter";

/** The composer (iTerm2): a multi-line editor docked under the terminal. Ctrl/⌘+Enter
 *  sends what is in it to the focused pane, and to the other panes when broadcast
 *  is on for the tab. A plain textarea, so nothing runs while it is being written. */
export function Composer({
  tabKey,
  paneId,
  hostName,
  environment,
  onClose,
}: {
  tabKey: string;
  /** The focused pane of the tab: what the composition goes to. */
  paneId: string;
  hostName: string;
  environment: HostEnvironment | null;
  onClose: () => void;
}) {
  const confirm = useConfirm();
  const broadcast = useBroadcast();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  // -1 is the draft being written; 0 and up walk back through sent compositions.
  const historyIndex = useRef(-1);
  const draft = useRef("");

  useEffect(() => {
    areaRef.current?.focus();
  }, []);

  const scope = scopeOf(broadcast, tabKey);
  // The panes a send reaches: this one and, with broadcast on, the others in scope that are connected.
  const reach = scope
    ? participants(broadcast, broadcast.panes, tabKey).filter((id) => id === paneId || (terminalFor(id)?.connected() ?? false)).length
    : 1;
  const many = scope !== null && reach > 1;

  const send = async () => {
    const verdict = checkComposition(text);
    if (!verdict.ok) {
      if (verdict.reason === "too-long") setError(t.composerTooLong);
      return;
    }
    const source = terminalFor(paneId);
    if (!source?.connected()) {
      setError(t.composerNoSession);
      return;
    }
    const others = targetsFor(paneId, (id) => terminalFor(id)?.connected() ?? false);
    const lines = splitLines(text).filter((line) => line.trim() !== "").length;
    // More than one line runs more than one command: ask when it goes to several
    // panes, to a production host, or to a shell that would run each line as it arrives.
    if (runsManyLines(text)) {
      const bracketed = source.bracketedPaste?.() ?? true;
      const production = isProduction(environment);
      const title =
        others.length > 0
          ? t.composerManyTitle.replace("{n}", String(lines)).replace("{panes}", String(others.length + 1))
          : production
            ? t.composerProdTitle.replace("{n}", String(lines)).replace("{host}", hostName)
            : !bracketed && settings().terminalWarnMultilinePaste
              ? t.composerMultilineTitle.replace("{n}", String(lines))
              : null;
      if (title && !(await confirm({ title, verb: t.composerSendVerb }))) {
        areaRef.current?.focus();
        return;
      }
    }
    // Panes may have changed while the question was open.
    const targets = [paneId, ...targetsFor(paneId, (id) => terminalFor(id)?.connected() ?? false)];
    for (const id of targets) {
      const target = terminalFor(id);
      if (!target) continue;
      for (const step of planSend(text, target.bracketedPaste?.() ?? true)) {
        if (step.type === "paste") target.paste(step.text);
        else target.write(step.data);
      }
    }
    sentHistory = pushHistory(sentHistory, text);
    historyIndex.current = -1;
    draft.current = "";
    setText("");
    setError(null);
    areaRef.current?.focus();
  };

  const showHistory = (direction: "older" | "newer") => {
    if (direction === "older" && historyIndex.current === -1) draft.current = text;
    const step = stepHistory(sentHistory, historyIndex.current, direction);
    if (step.index === historyIndex.current && step.text === null && direction === "older") return;
    historyIndex.current = step.index;
    setText(step.text ?? draft.current);
  };

  const label = many ? t.composerSendTo.replace("{n}", String(reach)) : t.composerSend;
  const lineCount = Math.min(8, Math.max(2, splitLines(text).length));
  return (
    <div role="region" aria-label={t.composer} data-composer className="shrink-0 border-t bg-bg-elevated px-3 py-2">
      {many && (
        <p role="status" className="mb-1.5 flex items-center gap-1.5 text-callout font-medium text-warning">
          <Radio className="size-4 shrink-0" strokeWidth={1.5} />
          <span className="min-w-0 truncate">{t.composerBroadcastNote.replace("{n}", String(reach))}</span>
        </p>
      )}
      <textarea
        ref={areaRef}
        value={text}
        rows={lineCount}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        aria-label={t.composer}
        placeholder={t.composerPlaceholder.replace("{send}", sendKey)}
        onChange={(event) => {
          setText(event.target.value);
          setError(null);
          if (historyIndex.current !== -1) historyIndex.current = -1;
        }}
        onKeyDown={(event) => {
          // The terminal's own shortcuts (Ctrl+Shift+...) reach the app's window handler.
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          } else if (event.key === "Enter" && (isMac ? event.metaKey : event.ctrlKey) && !event.shiftKey) {
            event.preventDefault();
            void send();
          } else if (event.key === "ArrowUp" && !event.shiftKey && (text === "" || historyIndex.current >= 0)) {
            event.preventDefault();
            showHistory("older");
          } else if (event.key === "ArrowDown" && historyIndex.current >= 0) {
            event.preventDefault();
            showHistory("newer");
          }
        }}
        className="block max-h-48 w-full resize-none rounded-sm bg-bg px-3 py-2 font-mono text-callout text-label-1 ring-1 ring-separator outline-none placeholder:font-sans placeholder:text-label-3 focus-visible:ring-2 focus-visible:ring-(--accent)"
      />
      <div className="mt-2 flex min-w-0 items-center gap-2">
        <p className={cn("min-w-0 flex-1 truncate text-callout", error ? "text-danger" : "text-label-3")} role={error ? "alert" : undefined}>
          {error ?? t.composerHistoryHint}
        </p>
        <Tooltip label={`${t.composerClose} (Esc)`}>
          <Button variant="quiet" size="icon-sm" aria-label={t.composerClose} onClick={onClose}>
            <X />
          </Button>
        </Tooltip>
        <Tooltip label={`${label} (${sendKey})`}>
          <Button variant="primary" size="sm" disabled={text.trim() === ""} onClick={() => void send()} className="max-w-56 min-w-0">
            <SendHorizontal />
            <span className="truncate">{label}</span>
          </Button>
        </Tooltip>
      </div>
    </div>
  );
}
