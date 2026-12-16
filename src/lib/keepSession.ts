import { t } from "./i18n";

/* Keep session (desktop): per host, enter a tmux or screen session on the
   host when the shell opens, so a reconnect lands on the same screen. The
   touch app has the same switch (mobilePrefs.attach); on the desktop it is a
   per-host preference of this computer, kept in local storage. */

/** "tmux-cc" is tmux's control mode (`tmux -CC`): its windows and panes become the app's tabs and splits. */
export type KeepSession = "off" | "tmux" | "screen" | "tmux-cc";

const KEY = "anixops.keepSession.v1";

function readAll(): Record<string, KeepSession> {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    const out: Record<string, KeepSession> = {};
    if (typeof data === "object" && data !== null) {
      for (const [host, value] of Object.entries(data)) {
        if (value === "tmux" || value === "screen" || value === "tmux-cc") out[host] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function hostKeepSession(hostId: string): KeepSession {
  return readAll()[hostId] ?? "off";
}

export function setHostKeepSession(hostId: string, value: KeepSession): void {
  const all = readAll();
  if (value === "off") delete all[hostId];
  else all[hostId] = value;
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // Storage can be missing or full; the setting then simply is not kept.
  }
}

/** The session name of the `slot`-th terminal open on a host: "anixops" for
 *  the first (the name the touch app uses), "anixops-2" for the second. */
export function keepSessionName(slot: number): string {
  return slot <= 1 ? "anixops" : `anixops-${slot}`;
}

const slots = new Map<string, Set<number>>();

/** Takes the lowest free slot of `hostId`; the name stays with the view
 *  across reconnects. Call the returned function when the view goes away. */
export function claimSlot(hostId: string): { slot: number; release: () => void } {
  let used = slots.get(hostId);
  if (!used) slots.set(hostId, (used = new Set()));
  let slot = 1;
  while (used.has(slot)) slot += 1;
  used.add(slot);
  const taken = used;
  return { slot, release: () => void taken.delete(slot) };
}

/** What is typed into the new shell: a leading space keeps it out of the
 *  history. Without the multiplexer on the host the shell stays plain and says so. */
export function attachCommand(kind: Exclude<KeepSession, "off">, name: string): string {
  const tool = kind === "screen" ? "screen" : "tmux";
  const notice = t.keepSessionMissing.replace("{tool}", tool).replace(/'/g, "");
  // Control mode is not `exec`ed: when tmux lets go (detach), the shell is still there.
  const run = kind === "tmux-cc" ? `tmux -CC new -A -s ${name}` : `exec ${tool === "tmux" ? `tmux new -A -s ${name}` : `screen -dRR ${name}`}`;
  return ` command -v ${tool} >/dev/null 2>&1 && ${run} || echo '${notice}'\r`;
}

/** We can confirm the new shell, never the fate of the previous programs
 *  or whether tmux will attach, create a session or be unavailable. */
export function reconnectDivider(now: Date, kept: KeepSession, confirmed: boolean): string {
  const time = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const text = (!confirmed ? t.reconnectDividerAttempt : kept === "off" ? t.reconnectDividerNew : t.reconnectDividerKept)
    .replace("{time}", time)
    .replace("{tool}", kept === "tmux-cc" ? "tmux" : kept);
  return `\x1b[2m${text}\x1b[0m\r\n`;
}
