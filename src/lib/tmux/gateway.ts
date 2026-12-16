/* The terminal that runs `tmux -CC`. Its output is ordinary terminal text
   until tmux prints the control mode start marker; from then on it is the
   control protocol, and only after `%exit` is it terminal text again. This
   class does that routing, owns the driver, and ends in a clean state on
   every path: tmux exiting, the host not speaking control mode, the session
   ending. */

import { TmuxDriver, type ExitReason, type Timers } from "./driver";
import { ControlParser, StartDetector, CONTROL_END } from "./protocol";

export interface GatewayIO {
  /** Writes text into the gateway's session (a command line, with its newline). */
  write(data: string): void;
  /** Shows text in the gateway's own terminal. */
  text(data: string): void;
}

/** How long a possible start marker, or a lone ESC after %exit, is held back. */
export const HOLD_MS = 120;
/** After a failed start, how long the stream is searched for %exit. */
export const DRAIN_MS = 4000;

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

type Mode = "idle" | "control" | "after" | "drain";

export class TmuxGateway {
  private mode: Mode = "idle";
  private detector = new StartDetector();
  private drainParser: ControlParser | null = null;
  private held = "";
  private holdTimer: unknown;
  private drainTimer: unknown;
  private disposed = false;
  private ended = new Set<(reason: ExitReason) => void>();
  private started = new Set<() => void>();
  driver: TmuxDriver | null = null;
  /** Shows the control stream in the gateway terminal (debugging). */
  debug = false;

  constructor(
    readonly key: string,
    private readonly io: GatewayIO,
    private readonly timers: Timers = realTimers,
  ) {}

  /** Whether the gateway is in control mode now. */
  get active(): boolean {
    return this.mode === "control" && this.driver !== null;
  }

  onEnd(listener: (reason: ExitReason) => void): () => void {
    this.ended.add(listener);
    return () => void this.ended.delete(listener);
  }

  onStart(listener: () => void): () => void {
    this.started.add(listener);
    return () => void this.started.delete(listener);
  }

  /** All output of the gateway session goes through here. */
  feed(data: string): void {
    if (this.disposed) return;
    if (this.mode === "idle") this.idle(data);
    else if (this.mode === "control") this.control(data);
    else if (this.mode === "after") this.after(data);
    else this.drain(data);
  }

  private idle(data: string): void {
    this.timers.clear(this.holdTimer);
    const { text, control } = this.detector.push(data);
    if (text) this.io.text(text);
    if (control !== null) {
      this.enter(control);
      return;
    }
    // A tail that might be the start of the marker is held briefly, not forever.
    if (this.detector.holding) {
      this.holdTimer = this.timers.set(() => {
        const rest = this.detector.flush();
        if (rest) this.io.text(rest);
      }, HOLD_MS);
    }
  }

  private enter(control: string): void {
    const driver = new TmuxDriver({
      send: (line) => this.io.write(`${line}\n`),
      timers: this.timers,
    });
    this.driver = driver;
    this.mode = "control";
    driver.onExit((reason) => this.driverEnded(reason));
    for (const listener of [...this.started]) listener();
    this.control(control);
  }

  private control(data: string): void {
    const driver = this.driver;
    if (!driver) return;
    if (this.debug) this.io.text(data.replace(/\r?\n/g, "\r\n"));
    driver.feed(data);
    const rest = driver.takeRest();
    if (rest !== null) this.after(rest);
  }

  private driverEnded(reason: ExitReason): void {
    this.driver = null;
    if (this.disposed || reason.kind === "closed") this.mode = "idle";
    else if (reason.kind === "exit") this.mode = "after";
    else {
      // We asked tmux to leave; what it prints on the way out is not terminal text.
      this.mode = "drain";
      this.drainParser = new ControlParser();
      this.drainTimer = this.timers.set(() => this.resume(""), DRAIN_MS);
    }
    for (const listener of [...this.ended]) listener(reason);
  }

  /** Right after %exit: tmux's string terminator comes first, then the shell.
   *  Less than two characters could still become the terminator: wait for more. */
  private after(data: string): void {
    this.timers.clear(this.holdTimer);
    const text = this.held + data;
    this.held = "";
    this.mode = "after";
    if (text === "" || text === "\x1b") {
      this.held = text;
      this.holdTimer = this.timers.set(() => this.resume(this.takeHeld()), HOLD_MS);
      return;
    }
    this.resume(text.startsWith(CONTROL_END) ? text.slice(CONTROL_END.length) : text);
  }

  private takeHeld(): string {
    const held = this.held;
    this.held = "";
    return held;
  }

  private drain(data: string): void {
    const parser = this.drainParser;
    if (!parser) return this.resume(data);
    parser.push(data);
    const rest = parser.takeRest();
    if (rest !== null) this.after(rest);
  }

  private resume(text: string): void {
    this.timers.clear(this.drainTimer);
    this.timers.clear(this.holdTimer);
    this.mode = "idle";
    this.drainParser = null;
    if (text) this.feed(text);
  }

  /** Leaves control mode, keeping the session on the server. */
  detach(): void {
    this.driver?.detach();
  }

  /** The session behind the gateway ended; a reconnect may start another. */
  reset(): void {
    this.timers.clear(this.holdTimer);
    this.timers.clear(this.drainTimer);
    this.driver?.closed();
    this.driver = null;
    this.mode = "idle";
    this.detector = new StartDetector();
    this.drainParser = null;
    this.held = "";
  }

  /** The gateway's session ended or its view went away. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.timers.clear(this.holdTimer);
    this.timers.clear(this.drainTimer);
    this.driver?.closed();
    this.driver = null;
    this.mode = "idle";
    this.ended.clear();
    this.started.clear();
  }
}
