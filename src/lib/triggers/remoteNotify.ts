/**
 * Notifications that the remote side asks for with an escape sequence:
 * `OSC 9 ; message ST` (iTerm2, Windows Terminal) and
 * `OSC 777 ; notify ; title ; body ST` (rxvt-unicode, VTE, Ghostty).
 * xterm hands the parser what follows `9;` or `777;`.
 *
 * The remote controls this text, so it is treated as untrusted: control
 * characters are removed, it is cut to a short length, and an oversized
 * sequence is dropped whole. The notification names the host it came from.
 */

/** A sequence longer than this is dropped, not shortened. */
export const MAX_REMOTE_OSC = 4096;
export const MAX_TITLE = 80;
export const MAX_BODY = 240;

export interface RemoteNotification {
  title: string;
  body: string;
}

/** Removes control characters (also the C1 range and bidi overrides), folds whitespace, cuts to `max`. */
export function cleanNotificationText(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim();
  const chars = [...plain];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : plain;
}

/** `OSC 9`: the whole payload is the message. ConEmu's `9;4;…` (progress),
 *  `9;9;…` (folder) and the like start with a number and `;` and are not messages. */
export function parseOsc9(data: string): RemoteNotification | null {
  if (data.length > MAX_REMOTE_OSC) return null;
  if (/^\d{1,2}(;|$)/.test(data)) return null;
  const body = cleanNotificationText(data, MAX_BODY);
  return body === "" ? null : { title: "", body };
}

/** `OSC 777`: only `notify;title;body` is a notification; the body may hold `;`. */
export function parseOsc777(data: string): RemoteNotification | null {
  if (data.length > MAX_REMOTE_OSC) return null;
  const first = data.indexOf(";");
  if (first < 0 || data.slice(0, first) !== "notify") return null;
  const rest = data.slice(first + 1);
  const second = rest.indexOf(";");
  const title = cleanNotificationText(second < 0 ? rest : rest.slice(0, second), MAX_TITLE);
  const body = cleanNotificationText(second < 0 ? "" : rest.slice(second + 1), MAX_BODY);
  return title === "" && body === "" ? null : { title, body };
}

/** At most `limit` events in a sliding window, per source. */
export class RateLimit {
  private times: number[] = [];
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** True (and counted) when another event fits. */
  take(now: number): boolean {
    this.times = this.times.filter((at) => now - at < this.windowMs);
    if (this.times.length >= this.limit) return false;
    this.times.push(now);
    return true;
  }
}
