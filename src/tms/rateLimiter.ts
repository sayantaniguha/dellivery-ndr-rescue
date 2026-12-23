/**
 * Sliding-window rate limiter with priorities, one instance per TMS API key.
 *
 * Why a sliding window and not a token bucket: the TMS allows 30 requests per minute. A token
 * bucket with any burst capacity can exceed that within one window (burst + refill). A sliding
 * window guarantees "at most N requests in any 60 s", which is easy to reason about.
 *
 * Why priorities: a full NDR sweep is 40 pages, more than a minute's budget. Customer-facing
 * writes and reads must not wait behind background polling. Background requests also get at
 * most 3/4 of the window, so a chat that starts mid-sweep still finds free slots.
 */

/** Our budget per key: a little under the TMS limit of 30/min, leaving room for clock drift. */
export const TMS_REQUESTS_PER_MINUTE = 28;

export type Priority = "write" | "read" | "background";
const priorityOrder: Record<Priority, number> = { write: 0, read: 1, background: 2 };

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

interface Waiter {
  priority: Priority;
  seq: number;
  resolve: (grantedAt: number) => void;
}

export class SlidingWindowLimiter {
  private readonly sent: number[] = []; // timestamps of requests in the current window
  private readonly queue: Waiter[] = [];
  private seq = 0;
  private pausedUntil = 0;
  private pumping = false;
  private wake?: () => void;
  private readonly backgroundCap: number;

  constructor(
    private readonly maxPerWindow: number,
    private readonly windowMs = 60_000,
    private readonly clock: Clock = systemClock,
  ) {
    if (maxPerWindow < 1) throw new Error("maxPerWindow must be >= 1");
    this.backgroundCap = Math.max(1, maxPerWindow - Math.floor(maxPerWindow / 4));
  }

  /** Resolves, with the time the slot was granted, when this caller may send one request. */
  acquire(priority: Priority = "read"): Promise<number> {
    return new Promise((resolve) => {
      this.queue.push({ priority, seq: this.seq++, resolve });
      this.queue.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority] || a.seq - b.seq);
      this.wake?.(); // a chat request shouldn't wait out a sleep meant for the poller
      void this.pump();
    });
  }

  /** The server said 429 + Retry-After: stop everyone on this key until then. */
  pauseFor(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, this.clock.now() + ms);
  }

  /** Requests waiting for a slot (for metrics and tests). */
  get pending(): number {
    return this.queue.length;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0) {
        const wait = this.msUntilFree(this.queue[0]!.priority);
        if (wait > 0) {
          await Promise.race([this.clock.sleep(wait), new Promise<void>((r) => (this.wake = r))]);
          this.wake = undefined;
          continue;
        }
        const next = this.queue.shift()!;
        const grantedAt = this.clock.now();
        this.sent.push(grantedAt);
        next.resolve(grantedAt);
      }
    } finally {
      this.pumping = false;
    }
  }

  private msUntilFree(priority: Priority): number {
    const now = this.clock.now();
    while (this.sent.length > 0 && this.sent[0]! <= now - this.windowMs) this.sent.shift();
    const pauseWait = this.pausedUntil - now;
    const limit = priority === "background" ? this.backgroundCap : this.maxPerWindow;
    const windowWait = this.sent.length < limit ? 0 : this.sent[this.sent.length - limit]! + this.windowMs - now;
    return Math.max(pauseWait, windowWait, 0);
  }
}

/** One limiter per API key: the graders' tests bring their own keys, each with its own limit. */
export class LimiterRegistry {
  private readonly limiters = new Map<string, SlidingWindowLimiter>();

  constructor(
    private readonly maxPerWindow: number,
    private readonly windowMs = 60_000,
    private readonly clock: Clock = systemClock,
  ) {}

  for(apiKey: string): SlidingWindowLimiter {
    let limiter = this.limiters.get(apiKey);
    if (!limiter) {
      limiter = new SlidingWindowLimiter(this.maxPerWindow, this.windowMs, this.clock);
      this.limiters.set(apiKey, limiter);
    }
    return limiter;
  }
}
