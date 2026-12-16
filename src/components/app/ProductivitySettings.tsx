import { Trash2 } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings";
import { Switch } from "@/components/ui/switch";
import { acceleratorLabel, checkShortcut, eventToAccelerator, suggestedShortcut } from "@/lib/hotkeyShortcut";
import { problemText, useHotkeyStatus } from "@/lib/hotkeyWindow";
import { t } from "@/lib/i18n";
import { pasteHistory } from "@/lib/pasteHistory";
import type { Settings } from "@/lib/settings";
import { isMac } from "@/lib/shortcuts";

/** Settings → General → Productivity: the hotkey window and the paste history. */
export function ProductivitySettings({ current, update }: { current: Settings; update: (patch: Partial<Settings>) => void }) {
  const status = useHotkeyStatus();
  const confirm = useConfirm();
  const [recording, setRecording] = useState(false);
  const [rejected, setRejected] = useState<string | null>(null);
  const keeps = useSyncExternalStore(pasteHistory.subscribe, () => pasteHistory.keeps());
  const count = useSyncExternalStore(pasteHistory.subscribe, () => pasteHistory.entries().length);
  const shortcut = current.hotkeyWindowShortcut;

  // Recording takes every key until a valid shortcut arrives or Esc cancels.
  useEffect(() => {
    if (!recording) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape" && !event.ctrlKey && !event.altKey && !event.metaKey) {
        setRecording(false);
        setRejected(null);
        return;
      }
      const accelerator = eventToAccelerator(event);
      if (!accelerator) return;
      const problem = checkShortcut(accelerator);
      if (problem) {
        setRejected(problemText(problem));
        return;
      }
      setRejected(null);
      setRecording(false);
      update({ hotkeyWindowShortcut: accelerator });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, update]);

  const problem = current.hotkeyWindowEnabled ? (status.state === "error" ? status.message : null) : null;
  const message = rejected ?? problem;
  return (
    <SettingsGroup title={t.productivityTitle}>
      <SettingsRow label={t.hotkeyWindow} hint={t.hotkeyWindowHint}>
        <Switch
          on={current.hotkeyWindowEnabled}
          label={t.hotkeyWindow}
          onClick={() =>
            update({
              hotkeyWindowEnabled: !current.hotkeyWindowEnabled,
              // First use: suggest the shortcut iTerm2 users know.
              ...(!current.hotkeyWindowEnabled && shortcut === "" ? { hotkeyWindowShortcut: suggestedShortcut(isMac) } : {}),
            })
          }
        />
      </SettingsRow>
      {current.hotkeyWindowEnabled && (
        <SettingsRow label={t.hotkeyWindowShortcut} hint={status.state === "on" ? t.hotkeyWindowActive.replace("{shortcut}", acceleratorLabel(status.shortcut, isMac)) : undefined}>
          <div className="flex min-w-0 items-center gap-2">
            <kbd
              data-hotkey-value
              className="min-w-0 truncate rounded-sm bg-fill-1 px-2.5 py-1 font-mono text-callout text-label-1"
            >
              {recording ? t.hotkeyWindowRecording : shortcut ? acceleratorLabel(shortcut, isMac) : t.hotkeyWindowNotSet}
            </kbd>
            <Button
              variant="secondary"
              size="sm"
              aria-pressed={recording}
              onClick={() => {
                setRejected(null);
                setRecording((on) => !on);
              }}
            >
              {t.hotkeyWindowRecord}
            </Button>
          </div>
        </SettingsRow>
      )}
      {current.hotkeyWindowEnabled && message && (
        <p role="alert" data-hotkey-error className="px-4 py-2 text-callout text-danger">
          {message}
        </p>
      )}
      <SettingsRow label={t.pasteHistoryKeep} hint={t.pasteHistoryKeepHint}>
        <Switch on={keeps} label={t.pasteHistoryKeep} onClick={() => pasteHistory.setKeep(!keeps)} />
      </SettingsRow>
      <SettingsRow label={t.pasteHistory} hint={t.pasteHistoryCount.replace("{n}", String(count))}>
        <Button
          variant="quiet"
          size="sm"
          disabled={count === 0}
          onClick={async () => {
            const yes = await confirm({
              title: t.pasteHistoryClearTitle.replace("{n}", String(count)),
              body: t.pasteHistoryClearBody,
              verb: t.pasteHistoryClear,
            });
            if (yes) pasteHistory.clear();
          }}
        >
          <Trash2 />
          {t.pasteHistoryClear}
        </Button>
      </SettingsRow>
    </SettingsGroup>
  );
}
