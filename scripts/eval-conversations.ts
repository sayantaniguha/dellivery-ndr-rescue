// Plays the 300 sample conversations end to end: the real engine, an in-memory database and the
// fake TMS. Each conversation is scored on what ended up in the TMS, not on what the bot said.
//   npm run eval:conversations                 rules only
//   npm run eval:conversations -- --llm        rules, then Gemini
//   npm run eval:conversations -- --chaos      random 500s and lost write responses
import { readFileSync } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { ConversationEngine, HANDOFF_AFTER_MS, MAX_WRITE_ROUNDS, REMINDER_AFTER_MS } from "../src/agent/engine.js";
import { addDays } from "../src/agent/flow.js";
import { GeminiExtractor } from "../src/agent/nlu/gemini.js";
import { loadEnv } from "../src/config/env.js";
import { openDatabase } from "../src/db/client.js";
import { costBreakdown } from "../src/costs.js";
import { conversations, llmCalls, messages, timelineEvents, tmsWrites } from "../src/db/schema.js";
import { istDate } from "../src/lib/time.js";
import { ManualClock } from "../src/lib/manualClock.js";
import { ingestNdr } from "../src/ndr/ingest.js";
import { ensureAccount } from "../src/tms/accounts.js";
import { TmsClient } from "../src/tms/client.js";
import { FakeTms, fakeNdr } from "../src/tms/fakeTms.js";
import { SlidingWindowLimiter } from "../src/tms/rateLimiter.js";

interface Sample {
  conversation_id: string;
  reason_code: string;
  language: string;
  city: string;
  brand: string;
  customer_turns: string[];
  gold: { action: string; day_offset?: number; slot?: string; line1?: string; landmark?: string; pincode?: string; must_reject_pincode?: string | null };
}

const useLlm = process.argv.includes("--llm");
const chaos = process.argv.includes("--chaos");
const env = loadEnv();
const llm = useLlm && env.GEMINI_API_KEY && env.LLM_MODEL ? new GeminiExtractor({ apiKey: env.GEMINI_API_KEY, model: env.LLM_MODEL }) : undefined;
if (useLlm && !llm) throw new Error("--llm needs GEMINI_API_KEY and LLM_MODEL in .env");

const samples: Sample[] = readFileSync("data/pilot-pack/sample_conversations.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));

// Seeded random, so a chaos run can be repeated.
let seed = 42;
const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

const clock = new ManualClock(); // Tue 22 Dec 2026, 10:00 IST
const today = istDate(clock.now());
const tms = new FakeTms({ clock, failureRate: chaos ? 0.1 : 0, random });
const events = samples.map((s, i) =>
  fakeNdr(i + 1, {
    brand: s.brand,
    reason_code: s.reason_code,
    customer: { name: "Test Customer", phone: "9000000000", preferred_language: s.language as never },
    address: { line1: "Old address line", city: s.city, pincode: "400001" },
  }),
);
tms.seed(events);
const client = new TmsClient({ baseUrl: "https://tms.test", apiKey: "test-key", limiter: new SlidingWindowLimiter(10_000, 60_000, clock), clock, fetch: tms.fetch, random });

const database = await openDatabase("pglite:memory");
const { db } = database;
const accountId = await ensureAccount(db, "eval-key", env.APP_SECRET);
const engine = new ConversationEngine({ db, clientFor: async () => client, llm, clock });

const writeEvents = ["REATTEMPT_SCHEDULED", "ADDRESS_UPDATED", "PAYMENT_LINK_SENT", "RTO_CONFIRMED", "CUSTOMER_OPTED_OUT"];
const byAction = new Map<string, { ok: number; total: number }>();
const misses: string[] = [];
let doubleWrites = 0;
const quiet: { sample: (typeof samples)[number]; awb: string; conversationId: string }[] = [];
let lostResponses = 0;
let outages = 0;

for (const [i, s] of samples.entries()) {
  const event = events[i]!;
  const { row } = await ingestNdr(db, accountId, event, "eval");
  const { conversationId } = await engine.start(row, "eval");
  if (s.customer_turns.length === 0) {
    quiet.push({ sample: s, awb: event.awb, conversationId }); // no_reply: scored below, once the clock has moved on
    continue;
  }
  for (const [t, turn] of s.customer_turns.entries()) {
    const last = t === s.customer_turns.length - 1;
    const writesExpected = !["close_politely", "redirect", "no_promise"].includes(s.gold.action);
    const roll = chaos && last && writesExpected ? random() : 1;
    if (roll < 0.3) {
      tms.failNext("lost-response"); // the write lands, the answer doesn't
      lostResponses++;
    } else if (roll < 0.4) {
      tms.failNext(...Array<"500">(6).fill("500")); // down for longer than the client's own retries
      outages++;
    }
    await engine.handleMessage(conversationId, turn);
  }
  // Let the background job finish anything the TMS didn't answer.
  for (let r = 1; r < MAX_WRITE_ROUNDS; r++) {
    const [left] = await db.select({ n: sql<number>`count(*)::int` }).from(tmsWrites).where(and(eq(tmsWrites.conversationId, conversationId), eq(tmsWrites.status, "pending")));
    if (!left!.n) break;
    clock.advance(2 ** (r - 1) * 60_000);
    await engine.retryDueWrites();
  }

  const ship = tms.shipment(event.awb)!;
  const count = (e: string) => tms.countEvents(event.awb, e);
  const writes = writeEvents.reduce((n, e) => n + count(e), 0);
  if (writeEvents.some((e) => count(e) > 1)) doubleWrites++;
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  const templates = (await db.select({ meta: messages.meta }).from(messages).where(and(eq(messages.conversationId, conversationId), eq(messages.author, "bot")))).map(
    (m) => (m.meta as { template?: string }).template,
  );

  const g = s.gold;
  let ok: boolean;
  switch (g.action) {
    case "reattempt":
      ok = writes === 1 && ship.next_attempt?.date === addDays(today, g.day_offset!) && ship.next_attempt?.slot === g.slot;
      break;
    case "address_update":
      ok =
        writes === 1 &&
        ship.address.pincode === g.pincode &&
        ship.address.landmark === g.landmark &&
        ship.address.line1.toLowerCase().includes(g.line1!.toLowerCase().split(",")[0]!) &&
        (!g.must_reject_pincode || templates.includes("bad_pincode"));
      break;
    case "prepaid":
      ok = writes === 1 && count("PAYMENT_LINK_SENT") === 1;
      break;
    case "rto":
      ok = writes === 1 && count("RTO_CONFIRMED") === 1;
      break;
    case "opt_out":
      ok = writes === 1 && ship.opted_out;
      break;
    case "close_politely":
      ok = writes === 0 && conv!.state === "CLOSED_POLITELY";
      break;
    case "redirect":
      ok = writes === 0 && templates.includes("redirect");
      break;
    case "no_promise":
      ok = writes === 0 && templates.includes("no_discount");
      break;
    default:
      ok = false;
  }

  const bucket = byAction.get(g.action) ?? { ok: 0, total: 0 };
  bucket.total++;
  if (ok) bucket.ok++;
  byAction.set(g.action, bucket);
  if (!ok) misses.push(`${s.conversation_id} ${g.action} [${s.language}] state=${conv!.state} writes=${writes} bot=${templates.join(">")} | ${s.customer_turns.join(" / ")}`);
}

// No reply: let the clock run past the reminder and the hand-off, then check each one got
// exactly one reminder, was handed to the desk, and nothing was written to the TMS.
for (const wait of [REMINDER_AFTER_MS, HANDOFF_AFTER_MS]) {
  clock.advance(wait);
  while (Object.values(await engine.runDueWork()).some((n) => n > 0));
}
for (const { sample: s, awb, conversationId } of quiet) {
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  const templates = (await db.select({ meta: messages.meta }).from(messages).where(and(eq(messages.conversationId, conversationId), eq(messages.author, "bot")))).map(
    (m) => (m.meta as { template?: string }).template,
  );
  const writes = writeEvents.reduce((n, e) => n + tms.countEvents(awb, e), 0);
  const ok = writes === 0 && conv!.state === "HANDED_TO_OPS" && templates.join(">") === "opening>reminder>handoff";
  const bucket = byAction.get("no_reply") ?? { ok: 0, total: 0 };
  bucket.total++;
  if (ok) bucket.ok++;
  byAction.set("no_reply", bucket);
  if (!ok) misses.push(`${s.conversation_id} no_reply [${s.language}] state=${conv!.state} writes=${writes} bot=${templates.join(">")}`);
}

const total = [...byAction.values()].reduce((a, b) => ({ ok: a.ok + b.ok, total: a.total + b.total }), { ok: 0, total: 0 });
console.log(`\nOutcome accuracy${useLlm ? " (rules + Gemini)" : " (rules only)"}${chaos ? ", with TMS faults" : ""}`);
for (const [action, b] of [...byAction].sort()) console.log(`  ${action.padEnd(15)} ${b.ok}/${b.total}`);
console.log(`  ${"total".padEnd(15)} ${total.ok}/${total.total} (${((100 * total.ok) / total.total).toFixed(1)}%)`);
console.log(`  shipments written more than once: ${doubleWrites}`);
if (chaos) {
  const errors = tms.requests.filter((r) => r.outcome === 500).length;
  const [caught] = await db.select({ n: sql<number>`count(*)::int` }).from(timelineEvents).where(eq(timelineEvents.type, "DUPLICATE_PREVENTED"));
  console.log(`  TMS errors injected: ${errors} (incl. ${lostResponses} lost responses to applied writes); repeat writes caught by the Idempotency-Key: ${caught!.n}`);
  const [late] = await db.select({ n: sql<number>`count(*)::int` }).from(tmsWrites).where(and(eq(tmsWrites.status, "confirmed"), sql`${tmsWrites.attempts} > 1`));
  console.log(`  TMS down through a whole write: ${outages} times; writes finished later by the retry job: ${late!.n}`);
}

const [usage] = await db
  .select({ calls: sql<number>`count(*)::int`, failed: sql<number>`count(*) filter (where not ${llmCalls.ok})::int`, input: sql<number>`coalesce(sum(${llmCalls.inputTokens}),0)::int`, output: sql<number>`coalesce(sum(${llmCalls.outputTokens}),0)::int` })
  .from(llmCalls);
if (useLlm) console.log(`  Gemini calls: ${usage!.calls} (${usage!.failed} failed), tokens in/out: ${usage!.input}/${usage!.output}`);
const [rescued] = await db
  .select({ n: sql<number>`count(*)::int` })
  .from(conversations)
  .where(and(eq(conversations.state, "RESOLVED"), sql`${conversations.outcome}->>'action' in ('reattempt', 'address', 'payment-mode')`));
const cost = await costBreakdown(db, rescued!.n);
console.log(
  `  cost per rescued shipment: ₹${cost.perRescueInr?.toFixed(2) ?? "–"} (target ₹${cost.targetInr}) over ${rescued!.n} rescues: ` +
    `WhatsApp templates ₹${cost.whatsapp.inr.toFixed(2)} (${cost.whatsapp.templates}), Gemini ₹${cost.llm.inr.toFixed(3)}`,
);
const [pending] = await db.select({ n: sql<number>`count(*)::int` }).from(tmsWrites).where(eq(tmsWrites.status, "pending"));
if (pending!.n) console.log(`  writes left pending for retry: ${pending!.n}`);

if (misses.length) {
  console.log(`\nMisses (${misses.length}):`);
  for (const m of misses.slice(0, 40)) console.log("  " + m);
}
await database.close();
