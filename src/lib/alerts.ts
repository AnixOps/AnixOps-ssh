import { isTauri } from "./backend";
import { cleanNotificationText, RateLimit } from "./triggers/remoteNotify";

/** A system notification. `tabKey` is the tab to bring forward when it is clicked. */
export interface AppNotification {
  title: string;
  body: string;
  tabKey?: string;
}

/** What the terminal end-to-end test (and nothing else) may set: notifications are recorded here as well as shown. */
interface E2eSink {
  __anixopsNotifications?: AppNotification[];
}

/** At most this many notifications in this time, whatever their source. */
const GLOBAL_LIMIT = 6;
const GLOBAL_WINDOW_MS = 10_000;
const globalLimit = new RateLimit(GLOBAL_LIMIT, GLOBAL_WINDOW_MS);

let onClick: ((tabKey: string) => void) | null = null;

/** The app brings the tab forward when a notification is clicked (where the system reports clicks). */
export function setNotificationClickHandler(handler: ((tabKey: string) => void) | null): void {
  onClick = handler;
}

export type NotifyResult = "sent" | "limited" | "denied" | "unavailable";

/**
 * Shows a system notification: the Tauri notification plugin in the app, the
 * Notification API in a browser. Clicking one brings the tab forward only
 * where the platform reports clicks (browsers; the desktop plugin does not).
 */
export async function notifyUser(note: AppNotification): Promise<NotifyResult> {
  const title = cleanNotificationText(note.title, 80) || "AnixOps SSH";
  const body = cleanNotificationText(note.body, 240);
  if (!globalLimit.take(Date.now())) return "limited";
  (window as unknown as E2eSink).__anixopsNotifications?.push({ ...note, title, body });
  try {
    if (isTauri) {
      const { isPermissionGranted, requestPermission, sendNotification } = await import("@tauri-apps/plugin-notification");
      const granted = (await isPermissionGranted()) || (await requestPermission()) === "granted";
      if (!granted) return "denied";
      sendNotification({ title, body });
      return "sent";
    }
    if (typeof Notification === "undefined") return "unavailable";
    const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    if (permission !== "granted") return "denied";
    const shown = new Notification(title, { body, tag: note.tabKey });
    shown.onclick = () => {
      window.focus();
      if (note.tabKey) onClick?.(note.tabKey);
      shown.close();
    };
    return "sent";
  } catch (reason) {
    console.error("notification", reason);
    return "unavailable";
  }
}
