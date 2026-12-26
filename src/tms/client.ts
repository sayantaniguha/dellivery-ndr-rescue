import { z } from "zod";
import { TmsHttpError, TmsNetworkError, TmsResponseShapeError } from "./errors.js";
import { type Clock, type Priority, type SlidingWindowLimiter, systemClock } from "./rateLimiter.js";
import { backoffMs, isRetryableStatus, parseRetryAfter } from "./retry.js";
import {
  type Address,
  errorBodySchema,
  type NdrEvent,
  ndrEventSchema,
  type NdrPage,
  ndrPageSchema,
  type PincodeCheck,
  pincodeSchema,
  type Shipment,
  shipmentSchema,
  type Slot,
  type WriteAction,
  type WriteResult,
  writeResultSchema,
} from "./types.js";

/** Minimal logger interface (pino-compatible). Never pass request bodies: they carry PII. */
export interface TmsLogger {
  warn(obj: object, msg: string): void;
  debug(obj: object, msg: string): void;
}

const silentLogger: TmsLogger = { warn() {}, debug() {} };

export interface TmsClientOptions {
  baseUrl: string;
  apiKey: string;
  limiter: SlidingWindowLimiter;
  maxRetries?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: TmsLogger;
  random?: () => number;
}

export interface TmsResponse<T> {
  data: T;
  /** How many HTTP attempts it took (1 = first try worked). */
  attempts: number;
  /** True if the TMS answered from its idempotency cache: the write had already been applied. */
  replayed: boolean;
}

interface RequestOptions<T> {
  method: "GET" | "POST";
  path: string;
  schema: z.ZodType<T>;
  priority: Priority;
  body?: unknown;
  idempotencyKey?: string;
  /** Overrides the client's retry count for this request. */
  maxRetries?: number;
}

export interface ReattemptPayload {
  date: string;
  slot: Slot;
  note?: string;
}
export type AddressPayload = Required<Pick<Address, "line1" | "city" | "pincode">> & { landmark?: string | null };

export type WritePayloads = {
  reattempt: ReattemptPayload;
  address: AddressPayload;
  "payment-mode": { mode: "prepaid" };
  rto: { reason: string };
  "opt-out": Record<string, never>;
};

/**
 * Client for the Dellivery TMS. Every request goes through the per-key rate limiter, and
 * retryable failures (network, timeouts, 5xx, 429) are retried with backoff. Writes carry a
 * caller-supplied Idempotency-Key, identical on every attempt.
 */
export class TmsClient {
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: Clock;
  private readonly logger: TmsLogger;
  private readonly random: () => number;

  constructor(private readonly opts: TmsClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.maxRetries = opts.maxRetries ?? 5;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.fetchImpl = opts.fetch ?? fetch;
    this.clock = opts.clock ?? systemClock;
    this.logger = opts.logger ?? silentLogger;
    this.random = opts.random ?? Math.random;
  }

  // ---------------------------------------------------------------- reads

  listNdrs(
    params: { status?: "open" | "closed"; page?: number; perPage?: number } = {},
    priority: Priority = "background",
  ): Promise<TmsResponse<NdrPage>> {
    const q = new URLSearchParams({
      status: params.status ?? "open",
      page: String(params.page ?? 1),
      per_page: String(params.perPage ?? 50),
    });
    return this.request({ method: "GET", path: `/v1/ndr?${q}`, schema: ndrPageSchema, priority });
  }

  /** Walk the NDR feed page by page until `next_page` is null. */
  async *iterateNdrPages(
    params: { status?: "open" | "closed"; startPage?: number; perPage?: number } = {},
    priority: Priority = "background",
  ): AsyncGenerator<NdrPage> {
    let page: number | null = params.startPage ?? 1;
    while (page !== null) {
      const { data } = await this.listNdrs({ status: params.status, page, perPage: params.perPage }, priority);
      yield data;
      page = data.next_page;
    }
  }

  /** One NDR by AWB (includes its open/closed status), or null if the TMS has none. */
  async getNdrByAwb(awb: string, priority: Priority = "read"): Promise<NdrEvent | null> {
    const q = new URLSearchParams({ awb });
    const { data } = await this.request({ method: "GET", path: `/v1/ndr?${q}`, schema: ndrPageSchema, priority });
    return data.data[0] ?? null;
  }

  async getShipment(awb: string, priority: Priority = "read"): Promise<Shipment> {
    const { data } = await this.request({
      method: "GET",
      path: `/v1/shipments/${encodeURIComponent(awb)}`,
      schema: shipmentSchema,
      priority,
    });
    return data;
  }

  async checkPincode(pincode: string, priority: Priority = "read"): Promise<PincodeCheck> {
    const { data } = await this.request({
      method: "GET",
      path: `/v1/pincodes/${encodeURIComponent(pincode)}`,
      schema: pincodeSchema,
      priority,
    });
    return data;
  }

  // ---------------------------------------------------------------- writes

  /**
   * Apply one business action. `idempotencyKey` must be derived from the action itself
   * (see idempotency.ts) so that any retry, even after a restart, sends the same key.
   */
  write<A extends WriteAction>(
    action: A,
    awb: string,
    payload: WritePayloads[A],
    idempotencyKey: string,
  ): Promise<TmsResponse<WriteResult>> {
    return this.request({
      method: "POST",
      path: `/v1/shipments/${encodeURIComponent(awb)}/${action}`,
      schema: writeResultSchema,
      priority: "write",
      body: payload,
      idempotencyKey,
    });
  }

  // ---------------------------------------------------------------- sandbox helpers

  registerWebhook(url: string): Promise<TmsResponse<unknown>> {
    return this.request({ method: "POST", path: "/v1/webhooks", schema: z.unknown(), priority: "read", body: { url } });
  }

  async createSandboxNdr(body: { reason_code: string; language?: string; customer_name?: string }, opts: { maxRetries?: number } = {}): Promise<NdrEvent> {
    const { data } = await this.request({
      method: "POST",
      path: "/v1/sandbox/ndr",
      schema: ndrEventSchema,
      priority: "read",
      body,
      maxRetries: opts.maxRetries,
    });
    return data;
  }

  // ---------------------------------------------------------------- core

  private async request<T>(req: RequestOptions<T>): Promise<TmsResponse<T>> {
    const limiter = this.opts.limiter;
    const maxAttempts = (req.maxRetries ?? this.maxRetries) + 1;
    let lastError: Error | undefined;

    const route = routeForLogs(req.path);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await limiter.acquire(req.priority);
      const logCtx = { method: req.method, route, attempt };

      let res: Response;
      try {
        res = await this.fetchImpl(this.baseUrl + req.path, {
          method: req.method,
          headers: {
            authorization: `Bearer ${this.opts.apiKey}`,
            ...(req.body !== undefined ? { "content-type": "application/json" } : {}),
            ...(req.idempotencyKey ? { "idempotency-key": req.idempotencyKey } : {}),
          },
          body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        lastError = new TmsNetworkError(`TMS request failed: ${(err as Error).message}`, attempt);
        this.logger.warn({ ...logCtx, err: (err as Error).name }, "tms network error");
        if (attempt < maxAttempts) await this.clock.sleep(backoffMs(attempt - 1, 500, 8_000, this.random));
        continue;
      }

      if (res.ok) {
        const json: unknown = await res.json().catch(() => undefined);
        const parsed = req.schema.safeParse(json);
        if (!parsed.success) {
          throw new TmsResponseShapeError(`Unexpected TMS response for ${req.method} ${route}`);
        }
        const replayed = res.headers.get("idempotent-replay") === "true";
        this.logger.debug({ ...logCtx, status: res.status, replayed }, "tms ok");
        return { data: parsed.data, attempts: attempt, replayed };
      }

      const errBody = errorBodySchema.safeParse(await res.json().catch(() => undefined));
      const code = errBody.success ? errBody.data.error.code : "UNKNOWN";
      const message = errBody.success ? errBody.data.error.message : res.statusText;
      lastError = new TmsHttpError(res.status, code, message, attempt);

      if (!isRetryableStatus(res.status)) throw lastError; // 4xx is an answer, not an outage
      this.logger.warn({ ...logCtx, status: res.status, code }, "tms retryable error");
      if (attempt === maxAttempts) break;

      if (res.status === 429) {
        // Pause the whole key, not just this request: everyone else would hit 429 too.
        const wait = parseRetryAfter(res.headers.get("retry-after"), this.clock.now()) ?? 2_000;
        limiter.pauseFor(wait);
      } else {
        await this.clock.sleep(backoffMs(attempt - 1, 500, 8_000, this.random));
      }
    }

    throw lastError ?? new TmsNetworkError("TMS request failed", maxAttempts);
  }
}

/**
 * The request path with identifying values replaced, for logs and error messages.
 * A pincode is part of a customer's address, so it must not reach the logs (M6).
 * AWBs are shipment IDs, not personal data, and stay visible for debugging.
 */
export function routeForLogs(path: string): string {
  return path
    .replace(/^\/v1\/pincodes\/[^/?]+/, "/v1/pincodes/:pincode")
    .replace(/([?&]pincode=)[^&]*/g, "$1:redacted");
}
