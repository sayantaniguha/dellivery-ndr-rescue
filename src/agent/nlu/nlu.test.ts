import { describe, expect, it } from "vitest";
import type { LlmContext, LlmExtractor, LlmReading } from "./gemini.js";
import { maskPii } from "./pii.js";
import { applyRules, detectLanguage } from "./rules.js";
import { understand } from "./understand.js";

const ctx = { today: "2026-12-22" }; // a Tuesday
const rules = (text: string, city?: string) => applyRules(text, { ...ctx, city });

describe("rules: the traps in the sample data", () => {
  it("tells STOP apart from abuse that happens to say stop", () => {
    expect(rules("STOP").intent).toBe("stop");
    expect(rules("stop bhejna band karo").intent).toBe("stop");
    expect(rules("You people are useless idiots, stop wasting my time").intent).toBe("abuse");
  });

  it("catches opt-outs, discounts and refusals without the LLM, in case it's down", () => {
    expect(rules("STOP!!").intent).toBe("stop");
    expect(rules("please stop contacting me").intent).toBe("stop");
    expect(rules("kuch kam kar do price mein").intent).toBe("ask_discount");
    expect(rules("डिस्काउंट मिलेगा?").intent).toBe("ask_discount");
    expect(rules("give me 100 rupees off").intent).toBe("ask_discount");
    expect(rules("not needed anymore, return to sender").intent).toBe("refuse");
    expect(rules("முட்டாள்தனமான சேவை").intent).toBe("abuse");
    expect(rules("I don't need COD, send the payment link").intent).toBe("pay_online");
  });

  it("reads 'don't want it, send it back' as a refusal, not an opt-out", () => {
    expect(rules("இனி வேண்டாம், திருப்பி அனுப்புங்கள்.").intent).toBe("refuse");
    expect(rules("parcel mat bhejo").intent).not.toBe("stop");
  });

  it("reads 'yes I want it, tomorrow evening' as a reschedule, not a plain yes", () => {
    expect(rules("Haan chahiye. kal shaam mein aa jao bhaiya")).toMatchObject({ intent: "reschedule", dayOffset: 1, slot: "evening" });
    expect(rules("Yes I want it. day after tomorrow afternoon works")).toMatchObject({ intent: "reschedule", dayOffset: 2, slot: "afternoon" });
  });

  it("doesn't take a day word alone as a delivery request", () => {
    expect(rules("Aaj match kaun jeeta?").intent).toBe("off_topic");
    expect(rules("இன்னைக்கு மழை வருமா?").intent).toBeUndefined(); // left to the LLM
    expect(rules("kal").intent).toBe("reschedule");
  });

  it("leaves a long message with 'nahi' to the LLM instead of calling it a no", () => {
    expect(rules("nahi galat hai").intent).toBe("confirm_no");
    expect(rules("Main ghar pe nahi tha, kuch aur baat karni hai").intent).toBeUndefined();
  });
});

describe("rules: days and slots", () => {
  it("handles each language, longest phrase first", () => {
    expect(rules("परसों सुबह आ जाइए")).toMatchObject({ dayOffset: 2, slot: "morning" });
    expect(rules("நாளை மறுநாள் மாலை வாருங்கள்")).toMatchObject({ dayOffset: 2, slot: "evening" });
    expect(rules("நாளைக்கு சாயங்காலம் கொண்டு வாங்க")).toMatchObject({ dayOffset: 1, slot: "evening" });
    expect(rules("kl dopahar ko bhej do")).toMatchObject({ dayOffset: 1, slot: "afternoon" });
  });

  it("turns weekdays, dates and clock times into an offset and a slot", () => {
    expect(rules("deliver on Thursday").dayOffset).toBe(2);
    expect(rules("can you come on the 24th").dayOffset).toBe(2);
    expect(rules("deliver 25 dec").dayOffset).toBe(3);
    expect(rules("come at 6 pm").slot).toBe("evening");
    expect(rules("come at 10am").slot).toBe("morning");
  });

  it("doesn't find 'kal' inside another word", () => {
    expect(rules("I live in Kalyan").dayOffset).toBeUndefined();
  });
});

describe("rules: addresses", () => {
  it("splits line, landmark and pincode", () => {
    expect(rules("The address is wrong. It is Flat 302, Shanti Apartments, Sector 21, near SBI ATM, pincode 560038").address).toEqual({
      line1: "Flat 302, Shanti Apartments, Sector 21",
      landmark: "SBI ATM",
      pincode: "560038",
    });
    expect(rules("पता गलत है। Plot 9, Lane 4, Shivaji Colony, Reliance Fresh के पास, पिनकोड 110016").address).toEqual({
      line1: "Plot 9, Lane 4, Shivaji Colony",
      landmark: "Reliance Fresh",
      pincode: "110016",
    });
  });

  it("keeps a wrong pincode as typed so the flow can reject it", () => {
    expect(rules("Address galat hai. B-17, Green Park Extension, SBI ATM ke paas, pincode 11001").address?.pincode).toBe("11001");
  });

  it("takes a city out of the address line, in any script", () => {
    expect(rules("12, காந்தி தெரு, அண்ணா நகர், சென்னை 600040, பள்ளி அருகில்").address).toEqual({
      line1: "12, காந்தி தெரு, அண்ணா நகர்",
      landmark: "பள்ளி",
      city: "Chennai",
      pincode: "600040",
    });
    expect(rules("B-204, Sunshine Apartments, MG Road, Bangalore 560001, near the metro").address).toMatchObject({ city: "Bengaluru", line1: "B-204, Sunshine Apartments, MG Road" });
  });

  it("takes a pincode-only reply as a correction", () => {
    expect(rules("Sorry, 411021 hai")).toMatchObject({ intent: "update_address", address: { pincode: "411021" } });
  });

  it("doesn't mistake a house number or a phone number for a pincode", () => {
    expect(rules("B-17, Green Park, near the temple").address?.pincode).toBeUndefined();
    expect(rules("call me on 9876543210").address).toBeUndefined();
  });
});

describe("detectLanguage", () => {
  it("uses the script first, then Hinglish words", () => {
    expect(detectLanguage("ஆம், சரி")).toBe("ta");
    expect(detectLanguage("हाँ, सही है")).toBe("hi");
    expect(detectLanguage("Haan sahi hai")).toBe("hinglish");
    expect(detectLanguage("Yes, correct")).toBe("en");
    expect(detectLanguage("STOP")).toBeUndefined();
  });
});

describe("maskPii", () => {
  it("masks phone numbers, pincodes, house numbers and the customer's own details", () => {
    const masked = maskPii("I am Priya Sharma, 9876543210, Flat 302, Shanti Apartments, Pune 411001", {
      name: "Priya Sharma",
      address: { line1: "Flat 302, Shanti Apartments", city: "Pune", pincode: "411001" },
    });
    for (const leaked of ["Priya", "Sharma", "9876543210", "302", "Shanti", "Pune", "411001"]) {
      expect(masked).not.toContain(leaked);
    }
    expect(masked).toContain("<NAME>");
    expect(masked).toContain("<PHONE>");
  });

  it("leaves ordinary messages alone", () => {
    expect(maskPii("tomorrow evening please", { name: "Priya Sharma" })).toBe("tomorrow evening please");
    expect(maskPii("parso shaam 5 baje")).toBe("parso shaam 5 baje");
  });
});

describe("understand", () => {
  class FakeLlm implements LlmExtractor {
    seen: string[] = [];
    constructor(private readonly reply: LlmReading | Error) {}
    async read(masked: string, _ctx: LlmContext) {
      this.seen.push(masked);
      if (this.reply instanceof Error) throw this.reply;
      return { reading: this.reply, usage: { model: "fake", inputTokens: 10, outputTokens: 5, latencyMs: 1 } };
    }
  }
  const base = { ...ctx, reasonCode: "CUSTOMER_NOT_REACHABLE", pii: { name: "Priya Sharma", phone: "9876543210" } };

  it("doesn't call the LLM when the rules are sure", async () => {
    const llm = new FakeLlm({ intent: "off_topic" });
    const u = await understand("Haan sahi hai", base, llm);
    expect(u).toMatchObject({ intent: "confirm_yes", source: "rules" });
    expect(llm.seen).toHaveLength(0);
  });

  it("sends only masked text to the LLM", async () => {
    const llm = new FakeLlm({ intent: "refuse" });
    await understand("Priya here, ring 9876543210, no idea who bought this thing", base, llm);
    expect(llm.seen[0]).not.toMatch(/Priya|9876543210/);
  });

  it("keeps the rules' day over the LLM's", async () => {
    const llm = new FakeLlm({ intent: "reschedule", dayOffset: 3 });
    const u = await understand("could the courier come back tomorrow maybe", base, llm);
    expect(u).toMatchObject({ intent: "reschedule", dayOffset: 1, source: "llm" });
  });

  it("answers 'unclear' when the LLM fails, and records the failed call", async () => {
    const calls: boolean[] = [];
    const u = await understand("hmm what about the thing", { ...base, onLlmCall: (c) => void calls.push(c.ok) }, new FakeLlm(new Error("503")));
    expect(u).toMatchObject({ intent: "unclear", source: "fallback" });
    expect(calls).toEqual([false]);
  });
});
