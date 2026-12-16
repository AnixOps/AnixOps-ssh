import { ChevronRight, FileUp, RefreshCw, Star, Trash2 } from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { HostTriggersDialog } from "@/components/app/TriggersSettings";
import { HostHistory, HostVault } from "@/components/app/HostSync";
import { ProxySection } from "@/components/app/ProxySection";
import { SecretField } from "@/components/app/SecretField";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Field, Notice, Textarea } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Menu } from "@/components/ui/menu";
import { Select } from "@/components/ui/select";
import { Overlay } from "@/components/ui/overlay";
import { Segmented } from "@/components/ui/segmented";
import { Switch } from "@/components/ui/switch";
import { Tooltip } from "@/components/ui/tooltip";
import {
  deleteHost,
  hostColor,
  isVaultLocked,
  saveHost,
  secretsSet,
  secretsStatus,
  serialPorts,
  type EnginePreference,
  type Group,
  type Host,
  type HostEnvironment,
  type HostFields,
  type SecretsInput,
  type SecretsStatus,
  type SerialFields,
  type SerialFlowControl,
  type SerialParity,
  type SerialPortInfo,
} from "@/lib/backend";
import { logHostSet, logSettingsGet } from "@/lib/logBackend";
import { t } from "@/lib/i18n";
import { hostKeepSession, setHostKeepSession, type KeepSession } from "@/lib/keepSession";
import { choiceValue, hostChoice, type HostChoice } from "@/lib/sessionLogs";
import { BAUD_RATES, defaultSerial, serialReady } from "@/lib/serialUi";
import { cleanProxy, proxyConflict, proxyReady } from "@/lib/proxyUi";
import { onSettings, settings } from "@/lib/settings";
import { removeHostTriggers, setHostTriggers, triggerConfig } from "@/lib/triggers/store";
import type { TriggerRule } from "@/lib/triggers/rules";
import { requestVaultUnlock } from "@/lib/vaultUi";
import { cn } from "@/lib/utils";

const COLORS = ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "chart-6", "chart-7", "chart-8"];

/** Values for a new host: the connection a tab was opened with, or a copy of another host. */
export interface HostPrefill {
  name: string;
  fields: HostFields;
  groupId?: string | null;
  tags?: string[];
  color?: string | null;
  environment?: HostEnvironment | null;
}

const emptyFields: HostFields = { alias: null, hostname: "", username: null, port: 22, proxyJump: null, notes: "", shellIntegration: false };

type SecretName = keyof SecretsStatus;
/** What the user did to one saved secret: typed a new value, or marked it for removal. */
type Draft = { value: string; cleared: boolean };
const emptyDraft: Draft = { value: "", cleared: false };
const noSecrets: SecretsStatus = { password: false, privateKey: false, passphrase: false, proxyPassword: false };

/** Create or edit a host. `host` is null for a new one; `serial` starts a
 *  new host as a serial port. */
export function HostEditor({
  host,
  groups,
  serial: startSerial = false,
  prefill,
  onDone,
  onCancel,
}: {
  host: Host | null;
  groups: Group[];
  serial?: boolean;
  /** Values for a new host, such as the connection a tab was opened with. */
  prefill?: HostPrefill;
  /** After a save (with the host and whether to connect now) or a delete. */
  onDone: (saved?: { id: string; connect: boolean }) => void;
  onCancel: () => void;
}) {
  const saved = host?.source === "saved";
  const [name, setName] = useState(host?.name ?? prefill?.name ?? "");
  const [byAlias, setByAlias] = useState(Boolean((host ?? prefill)?.fields.alias));
  const [fields, setFields] = useState<HostFields>(host?.fields ?? prefill?.fields ?? emptyFields);
  const [serialOn, setSerialOn] = useState(Boolean((host ?? prefill)?.fields.serial) || (startSerial && !host));
  const [serial, setSerial] = useState<SerialFields>((host ?? prefill)?.fields.serial ?? defaultSerial());
  const [ports, setPorts] = useState<SerialPortInfo[] | null>(null);
  const [group, setGroup] = useState(groups.find((candidate) => candidate.id === (host ?? prefill)?.groupId)?.name ?? "");
  const [tags, setTags] = useState((host ?? prefill)?.tags?.join(", ") ?? "");
  const [color, setColor] = useState<string | null>((host ?? prefill)?.color ?? null);
  const [environment, setEnvironment] = useState<HostEnvironment | null>((host ?? prefill)?.environment ?? null);
  const [favorite, setFavorite] = useState(host?.favorite ?? false);
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const firstRef = useRef<HTMLInputElement>(null);
  const keyFileRef = useRef<HTMLInputElement>(null);
  // Which secrets are saved (never their values) and what is being changed.
  const [savedSecrets, setSavedSecrets] = useState<SecretsStatus>(noSecrets);
  const [drafts, setDrafts] = useState<Record<SecretName, Draft>>({
    password: emptyDraft,
    privateKey: emptyDraft,
    passphrase: emptyDraft,
    proxyPassword: emptyDraft,
  });
  const [keyNote, setKeyNote] = useState<string | null>(null);
  // A late response about saved credentials must not override a user's toggle.
  const [showCredentials, setShowCredentials] = useState<boolean | null>(null);
  const hasCredentials = savedSecrets.password || savedSecrets.privateKey || savedSecrets.passphrase;
  const credentialsOpen = showCredentials ?? hasCredentials;
  const credentialsChanged = [drafts.password, drafts.privateKey, drafts.passphrase].some((item) => item.cleared || item.value !== "");
  const [globalEngine, setGlobalEngine] = useState(() => settings().sshEngine);
  useEffect(() => onSettings((next) => setGlobalEngine(next.sshEngine)), []);
  const [logChoice, setLogChoice] = useState<HostChoice>("default");
  const [keep, setKeep] = useState<KeepSession>(host ? hostKeepSession(host.id) : "off");
  const [logLoaded, setLogLoaded] = useState<HostChoice | null>(null);
  // This host's trigger rules are kept on this device (see lib/triggers/store.ts); saved with the host.
  const storedTriggers = host ? triggerConfig().hosts[host.id] : undefined;
  const [useGlobalTriggers, setUseGlobalTriggers] = useState(storedTriggers?.useGlobal ?? true);
  const [hostRules, setHostRules] = useState<TriggerRule[]>(storedTriggers?.rules ?? []);
  const [triggersOpen, setTriggersOpen] = useState(false);
  // Connection details and credentials come first; the rest waits under
  // "Advanced" (brand H5), open when this host already uses any of it.
  const [advancedOpen, setAdvancedOpen] = useState(() => {
    const start = host?.fields ?? prefill?.fields;
    return Boolean(
      start &&
        (start.proxyJump || (start.engine && start.engine !== "auto") || start.proxy || start.shellIntegration || start.forwardX11),
    ) || (host ? hostKeepSession(host.id) !== "off" : false) || Boolean(storedTriggers);
  });
  // A new host (not a tab being saved) can connect as soon as it is saved.
  const offerConnect = !host && !prefill;

  useEffect(() => firstRef.current?.focus(), []);
  const refreshPorts = () => serialPorts().then(setPorts).catch(() => setPorts([]));
  useEffect(() => {
    if (serialOn && ports === null) void refreshPorts();
  }, [serialOn, ports]);
  useEffect(() => {
    if (host && saved) secretsStatus(host.id).then(setSavedSecrets).catch(console.error);
  }, [host, saved]);

  useEffect(() => {
    if (!host || !saved) return;
    logSettingsGet()
      .then((settings) => {
        const current = hostChoice(settings, host.id);
        setLogChoice(current);
        setLogLoaded(current);
      })
      .catch(console.error);
  }, [host, saved]);

  const draft = (name: SecretName, change: Partial<Draft>) =>
    setDrafts((current) => ({ ...current, [name]: { ...current[name], ...change } }));

  /** Reads a key file chosen by the user. Only the content is kept, not the path. */
  const importKey = async (file: File | undefined) => {
    if (!file) return;
    try {
      draft("privateKey", { value: await file.text(), cleared: false });
      setKeyNote(t.keyImported);
    } catch (reason) {
      setError(String(reason));
    }
  };

  /** What to send to the vault: untouched fields are left out so they stay as saved. */
  const secretChanges = (): SecretsInput => {
    const input: SecretsInput = {};
    for (const name of ["password", "privateKey", "passphrase", "proxyPassword"] as const) {
      const { value, cleared } = drafts[name];
      if (cleared) input[name] = "";
      else if (value !== "") input[name] = value;
    }
    // A host without a proxy keeps no proxy password.
    if (!proxyOn && savedSecrets.proxyPassword) input.proxyPassword = "";
    else if (!proxyOn) delete input.proxyPassword;
    return input;
  };

  const set = <K extends keyof HostFields>(key: K, value: HostFields[K]) =>
    setFields((current) => ({ ...current, [key]: value }));
  // A serial port has no network connection to proxy.
  const proxyOn = !serialOn && Boolean(fields.proxy);
  const conflict = serialOn ? null : proxyConflict(fields, globalEngine);
  const ready = !busy && !conflict && (serialOn ? serialReady(serial) : proxyReady(fields.proxy));

  // An empty name falls back to the address, as the save does.
  const nameFallback = serialOn ? serial.port.trim() : byAlias ? fields.alias?.trim() ?? "" : fields.hostname.trim();

  const submit = async (connect = false) => {
    // The overlay also submits on Ctrl/Cmd+S, independently of the button.
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const id = await saveHost({
        id: host?.id ?? null,
        name: name.trim() || nameFallback,
        group: group.trim() || null,
        tags: tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
        favorite,
        color,
        environment,
        fields: serialOn
          ? { ...fields, alias: null, proxy: null, serial: { ...serial, port: serial.port.trim(), baud: Number(serial.baud) } }
          : byAlias
            ? { ...fields, alias: fields.alias?.trim() || null, proxy: cleanProxy(fields.proxy), serial: null }
            : { ...fields, alias: null, port: Number(fields.port) || 22, proxy: cleanProxy(fields.proxy), serial: null },
      });
      const changes = secretChanges();
      if (Object.keys(changes).length > 0) {
        try {
          await secretsSet(id, changes);
        } catch (reason) {
          // The host itself is saved; only its secrets are not.
          if (isVaultLocked(reason)) requestVaultUnlock();
          setError(`${t.secretsSaveFailed}: ${String(reason)}`);
          setBusy(false);
          return;
        }
      }
      if (logChoice !== (logLoaded ?? "default")) {
        try {
          await logHostSet(id, choiceValue(logChoice));
        } catch (reason) {
          setError(String(reason));
          setBusy(false);
          return;
        }
      }
      setHostKeepSession(id, keep);
      if (useGlobalTriggers !== (storedTriggers?.useGlobal ?? true) || JSON.stringify(hostRules) !== JSON.stringify(storedTriggers?.rules ?? [])) {
        try {
          await setHostTriggers(id, useGlobalTriggers, hostRules);
        } catch (reason) {
          // The host itself is saved; only its trigger rules are not.
          setError(String(reason));
          setBusy(false);
          return;
        }
      }
      onDone({ id, connect });
    } catch (reason) {
      setError(String(reason));
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!host) return;
    const title = t.hostDeleteTitle.replace("{name}", host.name);
    if (!(await confirm({ title, body: t.hostDeleteBody, verb: t.delete }))) return;
    setBusy(true);
    try {
      await deleteHost(host.id);
      void removeHostTriggers(host.id).catch(console.error);
      onDone();
    } catch (reason) {
      setError(String(reason));
      setBusy(false);
    }
  };

  const title = !host ? (serialOn ? t.newSerialHost : t.newHost) : saved ? t.editHost : t.saveToHosts;

  return (
    <>
    <Overlay
      labelledBy="host-editor-title"
      onDismiss={onCancel}
      onSubmit={() => void submit(offerConnect)}
      className="flex max-h-full max-w-lg flex-col"
    >
        <div className="flex items-center gap-2 px-6 pt-6">
          <h2 id="host-editor-title" className="min-w-0 flex-1 truncate text-title-3">
            {title}
          </h2>
          {saved && (
            <Menu
              label={t.more}
              items={[{ key: "delete", label: t.delete, icon: <Trash2 />, danger: true, onSelect: () => void remove() }]}
              disabled={busy}
            />
          )}
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 pt-5 pb-2">
          <Field label={t.hostKind} group>
            <Segmented
              value={serialOn}
              onChange={setSerialOn}
              label={t.hostKind}
              options={[
                { value: false, label: t.hostKindSsh },
                { value: true, label: t.hostKindSerial },
              ]}
            />
          </Field>

          {serialOn ? (
            <SerialForm serial={serial} onChange={setSerial} ports={ports} onRefresh={() => void refreshPorts()} />
          ) : (
            <>
            <Field label={t.connectBy} group>
              <Segmented
                value={byAlias}
                onChange={setByAlias}
                label={t.connectBy}
                options={[
                  { value: false, label: t.byAddress },
                  { value: true, label: t.byAlias },
                ]}
              />
            </Field>

            {byAlias ? (
              <Field label={t.alias}>
                <Input
                  ref={firstRef}
                  value={fields.alias ?? ""}
                  onChange={(event) => set("alias", event.target.value)}
                  placeholder={`${t.examplePrefix}bastion`}
                  className="font-mono"
                  spellCheck={false}
                />
              </Field>
            ) : (
              <>
                <div className="grid grid-cols-[1fr_6rem] gap-3">
                  <Field label={t.hostname}>
                    <Input
                      ref={firstRef}
                      value={fields.hostname}
                      onChange={(event) => set("hostname", event.target.value)}
                      placeholder={`${t.examplePrefix}10.0.1.11`}
                      className="font-mono"
                      spellCheck={false}
                    />
                  </Field>
                  <Field label={t.port}>
                    <Input
                      type="number"
                      min={1}
                      max={65535}
                      value={fields.port}
                      onChange={(event) => set("port", Number(event.target.value))}
                      className="font-mono"
                    />
                  </Field>
                </div>
                <Field label={t.username} hint={t.optional}>
                  <Input
                    value={fields.username ?? ""}
                    onChange={(event) => set("username", event.target.value || null)}
                    placeholder={`${t.examplePrefix}deploy`}
                    className="font-mono"
                    spellCheck={false}
                  />
                </Field>
              </>
            )}
            </>
          )}

          {!serialOn && (
            <section aria-labelledby="host-editor-credentials" className="rounded-md bg-fill-1">
              <Button
                type="button"
                variant="quiet"
                aria-expanded={credentialsOpen}
                aria-controls="host-editor-secret-fields"
                aria-labelledby="host-editor-credentials"
                aria-describedby="host-editor-credentials-info"
                onClick={() => setShowCredentials(!credentialsOpen)}
                className="h-auto min-h-9 w-full justify-start rounded-md px-3 py-2 text-label-1"
              >
                <ChevronRight aria-hidden className={cn("transition-transform duration-micro", credentialsOpen && "rotate-90")} />
                <span id="host-editor-credentials">{t.credentials}</span>
                <span id="host-editor-credentials-info" className="min-w-0 truncate font-normal text-label-2">
                  {credentialsChanged ? t.credentialsChanged : hasCredentials ? t.secretSaved : t.credentialsSummary}
                </span>
              </Button>
              <div id="host-editor-secret-fields" hidden={!credentialsOpen} className="space-y-3 px-3 pb-3">
                <p className="text-callout text-label-3">{t.credentialsHint}</p>
                <Field label={t.savePassword} hint={t.optional} group>
                  <SecretField
                    label={t.savePassword}
                    saved={savedSecrets.password}
                    value={drafts.password.value}
                    cleared={drafts.password.cleared}
                    onValue={(value) => draft("password", { value, cleared: false })}
                    onCleared={(cleared) => draft("password", { cleared })}
                  />
                </Field>
                <Field label={t.privateKey} hint={t.optional} group>
                  <SecretField
                    label={t.privateKey}
                    multiline
                    placeholder={t.keyPaste}
                    saved={savedSecrets.privateKey}
                    value={drafts.privateKey.value}
                    cleared={drafts.privateKey.cleared}
                    onValue={(value) => {
                      setKeyNote(null);
                      draft("privateKey", { value, cleared: false });
                    }}
                    onCleared={(cleared) => draft("privateKey", { cleared })}
                    actions={
                      <div className="mt-1.5 flex items-center gap-2">
                        <input
                          ref={keyFileRef}
                          type="file"
                          hidden
                          aria-label={t.keyImport}
                          onChange={(event) => {
                            void importKey(event.target.files?.[0]);
                            event.target.value = "";
                          }}
                        />
                        <Button type="button" variant="secondary" size="sm" onClick={() => keyFileRef.current?.click()}>
                          <FileUp />
                          {t.keyImport}
                        </Button>
                        <span className="text-callout text-label-3">{keyNote ?? t.keyImportHint}</span>
                      </div>
                    }
                  />
                </Field>
                <Field label={t.keyPassphrase} hint={t.optional} group>
                  <SecretField
                    label={t.keyPassphrase}
                    saved={savedSecrets.passphrase}
                    value={drafts.passphrase.value}
                    cleared={drafts.passphrase.cleared}
                    onValue={(value) => draft("passphrase", { value, cleared: false })}
                    onCleared={(cleared) => draft("passphrase", { cleared })}
                  />
                </Field>
              </div>
            </section>
          )}

          <Field label={t.hostName} hint={t.optional}>
            <Input value={name} onChange={(event) => setName(event.target.value)} placeholder={nameFallback || t.hostNameAuto} />
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field label={t.group} hint={t.optional}>
              <Input value={group} onChange={(event) => setGroup(event.target.value)} list="host-editor-groups" />
              <datalist id="host-editor-groups">
                {groups.map((candidate) => (
                  <option key={candidate.id} value={candidate.name} />
                ))}
              </datalist>
            </Field>
            <Field label={t.tags} hint={t.tagsHint}>
              <Input value={tags} onChange={(event) => setTags(event.target.value)} placeholder={`${t.examplePrefix}web, nginx`} />
            </Field>
          </div>

          <Field label={t.envLabel} hint={t.envHint} group>
            <Segmented
              size="sm"
              label={t.envLabel}
              value={environment ?? "none"}
              onChange={(value) => setEnvironment(value === "none" ? null : value)}
              options={[
                { value: "none", label: t.envNone },
                { value: "production", label: t.envProduction },
                { value: "staging", label: t.envStaging },
                { value: "testing", label: t.envTesting },
                // Marked "development" by a synced record: shown, so saving does not drop it.
                ...(environment === "development" ? [{ value: "development" as const, label: t.envDevelopment }] : []),
              ]}
            />
          </Field>

          <Field label={t.color} group>
            <div className="flex items-center gap-2">
              <Swatch selected={color === null} label={t.noColor} onClick={() => setColor(null)} />
              {COLORS.map((token, index) => (
                <Swatch key={token} color={token} selected={color === token} label={`${t.color} ${index + 1}`} onClick={() => setColor(token)} />
              ))}
            </div>
          </Field>

          <div className="flex items-center justify-between gap-4">
            <p className="flex items-center gap-2 text-callout text-label-2">
              <Star className="size-4" strokeWidth={1.5} />
              {t.favorite}
            </p>
            <Switch on={favorite} label={t.favorite} onClick={() => setFavorite(!favorite)} />
          </div>

          <Field label={t.notes} hint={t.optional}>
            <Textarea value={fields.notes} onChange={(event) => set("notes", event.target.value)} rows={3} />
          </Field>

          <details
            open={advancedOpen}
            onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
            className="group"
          >
            <summary className="flex h-8 cursor-pointer list-none items-center gap-1 text-callout text-label-2 hover:text-label-1">
              <ChevronRight className="size-4 transition-transform duration-micro group-open:rotate-90" strokeWidth={1.5} />
              {t.advanced}
              <span className="ml-1 truncate text-label-3">{t.hostAdvancedHint}</span>
            </summary>
            <div className="mt-3 space-y-5">
            {!serialOn && (
              <>
                <Field label={t.proxyJump} hint={t.optional}>
                  <Input
                    value={fields.proxyJump ?? ""}
                    onChange={(event) => set("proxyJump", event.target.value || null)}
                    placeholder={`${t.examplePrefix}bastion`}
                    className="font-mono"
                    spellCheck={false}
                  />
                </Field>

                <Field label={t.hostEngine} hint={t.optional}>
                  <Select
                    aria-label={t.hostEngine}
                    value={fields.engine ?? "auto"}
                    onChange={(event) => set("engine", event.target.value as EnginePreference)}
                  >
                    <option value="auto">{t.engineAuto}</option>
                    <option value="russh">{t.engineBuiltin}</option>
                    <option value="openssh">{t.engineOpenssh}</option>
                  </Select>
                </Field>
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-callout text-label-1">{t.hostForwardX11}</p>
                    <p className="mt-0.5 text-callout text-label-3">{t.hostForwardX11Hint}</p>
                  </div>
                  <Switch
                    on={fields.forwardX11 ?? false}
                    label={t.hostForwardX11}
                    onClick={() => set("forwardX11", !fields.forwardX11)}
                  />
                </div>
                <ProxySection
                  proxy={fields.proxy ?? null}
                  onChange={(proxy) => set("proxy", proxy)}
                  password={{
                    saved: savedSecrets.proxyPassword,
                    value: drafts.proxyPassword.value,
                    cleared: drafts.proxyPassword.cleared,
                    onValue: (value) => draft("proxyPassword", { value, cleared: false }),
                    onCleared: (cleared) => draft("proxyPassword", { cleared }),
                  }}
                />
              </>
            )}

            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-callout text-label-1">{t.shellIntegration}</p>
                <p className="mt-0.5 text-callout text-label-3">{t.shellIntegrationHint}</p>
              </div>
              <Switch
                on={fields.shellIntegration}
                label={t.shellIntegration}
                onClick={() => set("shellIntegration", !fields.shellIntegration)}
              />
            </div>

            <div className="space-y-2">
              <div className="min-w-0">
                <p className="text-callout text-label-1">{t.hostTriggers}</p>
                <p className="mt-0.5 text-callout text-label-3">{t.hostTriggersHint}</p>
              </div>
              <div className="flex items-center justify-between gap-4">
                <p className="min-w-0 text-callout text-label-1">{t.hostTriggersGlobal}</p>
                <Switch on={useGlobalTriggers} label={t.hostTriggersGlobal} onClick={() => setUseGlobalTriggers(!useGlobalTriggers)} />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <Button type="button" variant="secondary" onClick={() => setTriggersOpen(true)}>
                  {t.hostTriggersEdit}
                </Button>
                <span className="text-callout text-label-2">{t.hostTriggersExtra.replace("{n}", String(hostRules.length))}</span>
              </div>
            </div>

            {saved && host && <HostVault hostId={host.id} onMoved={onDone} />}
            {saved && host && <HostHistory hostId={host.id} onRestored={onDone} />}
            {!serialOn && (
              <Field label={t.keepSession}>
                <Select aria-label={t.keepSession} value={keep} onChange={(event) => setKeep(event.target.value as KeepSession)}>
                  <option value="off">{t.keepSessionOff}</option>
                  <option value="tmux">tmux</option>
                  <option value="tmux-cc">{t.keepSessionTmuxCc}</option>
                  <option value="screen">screen</option>
                </Select>
                <span className="mt-1 block text-callout text-label-3">{keep === "tmux-cc" ? t.keepSessionCcHint : t.keepSessionHint}</span>
              </Field>
            )}
            <Field label={t.logsHost} hint={t.logsHostHint}>
              <Segmented
                size="sm"
                label={t.logsHost}
                value={logChoice}
                onChange={setLogChoice}
                options={[
                  { value: "default", label: t.logsHostFollow },
                  { value: "on", label: t.logsHostOn },
                  { value: "off", label: t.logsHostOff },
                ]}
              />
            </Field>
            </div>
          </details>

          {error && (
            <Notice>
              {t.saveFailed}: {error}
            </Notice>
          )}
        </div>

        {conflict && (
          <Notice tone="warning" className="mx-6 mt-2">
            {conflict === "x11" ? t.proxyConflictsX11 : t.proxyNeedsBuiltin}
          </Notice>
        )}
        <div className="flex items-center justify-end gap-2 px-6 pt-4 pb-6">
          <Button type="button" variant={offerConnect ? "quiet" : "secondary"} onClick={onCancel}>
            {t.cancel}
          </Button>
          {offerConnect && (
            <Button type="button" variant="secondary" disabled={!ready} onClick={() => void submit(false)}>
              {t.save}
            </Button>
          )}
          <Button type="submit" variant="primary" disabled={!ready}>
            {offerConnect ? t.saveAndConnect : t.save}
          </Button>
        </div>
    </Overlay>
    {/* Beside the editor, not inside it: a dialog in a dialog would hand its keys to this one. */}
    <AnimatePresence>
      {triggersOpen && (
        <HostTriggersDialog hostName={name.trim() || nameFallback || t.newHost} rules={hostRules} onChange={setHostRules} onClose={() => setTriggersOpen(false)} />
      )}
    </AnimatePresence>
    </>
  );
}

function Swatch({
  color,
  selected,
  label,
  onClick,
}: {
  color?: string;
  selected: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        "flex size-7 items-center justify-center rounded-full ring-offset-2 ring-offset-(--bg-elevated) transition-shadow duration-micro",
        selected ? "ring-2 ring-(--accent)" : "ring-1 ring-separator",
        !color && "bg-fill-1",
      )}
      style={color ? { backgroundColor: hostColor(color) } : undefined}
    />
  );
}

/** The settings of a serial port: which one, how fast, and the line format. */
function SerialForm({
  serial,
  onChange,
  ports,
  onRefresh,
}: {
  serial: SerialFields;
  onChange: (serial: SerialFields) => void;
  ports: SerialPortInfo[] | null;
  onRefresh: () => void;
}) {
  const set = <K extends keyof SerialFields>(key: K, value: SerialFields[K]) => onChange({ ...serial, [key]: value });
  return (
    <>
      <Field label={t.serialPort}>
        <div className="flex items-center gap-2">
          <Input
            value={serial.port}
            onChange={(event) => set("port", event.target.value)}
            placeholder={t.serialPortPlaceholder}
            list="host-editor-serial-ports"
            className="font-mono"
            spellCheck={false}
          />
          <datalist id="host-editor-serial-ports">
            {(ports ?? []).map((port) => (
              <option key={port.path} value={port.path} label={port.description ?? undefined} />
            ))}
          </datalist>
          <Tooltip label={t.serialRefresh}>
            <Button type="button" variant="secondary" size="icon" aria-label={t.serialRefresh} onClick={onRefresh}>
              <RefreshCw />
            </Button>
          </Tooltip>
        </div>
        {ports !== null && ports.length === 0 && (
          <p className="mt-1.5 text-callout text-label-3">{t.serialNoPorts}</p>
        )}
        {ports !== null && ports.length > 0 && (
          <ul className="mt-1.5 flex flex-wrap gap-1.5" aria-label={t.serialPort}>
            {ports.map((port) => (
              <li key={port.path}>
                <button
                  type="button"
                  onClick={() => set("port", port.path)}
                  aria-pressed={serial.port === port.path}
                  title={port.description ?? port.path}
                  className={cn(
                    "h-8 rounded-pill px-3 font-mono text-callout transition-colors duration-micro",
                    serial.port === port.path ? "bg-accent-soft text-(--accent)" : "bg-fill-1 text-label-2 hover:text-label-1",
                  )}
                >
                  {port.path}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t.serialBaud}>
          <Input
            type="number"
            min={50}
            max={4000000}
            value={serial.baud}
            onChange={(event) => set("baud", Number(event.target.value))}
            list="host-editor-baud-rates"
            className="font-mono"
          />
          <datalist id="host-editor-baud-rates">
            {BAUD_RATES.map((rate) => (
              <option key={rate} value={rate} />
            ))}
          </datalist>
        </Field>
        <Field label={t.serialDataBits}>
          <Select
            value={serial.dataBits}
            onChange={(event) => set("dataBits", Number(event.target.value))}
          >
            {[8, 7, 6, 5].map((bits) => (
              <option key={bits} value={bits}>
                {bits}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t.serialParity}>
          <Select
            value={serial.parity}
            onChange={(event) => set("parity", event.target.value as SerialParity)}
          >
            <option value="none">{t.serialParityNone}</option>
            <option value="even">{t.serialParityEven}</option>
            <option value="odd">{t.serialParityOdd}</option>
          </Select>
        </Field>
        <Field label={t.serialStopBits}>
          <Select
            value={serial.stopBits}
            onChange={(event) => set("stopBits", Number(event.target.value))}
          >
            <option value={1}>1</option>
            <option value={2}>2</option>
          </Select>
        </Field>
      </div>
      <Field label={t.serialFlow}>
        <Select
          value={serial.flowControl}
          onChange={(event) => set("flowControl", event.target.value as SerialFlowControl)}
        >
          <option value="none">{t.serialFlowNone}</option>
          <option value="hardware">{t.serialFlowHardware}</option>
          <option value="software">{t.serialFlowSoftware}</option>
        </Select>
        <p className="mt-1.5 text-callout text-label-3">{t.serialHint}</p>
      </Field>
    </>
  );
}
