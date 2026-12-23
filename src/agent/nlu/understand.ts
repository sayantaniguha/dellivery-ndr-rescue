import type { LlmContext, LlmExtractor, LlmUsage } from "./gemini.js";
import { type KnownPii, maskPii } from "./pii.js";
import { applyRules, type RuleContext } from "./rules.js";
import type { Understanding } from "./types.js";

export interface UnderstandContext extends RuleContext, LlmContext {
  /** The customer's details from the NDR, masked before the LLM sees the message. */
  pii: KnownPii;
  /** Called for every LLM call, for the cost-per-rescued-shipment metric. */
  onLlmCall?: (usage: LlmUsage & { ok: boolean; error?: string }) => void | Promise<void>;
}

/**
 * Rules first; the LLM only when the rules can't tell the intent. Day and slot found by the
 * rules win over the LLM's, and addresses only ever come from the rules. If the LLM fails or
 * isn't configured, the answer is "unclear" and the bot asks again: it never guesses.
 */
export async function understand(message: string, ctx: UnderstandContext, llm?: LlmExtractor): Promise<Understanding> {
  const rules = applyRules(message, ctx);
  if (rules.intent) return { ...rules, intent: rules.intent, source: "rules" };
  if (!llm) return { ...rules, intent: "unclear", source: "fallback" };

  const masked = maskPii(message, ctx.pii);
  try {
    const { reading, usage } = await llm.read(masked, ctx);
    await ctx.onLlmCall?.({ ...usage, ok: true });
    const result: Understanding = { intent: reading.intent, source: "llm" };
    const dayOffset = rules.dayOffset ?? reading.dayOffset;
    const slot = rules.slot ?? reading.slot;
    const language = rules.language ?? reading.language;
    if (dayOffset !== undefined) result.dayOffset = dayOffset;
    if (slot) result.slot = slot;
    if (language) result.language = language;
    return result;
  } catch (err) {
    await ctx.onLlmCall?.({ model: "unknown", inputTokens: 0, outputTokens: 0, latencyMs: 0, ok: false, error: (err as Error).message });
    return { ...rules, intent: "unclear", source: "fallback" };
  }
}
