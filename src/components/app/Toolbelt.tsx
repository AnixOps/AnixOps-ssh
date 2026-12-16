import { Check, CircleX, Folder, LoaderCircle, TerminalSquare, X } from "lucide-react";
import { motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Input } from "@/components/ui/input";
import { Menu, type MenuEntry } from "@/components/ui/menu";
import { Segmented } from "@/components/ui/segmented";
import { Tooltip } from "@/components/ui/tooltip";
import { enableShellIntegration, loadHosts, type HostEnvironment } from "@/lib/backend";
import { canType, copyCommand, copyOutput } from "@/lib/commandActions";
import { isProduction } from "@/lib/environment";
import { t } from "@/lib/i18n";
import { duration, ease } from "@/lib/motion";
import { cdCommand, clearRecentDirs, hostKeyOf, onRecentDirs, recentDirs } from "@/lib/recentDirs";
import type { TerminalCommands } from "@/lib/shellIntegration/attach";
import { filterCommands, formatClock, formatDuration, newestFirst, type CommandEntry } from "@/lib/shellIntegration/commands";
import { shortcutHint } from "@/lib/shortcutTable";
import { focusTerminal, terminalFor } from "@/lib/terminals";
import { toolbeltView, rememberToolbeltView, type ToolbeltView } from "@/lib/toolbelt";
import { cn } from "@/lib/utils";

/** Re-renders when the terminal's commands change. */
function useCommandsVersion(commands: TerminalCommands | undefined): number {
  const subscribe = useCallback((listener: () => void) => commands?.subscribe(listener) ?? (() => {}), [commands]);
  return useSyncExternalStore(subscribe, () => commands?.version() ?? 0);
}

/**
 * The toolbelt (iTerm2): a panel beside the terminal with the commands this
 * terminal ran and the folders it visited. It reads what the shell integration
 * reports; without it the panel says what is missing and offers to turn it on.
 */
export function Toolbelt({
  paneKey,
  hostId,
  hostName,
  environment,
  overlay,
  onClose,
}: {
  /** The pane (terminal) whose commands this shows: the tab's focused one. */
  paneKey: string | null;
  hostId: string | null;
  hostName: string;
  environment: HostEnvironment | null;
  /** Floats over the terminal instead of taking width. */
  overlay: boolean;
  onClose: () => void;
}) {
  const confirm = useConfirm();
  const target = terminalFor(paneKey);
  const commands = target?.commands;
  const version = useCommandsVersion(commands);
  const [view, setView] = useState<ToolbeltView>(toolbeltView);
  const [query, setQuery] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const noteTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(noteTimer.current), []);
  const say = useCallback((text: string) => {
    setNote(text);
    window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => setNote(null), 2500);
  }, []);

  const hostKey = hostKeyOf(hostId);
  const [stored, setStored] = useState(() => recentDirs(hostKey));
  useEffect(() => {
    setStored(recentDirs(hostKey));
    return onRecentDirs(() => setStored(recentDirs(hostKey)));
  }, [hostKey]);

  const integrated = commands?.integrated() ?? false;
  const entries = useMemo(() => newestFirst(commands?.list() ?? []), [commands, version]);
  const shown = useMemo(() => filterCommands(entries, query), [entries, query]);
  const visited = useMemo(() => commands?.visitedDirs() ?? [], [commands, version]);
  const cwd = commands?.cwd();
  const production = isProduction(environment);
  const busy = target?.busy() !== null && target?.busy() !== undefined;

  const chooseView = (next: ToolbeltView) => {
    setView(next);
    rememberToolbeltView(next);
  };
  const close = () => {
    onClose();
    focusTerminal(paneKey);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      close();
    }
  };

  const reveal = (entry: CommandEntry) => {
    commands?.reveal(entry.id);
    focusTerminal(paneKey);
  };
  const copy = async (action: () => Promise<boolean>, none: string) => {
    try {
      say((await action()) ? t.commandCopied : none);
    } catch (reason) {
      say(String(reason));
    }
  };
  /** Types text at the prompt without Enter, so the user decides. */
  const typeInto = (text: string) => {
    const live = terminalFor(paneKey);
    if (!live || live.busy() !== null) return say(t.commandBusy);
    live.paste(text);
    focusTerminal(paneKey);
  };
  const rerun = async (entry: CommandEntry) => {
    const ok = await confirm({
      title: t.rerunTitle.replace("{command}", entry.command.length > 60 ? `${entry.command.slice(0, 59)}…` : entry.command).replace("{host}", hostName),
      body: (production ? t.rerunProductionBody : t.rerunBody).replace("{host}", hostName),
      verb: t.rerunVerb,
      destructive: production,
    });
    if (!ok) return;
    const live = terminalFor(paneKey);
    // The terminal may have gone or started something while the question was open.
    if (!live || !live.connected() || live.busy() !== null) return say(t.commandBusy);
    live.send(entry.command, true);
  };

  const rowItems = (entry: CommandEntry): MenuEntry[] => {
    const typeable = canType(commands as TerminalCommands, entry.id);
    const blocked = busy || !typeable;
    return [
      { key: "copy", label: t.commandCopy, onSelect: () => void copy(() => copyCommand(commands as TerminalCommands, entry.id), t.commandNoOutput) },
      { key: "copy-output", label: t.commandCopyOutput, onSelect: () => void copy(() => copyOutput(commands as TerminalCommands, entry.id), t.commandNoOutput) },
      "separator",
      { key: "type", label: t.commandType, disabled: blocked, hint: !typeable ? t.commandNotTypeable : busy ? t.commandBusy : undefined, onSelect: () => typeInto(entry.command) },
      { key: "rerun", label: t.commandRerun, disabled: blocked, onSelect: () => void rerun(entry) },
    ];
  };

  const enableIntegration = async () => {
    if (!hostId) return;
    try {
      const { hosts } = await loadHosts();
      const host = hosts.find((candidate) => candidate.id === hostId);
      if (host && host.source !== "saved") return say(t.followTerminalConfigHost);
      const ok = await confirm({
        title: t.followTerminalEnableTitle.replace("{host}", host?.name ?? hostName),
        body: t.shellIntegrationHint,
        verb: t.followTerminalEnable,
        destructive: false,
      });
      if (!ok) return;
      say((await enableShellIntegration(hostId)) ? t.toolbeltEnableDone : t.followTerminalConfigHost);
    } catch (reason) {
      say(String(reason));
    }
  };

  const clearDirs = async () => {
    const ok = await confirm({
      title: t.dirsClearTitle.replace("{host}", hostName),
      body: t.dirsClearBody,
      verb: t.dirsClearVerb,
    });
    if (ok) clearRecentDirs(hostKey);
  };

  const needle = query.trim().toLowerCase();
  const sessionDirs = visited.filter((dir) => dir.toLowerCase().includes(needle));
  const hostDirs = stored.filter((dir) => !visited.includes(dir) && dir.toLowerCase().includes(needle));
  const haveDirs = visited.length > 0 || stored.length > 0;

  const explanation = (
    <div className="flex flex-1 flex-col items-center px-6 pt-12 text-center" data-toolbelt-setup>
      <TerminalSquare className="mb-3 size-12 text-label-3" strokeWidth={1.5} />
      <p className="text-callout font-medium text-label-1">{t.toolbeltNoIntegration}</p>
      <p className="mt-2 text-callout text-label-2">{t.toolbeltNoIntegrationBody}</p>
      {hostId ? (
        <Button variant="secondary" size="sm" className="mt-5" onClick={() => void enableIntegration()}>
          {t.toolbeltEnable}
        </Button>
      ) : (
        <p className="mt-3 text-callout text-label-3">{t.toolbeltNoIntegrationLocal}</p>
      )}
    </div>
  );

  return (
    <motion.aside
      aria-label={t.toolbelt}
      data-toolbelt
      onKeyDown={onKeyDown}
      className={cn(
        "material-sidebar flex w-80 max-w-full shrink-0 flex-col border-l",
        overlay && "absolute inset-y-0 right-0 z-sticky shadow-3",
      )}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: { duration: duration.toggle, ease: ease.standard } }}
    >
      <div className="flex h-11 shrink-0 items-center gap-0.5 border-b pr-2 pl-4">
        <h2 className="mr-auto text-title-3">{t.toolbelt}</h2>
        <Tooltip label={`${t.toolbeltClose} (${shortcutHint("toggle-toolbelt")})`}>
          <Button variant="quiet" size="icon-sm" aria-label={t.toolbeltClose} onClick={close}>
            <X />
          </Button>
        </Tooltip>
      </div>
      <div className="flex shrink-0 flex-col gap-2 px-3 pt-3 pb-2">
        <Segmented
          size="sm"
          label={t.toolbeltViews}
          value={view}
          onChange={chooseView}
          options={[
            { value: "history", label: t.toolbeltHistory },
            { value: "dirs", label: t.toolbeltDirs },
          ]}
        />
        <Input
          type="search"
          aria-label={t.toolbeltFilter}
          placeholder={t.toolbeltFilterPlaceholder}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="h-8"
        />
      </div>

      {view === "history" &&
        (!integrated && entries.length === 0 ? (
          explanation
        ) : shown.length === 0 ? (
          <p className="px-6 pt-10 text-center text-callout text-label-2">{entries.length === 0 ? t.toolbeltEmpty : t.toolbeltNoMatch}</p>
        ) : (
          <ul aria-label={t.toolbeltRows} className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
            {shown.map((entry) => (
              <li key={entry.id} data-context-row data-command-row className="group flex items-center gap-1 rounded-xs hover:bg-fill-1">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 flex-col rounded-xs px-2 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-(--accent)"
                  title={`${entry.command}${entry.cwd ? `\n${entry.cwd}` : ""}`}
                  onClick={() => reveal(entry)}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <StatusIcon entry={entry} />
                    <span className="min-w-0 truncate font-mono text-callout text-label-1">{entry.command}</span>
                  </span>
                  <span className="truncate pl-5.5 text-caption text-label-3">{meta(entry)}</span>
                </button>
                <Menu
                  contextRow
                  label={t.commandRowMore.replace("{command}", entry.command.length > 30 ? `${entry.command.slice(0, 29)}…` : entry.command)}
                  items={rowItems(entry)}
                  wide
                />
              </li>
            ))}
          </ul>
        ))}

      {view === "dirs" &&
        (!haveDirs ? (
          !integrated ? (
            explanation
          ) : (
            <div className="flex flex-1 flex-col items-center px-6 pt-12 text-center">
              <Folder className="mb-3 size-12 text-label-3" strokeWidth={1.5} />
              <p className="text-callout font-medium text-label-1">{t.dirsEmpty}</p>
              <p className="mt-2 text-callout text-label-2">{t.dirsEmptyHint}</p>
            </div>
          )
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            <DirSection title={t.dirsSession} dirs={sessionDirs} cwd={cwd} disabled={busy} onGo={(dir) => typeInto(cdCommand(dir))} />
            <DirSection title={t.dirsHost} dirs={hostDirs} cwd={cwd} disabled={busy} onGo={(dir) => typeInto(cdCommand(dir))} />
            {sessionDirs.length === 0 && hostDirs.length === 0 && <p className="px-4 pt-6 text-center text-callout text-label-2">{t.toolbeltNoMatch}</p>}
            {stored.length > 0 && (
              <div className="flex justify-end px-2 pt-2">
                <Button variant="quiet" size="sm" onClick={() => void clearDirs()}>
                  {t.dirsClear}
                </Button>
              </div>
            )}
          </div>
        ))}

      <div role="status" aria-live="polite" className="h-6 shrink-0 truncate px-4 text-caption text-label-2">
        {note}
      </div>
    </motion.aside>
  );
}

function meta(entry: CommandEntry): string {
  const parts: string[] = [];
  if (entry.startedAt !== null) parts.push(formatClock(entry.startedAt));
  if (entry.status === "running") parts.push(t.commandRunning);
  else {
    if (entry.durationMs !== null) parts.push(formatDuration(entry.durationMs));
    if (entry.status === "failed") parts.push(entry.exitCode === null ? t.exitCode : `${t.exitCode} ${entry.exitCode}`);
  }
  return parts.join(" · ");
}

function StatusIcon({ entry }: { entry: CommandEntry }) {
  if (entry.status === "running")
    return <LoaderCircle aria-label={t.commandRunning} className="size-4 shrink-0 animate-spin text-(--accent) motion-reduce:animate-none" strokeWidth={1.5} />;
  if (entry.status === "failed")
    return <CircleX aria-label={entry.exitCode === null ? t.exitCode : `${t.exitCode} ${entry.exitCode}`} className="size-4 shrink-0 text-danger" strokeWidth={1.5} />;
  return <Check aria-label={t.commandSucceeded} className="size-4 shrink-0 text-label-3" strokeWidth={1.5} />;
}

function DirSection({ title, dirs, cwd, disabled, onGo }: { title: string; dirs: string[]; cwd: string | undefined; disabled: boolean; onGo: (dir: string) => void }) {
  if (dirs.length === 0) return null;
  return (
    <section aria-label={title} className="pb-1">
      <h3 className="px-2 pt-2 pb-1 text-caption text-label-3">{title}</h3>
      <ul>
        {dirs.map((dir) => (
          <li key={dir}>
            <Tooltip label={disabled ? t.commandBusy : t.dirsGo} side="left">
              <button
                type="button"
                disabled={disabled}
                data-dir-row
                onClick={() => onGo(dir)}
                className="flex w-full min-w-0 items-center gap-2 rounded-xs px-2 py-1.5 text-left hover:bg-fill-1 focus-visible:outline-2 focus-visible:outline-(--accent) disabled:opacity-50"
              >
                <Folder className="size-4 shrink-0 text-label-3" strokeWidth={1.5} />
                <span className="min-w-0 flex-1 truncate font-mono text-callout text-label-1" title={dir}>
                  {dir}
                </span>
                {dir === cwd && <span className="shrink-0 text-caption text-(--accent)">{t.dirsCurrent}</span>}
              </button>
            </Tooltip>
          </li>
        ))}
      </ul>
    </section>
  );
}
