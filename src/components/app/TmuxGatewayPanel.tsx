import { SquareTerminal, Unplug } from "lucide-react";
import { Button } from "@/components/ui/button";
import { t } from "@/lib/i18n";
import type { TmuxSnapshot } from "@/lib/tmux/driver";

/** What the gateway terminal (the one running `tmux -CC`) shows while the
 *  integration is on: a one-line status bar, and over the terminal a note
 *  saying where the windows went, unless the terminal is shown for debugging. */
export function TmuxGatewayPanel({
  snapshot,
  showTerminal,
  onToggleTerminal,
  onDetach,
}: {
  snapshot: TmuxSnapshot;
  showTerminal: boolean;
  onToggleTerminal: () => void;
  onDetach: () => void;
}) {
  const name = snapshot.session?.name ?? "";
  const ready = snapshot.phase === "ready" && snapshot.session !== null;
  const status = ready
    ? t.tmuxGatewayStatus.replace("{name}", name).replace("{n}", String(snapshot.windows.length))
    : t.tmuxGatewayStarting;
  return (
    <>
      <div
        data-tmux-gateway-bar
        className="material-bar absolute inset-x-0 top-0 z-dropdown flex h-10 items-center gap-2 border-b px-3"
      >
        <SquareTerminal className="size-4 shrink-0 text-label-2" strokeWidth={1.5} aria-hidden />
        <span className="min-w-0 flex-1 truncate text-callout text-label-1" title={status}>
          {status}
        </span>
        <Button variant="quiet" size="sm" onClick={onToggleTerminal} aria-pressed={showTerminal}>
          {showTerminal ? t.tmuxHideGateway : t.tmuxShowGateway}
        </Button>
        <Button variant="secondary" size="sm" onClick={onDetach}>
          <Unplug />
          {t.tmuxDetach}
        </Button>
      </div>
      {!showTerminal && (
        <div
          data-tmux-gateway-note
          className="absolute inset-x-0 top-10 bottom-0 z-dropdown flex items-center justify-center bg-bg p-6"
        >
          <div className="flex max-w-md flex-col items-center gap-2 text-center">
            <p className="text-title-3 text-label-1">{t.tmuxGatewayTitle}</p>
            <p className="text-callout text-label-2">
              {ready ? t.tmuxGatewayBody.replace("{name}", name).replace("{n}", String(snapshot.windows.length)) : t.tmuxGatewayStarting}
            </p>
          </div>
        </div>
      )}
    </>
  );
}
