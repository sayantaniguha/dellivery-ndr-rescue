import type { Clock } from "../tms/rateLimiter.js";

/** A clock that only moves when told to; `sleep` advances time instantly. For tests and offline eval. */
export class ManualClock implements Clock {
  readonly sleeps: number[] = [];
  constructor(private t = Date.UTC(2026, 11, 22, 4, 30)) {} // Tue 22 Dec 2026, 10:00 IST

  now(): number {
    return this.t;
  }

  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.t += ms;
    await Promise.resolve();
  }

  advance(ms: number): void {
    this.t += ms;
  }
}
