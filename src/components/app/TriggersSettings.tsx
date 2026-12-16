import { ArrowDown, ArrowUp, Check, CircleAlert, Pencil, Plus, Trash2 } from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Badge, Field, Notice, Textarea } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Menu, type MenuEntry } from "@/components/ui/menu";
import { Overlay } from "@/components/ui/overlay";
import { Segmented } from "@/components/ui/segmented";
import { Select } from "@/components/ui/select";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings";
import { Switch } from "@/components/ui/switch";
import { t } from "@/lib/i18n";
import {
  MAX_LONG_SECONDS,
  MIN_LONG_SECONDS,
  freshRuleId,
  moveRule,
  type BellAlert,
  type TriggerConfig,
} from "@/lib/triggers/config";
import { testRules } from "@/lib/triggers/matcher";
import {
  HIGHLIGHT_COLORS,
  MAX_HOST_RULES,
  MAX_PATTERN,
  MAX_RULES,
  MAX_SEND_TEXT,
  RULE_STATUSES,
  newRule,
  ruleProblem,
  type HighlightColor,
  type RuleProblem,
  type RuleStatus,
  type TriggerAction,
  type TriggerRule,
} from "@/lib/triggers/rules";
import { onTriggerConfig, triggerConfig, updateAlertPrefs, updateTriggerRules } from "@/lib/triggers/store";
import { cn } from "@/lib/utils";

export function useTriggerConfig(): TriggerConfig {
  const [config, setConfig] = useState(triggerConfig());
  useEffect(() => onTriggerConfig(setConfig), []);
  return config;
}

const actionNames = (): Record<TriggerAction, string> => ({
  highlight: t.actionHighlight,
  notify: t.actionNotify,
  status: t.actionStatus,
  sendText: t.actionSendText,
  bell: t.actionBell,
});

export const statusNames = (): Record<RuleStatus, string> => ({
  running: t.statusRunning,
  waiting: t.statusWaiting,
  done: t.statusDone,
  error: t.statusError,
});

const colorNames = (): Record<HighlightColor, string> => ({
  danger: t.colorDanger,
  warning: t.colorWarning,
  success: t.colorSuccess,
  accent: t.colorAccent,
  cyan: t.colorCyan,
  violet: t.colorViolet,
});

/** The swatch of a highlight colour: the same design tokens the terminal palette is made of. */
const swatchClass: Record<HighlightColor, string> = {
  danger: "bg-(--danger)",
  warning: "bg-(--warning)",
  success: "bg-(--success)",
  accent: "bg-(--accent)",
  cyan: "bg-(--chart-2)",
  violet: "bg-(--chart-3)",
};

function problemText(problem: RuleProblem): string {
  switch (problem) {
    case "emptyPattern":
    case "namePattern":
      return t.ruleProblemEmpty;
    case "patternTooLong":
      return t.ruleProblemLong;
    case "badRegex":
      return t.ruleProblemBad;
    case "matchesEmpty":
      return t.ruleProblemEmptyMatch;
    case "nested":
      return t.ruleProblemNested;
    case "backreference":
      return t.ruleProblemBackref;
    case "tooManyRepeats":
      return t.ruleProblemRepeats;
    case "sendEmpty":
      return t.ruleProblemSendEmpty;
    case "sendTooLong":
      return t.ruleProblemSendLong;
    case "sendControl":
      return t.ruleProblemSendControl;
    case "sendNotConfirmed":
      return t.ruleProblemSendConfirm;
    case "sendPassword":
      return t.ruleProblemSendPassword;
  }
}

const ruleLabel = (rule: TriggerRule) => rule.name.trim() || rule.pattern.trim() || t.ruleUnnamed;

/** Settings > Triggers & alerts: the global rules, the alerts, and a test field. */
export function TriggersSection({ onError }: { onError: (message: string | null) => void }) {
  const config = useTriggerConfig();
  const save = (rules: TriggerRule[]) => {
    onError(null);
    return updateTriggerRules(rules).catch((reason) => {
      onError(String(reason));
      throw reason;
    });
  };
  const alerts = config.alerts;
  const patch = (change: Partial<typeof alerts>) => {
    onError(null);
    updateAlertPrefs(change).catch((reason) => onError(String(reason)));
  };
  const [seconds, setSeconds] = useState(String(alerts.longCommandSeconds));
  useEffect(() => setSeconds(String(alerts.longCommandSeconds)), [alerts.longCommandSeconds]);
  const commitSeconds = () => {
    const value = Math.round(Number(seconds));
    if (!Number.isFinite(value)) return setSeconds(String(alerts.longCommandSeconds));
    const clamped = Math.min(MAX_LONG_SECONDS, Math.max(MIN_LONG_SECONDS, value));
    setSeconds(String(clamped));
    if (clamped !== alerts.longCommandSeconds) patch({ longCommandSeconds: clamped });
  };
  const bellOptions: { value: BellAlert; label: string }[] = [
    { value: "off", label: t.alertBellOff },
    { value: "badge", label: t.alertBellBadge },
    { value: "notify", label: t.alertBellNotify },
  ];
  return (
    <>
      <SettingsGroup title={t.triggersTitle}>
        <div className="px-4 py-3 text-callout text-label-2">
          <p>{t.triggersHint}</p>
          <p className="mt-1">{t.triggersLimits}</p>
        </div>
        <RuleList rules={config.rules} max={MAX_RULES} onChange={save} />
      </SettingsGroup>
      <SettingsGroup title={t.alertsTitle}>
        <SettingsRow label={t.alertLong} hint={t.alertLongHint}>
          <Switch on={alerts.longCommand} label={t.alertLong} onClick={() => patch({ longCommand: !alerts.longCommand })} />
        </SettingsRow>
        {alerts.longCommand && (
          <SettingsRow label={t.alertLongSeconds}>
            <Input
              type="number"
              min={MIN_LONG_SECONDS}
              max={MAX_LONG_SECONDS}
              value={seconds}
              aria-label={t.alertLongSeconds}
              onChange={(event) => setSeconds(event.target.value)}
              onBlur={commitSeconds}
              onKeyDown={(event) => event.key === "Enter" && (event.preventDefault(), commitSeconds())}
              className="h-7 w-24 text-right"
            />
          </SettingsRow>
        )}
        <SettingsRow label={t.alertRemote} hint={t.alertRemoteHint}>
          <Switch on={alerts.remote} label={t.alertRemote} onClick={() => patch({ remote: !alerts.remote })} />
        </SettingsRow>
        <SettingsRow label={t.alertBell}>
          <Select
            aria-label={t.alertBell}
            value={alerts.bell}
            onChange={(event) => patch({ bell: event.target.value as BellAlert })}
            className="h-7 w-auto"
          >
            {bellOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title={t.ruleTest}>
        <RuleTester rules={config.rules} />
      </SettingsGroup>
    </>
  );
}

/** The rows of a rule list (global, or one host's) with add, edit, reorder and delete. */
export function RuleList({
  rules,
  max,
  onChange,
}: {
  rules: TriggerRule[];
  max: number;
  /** Rejects when the change could not be kept; the list then stays as it was. */
  onChange: (rules: TriggerRule[]) => Promise<void> | void;
}) {
  const confirm = useConfirm();
  const [editing, setEditing] = useState<{ rule: TriggerRule; isNew: boolean } | null>(null);
  const names = actionNames();
  const apply = (next: TriggerRule[]) => Promise.resolve(onChange(next)).catch(() => {});

  const remove = async (rule: TriggerRule) => {
    if (!(await confirm({ title: t.ruleDeleteTitle.replace("{name}", ruleLabel(rule)), body: t.ruleDeleteBody, verb: t.delete }))) return;
    await apply(rules.filter((other) => other.id !== rule.id));
  };

  return (
    <>
      {rules.length === 0 ? (
        <div className="px-4 py-4">
          <p className="text-body text-label-1">{t.triggersEmpty}</p>
          <p className="text-callout text-label-2">{t.triggersEmptyHint}</p>
        </div>
      ) : (
        rules.map((rule, index) => {
          const invalid = ruleProblem(rule) !== null;
          const entries: MenuEntry[] = [
            { key: "edit", label: t.edit, icon: <Pencil />, onSelect: () => setEditing({ rule, isNew: false }) },
            { key: "up", label: t.ruleMoveUp, icon: <ArrowUp />, disabled: index === 0, onSelect: () => void apply(moveRule(rules, index, -1)) },
            { key: "down", label: t.ruleMoveDown, icon: <ArrowDown />, disabled: index === rules.length - 1, onSelect: () => void apply(moveRule(rules, index, 1)) },
            "separator",
            { key: "delete", label: t.delete, icon: <Trash2 />, danger: true, onSelect: () => void remove(rule) },
          ];
          return (
            <div key={rule.id} data-rule={rule.id} className="flex min-h-11 items-center gap-3 px-4 py-2">
              <Switch
                on={rule.enabled}
                label={t.ruleEnable.replace("{name}", ruleLabel(rule))}
                onClick={() => void apply(rules.map((other) => (other.id === rule.id ? { ...other, enabled: !other.enabled } : other)))}
              />
              <button
                type="button"
                onClick={() => setEditing({ rule, isNew: false })}
                className={cn("min-w-0 grow rounded-sm text-left", !rule.enabled && "opacity-60")}
              >
                <span className="flex items-center gap-2">
                  <span className="min-w-0 truncate text-body text-label-1">{ruleLabel(rule)}</span>
                  {invalid && (
                    <Badge tone="danger">
                      {t.ruleInvalid}
                    </Badge>
                  )}
                </span>
                <span className="block truncate text-callout text-label-2">
                  {names[rule.action]} · <span className="font-mono">{rule.pattern}</span>
                </span>
              </button>
              <Menu label={t.ruleMenu} items={entries} />
            </div>
          );
        })
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2">
        <Button
          variant="secondary"
          disabled={rules.length >= max}
          onClick={() => setEditing({ rule: newRule(freshRuleId(rules)), isNew: true })}
        >
          <Plus />
          {t.addRule}
        </Button>
        <span className="text-callout text-label-2">{t.triggersCount.replace("{n}", String(rules.length)).replace("{max}", String(max))}</span>
      </div>
      <AnimatePresence>
        {editing && (
          <RuleEditor
            key={editing.rule.id}
            rule={editing.rule}
            isNew={editing.isNew}
            onCancel={() => setEditing(null)}
            onSave={async (saved) => {
              await onChange(editing.isNew ? [...rules, saved] : rules.map((other) => (other.id === saved.id ? saved : other)));
              setEditing(null);
            }}
          />
        )}
      </AnimatePresence>
    </>
  );
}

/** The dialog for one rule. */
function RuleEditor({
  rule,
  isNew,
  onSave,
  onCancel,
}: {
  rule: TriggerRule;
  isNew: boolean;
  onSave: (rule: TriggerRule) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(rule);
  const [attempted, setAttempted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof TriggerRule>(key: K, value: TriggerRule[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const problem = ruleProblem(draft);
  // The pattern's own problems show as the person types; the rest after a try to save.
  const patternProblem = draft.pattern !== "" && problem && problem !== "sendEmpty" && problem !== "sendTooLong" && problem !== "sendControl" && problem !== "sendNotConfirmed" ? problem : null;
  const shown = patternProblem ?? (attempted ? problem : null);
  const names = actionNames();
  const colors = colorNames();

  const submit = async () => {
    setAttempted(true);
    if (problem) return;
    setBusy(true);
    setError(null);
    try {
      await onSave({ ...draft, name: draft.name.trim(), confirmed: draft.action === "sendText" && draft.confirmed });
    } catch (reason) {
      setError(String(reason));
      setBusy(false);
    }
  };

  return (
    <Overlay labelledBy="rule-editor-title" onDismiss={onCancel} onSubmit={() => void submit()} className="flex max-h-full max-w-md flex-col">
      <h2 id="rule-editor-title" className="px-6 pt-6 text-title-3">
        {isNew ? t.ruleNewTitle : t.ruleEditTitle}
      </h2>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 pt-4 pb-2">
        <Field label={t.ruleName} hint={t.optional}>
          <Input value={draft.name} maxLength={60} onChange={(event) => set("name", event.target.value)} />
        </Field>
        <Field label={t.rulePattern} hint={t.rulePatternHint}>
          <Input
            autoFocus
            value={draft.pattern}
            maxLength={MAX_PATTERN + 1}
            spellCheck={false}
            aria-invalid={shown !== null}
            onChange={(event) => set("pattern", event.target.value)}
            placeholder={"\\berror\\b"}
            className="font-mono"
          />
        </Field>
        <label className="flex items-center justify-between gap-4 text-callout text-label-1">
          {t.ruleIgnoreCase}
          <Switch on={draft.ignoreCase} label={t.ruleIgnoreCase} onClick={() => set("ignoreCase", !draft.ignoreCase)} />
        </label>
        <Field label={t.ruleAction}>
          <Select aria-label={t.ruleAction} value={draft.action} onChange={(event) => set("action", event.target.value as TriggerAction)}>
            {(Object.keys(names) as TriggerAction[]).map((action) => (
              <option key={action} value={action}>
                {names[action]}
              </option>
            ))}
          </Select>
        </Field>

        {draft.action === "highlight" && (
          <>
            <Field label={t.ruleColor} group>
              <div role="radiogroup" aria-label={t.ruleColor} className="flex flex-wrap items-center gap-2">
                {HIGHLIGHT_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    role="radio"
                    aria-checked={draft.color === color}
                    aria-label={colors[color]}
                    title={colors[color]}
                    onClick={() => set("color", color)}
                    className={cn(
                      "flex size-7 items-center justify-center rounded-full text-(--on-accent) ring-offset-2 ring-offset-(--bg-elevated)",
                      swatchClass[color],
                      draft.color === color ? "ring-2 ring-(--accent)" : "ring-1 ring-separator",
                    )}
                  >
                    {draft.color === color && <Check className="size-4" strokeWidth={2} />}
                  </button>
                ))}
              </div>
            </Field>
            <Field label={t.ruleFill} group>
              <Segmented
                size="sm"
                label={t.ruleFill}
                value={draft.fill}
                onChange={(fill) => set("fill", fill)}
                options={[
                  { value: "text", label: t.ruleFillText },
                  { value: "background", label: t.ruleFillBackground },
                ]}
              />
            </Field>
          </>
        )}

        {draft.action === "status" && (
          <Field label={t.ruleStatus}>
            <Select aria-label={t.ruleStatus} value={draft.status} onChange={(event) => set("status", event.target.value as RuleStatus)}>
              {RULE_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {statusNames()[status]}
                </option>
              ))}
            </Select>
          </Field>
        )}

        {draft.action === "sendText" && (
          <>
            <Notice tone="warning">{t.ruleSendWarning}</Notice>
            <Field label={t.ruleSendText}>
              <Input
                value={draft.text}
                maxLength={MAX_SEND_TEXT + 1}
                spellCheck={false}
                onChange={(event) => set("text", event.target.value)}
                className="font-mono"
              />
            </Field>
            <label className="flex items-center justify-between gap-4 text-callout text-label-1">
              {t.rulePressEnter}
              <Switch on={draft.pressEnter} label={t.rulePressEnter} onClick={() => set("pressEnter", !draft.pressEnter)} />
            </label>
            <label className="flex items-start gap-2 text-callout text-label-1">
              <input
                type="checkbox"
                checked={draft.confirmed}
                onChange={(event) => set("confirmed", event.target.checked)}
                className="mt-1 accent-(--accent)"
              />
              <span>{t.ruleSendConfirm}</span>
            </label>
          </>
        )}

        {shown && (
          <Notice>
            {problemText(shown)}
          </Notice>
        )}
        {error && <Notice>{`${t.saveFailed}: ${error}`}</Notice>}
      </div>
      <div className="flex items-center justify-end gap-2 px-6 pt-4 pb-6">
        <Button type="button" variant="secondary" onClick={onCancel}>
          {t.cancel}
        </Button>
        <Button type="submit" variant="primary" disabled={busy}>
          {t.save}
        </Button>
      </div>
    </Overlay>
  );
}

/** "Paste sample text, see which rules match." Rules that cannot run are left out. */
export function RuleTester({ rules }: { rules: TriggerRule[] }) {
  const [sample, setSample] = useState("");
  const runnable = useMemo(() => rules.filter((rule) => ruleProblem(rule) === null), [rules]);
  const result = useMemo(() => (sample.trim() ? testRules(runnable, sample) : null), [runnable, sample]);
  const matched = result ? runnable.filter((rule) => result.has(rule.id)) : [];
  return (
    <div className="space-y-2 px-4 py-3">
      <p className="text-callout text-label-2">{t.ruleTestHint}</p>
      <Textarea
        rows={3}
        value={sample}
        spellCheck={false}
        aria-label={t.ruleTest}
        placeholder={t.ruleTestPlaceholder}
        onChange={(event) => setSample(event.target.value)}
        className="font-mono"
      />
      {result && (
        <ul aria-live="polite" className="space-y-1.5">
          {matched.length === 0 && <li className="text-callout text-label-2">{t.ruleTestNone}</li>}
          {matched.map((rule) => (
            <li key={rule.id} className="text-callout">
              <span className="flex items-center gap-2">
                <Check className="size-4 shrink-0 text-success" strokeWidth={1.5} aria-hidden />
                <span className="min-w-0 truncate text-label-1">{ruleLabel(rule)}</span>
                <Badge>{t.ruleTestMatches.replace("{n}", String(result.get(rule.id)?.length ?? 0))}</Badge>
              </span>
              <span className="mt-0.5 block truncate pl-6 font-mono text-label-2">{result.get(rule.id)?.[0]}</span>
            </li>
          ))}
        </ul>
      )}
      {rules.some((rule) => ruleProblem(rule) !== null) && (
        <p className="flex items-center gap-2 text-callout text-label-3">
          <CircleAlert className="size-4 shrink-0" strokeWidth={1.5} aria-hidden />
          {t.ruleTestInvalid}
        </p>
      )}
    </div>
  );
}

/** The host editor's dialog: the host's own rules, checked after the global ones. */
export function HostTriggersDialog({
  hostName,
  rules,
  onChange,
  onClose,
}: {
  hostName: string;
  rules: TriggerRule[];
  onChange: (rules: TriggerRule[]) => void;
  onClose: () => void;
}) {
  return (
    <Overlay labelledBy="host-triggers-title" onDismiss={onClose} className="flex max-h-full max-w-lg flex-col">
      <h2 id="host-triggers-title" className="truncate px-6 pt-6 text-title-3">
        {t.hostTriggersDialog.replace("{name}", hostName)}
      </h2>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pt-4 pb-2">
        <p className="text-callout text-label-2">{t.hostTriggersHint}</p>
        <div className="divide-y divide-separator overflow-hidden rounded-md bg-fill-1">
          <RuleList rules={rules} max={MAX_HOST_RULES} onChange={onChange} />
        </div>
        <div className="overflow-hidden rounded-md bg-fill-1">
          <RuleTester rules={rules} />
        </div>
      </div>
      <div className="flex justify-end px-6 pt-4 pb-6">
        <Button type="button" variant="primary" onClick={onClose}>
          {t.close}
        </Button>
      </div>
    </Overlay>
  );
}
