import { readFileSync } from "node:fs";
import { z } from "zod";
import { type Language, languages } from "./nlu/types.js";

// Per-brand rules (G2): how the bot greets, what it may do on its own, and which languages the
// brand has approved messages in. Anything a brand hasn't allowed goes to the desk.

export const BOT_ACTIONS = ["reattempt", "address", "payment-mode", "rto"] as const;
export type BotAction = (typeof BOT_ACTIONS)[number];

const rulesSchema = z.object({
  /** friendly: greets the customer by first name. formal: no name. */
  tone: z.enum(["friendly", "formal"]),
  actions: z.array(z.enum(BOT_ACTIONS)).min(1),
  /** The first one is used when the customer's language isn't on the list. */
  languages: z.array(z.enum(languages)).min(1),
});
export type BrandRules = z.infer<typeof rulesSchema>;

const fileSchema = z.object({
  default: rulesSchema,
  brands: z.record(z.string(), rulesSchema.partial()),
});
export type BrandFile = z.infer<typeof fileSchema>;

export const DEFAULT_RULES: BrandRules = { tone: "friendly", actions: [...BOT_ACTIONS], languages: [...languages] };

export class BrandBook {
  private readonly file: BrandFile;

  constructor(file: BrandFile = { default: DEFAULT_RULES, brands: {} }) {
    this.file = fileSchema.parse(file);
  }

  static load(path: URL | string = new URL("../../config/brands.json", import.meta.url)): BrandBook {
    return new BrandBook(JSON.parse(readFileSync(path, "utf8")) as BrandFile);
  }

  rules(brand: string): BrandRules {
    return { ...this.file.default, ...this.file.brands[brand] };
  }
}

/** The customer's language if the brand allows it, else the brand's first language. */
export function fitLanguage(rules: BrandRules, lang: Language): Language {
  if (rules.languages.includes(lang)) return lang;
  // Hindi and Hinglish readers can read each other's script well enough.
  if (lang === "hinglish" && rules.languages.includes("hi")) return "hi";
  if (lang === "hi" && rules.languages.includes("hinglish")) return "hinglish";
  return rules.languages[0]!;
}
