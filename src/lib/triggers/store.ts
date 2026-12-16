import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "../backend";
import { defaultConfig, sanitizeConfig, type AlertPrefs, type TriggerConfig } from "./config";
import type { TriggerRule } from "./rules";

/* The trigger rules, per-host rules and alert preferences, kept in the app's
   settings store under one key (src-tauri/src/triggers.rs). The browser
   preview keeps them in memory, seeded with a few sample rules. */

let current: TriggerConfig = defaultConfig();
const listeners = new Set<(config: TriggerConfig) => void>();
let loaded = false;

export function triggerConfig(): TriggerConfig {
  return current;
}

export function onTriggerConfig(listener: (config: TriggerConfig) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(next: TriggerConfig) {
  current = next;
  for (const listener of listeners) listener(next);
}

/** Sample rules of the browser preview, so screenshots show something. */
export function previewConfig(): TriggerConfig {
  const rule = (id: string, patch: Partial<TriggerRule>): TriggerRule => ({
    id,
    name: "",
    pattern: "",
    ignoreCase: true,
    enabled: true,
    action: "highlight",
    color: "danger",
    fill: "text",
    status: "waiting",
    text: "",
    pressEnter: true,
    confirmed: false,
    ...patch,
  });
  return {
    ...defaultConfig(),
    rules: [
      rule("sample-error", { name: "ERROR", pattern: "\\b(error|failed|fatal)\\b", color: "danger", fill: "text" }),
      rule("sample-warn", { name: "Warning", pattern: "\\bwarning\\b", color: "warning", fill: "background" }),
      rule("sample-build", { name: "Build done", pattern: "build (succeeded|finished)", action: "notify" }),
      rule("sample-wait", { name: "Proceed?", pattern: "\\[y/N\\]\\s*$", action: "status", status: "waiting" }),
      rule("sample-yes", {
        name: "Continue prompt",
        pattern: "Do you want to continue\\? \\[Y/n\\]",
        ignoreCase: false,
        action: "sendText",
        text: "y",
        confirmed: true,
        enabled: false,
      }),
    ],
  };
}

/** Loads the stored settings once at start-up; a failure leaves the defaults. */
export async function loadTriggerConfig(): Promise<void> {
  try {
    publish(isTauri ? sanitizeConfig(await invoke<unknown>("triggers_get")) : loaded ? current : previewConfig());
  } catch (reason) {
    console.error("trigger settings", reason);
  }
  loaded = true;
}

/** Saves `next`; the change is visible only after the store accepted it. */
export async function saveTriggerConfig(next: TriggerConfig): Promise<void> {
  const clean = sanitizeConfig(next);
  if (isTauri) await invoke("triggers_save", { config: clean });
  publish(clean);
}

export async function updateTriggerRules(rules: TriggerRule[]): Promise<void> {
  await saveTriggerConfig({ ...current, rules });
}

export async function updateAlertPrefs(patch: Partial<AlertPrefs>): Promise<void> {
  await saveTriggerConfig({ ...current, alerts: { ...current.alerts, ...patch } });
}

export async function setHostTriggers(hostId: string, useGlobal: boolean, rules: TriggerRule[]): Promise<void> {
  const hosts = { ...current.hosts };
  if (useGlobal && rules.length === 0) delete hosts[hostId];
  else hosts[hostId] = { useGlobal, rules };
  await saveTriggerConfig({ ...current, hosts });
}

export async function removeHostTriggers(hostId: string): Promise<void> {
  if (!(hostId in current.hosts)) return;
  const hosts = { ...current.hosts };
  delete hosts[hostId];
  await saveTriggerConfig({ ...current, hosts });
}
