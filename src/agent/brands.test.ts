import { describe, expect, it } from "vitest";
import { BrandBook, type BrandRules, DEFAULT_RULES, fitLanguage } from "./brands.js";
import { type ConversationSnapshot, decide } from "./flow.js";
import type { Understanding } from "./nlu/types.js";
import { render } from "./templates.js";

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
const rules = (over: Partial<BrandRules>): BrandRules => ({ ...DEFAULT_RULES, ...over });

describe("brand rules", () => {
  it("loads the shipped config, with defaults for brands it doesn't list", () => {
    const book = BrandBook.load();
    expect(book.rules("Wakefit").actions).not.toContain("rto");
    const other = book.rules("Some New Brand");
    expect(other.actions).toEqual(DEFAULT_RULES.actions);
    expect([...other.languages].sort()).toEqual([...DEFAULT_RULES.languages].sort());
  });

  it("rejects a config with an action the bot doesn't know", () => {
    expect(() => new BrandBook({ default: DEFAULT_RULES, brands: { X: { actions: ["refund" as never] } } })).toThrow();
  });

  it("sends a refusal to the desk when the brand doesn't let the bot return orders", () => {
    const d = decide(conv({ reasonCode: "CUSTOMER_REFUSED" }), u("refuse"), { today: SAT, rules: rules({ actions: ["reattempt", "address", "payment-mode"] }) }, "en");
    expect(d.next.state).toBe("HANDED_TO_OPS");
    expect(d.replies[0]!.key).toBe("handoff");
    expect(d.write).toBeUndefined();
  });

  it("keeps a cash-only brand on cash and offers another day", () => {
    const cashOnly = rules({ actions: ["reattempt", "address", "rto"] });
    const d = decide(conv({ reasonCode: "COD_NOT_READY" }), u("pay_online"), { today: SAT, rules: cashOnly }, "en");
    expect(d.replies[0]!.key).toBe("cash_only");
    expect(d.next.pending).toBeUndefined();
    // and the unclear reply doesn't offer online payment
    const unclear = decide(conv(), u("unclear"), { today: SAT, rules: cashOnly }, "en");
    expect(render(unclear.replies[0]!, "en")).toBe('Sorry, I didn\'t get that. You can reply with a day and time for delivery, a new address, or "return".');
  });

  it("greets by first name only when the brand's tone is friendly", () => {
    const opening = { key: "opening", reason: "CUSTOMER_NOT_REACHABLE", brand: "Plum", amount: 499, firstDay: "Sat, 26 Dec", lastDay: "Tue, 29 Dec", name: "Rahul Singh", offerPrepaid: true } as const;
    expect(render({ ...opening, tone: "friendly" }, "en")).toMatch(/^Hi Rahul, this is Dellivery/);
    expect(render({ ...opening, tone: "formal" }, "en")).toMatch(/^Hello, this is Dellivery/);
    expect(render({ ...opening, tone: "friendly" }, "hinglish")).toMatch(/^Namaste Rahul ji,/);
  });

  it("doesn't offer online payment in a cash-only brand's opening", () => {
    const opening = { key: "opening", reason: "COD_NOT_READY", brand: "Plum", amount: 499, firstDay: "Sat, 26 Dec", lastDay: "Tue, 29 Dec", name: "Rahul", tone: "formal" } as const;
    expect(render({ ...opening, offerPrepaid: true }, "en")).toContain("pay online");
    expect(render({ ...opening, offerPrepaid: false }, "en")).not.toContain("pay online");
  });

  it("answers in a language the brand allows", () => {
    const enHi = rules({ languages: ["en", "hi"] });
    expect(fitLanguage(enHi, "ta")).toBe("en");
    expect(fitLanguage(enHi, "hinglish")).toBe("hi");
    expect(fitLanguage(enHi, "hi")).toBe("hi");
  });
});
