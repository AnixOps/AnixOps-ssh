import { Check, Copy, Eye, EyeOff, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Notice } from "@/components/ui/form";
import { Segmented } from "@/components/ui/segmented";
import { Select } from "@/components/ui/select";
import { SettingsRow } from "@/components/ui/settings";
import { Switch } from "@/components/ui/switch";
import { Tooltip } from "@/components/ui/tooltip";
import { copyText } from "@/lib/backend";
import { t } from "@/lib/i18n";
import {
  buildSnippet,
  LEVELS,
  recentActivity,
  SNIPPET_KINDS,
  TOKEN_MASK,
  type McpActivity,
  type McpLevel,
  type McpStatus,
  type SnippetKind,
} from "@/lib/mcp";
import {
  mcpActivity,
  mcpActivityClear,
  mcpSetEnabled,
  mcpSetLevel,
  mcpStatus,
  mcpTokenRegenerate,
  mcpTokenReveal,
} from "@/lib/mcpBackend";
import { cn } from "@/lib/utils";

const levelLabel = (level: McpLevel) =>
  level === "read_only" ? t.mcpLevelReadOnly : level === "ask" ? t.mcpLevelAsk : t.mcpLevelAllowRun;

const SNIPPET_NAMES: Record<SnippetKind, string> = {
  "claude-desktop": "Claude Desktop",
  "claude-code": "Claude Code",
  cursor: "Cursor",
  vscode: "VS Code",
};

const snippetHint = (kind: SnippetKind) =>
  kind === "claude-desktop"
    ? t.mcpSnippetDesktop
    : kind === "claude-code"
      ? t.mcpSnippetCode
      : kind === "cursor"
        ? t.mcpSnippetCursor
        : t.mcpSnippetVscode;

export function resultText(entry: McpActivity): string {
  switch (entry.result) {
    case "ok":
      return t.mcpResultOk;
    case "read_only":
      return t.mcpResultReadOnly;
    case "declined":
      return t.mcpResultDeclined;
    case "timeout":
      return t.mcpResultTimeout;
    case "invalid_arguments":
      return t.mcpResultInvalid;
    default:
      return t.mcpResultError;
  }
}

/** Settings → MCP: the server for the user's own AI client. Off by default;
 *  a token, a permission level, ready-made configuration for each client and
 *  the log of what clients did. */
export function McpSettings() {
  const confirm = useConfirm();
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [kind, setKind] = useState<SnippetKind>("claude-desktop");
  const [activity, setActivity] = useState<McpActivity[]>([]);

  const refresh = useCallback(() => {
    mcpStatus().then(setStatus).catch((reason) => setError(String(reason)));
    mcpActivity().then(setActivity).catch(console.error);
  }, []);

  // "Allow until restart" can be chosen in an approval dialog and clients
  // act at any time, so the page follows along.
  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 2000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const run = async (action: () => Promise<McpStatus>) => {
    setError(null);
    try {
      setStatus(await action());
    } catch (reason) {
      setError(String(reason));
      refresh();
    }
  };

  const flash = (what: string) => {
    setCopied(what);
    window.setTimeout(() => setCopied((current) => (current === what ? null : current)), 1500);
  };

  const withToken = async (): Promise<string> => {
    const value = token ?? (await mcpTokenReveal());
    setToken(value);
    return value;
  };

  const toggleReveal = async () => {
    setError(null);
    try {
      if (!revealed) await withToken();
      setRevealed(!revealed);
    } catch (reason) {
      setError(String(reason));
    }
  };

  const copyToken = async () => {
    setError(null);
    try {
      await copyText(await withToken());
      flash("token");
    } catch (reason) {
      setError(String(reason));
    }
  };

  const regenerate = async () => {
    const ok = await confirm({
      title: t.mcpRegenerateTitle,
      body: t.mcpRegenerateBody,
      verb: t.mcpRegenerateVerb,
    });
    if (!ok) return;
    await run(mcpTokenRegenerate);
    setToken(null);
    setRevealed(false);
  };

  const copySnippet = async () => {
    if (!status?.port) return;
    setError(null);
    try {
      const real = SNIPPET_KINDS.includes(kind) ? await withToken() : "";
      await copyText(buildSnippet(kind, { exePath: status.exePath, port: status.port, token: real }));
      flash("snippet");
    } catch (reason) {
      setError(String(reason));
    }
  };

  const clear = async () => {
    await mcpActivityClear();
    setActivity([]);
  };

  if (!status) return <p className="px-3 py-2 text-callout text-label-3">{error ?? "…"}</p>;

  const shownToken = revealed && token ? token : TOKEN_MASK;
  const snippet = buildSnippet(kind, {
    exePath: status.exePath,
    port: status.port ?? 0,
    token: revealed && token ? token : TOKEN_MASK,
  });
  const statusText = status.error
    ? t.mcpStatusFailed.replace("{error}", status.error)
    : status.running && status.port
      ? t.mcpStatusListening.replace("{port}", String(status.port))
      : t.mcpStatusOff;
  const entries = recentActivity(activity);

  return (
    <>
      <div className="flex items-start gap-2 px-3 py-2.5">
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-(--accent)" strokeWidth={1.5} />
        <p className="text-callout text-label-2">{t.mcpIntro}</p>
      </div>

      <SettingsRow label={t.mcpEnable} hint={t.mcpEnableHint}>
        <Switch on={status.enabled} label={t.mcpEnable} onClick={() => void run(() => mcpSetEnabled(!status.enabled))} />
      </SettingsRow>

      <SettingsRow label={t.mcpStatus}>
        <span
          data-mcp-status={status.running ? "running" : "off"}
          className={cn("flex min-w-0 items-center gap-2 text-callout", status.error ? "text-danger" : "text-label-2")}
        >
          <span
            aria-hidden
            className={cn("size-2 shrink-0 rounded-full", status.running ? "bg-(--accent)" : status.error ? "bg-danger" : "bg-fill-3")}
          />
          <span className="selectable break-words">{statusText}</span>
        </span>
      </SettingsRow>

      <SettingsRow label={t.mcpPermission} hint={t.mcpLevelHint} stacked>
        <Segmented<McpLevel>
          size="sm"
          label={t.mcpPermissionLabel}
          value={status.level}
          onChange={(level) => void run(() => mcpSetLevel(level))}
          options={LEVELS.map((level) => ({ value: level, label: levelLabel(level) }))}
        />
      </SettingsRow>

      <SettingsRow label={t.mcpToken} hint={t.mcpTokenHint} stacked>
        <div className="flex min-w-0 items-center gap-1">
          <code
            data-mcp-token
            className="selectable min-w-0 flex-1 truncate rounded-sm bg-fill-1 px-3 py-2 font-mono text-callout text-label-1"
          >
            {shownToken}
          </code>
          <Tooltip label={revealed ? t.mcpTokenHide : t.mcpTokenReveal}>
            <Button
              variant="quiet"
              size="icon-sm"
              aria-label={revealed ? t.mcpTokenHide : t.mcpTokenReveal}
              onClick={() => void toggleReveal()}
              className="shrink-0"
            >
              {revealed ? <EyeOff /> : <Eye />}
            </Button>
          </Tooltip>
          <Tooltip label={copied === "token" ? t.mcpCopied : t.mcpTokenCopy}>
            <Button variant="quiet" size="icon-sm" aria-label={t.mcpTokenCopy} onClick={() => void copyToken()} className="shrink-0">
              {copied === "token" ? <Check /> : <Copy />}
            </Button>
          </Tooltip>
          <Tooltip label={t.mcpTokenRegenerate}>
            <Button variant="quiet" size="icon-sm" aria-label={t.mcpTokenRegenerate} onClick={() => void regenerate()} className="shrink-0">
              <RefreshCw />
            </Button>
          </Tooltip>
        </div>
      </SettingsRow>

      <SettingsRow label={t.mcpConnect} hint={t.mcpConnectHint} stacked>
        <div className="flex min-w-0 flex-col gap-2">
          <Select aria-label={t.mcpConnect} value={kind} onChange={(event) => setKind(event.target.value as SnippetKind)}>
            {SNIPPET_KINDS.map((option) => (
              <option key={option} value={option}>
                {SNIPPET_NAMES[option]}
              </option>
            ))}
          </Select>
          <p className="text-callout text-label-2">{snippetHint(kind)}</p>
          {status.port ? (
            <>
              <pre
                data-mcp-snippet
                className="selectable max-h-40 overflow-auto rounded-sm bg-fill-1 p-3 font-mono text-callout break-all whitespace-pre-wrap text-label-1"
              >
                {snippet}
              </pre>
              <div className="flex">
                <Button variant="secondary" size="sm" onClick={() => void copySnippet()}>
                  {copied === "snippet" ? <Check /> : <Copy />}
                  {copied === "snippet" ? t.mcpCopied : t.mcpSnippetCopy}
                </Button>
              </div>
            </>
          ) : null}
        </div>
      </SettingsRow>

      <div className="flex min-h-11 items-center gap-2 px-4 py-2">
        <div className="min-w-0 flex-1">
          <p className="text-body text-label-1">{t.mcpActivity}</p>
          <p className="text-callout text-label-2">{t.mcpActivityHint}</p>
        </div>
        <Tooltip label={t.mcpActivityClearAria}>
          <Button
            variant="quiet"
            size="icon-sm"
            aria-label={t.mcpActivityClearAria}
            disabled={entries.length === 0}
            onClick={() => void clear()}
            className="shrink-0"
          >
            <Trash2 />
          </Button>
        </Tooltip>
      </div>
      {entries.length === 0 ? (
        <p className="px-4 py-3 text-callout text-label-3">{t.mcpActivityEmpty}</p>
      ) : (
        <ul data-mcp-activity className="max-h-72 divide-y divide-separator overflow-y-auto">
          {entries.map((entry, index) => (
            <li key={`${entry.timeMs}-${index}`} className="flex items-start gap-3 px-4 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-body text-label-1">
                  {entry.client || t.mcpUnknownClient} · <span className="font-mono">{entry.tool}</span>
                </p>
                <p className="truncate text-callout text-label-2">
                  {new Date(entry.timeMs).toLocaleTimeString()}
                  {entry.host ? ` · ${entry.host}` : ""}
                </p>
              </div>
              <p className={cn("max-w-[45%] shrink-0 text-right text-callout", entry.verdict === "denied" ? "text-danger" : "text-label-2")}>
                {entry.verdict === "denied" ? t.mcpDenied : t.mcpAllowed}
                {entry.result !== "ok" || entry.verdict === "denied" ? ` · ${resultText(entry)}` : ""}
              </p>
            </li>
          ))}
        </ul>
      )}

      {error && <Notice className="m-3">{error}</Notice>}
    </>
  );
}
