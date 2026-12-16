import type { LogSettings, OpenedLog, SessionLogEntry } from "./sessionLogs";

/* In-memory stand-ins for the session log backend in browser previews and CI
   screenshots. Nothing here makes a network request. */

let logSettings: LogSettings = { recordByDefault: false, retentionDays: 30, hosts: {} };
let entries: SessionLogEntry[] = [
  { id: "prod-web/20260110T090000Z.esl", host: "prod-web", startedMs: Date.UTC(2026, 0, 10, 9, 0, 0), durationMs: 1_380_000, size: 48_213 },
  { id: "staging/20260108T141500Z.esl", host: "staging", startedMs: Date.UTC(2026, 0, 8, 14, 15, 0), durationMs: 95_000, size: 6_144 },
];

const SAMPLE = "\x1b[32muser@prod-web\x1b[0m:~$ systemctl status nginx\r\n● nginx.service - A high performance web server\r\n   Active: \x1b[32mactive (running)\x1b[0m since Sat 2026-01-10 09:00:12 UTC\r\n\x1b[32muser@prod-web\x1b[0m:~$ echo LOGMARKER\r\nLOGMARKER\r\n";

export const previewLogs = {
  settings: async (): Promise<LogSettings> => ({ ...logSettings, hosts: { ...logSettings.hosts } }),
  saveSettings: async (recordByDefault: boolean, retentionDays: number): Promise<LogSettings> => {
    logSettings = { ...logSettings, recordByDefault, retentionDays };
    return previewLogs.settings();
  },
  setHost: async (hostId: string, record: boolean | null): Promise<LogSettings> => {
    const hosts = { ...logSettings.hosts };
    if (record === null) delete hosts[hostId];
    else hosts[hostId] = record;
    logSettings = { ...logSettings, hosts };
    return previewLogs.settings();
  },
  list: async (): Promise<SessionLogEntry[]> => entries.map((entry) => ({ ...entry })),
  open: async (id: string): Promise<OpenedLog> => {
    const entry = entries.find((candidate) => candidate.id === id);
    if (!entry) throw new Error("the session log was not found");
    return {
      text: SAMPLE,
      complete: !id.startsWith("staging"),
      startedMs: entry.startedMs,
      endedMs: entry.startedMs + entry.durationMs,
    };
  },
  exported: async (_id: string): Promise<boolean> => true,
  remove: async (id: string): Promise<void> => {
    entries = entries.filter((entry) => entry.id !== id);
  },
};
