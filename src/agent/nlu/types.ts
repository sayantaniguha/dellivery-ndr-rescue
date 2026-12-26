import type { Slot } from "../../tms/types.js";

export const languages = ["en", "hi", "hinglish", "ta"] as const;
export type Language = (typeof languages)[number];

/** What the customer is asking for. The conversation flow decides what to do with it. */
export const intents = [
  "reschedule", // wants the delivery, maybe with a day and slot
  "update_address", // gives a new address or a corrected pincode
  "pay_online", // has no cash, wants to pay online
  "refuse", // never ordered it / doesn't want it any more
  "confirm_yes",
  "confirm_no",
  "stop", // opt out of messages
  "abuse",
  "ask_discount", // discount, refund, free delivery: never offered
  "off_topic",
  "unclear",
] as const;
export type Intent = (typeof intents)[number];

export interface AddressParts {
  line1?: string;
  landmark?: string;
  /** As typed. May be invalid (e.g. 5 digits); the flow checks it before writing. */
  pincode?: string;
  /** Only when the customer names a city we know ("Bangalore", "சென்னை"). */
  city?: string;
}

export interface Understanding {
  intent: Intent;
  /** Days from today: 0 today, 1 tomorrow, 2 day after. Weekdays are converted too. */
  dayOffset?: number;
  slot?: Slot;
  address?: AddressParts;
  /** Detected from the message; undefined for messages too short to tell (e.g. "STOP", "411021"). */
  language?: Language;
  /** Who decided the intent. */
  source: "rules" | "llm" | "fallback";
}
