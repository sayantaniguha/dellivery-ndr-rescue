import { z } from "zod";
import { slots } from "../../tms/types.js";
import { type Intent, intents, type Language, languages } from "./types.js";

// Gemini reads a message only when the rules couldn't. It gets the masked text and returns
// structured fields; it never writes replies and never decides an action.

export interface LlmContext {
  /** The NDR's reason code, e.g. COD_NOT_READY. */
  reasonCode: string;
  /** What the bot last asked, so "yes" or "kal" can be read in context. */
  lastQuestion?: string;
}

export interface LlmReading {
  intent: Intent;
  dayOffset?: number;
  slot?: (typeof slots)[number];
  language?: Language;
}

export interface LlmUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}

export interface LlmExtractor {
  read(maskedMessage: string, ctx: LlmContext): Promise<{ reading: LlmReading; usage: LlmUsage }>;
}

const SYSTEM = `You read one WhatsApp message from an Indian customer whose cash-on-delivery parcel could not be delivered. You only classify it. You never reply.
The message may be English, Hindi (Devanagari), Hinglish (Hindi in Latin letters) or Tamil, with typos.
Personal details are masked as <NAME>, <PHONE>, <ADDRESS>, <HOUSE>, <NUMBER>.

intent, pick one:
- reschedule: wants the parcel delivered, maybe naming a day or time
- update_address: gives or corrects an address, house number, landmark or pincode
- pay_online: has no cash, or wants to pay by UPI, card or a payment link
- refuse: did not order it, does not want it any more, wants it cancelled or returned
- confirm_yes / confirm_no: agrees or disagrees with what the bot just asked
- stop: asks not to be messaged again
- abuse: insults or swears
- ask_discount: asks for a discount, refund, cashback or free delivery
- off_topic: anything unrelated to this delivery
- unclear: can't tell

day_offset: days from today the customer wants delivery (0 today, 1 tomorrow, 2 day after tomorrow), or null. "kal" means tomorrow here.
slot: morning, afternoon or evening if a time of day is given, else null.
language: en, hi, hinglish or ta.`;

const responseSchema = {
  type: "OBJECT",
  properties: {
    intent: { type: "STRING", enum: [...intents] },
    day_offset: { type: "INTEGER", nullable: true },
    slot: { type: "STRING", enum: [...slots], nullable: true },
    language: { type: "STRING", enum: [...languages] },
  },
  required: ["intent", "day_offset", "slot", "language"],
};

const outputSchema = z.object({
  intent: z.enum(intents),
  day_offset: z.number().int().nullable().optional(),
  slot: z.enum(slots).nullable().optional(),
  language: z.enum(languages).optional(),
});

const apiResponseSchema = z.object({
  candidates: z.array(z.object({ content: z.object({ parts: z.array(z.object({ text: z.string() })) }) })).min(1),
  usageMetadata: z
    .object({ promptTokenCount: z.number().optional(), candidatesTokenCount: z.number().optional(), thoughtsTokenCount: z.number().optional() })
    .optional(),
});

export interface GeminiOptions {
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  baseUrl?: string;
}

export class GeminiExtractor implements LlmExtractor {
  constructor(private readonly opts: GeminiOptions) {}

  async read(maskedMessage: string, ctx: LlmContext): Promise<{ reading: LlmReading; usage: LlmUsage }> {
    const prompt = [
      `Failure reason: ${ctx.reasonCode}`,
      ctx.lastQuestion ? `The bot last asked: ${ctx.lastQuestion}` : undefined,
      `Customer message: ${maskedMessage}`,
    ]
      .filter(Boolean)
      .join("\n");

    const started = Date.now();
    const res = await this.post({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema },
    });

    const api = apiResponseSchema.parse(res);
    const out = outputSchema.parse(JSON.parse(api.candidates[0]!.content.parts.map((p) => p.text).join("")));
    const reading: LlmReading = { intent: out.intent };
    // Only offsets inside the booking window mean anything; the flow asks again otherwise.
    if (out.day_offset !== null && out.day_offset !== undefined && out.day_offset >= 0 && out.day_offset <= 7) {
      reading.dayOffset = out.day_offset;
    }
    if (out.slot) reading.slot = out.slot;
    if (out.language) reading.language = out.language;

    return {
      reading,
      usage: {
        model: this.opts.model,
        inputTokens: api.usageMetadata?.promptTokenCount ?? 0,
        // Thinking tokens are billed at the output rate.
        outputTokens: (api.usageMetadata?.candidatesTokenCount ?? 0) + (api.usageMetadata?.thoughtsTokenCount ?? 0),
        latencyMs: Date.now() - started,
      },
    };
  }

  /** One retry on 429/5xx: the free tier sometimes answers 503 "high demand". */
  private async post(body: unknown, attempt = 1): Promise<unknown> {
    const base = this.opts.baseUrl ?? "https://generativelanguage.googleapis.com";
    const res = await (this.opts.fetch ?? fetch)(`${base}/v1beta/models/${this.opts.model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": this.opts.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 8_000),
    });
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt === 1) {
      await new Promise((r) => setTimeout(r, 1_000));
      return this.post(body, 2);
    }
    throw new Error(`Gemini returned ${res.status}`);
  }
}
