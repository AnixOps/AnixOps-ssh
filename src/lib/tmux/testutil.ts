import type { Timers } from "./driver";

/** Timers that only run when the test says so. */
export class ManualTimers implements Timers {
  now = 0;
  private next = 1;
  private jobs = new Map<number, { at: number; fn: () => void }>();

  set(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.jobs.set(id, { at: this.now + ms, fn });
    return id;
  }

  clear(handle: unknown): void {
    if (typeof handle === "number") this.jobs.delete(handle);
  }

  get pending(): number {
    return this.jobs.size;
  }

  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let first: [number, { at: number; fn: () => void }] | null = null;
      for (const job of this.jobs) if (job[1].at <= target && (!first || job[1].at < first[1].at)) first = job;
      if (!first) break;
      this.jobs.delete(first[0]);
      this.now = first[1].at;
      first[1].fn();
    }
    this.now = target;
  }
}
