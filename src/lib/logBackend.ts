import { invoke } from "@tauri-apps/api/core";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { isTauri } from "./backend";
import { previewLogs } from "./previewLogs";
import {
  exportName,
  type LogSettings,
  type OpenedLog,
  type SessionLogEntry,
} from "./sessionLogs";

/* Everything here talks to Rust. */

export async function logSettingsGet(): Promise<LogSettings> {
  return isTauri ? invoke<LogSettings>("session_logs_settings_get") : previewLogs.settings();
}

export async function logSettingsSave(recordByDefault: boolean, retentionDays: number): Promise<LogSettings> {
  return isTauri
    ? invoke<LogSettings>("session_logs_settings_save", { recordByDefault, retentionDays })
    : previewLogs.saveSettings(recordByDefault, retentionDays);
}

/** One host's choice: true, false, or null to follow the default. */
export async function logHostSet(hostId: string, record: boolean | null): Promise<LogSettings> {
  return isTauri
    ? invoke<LogSettings>("session_log_host_set", { hostId, record })
    : previewLogs.setHost(hostId, record);
}

export async function logList(): Promise<SessionLogEntry[]> {
  return isTauri ? invoke<SessionLogEntry[]>("session_logs_list") : previewLogs.list();
}

/** Decrypts a log. Rejects when it was modified or the vault is locked. */
export async function logOpen(id: string): Promise<OpenedLog> {
  return isTauri ? invoke<OpenedLog>("session_log_open", { id }) : previewLogs.open(id);
}

/** Asks where to save, then writes the log as unencrypted plain text. False if cancelled.
 *  The caller has already asked the user to confirm. */
export async function logExport(entry: SessionLogEntry): Promise<boolean> {
  if (!isTauri) return previewLogs.exported(entry.id);
  const path = await saveDialog({
    defaultPath: exportName(entry),
    filters: [{ name: "Text", extensions: ["txt"] }],
  });
  if (!path) return false;
  await invoke("session_log_export", { id: entry.id, path });
  return true;
}

export async function logDelete(id: string): Promise<void> {
  if (!isTauri) return previewLogs.remove(id);
  await invoke("session_log_delete", { id });
}
