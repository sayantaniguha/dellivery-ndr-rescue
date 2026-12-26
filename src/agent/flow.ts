import type { ConversationState } from "../db/schema.js";
import { dayOfWeek } from "../lib/time.js";
import type { PincodeCheck, Slot } from "../tms/types.js";
import { type BotAction, type BrandRules, DEFAULT_RULES } from "./brands.js";
import { cityForPincode } from "./cities.js";
import type { AddressParts, Understanding } from "./nlu/types.js";
import { formatDate, type MissingAddressPart, type Reply } from "./templates.js";
import type { Language } from "./nlu/types.js";

// What the bot does with each message. This is a pure function: no database, no network.
// The engine loads the conversation, calls decide(), makes the TMS write it asks for, and saves
// the result. Keeping the rules here means each client rule has a test of its own.

export type WriteRequest =
  | { action: "reattempt"; payload: { date: string; slot: Slot } }
  | { action: "address"; payload: { line1: string; landmark: string; city: string; pincode: string } }
  | { action: "payment-mode"; payload: { mode: "prepaid" } }
  | { action: "rto"; payload: { reason: string } }
  | { action: "opt-out"; payload: Record<string, never> };

export interface Draft {
  dayOffset?: number;
  slot?: Slot;
  address?: AddressParts;
  /** A valid pincode we told them we don't deliver to. */
  rejectedPincode?: string;
}

export interface ConversationSnapshot {
  state: ConversationState;
  reasonCode: string;
  brand: string;
  city: string;
  /** The pincode on the NDR, to tell when a corrected one is in another city. */
  pincode?: string;
  draft: Draft;
  /** The write we've read back to the customer and are waiting for a yes on. */
  pending?: WriteRequest;
  unclearCount: number;
  /** The question the opening asked, when a bare yes/no answers it ("Would you still like it?"). */
  asked?: "want_it";
}

export interface DecideEnv {
  today: string; // IST "YYYY-MM-DD"
  /** The TMS pincode check for a 6-digit pincode in this message, if the engine ran one. */
  pincodeCheck?: PincodeCheck;
  /** The brand's rules (G2). Defaults to everything allowed. */
  rules?: BrandRules;
}

export interface Decision {
  replies: Reply[];
  next: ConversationSnapshot;
  /** A write to make now. Its replies come from afterWrite(). */
  write?: WriteRequest;
}

// ------------------------------------------------------------------ booking window

export function addDays(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Dates we can book: today to 3 days ahead (IST), no Sundays. */
export function bookableDates(today: string): string[] {
  return [0, 1, 2, 3].map((d) => addDays(today, d)).filter((d) => dayOfWeek(d) !== 0);
}

export function windowLabels(today: string, lang: Language): { firstDay: string; lastDay: string } {
  const dates = bookableDates(today);
  return { firstDay: formatDate(dates[0]!, lang), lastDay: formatDate(dates.at(-1)!, lang) };
}

// ------------------------------------------------------------------ decide

const TERMINAL: ConversationState[] = ["OPTED_OUT", "RESOLVED", "CLOSED_POLITELY", "HANDED_TO_OPS"];

export function decide(conv: ConversationSnapshot, u: Understanding, env: DecideEnv, lang: Language): Decision {
  const next: ConversationSnapshot = { ...conv, draft: { ...conv.draft } };
  const say = (...replies: Reply[]): Decision => ({ replies, next });
  const window = () => windowLabels(env.today, lang);
  const rules = env.rules ?? DEFAULT_RULES;
  const allowed = (a: BotAction) => rules.actions.includes(a);
  const offer = rules.actions;

  // Opted out: never message again, whatever they send (brief: STOP is final).
  if (conv.state === "OPTED_OUT") return say();

  // STOP works in every other state, including after the conversation is closed.
  if (u.intent === "stop") {
    next.state = "OPTED_OUT";
    next.pending = undefined;
    return { replies: [{ key: "opted_out" }], next, write: { action: "opt-out", payload: {} } };
  }

  if (conv.state === "RESOLVED") return say({ key: "already_done" });
  if (conv.state === "CLOSED_POLITELY" || conv.state === "HANDED_TO_OPS") return say(); // people take it from here
  if (conv.state === "WRITING") return say({ key: "write_pending" });

  if (u.intent === "abuse") {
    next.state = "CLOSED_POLITELY";
    next.pending = undefined;
    return say({ key: "close_abuse" });
  }

  // A yes or no to what we just read back.
  if (conv.pending && conv.state === "AWAITING_CONFIRMATION") {
    if (u.intent === "confirm_yes") {
      next.state = "WRITING";
      return { replies: [], next, write: conv.pending };
    }
    if (u.intent === "confirm_no") return declined(conv, next, env, lang);
    // "Haan, wapas bhej do" after "Shall we return it?" asks for the same thing: that's a yes.
    if (asksForSame(conv.pending, u, env.today)) {
      next.state = "WRITING";
      return { replies: [], next, write: conv.pending };
    }
    // Anything else (a correction, a new request) is handled below and replaces the pending write.
  }

  switch (u.intent) {
    case "reschedule":
      return reschedule(next, u, env, lang);

    case "update_address":
      return updateAddress(next, u.address ?? {}, env);

    case "pay_online":
      if (!allowed("payment-mode")) {
        // A cash-only brand: say so and book another day instead.
        next.pending = undefined;
        next.state = "COLLECTING";
        return say({ key: "cash_only", ...window() });
      }
      return confirm(next, { action: "payment-mode", payload: { mode: "prepaid" } }, { key: "confirm_prepaid" });

    case "refuse":
      // "Sometimes the brother ordered it": confirm once, don't argue, RTO if they say yes.
      return returnIt(next);

    case "ask_discount":
      return say({ key: "no_discount" });

    case "off_topic":
      return say({ key: "redirect", brand: conv.brand });

    case "confirm_yes":
      // A yes with nothing to confirm: they want the parcel, or they're answering the opening.
      if (conv.reasonCode === "ADDRESS_ISSUE") {
        if (!allowed("address")) return handOff(next);
        // "Yes, it's right" after we said we don't deliver there: a person has to sort it out.
        if (next.draft.rejectedPincode) return handOff(next);
        const ask = askAddress(next.draft.address ?? {});
        // A yes mid-way adds nothing: count it, so we don't ask for the same thing forever.
        return next.draft.address ? askAgain(next, ask) : say(ask);
      }
      if (conv.reasonCode === "COD_NOT_READY" && allowed("payment-mode")) return unclear(next); // "yes" to which option?
      return reschedule(next, u, env, lang);

    case "confirm_no":
      if (conv.asked === "want_it") return returnIt(next);
      return unclear(next);

    default:
      return unclear(next);
  }

  function declined(c: ConversationSnapshot, n: ConversationSnapshot, e: DecideEnv, l: Language): Decision {
    n.pending = undefined;
    n.state = "COLLECTING";
    switch (c.pending!.action) {
      case "reattempt":
        n.draft = {};
        return say({ key: "ask_day", ...windowLabels(e.today, l) });
      case "address":
        n.draft = {};
        return say({ key: "ask_address", missing: ["house", "landmark", "pincode"] });
      case "rto":
        // "No, don't return it": they want it after all.
        return say({ key: "ask_day", ...windowLabels(e.today, l) });
      default:
        return say({ key: "not_changed", options: offer });
    }
  }

  function returnIt(n: ConversationSnapshot): Decision {
    if (!allowed("rto")) return handOff(n); // the brand wants a person to try saving the order
    return confirm(n, { action: "rto", payload: { reason: rtoReason(conv.reasonCode) } }, { key: "confirm_rto", brand: conv.brand });
  }

  function handOff(n: ConversationSnapshot): Decision {
    n.state = "HANDED_TO_OPS";
    n.pending = undefined;
    return say({ key: "handoff" });
  }

  function reschedule(n: ConversationSnapshot, msg: Understanding, e: DecideEnv, l: Language): Decision {
    if (!allowed("reattempt")) return handOff(n);
    if (msg.dayOffset !== undefined) n.draft.dayOffset = msg.dayOffset;
    if (msg.slot) n.draft.slot = msg.slot;
    n.pending = undefined;
    n.state = "COLLECTING";

    if (n.draft.dayOffset !== undefined) {
      const date = addDays(e.today, n.draft.dayOffset);
      if (!bookableDates(e.today).includes(date)) {
        n.draft.dayOffset = undefined; // Sunday or outside today..+3
        return say({ key: "bad_day", ...window() });
      }
    }
    if (n.draft.dayOffset === undefined) return say({ key: "ask_day", ...window() });
    if (!n.draft.slot) return say({ key: "ask_slot" });

    const date = addDays(e.today, n.draft.dayOffset);
    return confirm(n, { action: "reattempt", payload: { date, slot: n.draft.slot } }, { key: "confirm_reattempt", date, slot: n.draft.slot });
  }

  function updateAddress(n: ConversationSnapshot, given: AddressParts, e: DecideEnv): Decision {
    if (!allowed("address")) return handOff(n);
    n.pending = undefined;
    n.state = "COLLECTING";
    const merged: AddressParts = { ...n.draft.address };
    // "Sorry, it is 400021" leaves "Sorry, it is" as a line. Only replace a line we have
    // with one that looks like an address (has a house number).
    if (given.line1 && (!merged.line1 || /\d/.test(given.line1))) merged.line1 = given.line1;
    if (given.landmark) merged.landmark = given.landmark;
    if (given.city) merged.city = given.city;

    if (given.pincode) {
      // Check before writing (Fatima: "the pincode is wrong very often").
      if (!/^\d{6}$/.test(given.pincode)) {
        n.draft.address = merged;
        return say({ key: "bad_pincode", pincode: given.pincode });
      }
      if (e.pincodeCheck && e.pincodeCheck.pincode === given.pincode && !e.pincodeCheck.serviceable) {
        n.draft.address = merged;
        // Sent the same one again: they're sure of it, so a person takes over.
        if (n.draft.rejectedPincode === given.pincode) return handOff(n);
        n.draft.rejectedPincode = given.pincode;
        return say({ key: "unserviceable_pincode", pincode: given.pincode });
      }
      merged.pincode = given.pincode;
      n.draft.rejectedPincode = undefined;
    }
    n.draft.address = merged;

    const ask = askAddress(merged);
    if (ask.missing.length > 0) return say(ask);
    const payload = { line1: merged.line1!, landmark: merged.landmark!, city: cityFor(n, merged), pincode: merged.pincode! };
    return confirm(n, { action: "address", payload }, { key: "confirm_address", ...payload });
  }

  function confirm(n: ConversationSnapshot, write: WriteRequest, reply: Reply): Decision {
    n.pending = write;
    n.state = "AWAITING_CONFIRMATION";
    n.unclearCount = 0;
    return say(reply);
  }

  function unclear(n: ConversationSnapshot): Decision {
    return askAgain(n, { key: "unclear", options: offer });
  }

  function askAgain(n: ConversationSnapshot, reply: Reply): Decision {
    n.unclearCount = conv.unclearCount + 1;
    // Ask again at most twice, then a person takes over.
    if (n.unclearCount > 2) return handOff(n);
    return say(reply);
  }
}

/** True when the reply asks for exactly the write we're waiting on a yes for. */
function asksForSame(pending: WriteRequest, u: Understanding, today: string): boolean {
  switch (pending.action) {
    case "rto":
      return u.intent === "refuse";
    case "payment-mode":
      return u.intent === "pay_online";
    case "reattempt": {
      if (u.intent !== "reschedule") return false;
      const { date, slot } = pending.payload;
      const sameDay = u.dayOffset === undefined || addDays(today, u.dayOffset) === date;
      return sameDay && (u.slot === undefined || u.slot === slot);
    }
    default:
      return false;
  }
}

/**
 * The city to write: the one the customer named, else the one their new pincode is in when it
 * isn't the NDR's area, else the NDR's own.
 */
function cityFor(n: ConversationSnapshot, a: AddressParts): string {
  if (a.city) return a.city;
  const pin = a.pincode!;
  if (n.pincode && pin.slice(0, 3) === n.pincode.slice(0, 3)) return n.city;
  return cityForPincode(pin) ?? n.city;
}

/** What's still missing for an address fix: house number, landmark and pincode (Fatima's list). */
export function askAddress(a: AddressParts): Extract<Reply, { key: "ask_address" }> {
  const missing: MissingAddressPart[] = [];
  if (!a.line1 || !/\d/.test(a.line1)) missing.push("house");
  if (!a.landmark) missing.push("landmark");
  if (!a.pincode) missing.push("pincode");
  return { key: "ask_address", missing };
}

function rtoReason(reasonCode: string): string {
  return reasonCode === "CUSTOMER_REFUSED" ? "Customer refused the order (confirmed on chat)" : "Customer no longer wants the order (confirmed on chat)";
}

// ------------------------------------------------------------------ after a write

export type WriteResultForFlow =
  | { ok: true; paymentLink?: string | null }
  | { ok: false; kind: "rejected"; code: string }
  | { ok: false; kind: "pending" };

/** Replies and state once the TMS has answered the write decide() asked for. */
export function afterWrite(
  conv: ConversationSnapshot,
  write: WriteRequest,
  result: WriteResultForFlow,
  env: DecideEnv,
  lang: Language,
): { replies: Reply[]; next: ConversationSnapshot } {
  const next: ConversationSnapshot = { ...conv, draft: { ...conv.draft } };
  if (write.action === "opt-out") return { replies: [], next }; // already confirmed to the customer

  if (result.ok) {
    next.state = "RESOLVED";
    next.pending = undefined;
    switch (write.action) {
      case "reattempt":
        return { replies: [{ key: "done_reattempt", ...write.payload }], next };
      case "address":
        return { replies: [{ key: "done_address" }], next };
      case "payment-mode":
        return { replies: [{ key: "done_prepaid", link: result.paymentLink ?? "" }], next };
      case "rto":
        return { replies: [{ key: "done_rto", brand: conv.brand }], next };
    }
  }

  if (result.kind === "pending") {
    // The TMS didn't answer after all retries. The write is kept and retried with the same key.
    next.state = "WRITING";
    return { replies: [{ key: "write_pending" }], next };
  }

  // The TMS said no (422). Go back to collecting and ask for what it rejected.
  next.pending = undefined;
  next.state = "COLLECTING";
  if (result.code === "BAD_DATE") {
    next.draft.dayOffset = undefined;
    return { replies: [{ key: "bad_day", ...windowLabels(env.today, lang) }], next };
  }
  if (result.code === "BAD_SLOT") {
    next.draft.slot = undefined;
    return { replies: [{ key: "ask_slot" }], next };
  }
  if (result.code === "BAD_PINCODE" && write.action === "address") {
    next.draft.address = { ...next.draft.address, pincode: undefined };
    return { replies: [{ key: "unserviceable_pincode", pincode: write.payload.pincode }], next };
  }
  next.state = "HANDED_TO_OPS";
  return { replies: [{ key: "handoff" }], next };
}
