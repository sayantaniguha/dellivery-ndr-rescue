import { describe, expect, it } from "vitest";
import { addDays, afterWrite, bookableDates, type ConversationSnapshot, decide } from "./flow.js";
import type { Understanding } from "./nlu/types.js";
import { render } from "./templates.js";

const TUE = "2026-12-22";
const SAT = "2026-12-26";

const conv = (over: Partial<ConversationSnapshot> = {}): ConversationSnapshot => ({
  state: "AWAITING_REPLY",
  reasonCode: "CUSTOMER_NOT_REACHABLE",
  brand: "Plum",
  city: "Pune",
  draft: {},
  unclearCount: 0,
  ...over,
});
const u = (intent: Understanding["intent"], extra: Partial<Understanding> = {}): Understanding => ({ intent, source: "rules", ...extra });

describe("booking window", () => {
  it("is today to 3 days ahead, without Sunday", () => {
    expect(bookableDates(TUE)).toEqual(["2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25"]);
    expect(bookableDates(SAT)).toEqual(["2026-12-26", "2026-12-28", "2026-12-29"]);
  });

  it("asks again for a Sunday or a day too far out, and never writes", () => {
    const sunday = decide(conv(), u("reschedule", { dayOffset: 1, slot: "morning" }), { today: SAT }, "en");
    expect(sunday.replies[0]!.key).toBe("bad_day");
    expect(sunday.write).toBeUndefined();
    const tooFar = decide(conv(), u("reschedule", { dayOffset: 4, slot: "morning" }), { today: TUE }, "en");
    expect(tooFar.replies[0]!.key).toBe("bad_day");
  });
});

describe("decide", () => {
  it("collects a day and a slot, reads them back, and writes only after a yes", () => {
    const a = decide(conv(), u("reschedule", { dayOffset: 1 }), { today: TUE }, "en");
    expect(a.replies[0]!.key).toBe("ask_slot");
    const b = decide(a.next, u("reschedule", { slot: "evening" }), { today: TUE }, "en");
    expect(b.replies[0]).toMatchObject({ key: "confirm_reattempt", date: "2026-12-23", slot: "evening" });
    expect(b.write).toBeUndefined();
    const c = decide(b.next, u("confirm_yes"), { today: TUE }, "en");
    expect(c.write).toEqual({ action: "reattempt", payload: { date: "2026-12-23", slot: "evening" } });
    expect(c.next.state).toBe("WRITING");
  });

  it("asks for the missing address parts and rejects a 5-digit pincode", () => {
    const start = conv({ reasonCode: "ADDRESS_ISSUE" });
    const a = decide(start, u("update_address", { address: { line1: "Flat 4B, Lake View", pincode: "56003" } }), { today: TUE }, "en");
    expect(a.replies[0]).toMatchObject({ key: "bad_pincode", pincode: "56003" });
    const b = decide(a.next, u("update_address", { address: { line1: "Sorry, it is", pincode: "560034" } }), { today: TUE }, "en");
    expect(b.replies[0]).toMatchObject({ key: "ask_address", missing: ["landmark"] });
    const c = decide(b.next, u("update_address", { address: { landmark: "Forum Mall" } }), { today: TUE }, "en");
    // 560034 is a Bengaluru pincode, so the NDR's city (Pune) isn't written with it.
    expect(c.replies[0]).toMatchObject({ key: "confirm_address", line1: "Flat 4B, Lake View", landmark: "Forum Mall", pincode: "560034", city: "Bengaluru" });
  });

  it("writes the city the new address is in", () => {
    const start = conv({ reasonCode: "ADDRESS_ISSUE", city: "Mumbai", pincode: "400013" });
    const address = (a: object) => decide(start, u("update_address", { address: { line1: "12 Gandhi St", landmark: "school", ...a } }), { today: TUE }, "en").replies[0];
    // Named by the customer, it wins.
    expect(address({ pincode: "600040", city: "Chennai" })).toMatchObject({ city: "Chennai" });
    // Same area as the NDR: the NDR's city stays (it may be more exact, like Thane).
    expect(address({ pincode: "400601" })).toMatchObject({ city: "Mumbai" });
    // Another area we know: its city.
    expect(address({ pincode: "600040" })).toMatchObject({ city: "Chennai" });
    // Another area we don't know: the NDR's city, as before.
    expect(address({ pincode: "682001" })).toMatchObject({ city: "Mumbai" });
  });

  it("doesn't take a pincode the TMS says it can't serve", () => {
    const d = decide(
      conv({ reasonCode: "ADDRESS_ISSUE" }),
      u("update_address", { address: { line1: "12 Main St", landmark: "Temple", pincode: "999999" } }),
      { today: TUE, pincodeCheck: { pincode: "999999", valid: true, serviceable: false } },
      "en",
    );
    expect(d.replies[0]!.key).toBe("unserviceable_pincode");

    // "Yes, that's right": they're sure, so the desk takes it.
    expect(decide(d.next, u("confirm_yes"), { today: TUE }, "en").next.state).toBe("HANDED_TO_OPS");

    // The same pincode again goes to the desk too; a different one that we serve carries on.
    const again = { today: TUE, pincodeCheck: { pincode: "999999", valid: true, serviceable: false } };
    expect(decide(d.next, u("update_address", { address: { pincode: "999999" } }), again, "en").next.state).toBe("HANDED_TO_OPS");
    const fixed = decide(d.next, u("update_address", { address: { pincode: "560034" } }), { today: TUE, pincodeCheck: { pincode: "560034", valid: true, serviceable: true } }, "en");
    expect(fixed.replies[0]).toMatchObject({ key: "confirm_address", pincode: "560034" });
    expect(decide(fixed.next, u("confirm_yes"), { today: TUE }, "en").write?.action).toBe("address");
  });

  it("hands an address to the desk when replies stop adding anything", () => {
    const a = decide(conv({ reasonCode: "ADDRESS_ISSUE" }), u("update_address", { address: { line1: "12 Gandhi St", pincode: "600040" } }), { today: TUE }, "en");
    expect(a.replies[0]).toMatchObject({ key: "ask_address", missing: ["landmark"] });
    const b = decide(a.next, u("confirm_yes"), { today: TUE }, "en");
    expect(b.replies[0]).toMatchObject({ key: "ask_address", missing: ["landmark"] });
    const c = decide(b.next, u("confirm_yes"), { today: TUE }, "en");
    expect(c.replies[0]!.key).toBe("ask_address");
    expect(decide(c.next, u("confirm_yes"), { today: TUE }, "en").next.state).toBe("HANDED_TO_OPS");
  });

  it("opts out on STOP from any state and stays silent afterwards", () => {
    const a = decide(conv({ state: "RESOLVED" }), u("stop"), { today: TUE }, "en");
    expect(a.write?.action).toBe("opt-out");
    expect(a.next.state).toBe("OPTED_OUT");
    expect(decide(a.next, u("reschedule", { dayOffset: 1, slot: "morning" }), { today: TUE }, "en").replies).toEqual([]);
  });

  it("closes politely on abuse and never promises a discount", () => {
    expect(decide(conv(), u("abuse"), { today: TUE }, "en").next.state).toBe("CLOSED_POLITELY");
    const d = decide(conv(), u("ask_discount"), { today: TUE }, "en");
    expect(d.replies[0]!.key).toBe("no_discount");
    expect(d.write).toBeUndefined();
  });

  it("confirms a refusal once before returning the parcel", () => {
    const a = decide(conv({ reasonCode: "CUSTOMER_REFUSED" }), u("refuse"), { today: TUE }, "en");
    expect(a.replies[0]!.key).toBe("confirm_rto");
    expect(decide(a.next, u("confirm_yes"), { today: TUE }, "en").write?.action).toBe("rto");
    // "No, don't send it back": they want it after all.
    expect(decide(a.next, u("confirm_no"), { today: TUE }, "en").replies[0]!.key).toBe("ask_day");
  });

  it("takes a reply that asks for the same thing as a yes", () => {
    // "Haan, wapas bhej do" after "Shall we return it?"
    const rto = decide(conv({ reasonCode: "CUSTOMER_REFUSED" }), u("refuse"), { today: TUE }, "en");
    expect(decide(rto.next, u("refuse"), { today: TUE }, "en").write?.action).toBe("rto");
    // "Yes, tomorrow evening is fine" repeats what we read back...
    const slot = decide(conv(), u("reschedule", { dayOffset: 1, slot: "evening" }), { today: TUE }, "en");
    expect(decide(slot.next, u("reschedule", { dayOffset: 1, slot: "evening" }), { today: TUE }, "en").write?.action).toBe("reattempt");
    // ...while "make it morning" is a change, read back again before writing.
    const changed = decide(slot.next, u("reschedule", { slot: "morning" }), { today: TUE }, "en");
    expect(changed.write).toBeUndefined();
    expect(changed.replies[0]).toMatchObject({ key: "confirm_reattempt", slot: "morning" });
  });

  it("hands over to a person after three replies it can't read", () => {
    let c = conv();
    const keys: string[] = [];
    for (let i = 0; i < 3; i++) {
      const d = decide(c, u("unclear"), { today: TUE }, "en");
      keys.push(d.replies[0]!.key);
      c = d.next;
    }
    expect(keys).toEqual(["unclear", "unclear", "handoff"]);
    expect(c.state).toBe("HANDED_TO_OPS");
  });
});

describe("afterWrite", () => {
  const write = { action: "reattempt" as const, payload: { date: addDays(TUE, 1), slot: "morning" as const } };

  it("asks for a new day when the TMS rejects the date", () => {
    const r = afterWrite(conv({ state: "WRITING" }), write, { ok: false, kind: "rejected", code: "BAD_DATE" }, { today: TUE }, "en");
    expect(r.replies[0]!.key).toBe("bad_day");
    expect(r.next.state).toBe("COLLECTING");
  });

  it("says it's still updating when the TMS doesn't answer", () => {
    const r = afterWrite(conv({ state: "WRITING" }), write, { ok: false, kind: "pending" }, { today: TUE }, "en");
    expect(r.replies[0]!.key).toBe("write_pending");
    expect(r.next.state).toBe("WRITING");
  });
});

describe("templates", () => {
  it("renders every language without leftover placeholders", () => {
    for (const lang of ["en", "hinglish", "hi", "ta"] as const) {
      const text = render({ key: "confirm_reattempt", date: "2026-12-24", slot: "evening" }, lang);
      expect(text).toMatch(/24/);
      expect(text).not.toMatch(/undefined|\$\{/);
    }
    expect(render({ key: "confirm_reattempt", date: "2026-12-24", slot: "evening" }, "hi")).toContain("गुरुवार");
    expect(render({ key: "confirm_reattempt", date: "2026-12-24", slot: "evening" }, "ta")).toContain("வியாழன்");
  });

  it("asks for missing address parts in plain English", () => {
    expect(render({ key: "ask_address", missing: ["landmark"] }, "en")).toBe("Thanks. Please also send a nearby landmark.");
    expect(render({ key: "ask_address", missing: ["pincode"] }, "en")).toBe("Thanks. Please also send the 6-digit pincode.");
  });
});
