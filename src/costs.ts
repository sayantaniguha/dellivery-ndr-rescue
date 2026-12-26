import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { llmCalls, messages } from "./db/schema.js";

// Ritu wants cost per rescued shipment at or under ₹10. Prices as of 26 Dec 2026; change them here.

export const TARGET_INR_PER_RESCUE = 10;
const USD_INR = 92;
const GST = 0.18;

/** USD per million tokens. Thinking tokens are billed as output. */
const GEMINI_USD_PER_M: Record<string, { input: number; output: number }> = {
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
};
const UNKNOWN_MODEL = { input: 1, output: 5 }; // priced high on purpose, so a new model isn't counted as free

/**
 * Meta's India rate for a utility template, before GST. The opening message, the reminder and the
 * hand-off notice go out when the customer hasn't written in the last 24 hours, so they are paid
 * templates. Replies to the customer are free service messages.
 */
const WHATSAPP_TEMPLATE_INR = 0.115;
const PAID_TEMPLATES = ["opening", "reminder", "handoff"];

export function llmCostInr(model: string, inputTokens: number, outputTokens: number): number {
  const p = GEMINI_USD_PER_M[model] ?? UNKNOWN_MODEL;
  return ((inputTokens * p.input + outputTokens * p.output) / 1e6) * USD_INR;
}

export async function costBreakdown(db: Db, rescued: number) {
  // Priced from the stored token counts, so calls logged before a price change are counted the same way.
  const byModel = await db
    .select({
      model: llmCalls.model,
      calls: sql<number>`count(*)::int`,
      input: sql<number>`coalesce(sum(${llmCalls.inputTokens}), 0)::int`,
      output: sql<number>`coalesce(sum(${llmCalls.outputTokens}), 0)::int`,
    })
    .from(llmCalls)
    .groupBy(llmCalls.model);
  const [wa] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .where(and(eq(messages.author, "bot"), inArray(sql<string>`${messages.meta}->>'template'`, PAID_TEMPLATES)));

  const llmInr = byModel.reduce((sum, m) => sum + llmCostInr(m.model, m.input, m.output), 0);
  const templates = wa?.n ?? 0;
  const whatsappInr = templates * WHATSAPP_TEMPLATE_INR * (1 + GST);
  const totalInr = llmInr + whatsappInr;
  return {
    llm: { calls: byModel.reduce((n, m) => n + m.calls, 0), inr: llmInr },
    whatsapp: { templates, inr: whatsappInr },
    totalInr,
    perRescueInr: rescued ? totalInr / rescued : null,
    targetInr: TARGET_INR_PER_RESCUE,
  };
}
