import type { Db } from "../db/client.js";
import type { TmsClient, TmsLogger } from "../tms/client.js";
import { type Clock, systemClock } from "../tms/rateLimiter.js";
import type { NdrPage } from "../tms/types.js";
import { hasAnyNdr, ingestNdr, knownNdrIds, type NdrRow } from "./ingest.js";

export interface PollerOptions {
  db: Db;
  client: TmsClient;
  accountId: number;
  clock?: Clock;
  logger?: TmsLogger & { info(obj: object, msg: string): void; error(obj: object, msg: string): void };
  intervalMs?: number;
  /** A full sweep catches anything the cheap tail scan could miss. */
  fullSweepEveryMs?: number;
  onNewNdr?: (row: NdrRow) => Promise<void> | void;
  /**
   * Don't call onNewNdr for the NDRs already in the feed when an account is first polled.
   * Without this, the first sweep would message every customer in a feed of 2,000.
   */
  skipBacklog?: boolean;
}

export interface PollResult {
  kind: "full" | "tail";
  requests: number;
  seen: number;
  added: number;
}

/**
 * Polls the TMS NDR feed. The webhook drops events (kick-off call), so this is the source we
 * rely on; the webhook only makes new NDRs show up sooner.
 *
 * The open feed is in arrival order, not sorted by time: new NDRs are appended to the last
 * page (checked on the sandbox, 23 Dec). So a routine poll reads the last page and walks
 * backwards only while every NDR on the page is new: usually one or two requests instead of
 * a 40-request sweep. Closed NDRs leave the feed and shift pages, which could make a tail scan
 * miss something, so a full sweep still runs every 30 minutes.
 */
export class NdrPoller {
  private readonly clock: Clock;
  private readonly intervalMs: number;
  private readonly fullSweepEveryMs: number;
  private lastPage = 1;
  private lastFullSweepAt = Number.NEGATIVE_INFINITY;
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;
  /** True while the first sweep of a new account is reading the backlog. */
  private inBacklog: boolean | undefined;

  constructor(private readonly opts: PollerOptions) {
    this.clock = opts.clock ?? systemClock;
    this.intervalMs = opts.intervalMs ?? 60_000;
    this.fullSweepEveryMs = opts.fullSweepEveryMs ?? 30 * 60_000;
  }

  async pollOnce(): Promise<PollResult> {
    const due = this.clock.now() - this.lastFullSweepAt >= this.fullSweepEveryMs;
    return due ? this.fullSweep() : this.tailScan();
  }

  async fullSweep(): Promise<PollResult> {
    const result: PollResult = { kind: "full", requests: 0, seen: 0, added: 0 };
    // Decided once: a failed first sweep is retried as backlog too, even though some rows are stored by then.
    this.inBacklog ??= this.opts.skipBacklog === true && !(await hasAnyNdr(this.opts.db, this.opts.accountId));
    for await (const page of this.opts.client.iterateNdrPages({ status: "open" }, "background")) {
      result.requests++;
      const { added } = await this.ingestPage(page);
      result.seen += page.data.length;
      result.added += added;
      this.lastPage = page.page;
    }
    this.lastFullSweepAt = this.clock.now();
    this.inBacklog = false;
    return result;
  }

  async tailScan(): Promise<PollResult> {
    const { client } = this.opts;
    const result: PollResult = { kind: "tail", requests: 0, seen: 0, added: 0 };

    // The total on any page tells us where the feed ends now.
    let page = (await client.listNdrs({ status: "open", page: this.lastPage })).data;
    result.requests++;
    const lastPage = Math.max(1, Math.ceil(page.total / page.per_page));
    if (page.page !== lastPage) {
      page = (await client.listNdrs({ status: "open", page: lastPage })).data;
      result.requests++;
    }
    this.lastPage = lastPage;

    for (;;) {
      const { added } = await this.ingestPage(page);
      result.seen += page.data.length;
      result.added += added;
      // A page with anything we already had means everything before it is old too.
      if (added < page.data.length || page.data.length === 0 || page.page === 1) break;
      page = (await client.listNdrs({ status: "open", page: page.page - 1 })).data;
      result.requests++;
    }
    return result;
  }

  private async ingestPage(page: NdrPage): Promise<{ added: number }> {
    const { db, accountId, onNewNdr } = this.opts;
    const known = await knownNdrIds(db, accountId, page.data.map((e) => e.ndr_id));
    let added = 0;
    for (const event of page.data) {
      if (known.has(event.ndr_id)) continue;
      const { row, isNew } = await ingestNdr(db, accountId, event, "poll");
      if (!isNew) continue; // the webhook got there first
      added++;
      if (!this.inBacklog) await onNewNdr?.(row);
    }
    return { added };
  }

  start(): void {
    this.stopped = false;
    const tick = async () => {
      try {
        const r = await this.pollOnce();
        if (r.added > 0 || r.kind === "full") this.opts.logger?.info({ ...r }, "ndr poll");
      } catch (err) {
        this.opts.logger?.error({ err: (err as Error).message }, "ndr poll failed");
      }
      // Schedule the next poll only after this one finishes, so polls never overlap.
      if (!this.stopped) this.timer = setTimeout(tick, this.intervalMs);
    };
    void tick();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
