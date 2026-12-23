/**
 * In-memory stand-in for the Dellivery TMS sandbox, used by tests and the offline eval harness.
 *
 * It copies how the real sandbox behaved when we probed it (envelopes, page cap, idempotent
 * replay, validation codes, state changes) and can inject the failures the graders use:
 * random 500s, 429s, and writes that succeed but whose response is lost.
 */
import { dayOfWeek, istDate } from "../lib/time.js";
import type { Clock } from "./rateLimiter.js";
import type { NdrEvent } from "./types.js";

/**
 * `500`: fail before doing anything. `network`: connection error before doing anything.
 * `lost-response`: apply the write, then answer 500. `lost-connection`: apply, then drop the connection.
 * `429`: rate-limited.
 */
export type Fault = "500" | "network" | "lost-response" | "lost-connection" | "429";

interface FakeShipment {
  awb: string;
  brand: string;
  status: string;
  payment_mode: string;
  payment_link: string | null;
  cod_amount: number;
  address: { line1: string; landmark: string | null; city: string; pincode: string };
  next_attempt: { date: string; slot: string } | null;
  opted_out: boolean;
  timeline: { at: string; event: string; detail: string }[];
}

export interface FakeTmsOptions {
  clock: Pick<Clock, "now">;
  apiKeys?: string[];
  rateLimitPerMin?: number;
  /** Probability of a random 500 on any request (0 = never). */
  failureRate?: number;
  random?: () => number;
  unserviceablePincodes?: string[];
}

export interface FakeRequestLog {
  method: string;
  path: string;
  apiKey: string | undefined;
  idempotencyKey: string | undefined;
  outcome: number | "network";
}

/** A made-up NDR event for tests, numbered so ids and AWBs are unique. */
export function fakeNdr(i: number, overrides: Partial<NdrEvent> = {}): NdrEvent {
  return {
    ndr_id: `NDRT${String(i).padStart(5, "0")}`,
    awb: `DLVT${String(100000 + i)}`,
    brand: "Plum",
    reason_code: "CUSTOMER_NOT_REACHABLE",
    courier_remark: "Phone switched off, no answer at door",
    attempt_no: 1,
    attempted_at: "2026-12-21T10:00:00.000Z",
    payment_mode: "COD",
    cod_amount: 499,
    customer: { name: "Test Customer", phone: "9000000000", preferred_language: null },
    address: { line1: "12, MG Road", city: "Pune", pincode: "411001" },
    items: [{ sku: "SKU1", name: "Kurta", qty: 1 }],
    ...overrides,
  };
}

const SLOTS = new Set(["morning", "afternoon", "evening"]);
const PAGE_CAP = 50;

export class FakeTms {
  readonly requests: FakeRequestLog[] = [];
  private readonly ndrs: NdrEvent[] = [];
  private readonly ndrClosed = new Set<string>();
  private readonly shipments = new Map<string, FakeShipment>();
  private readonly idempotencyCache = new Map<string, { status: number; body: unknown }>();
  private readonly scripted: Fault[] = [];
  private readonly windows = new Map<string, number[]>();
  private readonly apiKeys: Set<string>;
  private readonly unserviceable: Set<string>;
  private sandboxSeq = 0;

  constructor(private readonly opts: FakeTmsOptions) {
    this.apiKeys = new Set(opts.apiKeys ?? ["test-key"]);
    this.unserviceable = new Set(opts.unserviceablePincodes ?? ["999999"]);
  }

  // ------------------------------------------------------------ test controls

  seed(events: NdrEvent[]): this {
    for (const e of events) this.addNdr(e);
    return this;
  }

  /** Queue faults for the next requests, in order. */
  failNext(...faults: Fault[]): this {
    this.scripted.push(...faults);
    return this;
  }

  shipment(awb: string): FakeShipment | undefined {
    return this.shipments.get(awb);
  }

  /** How many times an event type appears in a shipment's timeline (e.g. REATTEMPT_SCHEDULED). */
  countEvents(awb: string, event: string): number {
    return this.shipments.get(awb)?.timeline.filter((t) => t.event === event).length ?? 0;
  }

  // ------------------------------------------------------------ fetch

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const apiKey = headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    const idemKey = headers.get("idempotency-key") ?? undefined;
    const log: FakeRequestLog = { method, path: url.pathname + url.search, apiKey, idempotencyKey: idemKey, outcome: 0 };
    this.requests.push(log);

    const respond = (status: number, body: unknown, extra: Record<string, string> = {}) => {
      log.outcome = status;
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });
    };
    const error = (status: number, code: string, message: string, extra?: Record<string, string>) =>
      respond(status, { error: { code, message } }, extra);

    if (!apiKey || !this.apiKeys.has(apiKey)) return error(401, "UNAUTHORIZED", "Missing or invalid API key");

    // Rate limit: sliding 60 s window per key, like the real one.
    const limit = this.opts.rateLimitPerMin ?? 30;
    const now = this.opts.clock.now();
    const window = (this.windows.get(apiKey) ?? []).filter((t) => t > now - 60_000);
    this.windows.set(apiKey, window);
    let fault = this.scripted.shift();
    if (!fault && window.length >= limit) fault = "429";
    if (fault === "429") {
      const retryAfter = window.length > 0 ? Math.max(1, Math.ceil((window[0]! + 60_000 - now) / 1000)) : 1;
      return error(429, "RATE_LIMITED", "Too many requests", { "retry-after": String(retryAfter) });
    }
    window.push(now);

    if (!fault && this.opts.failureRate && (this.opts.random ?? Math.random)() < this.opts.failureRate) fault = "500";
    if (fault === "500") return error(500, "INTERNAL", "Upstream timeout");
    if (fault === "network") {
      log.outcome = "network";
      throw new TypeError("fetch failed");
    }

    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const isWrite = method === "POST" && /^\/v1\/shipments\/[^/]+\/[a-z-]+$/.test(url.pathname);

    // Idempotent replay: same key → original response, whatever the new body says.
    const cacheKey = idemKey ? `${apiKey}:${idemKey}` : undefined;
    if (isWrite && cacheKey && this.idempotencyCache.has(cacheKey)) {
      const cached = this.idempotencyCache.get(cacheKey)!;
      return respond(cached.status, cached.body, { "idempotent-replay": "true" });
    }

    const result = this.route(method, url, body);

    if (isWrite && result.status === 200 && cacheKey) this.idempotencyCache.set(cacheKey, result);
    if (fault === "lost-response") return error(500, "INTERNAL", "Upstream timeout");
    if (fault === "lost-connection") {
      log.outcome = "network";
      throw new TypeError("fetch failed");
    }
    return respond(result.status, result.body);
  };

  // ------------------------------------------------------------ routes

  private route(method: string, url: URL, body: any): { status: number; body: unknown } {
    const p = url.pathname;
    const err = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });

    if (method === "GET" && p === "/v1/ndr") {
      const awb = url.searchParams.get("awb");
      if (awb) {
        const e = this.ndrs.find((n) => n.awb === awb);
        const data = e ? [{ ...e, status: this.ndrClosed.has(e.ndr_id) ? "closed" : "open" }] : [];
        return { status: 200, body: { data, page: 1, per_page: 1, total: data.length, next_page: null } };
      }
      const wantClosed = url.searchParams.get("status") === "closed";
      const all = this.ndrs.filter((n) => this.ndrClosed.has(n.ndr_id) === wantClosed);
      const perPage = Math.min(PAGE_CAP, Math.max(1, Number(url.searchParams.get("per_page") ?? 50)));
      const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
      const data = all.slice((page - 1) * perPage, page * perPage);
      const next = page * perPage < all.length ? page + 1 : null;
      return { status: 200, body: { data, page, per_page: perPage, total: all.length, next_page: next } };
    }

    let m = /^\/v1\/shipments\/([^/]+)$/.exec(p);
    if (method === "GET" && m) {
      const s = this.shipments.get(decodeURIComponent(m[1]!));
      return s ? { status: 200, body: s } : err(404, "NOT_FOUND", "No such shipment");
    }

    m = /^\/v1\/pincodes\/([^/]+)$/.exec(p);
    if (method === "GET" && m) {
      const pin = decodeURIComponent(m[1]!);
      const valid = /^\d{6}$/.test(pin);
      return { status: 200, body: { pincode: pin, valid, serviceable: valid && !this.unserviceable.has(pin) } };
    }

    m = /^\/v1\/shipments\/([^/]+)\/([a-z-]+)$/.exec(p);
    if (method === "POST" && m) return this.write(decodeURIComponent(m[1]!), m[2]!, body ?? {});

    if (method === "POST" && p === "/v1/sandbox/ndr") {
      const base = this.ndrs[0];
      if (!base) return err(500, "INTERNAL", "no seed data");
      const n = ++this.sandboxSeq;
      const e: NdrEvent = {
        ...base,
        ndr_id: `NDRSB${String(n).padStart(6, "0")}`,
        awb: `DLVSB${String(n).padStart(6, "0")}`,
        reason_code: body?.reason_code ?? base.reason_code,
        attempted_at: new Date(this.opts.clock.now()).toISOString(),
        customer: { ...base.customer, name: body?.customer_name ?? base.customer.name, preferred_language: body?.language ?? null },
      };
      this.addNdr(e);
      return { status: 201, body: e };
    }

    if (method === "POST" && p === "/v1/webhooks") return { status: 201, body: { url: body?.url } };

    return err(404, "NOT_FOUND", "No such route");
  }

  private write(awb: string, action: string, body: any): { status: number; body: unknown } {
    const err = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });
    const s = this.shipments.get(awb);
    if (!s) return err(404, "NOT_FOUND", "No such shipment");
    const at = new Date(this.opts.clock.now()).toISOString();
    const ndr = this.ndrs.find((n) => n.awb === awb);

    switch (action) {
      case "reattempt": {
        const from = istDate(this.opts.clock.now(), 0);
        const to = istDate(this.opts.clock.now(), 3);
        if (typeof body.date !== "string" || body.date < from || body.date > to) {
          return err(422, "BAD_DATE", `date must be between ${from} and ${to}`);
        }
        if (dayOfWeek(body.date) === 0) return err(422, "BAD_DATE", "no deliveries on Sunday");
        if (!SLOTS.has(body.slot)) return err(422, "BAD_SLOT", "slot must be morning, afternoon or evening");
        s.status = "REATTEMPT_SCHEDULED";
        s.next_attempt = { date: body.date, slot: body.slot };
        s.timeline.push({ at, event: "REATTEMPT_SCHEDULED", detail: `${body.date} ${body.slot}${body.note ? `: ${body.note}` : ""}` });
        if (ndr) this.ndrClosed.add(ndr.ndr_id);
        break;
      }
      case "address": {
        if (!/^\d{6}$/.test(String(body.pincode ?? ""))) return err(422, "BAD_PINCODE", "pincode must be 6 digits");
        if (this.unserviceable.has(body.pincode)) return err(422, "BAD_PINCODE", "pincode not serviceable");
        s.address = { line1: body.line1, landmark: body.landmark ?? null, city: body.city, pincode: body.pincode };
        s.timeline.push({ at, event: "ADDRESS_UPDATED", detail: `${body.line1}, ${body.pincode}` });
        break;
      }
      case "payment-mode": {
        if (body.mode !== "prepaid") return err(422, "BAD_MODE", "mode must be prepaid");
        s.payment_mode = "PREPAID_PENDING";
        s.payment_link = `https://pay.dellivery.example/${awb}`;
        s.timeline.push({ at, event: "PAYMENT_MODE_CHANGED", detail: "prepaid" });
        break;
      }
      case "rto": {
        s.status = "RTO_CONFIRMED";
        s.timeline.push({ at, event: "RTO_CONFIRMED", detail: String(body.reason ?? "") });
        if (ndr) this.ndrClosed.add(ndr.ndr_id);
        break;
      }
      case "opt-out": {
        s.opted_out = true;
        s.timeline.push({ at, event: "CUSTOMER_OPTED_OUT", detail: "" });
        break;
      }
      default:
        return err(404, "NOT_FOUND", "No such route");
    }
    const { timeline: _timeline, brand: _brand, cod_amount: _cod, ...summary } = s;
    return { status: 200, body: summary };
  }

  private addNdr(e: NdrEvent): void {
    this.ndrs.push(e);
    this.shipments.set(e.awb, {
      awb: e.awb,
      brand: e.brand,
      status: "NDR",
      payment_mode: e.payment_mode,
      payment_link: null,
      cod_amount: e.cod_amount,
      address: { line1: e.address.line1, landmark: e.address.landmark ?? null, city: e.address.city, pincode: e.address.pincode },
      next_attempt: null,
      opted_out: false,
      timeline: [{ at: e.attempted_at, event: "DELIVERY_FAILED", detail: e.reason_code }],
    });
  }
}
