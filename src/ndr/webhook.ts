import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Db } from "../db/client.js";
import type { TmsClient } from "../tms/client.js";
import { ingestNdr, isKnownAwb, type NdrRow } from "./ingest.js";

/**
 * The TMS webhook (`ndr.created`) is treated as a hint, never as data:
 * - the TMS documents no signature, so anyone who finds the URL could post a fake NDR;
 * - its payload shape isn't documented either.
 * So we take only the AWB from the body and read the NDR back from the TMS with our own key.
 * A forged AWB finds nothing and is dropped. The URL also carries a secret token, so random
 * posts are rejected before they cost a TMS request.
 */
export function webhookToken(appSecret: string): string {
  return createHmac("sha256", appSecret).update("tms-webhook").digest("base64url").slice(0, 32);
}

/** Pull an AWB out of whatever envelope the TMS uses: {awb}, {data: {awb}}, {ndr: {awb}}, {payload: {awb}}. */
export function awbFromWebhookBody(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as Record<string, unknown>;
  for (const candidate of [b, b.data, b.ndr, b.payload]) {
    const awb = (candidate as Record<string, unknown> | undefined)?.awb;
    if (typeof awb === "string" && /^[A-Za-z0-9-]{4,40}$/.test(awb)) return awb;
  }
  return undefined;
}

export interface WebhookDeps {
  db: Db;
  client: TmsClient;
  accountId: number;
  token: string;
  onNewNdr?: (row: NdrRow) => Promise<void> | void;
  logger?: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
}

export class WebhookProcessor {
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly deps: WebhookDeps) {}

  /** Look the AWB up in the TMS and store the NDR if it's new and still open. Never throws. */
  handle(awb: string): Promise<void> {
    // The same event delivered twice at once is processed once.
    const existing = this.inFlight.get(awb);
    if (existing) return existing;
    const job = this.process(awb).finally(() => this.inFlight.delete(awb));
    this.inFlight.set(awb, job);
    return job;
  }

  /** Resolves when every webhook received so far has been processed (used by tests). */
  async idle(): Promise<void> {
    await Promise.all(this.inFlight.values());
  }

  private async process(awb: string): Promise<void> {
    const { db, client, accountId, onNewNdr, logger } = this.deps;
    try {
      if (await isKnownAwb(db, accountId, awb)) return; // the poller already has it
      const event = await client.getNdrByAwb(awb, "read");
      if (!event || event.status === "closed") {
        logger?.warn({ awb, found: Boolean(event) }, "webhook awb not open in TMS, ignored");
        return;
      }
      const { row, isNew } = await ingestNdr(db, accountId, event, "webhook");
      if (isNew) {
        logger?.info({ awb }, "ndr received by webhook");
        await onNewNdr?.(row);
      }
    } catch (err) {
      // The poller will pick it up; the webhook only makes new NDRs show up sooner.
      logger?.warn({ awb, err: (err as Error).message }, "webhook processing failed");
    }
  }
}

export function registerWebhookRoute(app: FastifyInstance, processor: WebhookProcessor, token: string): void {
  const expected = Buffer.from(token);
  app.post<{ Params: { token: string } }>("/webhooks/tms/:token", async (req, reply) => {
    const given = Buffer.from(req.params.token);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return reply.code(404).send({ error: "not found" });
    }
    const awb = awbFromWebhookBody(req.body);
    if (!awb) return reply.code(400).send({ error: "no awb in body" });
    // Answer straight away; looking the NDR up can take a few seconds when the TMS is slow.
    void processor.handle(awb);
    return reply.code(202).send({ ok: true });
  });
}
