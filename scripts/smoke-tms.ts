/**
 * Smoke test of the TMS client against the real sandbox (uses TMS_API_KEY from .env).
 * Run: npx tsx scripts/smoke-tms.ts
 * It makes ~8 requests and books one re-attempt on an untouched NDR, sending the same
 * Idempotency-Key twice, then checks the timeline holds exactly one booking.
 */
import { loadEnv } from "../src/config/env.js";
import { istDate, dayOfWeek } from "../src/lib/time.js";
import { TmsClient } from "../src/tms/client.js";
import { idempotencyKey } from "../src/tms/idempotency.js";
import { SlidingWindowLimiter, TMS_REQUESTS_PER_MINUTE } from "../src/tms/rateLimiter.js";

const env = loadEnv();
if (!env.TMS_API_KEY) throw new Error("TMS_API_KEY is not set in .env");

const client = new TmsClient({
  baseUrl: env.TMS_BASE_URL,
  apiKey: env.TMS_API_KEY,
  limiter: new SlidingWindowLimiter(TMS_REQUESTS_PER_MINUTE),
  logger: { warn: (o, m) => console.log("  warn:", m, JSON.stringify(o)), debug: () => {} },
});

const page = (await client.listNdrs({ status: "open", page: 2 })).data;
console.log(`page 2: ${page.data.length} NDRs, total open ${page.total}, next_page ${page.next_page}`);

const target = page.data.find((e) => e.reason_code === "FUTURE_DELIVERY_REQUESTED") ?? page.data[0]!;
const before = await client.getShipment(target.awb);
console.log(`target ${target.awb} (${target.reason_code}) status ${before.status}`);

const pin = await client.checkPincode(target.address.pincode);
console.log(`pincode ${pin.pincode}: valid ${pin.valid}, serviceable ${pin.serviceable}`);

let offset = 1;
if (dayOfWeek(istDate(Date.now(), offset)) === 0) offset = 2;
const payload = { date: istDate(Date.now(), offset), slot: "afternoon" as const, note: "smoke test" };
const key = idempotencyKey(target.ndr_id, "reattempt", payload);

const first = await client.write("reattempt", target.awb, payload, key);
const second = await client.write("reattempt", target.awb, payload, key);
console.log(`write 1: ${first.data.status}, replayed=${first.replayed}, attempts=${first.attempts}`);
console.log(`write 2: ${second.data.status}, replayed=${second.replayed}, attempts=${second.attempts}`);

const after = await client.getShipment(target.awb);
const bookings = after.timeline.filter((t) => t.event === "REATTEMPT_SCHEDULED").length;
const ndr = await client.getNdrByAwb(target.awb);
console.log(`timeline bookings: ${bookings} (expected 1), NDR status now: ${ndr?.status}`);
if (bookings !== 1) process.exitCode = 1;
