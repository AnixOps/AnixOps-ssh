import type { SessionEvent, SessionHandle } from "./backend";
import { previewSnapshot } from "./preview";
import { formatTarget, parseAdhocId } from "./quickConnect";
import { FakeTmux } from "./tmux/fakeServer";

const ESC = "\x1b";
const CRLF = "\r\n";
const color = (code: string, text: string) => `${ESC}[${code}m${text}${ESC}[0m`;

let previewCount = 0;

/** A 160 x 80 PNG for `imgcat`, drawn by the preview so screenshots show a picture. */
const PREVIEW_PNG = "iVBORw0KGgoAAAANSUhEUgAAAKAAAABQCAIAAAARP+ljAAABUklEQVR42u3dsRHCMBAEQFVExFAGXZBQEhEBpRBSCuMa6AAs66WXh525Djaz/s7leHmk5Hy7puR5Lyl5lZwUwIABAwYMGDBgwIABAwYMGDBgwIABAwYMGDBgwID/EnhZ3usDeE/AVbRjmAFnug6QBjyRbg9jwBPR9mAGPKNuoDHgSXWjjAHPqxtiDHhq3XZjwLPrNhoD3oFuizFgwIA36R6Op+8ZYww4XvcnbQsz4GTgKt0NxoAzgTfo1hoDDgYeoNvVGHAMcKNulTHgMOCRup2MAQMGPEp3vTFgwIABAwYMGDBgwIABAwYMGDBgwIAB+xYNGLD3YO/BLjoAu8kC7KoSsLtozQbNBt0k3STAgPWD9YM1/AHb6ABsZQewnSxLd5bubFXaqrQ2a23WXjRgi++A/bMBMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgx4P8AfRxbgTicJexQAAAAASUVORK5CYII=";

/** What `imgcat` sends (the iTerm2 inline image protocol, OSC 1337 File=). */
export function imgcatSequence(name: string, png: string): string {
  const label = btoa(name);
  return `${ESC}]1337;File=name=${label};size=${atob(png).length};inline=1;width=20:${png}\x07`;
}

/** What `cat notes.txt` prints: tokens that smart selection knows. */
const PREVIEW_NOTES = [
  "配置文件位于/etc/nginx/nginx.conf，请检查",
  "upstream 10.0.1.12:8080 and db.internal:5432",
  "commit 3f2a9c1d4e fixed https://example.com/issues/42",
  "contact ops@example.com",
  "id 123e4567-e89b-12d3-a456-426614174000",
];

/** A fake session with local echo, so the terminal can be previewed and
 *  screenshotted without a backend. `exit` ends it to show that state. */
export function previewSession(
  hostId: string | null,
  onEvent: (event: SessionEvent) => void,
  attach?: "tmux" | "screen",
): SessionHandle {
  const entry = previewSnapshot().hosts.find((candidate) => candidate.id === hostId);
  const adhoc = hostId ? parseAdhocId(hostId) : null;
  const host = entry?.name ?? (adhoc ? formatTarget({ ...adhoc, user: null, port: 22 }) : "local");
  const serial = entry?.fields.serial;
  const user = adhoc?.user ?? (hostId ? "deploy" : "you");
  const prompt = serial
    ? `${host}> `
    : `${color("1;32", `${user}@${host}`)}:${color("1;34", "~")}$ `;
  let line = "";
  let closed = false;
  const emit = (data: string) => {
    if (!closed) onEvent({ kind: "data", data });
  };
  const banner = serial
    ? [
        `${serial.port} at ${serial.baud} baud`,
        "",
        "Switch#1 uptime is 41 weeks, 2 days, 7 hours, 18 minutes",
        color("33", "Press RETURN to get started."),
        "",
      ]
    : hostId
    ? [
        "Welcome to Ubuntu 24.04.1 LTS (GNU/Linux 6.8.0-45-generic x86_64)",
        "",
        "  System load:  0.08              Processes:       142",
        "  Usage of /:   37.2% of 78.12GB  Users logged in: 1",
        "  Memory usage: 41%               IPv4 address:    10.0.1.11",
        "",
        color("33", "3 updates can be applied immediately."),
        "Last login: Tue Oct 14 09:12:03 2026 from 192.168.1.20",
        "",
      ]
    : [];
  window.setTimeout(() => {
    emit(banner.map((text) => text + CRLF).join("") + prompt);
    if (attach) emit(color("2", `[${attach}: anixops]`) + CRLF + prompt);
  }, 120);

  /** `tmux -CC` typed here: a stand-in tmux server speaks control mode until it detaches. */
  let tmux: FakeTmux | null = null;
  let tmuxInput = "";
  // The real transport is asynchronous; so is this one, in order.
  const later = (data: string) => void window.setTimeout(() => emit(data), 0);
  const tmuxWrite = (data: string) => {
    tmuxInput += data;
    for (let at = tmuxInput.indexOf("\n"); at >= 0 && tmux; at = tmuxInput.indexOf("\n")) {
      const text = tmuxInput.slice(0, at);
      tmuxInput = tmuxInput.slice(at + 1);
      tmux.receive(text);
      if (!tmux.attached) {
        tmux = null;
        tmuxInput = "";
        later(prompt);
      }
    }
  };

  const run = (command: string) => {
    if (/tmux -CC/.test(command)) {
      tmux = new FakeTmux({ out: later, sessionName: /-s (\S+)/.exec(command)?.[1] ?? "anixops" });
      tmux.start();
      return;
    }
    // Pseudo-commands that stand in for a remote program, to preview triggers and the tab status:
    // `osc <number> <text>` sends that escape sequence, `bell` rings, `build` prints lines the sample rules colour.
    const [word, number, ...rest] = command.split(" ");
    if (word === "osc" && /^\d+$/.test(number ?? "")) {
      emit(`${ESC}]${number};${rest.join(" ")}\x07`);
      emit(prompt);
      return;
    }
    if (command === "bell") {
      emit("\x07" + prompt);
      return;
    }
    if (command === "build") {
      emit(["Compiling app v1.2.0", "error[E0432]: unresolved import `config`", "warning: unused variable `retries`", "build failed"].join(CRLF) + CRLF + prompt);
      return;
    }
    if (command === "exit") {
      emit("logout" + CRLF);
      closed = true;
      onEvent({ kind: "exit", code: 0, reason: "exit" });
      return;
    }
    if (command === "ls") {
      const entries = [color("1;34", "app"), color("1;34", "logs"), "deploy.sh", color("32", "start.sh"), "README.md"];
      emit(entries.join("  ") + CRLF);
    } else if (command.startsWith("imgcat ")) {
      emit(imgcatSequence(command.slice(7).trim() || "logo.png", PREVIEW_PNG) + CRLF);
    } else if (command === "cat notes.txt") {
      emit(PREVIEW_NOTES.join(CRLF) + CRLF);
    } else if (command === "df -h") {
      const rows = [
        "Filesystem      Size  Used Avail Use% Mounted on",
        "/dev/vda1        78G   29G   46G  39% /",
        "tmpfs           3.9G     0  3.9G   0% /dev/shm",
        "/dev/vdb1       200G  141G   60G  71% /data",
      ];
      emit(rows.join(CRLF) + CRLF);
    } else if (command) {
      emit(`${command.split(" ")[0]}: command not found${CRLF}`);
    }
    emit(prompt);
  };

  return {
    id: `preview-${++previewCount}`,
    engine: hostId ? (hostId === "1" ? "russh" : "openssh") : null,
    engineReason: hostId ? "preview data" : null,
    write(data) {
      if (tmux) return tmuxWrite(data);
      for (const char of data) {
        if (char === "\r") {
          emit(CRLF);
          run(line.trim());
          line = "";
        } else if (char === "\x7f") {
          if (line) {
            line = line.slice(0, -1);
            emit("\b \b");
          }
        } else if (char >= " ") {
          line += char;
          emit(char);
        }
      }
    },
    resize() {},
    // The mobile app replaces the connection of an attached session; the
    // preview shows the status events and that the screen is still there.
    reconnect() {
      if (closed || !attach) return;
      onEvent({ kind: "reconnecting", attempt: 1, delay_ms: 0 });
      window.setTimeout(() => {
        if (closed) return;
        onEvent({ kind: "resumed" });
        emit(color("2", `[${attach}: anixops]`) + CRLF + prompt);
      }, 200);
    },
    detach() {
      closed = true;
    },
    close() {
      closed = true;
    },
  };
}
