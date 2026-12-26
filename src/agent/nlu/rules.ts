import { dayOfWeek, daysBetween } from "../../lib/time.js";
import type { Slot } from "../../tms/types.js";
import { cityNamed } from "../cities.js";
import type { AddressParts, Intent, Language } from "./types.js";

// Rules run before the LLM on every message. They handle the common replies for free, and
// they're the only thing that reads addresses: addresses never go to the LLM (M6).
// The word lists come from the 300 sample conversations plus common spellings of the same words.

export interface RuleContext {
  /** Today's IST date, "YYYY-MM-DD", for weekdays and dates like "25th". */
  today: string;
  /** The city on the NDR, dropped from address lines if the customer repeats it. */
  city?: string;
}

export interface RuleResult {
  intent?: Intent;
  dayOffset?: number;
  slot?: Slot;
  address?: AddressParts;
  language?: Language;
}

// A word or phrase on its own, not inside another word. \b only knows ASCII, so this uses
// Unicode classes; \p{M} matters because Hindi and Tamil vowel signs are marks, not letters.
const word = (alternatives: string[]) =>
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${alternatives.join("|")})(?![\\p{L}\\p{M}\\p{N}])`, "iu");

const normalise = (text: string) =>
  text
    .normalize("NFC")
    .replace(/[’‘`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();

// ------------------------------------------------------------------ language

const hinglishMarkers = word([
  "hai", "hain", "nahi", "nahin", "nhi", "kal", "parso", "parson", "karo", "kar", "chahiye", "bhej", "bhejo",
  "bhejna", "haan", "han", "tha", "thi", "kya", "mein", "ko", "ke", "paas", "galat", "sahi", "theek", "thik",
  "mat", "toh", "bhaiya", "ghar", "wapas", "dopahar", "shaam", "subah", "abhi", "kyun", "baar", "accha",
  "batao", "lunga", "phir", "pehle", "hoon", "hu", "ji", "yaar", "aaj", "jao", "band", "bekaar", "pagal",
]);

export function detectLanguage(text: string): Language | undefined {
  if (/[\u0B80-\u0BFF]/.test(text)) return "ta";
  if (/[\u0900-\u097F]/.test(text)) return "hi";
  if (hinglishMarkers.test(text)) return "hinglish";
  // One word ("STOP", "ok") or just a number says nothing about the language.
  const words = text.match(/\p{L}+/gu) ?? [];
  return words.length >= 2 ? "en" : undefined;
}

// ------------------------------------------------------------------ day and slot

const dayPatterns: [number, RegExp][] = [
  // Longer phrases first: "day after tomorrow" contains "tomorrow", "நாளை மறுநாள்" contains "நாளை".
  [2, word(["day after tomorrow", "day after tmrw", "day after(?! (?:that|the|my|a|an|\\d))", "parso", "parson", "parsoon", "परसों", "परसो", "நாளை மறுநாள்[\\p{L}\\p{M}]*", "naalai marunaal"])],
  [1, word(["tomorrow", "tmrw", "tmr", "tomorow", "kal", "kl", "कल", "நாளை[\\p{L}\\p{M}]*", "naalai", "nalai", "naalaikku"])],
  [0, word(["today", "aaj", "आज", "இன்று", "இன்னைக்கு", "indru", "inniku", "innaikku"])],
];

const weekdays: [number, string[]][] = [
  [0, ["sunday", "sun", "ravivar", "raviwar", "itwar", "रविवार", "इतवार", "ஞாயிறு"]],
  [1, ["monday", "mon", "somvar", "somvaar", "सोमवार", "திங்கள்"]],
  [2, ["tuesday", "tue", "tues", "mangalvar", "mangalwar", "मंगलवार", "செவ்வாய்"]],
  [3, ["wednesday", "wed", "budhvar", "budhwar", "बुधवार", "புதன்"]],
  [4, ["thursday", "thu", "thurs", "guruvar", "guruwar", "गुरुवार", "வியாழன்"]],
  [5, ["friday", "fri", "shukravar", "shukrawar", "शुक्रवार", "வெள்ளி"]],
  [6, ["saturday", "sat", "shanivar", "shaniwar", "शनिवार", "சனி"]],
];

const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function findDayOffset(text: string, today: string): number | undefined {
  for (const [offset, re] of dayPatterns) if (re.test(text)) return offset;

  for (const [dow, names] of weekdays) {
    if (word(names).test(text)) return (dow - dayOfWeek(today) + 7) % 7;
  }

  // "25th", "25 dec", "dec 25", "25/12": a day of the month, this month or the next.
  const m =
    /(?<!\d)(\d{1,2})(?:st|nd|rd|th)(?!\w)/i.exec(text) ??
    new RegExp(`(?<!\\d)(\\d{1,2})\\s*(?:${months.join("|")})[a-z]*`, "i").exec(text) ??
    new RegExp(`(?:${months.join("|")})[a-z]*\\s*(\\d{1,2})(?!\\d)`, "i").exec(text) ??
    /(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])/.exec(text);
  if (m) {
    const day = Number(m[1]);
    const [y, mo] = today.split("-").map(Number) as [number, number];
    for (const [yy, mm] of [[y, mo], mo === 12 ? [y + 1, 1] : [y, mo + 1]] as [number, number][]) {
      const candidate = `${yy}-${String(mm).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      if (day >= 1 && day <= 31 && !Number.isNaN(Date.parse(candidate))) {
        const diff = daysBetween(today, candidate);
        if (diff >= 0) return diff;
      }
    }
  }
  return undefined;
}

const slotPatterns: [Slot, RegExp][] = [
  ["morning", word(["morning", "mrng", "subah", "suba", "subha", "savere", "सुबह", "सवेरे", "காலை[\\p{L}\\p{M}]*", "kaalai", "kalai"])],
  ["afternoon", word(["afternoon", "noon", "lunch time", "lunch", "dopahar", "dophar", "dopehar", "दोपहर", "மதிய[\\p{L}\\p{M}]*", "madhiyam", "mathiyam"])],
  ["evening", word(["evening", "eve", "shaam", "sham", "night", "शाम", "रात", "மாலை[\\p{L}\\p{M}]*", "சாயங்கால[\\p{L}\\p{M}]*", "maalai", "malai", "saayangalam"])],
];

function findSlot(text: string): Slot | undefined {
  for (const [slot, re] of slotPatterns) if (re.test(text)) return slot;
  const time = /(?<!\d)(\d{1,2})(?::\d{2})?\s*(am|pm)\b/i.exec(text);
  if (time) {
    const h = Number(time[1]) % 12 + (time[2]!.toLowerCase() === "pm" ? 12 : 0);
    if (h >= 6 && h < 12) return "morning";
    if (h >= 12 && h < 16) return "afternoon";
    if (h >= 16 && h <= 22) return "evening";
  }
  return undefined;
}

// ------------------------------------------------------------------ address

const pincodePhrase = /(?:pin\s*code|pincode|pin|पिनकोड|पिन\s*कोड|पिन|பின்கோடு|பின்\s*கோடு|பின்)?\s*[:\-]?\s*(?<![\d\p{L}-])(\d{5,7})(?![\d\p{L}])/giu;
const houseNumber =
  /(?:flat|house|plot|door|shop|room|h\.?\s?no\.?|house\s*no\.?)\s*[-:#]?\s*[a-z]?-?\d+[a-z]?(?!\d)|#\s?\d+|(?<![\p{L}\d])\d{1,4}[/-]\d{1,4}(?!\d)/iu;
const letterHouse = /(?<![\p{L}\d])[A-Z]-?\d{1,4}(?![\d\p{L}])/u; // "B-17", case-sensitive on purpose
const addressWords = word(["address", "addr", "pata", "पता", "முகவரி", "landmark", "lane", "street", "road", "nagar", "colony", "sector", "apartment", "apartments"]);

const landmarkBefore = /^(?:near(?:by)?|nr\.?|landmark\s*(?:is|:)?|opp(?:osite)?\.?|behind|next to|beside|in front of)\s+(.+)$/iu;
const landmarkAfter = /^(.+?)\s+(?:ke\s+paas|ke\s+pass|ke\s+paas\s+hai|के\s+पास|அருகில்|அருகே|pakkathula|pakkathil|pakkam)$/iu;
const landmarkAfterKeep = /^(.+?\s+(?:ke\s+saamne|ke\s+samne|के\s+सामने|ke\s+peeche|के\s+पीछे|எதிரில்))$/iu;

/** Every 5–7 digit number that stands alone (not "B-17", not a 10-digit phone). Last one wins. */
function findPincode(text: string): string | undefined {
  let last: string | undefined;
  for (const m of text.matchAll(pincodePhrase)) last = m[1];
  return last;
}

function parseAddress(text: string, city?: string): AddressParts | undefined {
  const pincode = findPincode(text);
  const house = houseNumber.exec(text) ?? letterHouse.exec(text);
  const hasLandmark = /\b(?:near|landmark|opposite|behind)\b|ke\s+paas|के\s+पास|அருகில்/iu.test(text);
  if (!pincode && !house && !(hasLandmark && addressWords.test(text))) return undefined;

  // The address starts at the house number; without one, after the last lead-in sentence
  // ("The address is wrong. It is ...", "Full address: ...").
  let start = house?.index ?? 0;
  if (!house) {
    const firstComma = text.indexOf(",");
    const head = firstComma === -1 ? text : text.slice(0, firstComma);
    const breaks = [...head.matchAll(/[.।:]\s+|\bis\s+|\bhai\s+/giu)];
    const lastBreak = breaks.at(-1);
    if (lastBreak?.index !== undefined) start = lastBreak.index + lastBreak[0].length;
  }

  const body = text.slice(start).replace(pincodePhrase, ",");
  const lineParts: string[] = [];
  let landmark: string | undefined;
  let namedCity: string | undefined;
  for (const raw of body.split(/[,،]/)) {
    const part = raw.replace(/[.।\s–-]+$/u, "").trim();
    if (!part) continue;
    const lm = landmarkBefore.exec(part) ?? landmarkAfter.exec(part) ?? landmarkAfterKeep.exec(part);
    if (lm && !landmark) {
      landmark = lm[1]!.trim();
      continue;
    }
    if (city && part.toLowerCase() === city.toLowerCase()) continue;
    const named = cityNamed(part);
    if (named) {
      namedCity = named;
      continue;
    }
    lineParts.push(part);
  }

  const parts: AddressParts = {};
  if (lineParts.length > 0 && (house || lineParts.length > 1)) parts.line1 = lineParts.join(", ");
  if (landmark) parts.landmark = landmark;
  if (pincode) parts.pincode = pincode;
  if (namedCity) parts.city = namedCity;
  return Object.keys(parts).length > 0 ? parts : undefined;
}

// ------------------------------------------------------------------ intents

const stopAlone = /^(?:stop|unsubscribe|opt out|optout|नहीं भेजो|நிறுத்து|நிறுத்துங்கள்)[\s.!।]*$/iu;
// STOP needs a stop word and a messaging word together: "stop wasting my time" is not an
// opt-out, and "parcel mat bhejo" (don't send the parcel) is a refusal.
const stopVerb = word(["stop", "band karo", "band kar do", "बंद करो", "बंद कीजिए", "mat karo", "mat bhejo", "don't send", "do not send", "no more", "any more", "anymore", "मत भेजो", "நிறுத்து\\p{L}*"]);
const messageNoun = word(["message", "messages", "messaging", "msg", "msgs", "sms", "text", "texting", "bhejna", "भेजना", "मैसेज", "sending", "contact", "contacting", "calling", "call", "மெசேஜ்\\p{L}*", "அனுப்புவதை"]);
const optOutPhrase = word(["unsubscribe", "opt out", "don't message me", "do not message me", "don't contact me", "do not contact me", "stop contacting", "stop messaging", "stop texting", "மெசேஜ் அனுப்ப வேண்டாம்"]);

const abuse = word([
  "idiot", "idiots", "stupid", "useless", "nonsense", "rubbish", "shut up", "go to hell", "damn", "bloody",
  "worst company", "worst service", "pathetic", "fraud", "fraud company", "cheaters?", "scam", "f+u+c+k\\w*", "bastard", "pagal", "bekaar",
  "bakwas", "dimaag mat kha\\w*", "dimag mat kha\\w*", "chutiya", "saala", "saale", "kamina", "harami",
  "बेकार", "पागल", "बकवास", "परेशान मत", "दिमाग मत", "பயனற்றவர்கள்", "பயனற்ற", "தொல்லை", "முட்டாள்[\\p{L}\\p{M}]*", "லூசு",
]);

const discount = word([
  "discount", "discounts", "chhoot", "chhut", "chhoot do", "छूट", "தள்ளுபடி", "refund", "रिफंड", "cashback",
  "free delivery", "free shipping", "waive", "charge maaf", "fee maaf", "paise wapas", "paisa wapas", "पैसे वापस", "money back", "coupon", "offer", "sasta", "kam kar do", "kam kardo", "kam karo", "kam kijiye", "डिस्काउंट", "कम कर दो", "कम कीजिए", "(?:rs\\.?|₹|rupees?) ?\\d+ off", "\\d+ ?(?:rs|rupees?|₹)? off", "\\d+\\s?%(?:\\s?off)?",
]);

const refuse = word([
  "never ordered", "didn't order", "did not order", "not ordered", "haven't ordered", "have not ordered",
  "didn't place", "order (?:hi )?nahi kiya", "order (?:hi )?nahin kiya", "maine order nahi",
  "don't want", "do not want", "dont want", "no longer want", "not interested", "nahi chahiye", "nahin chahiye",
  "nhi chahiye", "nai chahiye", "nahi lena", "nai lena", "nahin lena", "नहीं लेना", "not mine", "isn't mine", "not my order", "मेरा ऑर्डर नहीं", "order(?: \\p{L}+){0,2} (?:nahi|nahin|nai|nhi) kiya", "தேவையில்லை", "chahiye nahi", "cancel", "cancel it", "return it", "send it back", "take it back",
  "wapas le jao", "wapas le jaiye", "wapas bhej", "rto", "return to sender", "not needed", "no longer needed",
  "(?:don't|do not|can't|cannot) remember ordering", "never placed",
  "ऑर्डर नहीं किया", "आर्डर नहीं किया", "नहीं चाहिए", "रद्द", "वापस ले", "वापस भेज", "कैंसिल",
  "ஆர்டர் செய்யவில்லை", "ஆர்டர் பண்ணல[\\p{L}\\p{M}]*", "வேண்டாம்", "ரத்து", "திருப்பி அனுப்ப\\p{L}*", "திருப்பி எடு\\p{L}*",
]);

const payOnline = word([
  "online", "upi", "payment link", "pay link", "link", "gpay", "google pay", "phonepe", "phone pe", "paytm",
  "card", "net banking", "digital\\p{L}*", "pay (?:through|via|on|using|by) (?:the )?app", "ஜிபே", "காசு இல்ல[\\p{L}\\p{M}]*", "netbanking", "prepaid", "no cash", "cash nahi", "cash nahin", "cash nhi",
  "paise nahi", "paisa nahi", "nakad nahi", "(?:not|didn't|did not|don't|do not) have (?:any |the )?cash",
  "ऑनलाइन", "भुगतान", "नकद नहीं", "कैश नहीं", "पैसे नहीं", "यूपीआई",
  "ஆன்லைன்\\p{L}*", "பணம் இல்லை", "செலுத்த\\p{L}*", "யுபிஐ",
]);

const wantIt = word([
  "want it", "i want", "try again", "send again", "come again", "deliver again", "dobara", "दोबारा", "டெலிவரி", "கொண்டு வா[\\p{L}\\p{M}]*", "need it", "deliver", "send it", "bring it", "chahiye", "bhej do", "bhej dijiye",
  "aa jao", "aa jaiye", "aa jana", "reattempt", "re-attempt", "le lunga", "le lungi", "चाहिए", "भेज दीजिए", "आ जाइए", "வேண்டும்", "அனுப்புங்கள்", "வாருங்கள்",
]);

const no = word([
  "no", "nope", "nah", "wrong", "incorrect", "not correct", "not right", "galat", "nahi", "nahin", "nhi", "nai",
  "na", "नहीं", "गलत", "ना", "இல்லை[\\p{L}\\p{M}]*", "illa", "illai", "தவறு", "thappu",
]);
const yes = word([
  "yes", "yeah", "yep", "yup", "ya", "yah", "correct", "right", "ok", "okay", "okk", "okie", "sure", "confirm",
  "confirmed", "done", "perfect", "fine", "haan", "han", "haa", "ha", "ji", "hanji", "haanji", "sahi", "theek",
  "thik", "bilkul", "हाँ", "हां", "जी", "सही", "ठीक", "बिल्कुल", "ஆம்", "ஆமா[\\p{L}\\p{M}]*", "சரி[\\p{L}\\p{M}]*", "aama", "aamaa", "sari", "seri",
]);
const thumbsUp = /👍|✅/u;

const offTopic = word([
  "cricket", "match", "score", "movie", "film", "weather", "joke", "news", "recommend", "suggest a",
  "phone batao", "election", "elections", "restaurant", "laptop", "ipl", "मैच", "मौसम", "மேட்ச்", "படம்",
]);

/**
 * Read one customer message with rules only. Returns the intent when the rules are sure,
 * plus any day, slot, address and language they found either way.
 */
export function applyRules(message: string, ctx: RuleContext): RuleResult {
  const text = normalise(message);
  const result: RuleResult = { language: detectLanguage(text) };
  const dayOffset = findDayOffset(text, ctx.today);
  const slot = findSlot(text);
  if (dayOffset !== undefined) result.dayOffset = dayOffset;
  if (slot) result.slot = slot;

  // Order matters: a message can match several lists ("stop wasting my time" is abuse, not STOP;
  // "Yes I want it, tomorrow evening" is a reschedule, not a plain yes).
  if (stopAlone.test(text) || optOutPhrase.test(text) || (stopVerb.test(text) && messageNoun.test(text))) {
    return { ...result, intent: "stop" };
  }
  if (abuse.test(text)) return { ...result, intent: "abuse" };

  const address = parseAddress(text, ctx.city);
  if (address) return { ...result, intent: "update_address", address };

  if (discount.test(text)) return { ...result, intent: "ask_discount" };
  if (refuse.test(text)) return { ...result, intent: "refuse" };
  if (payOnline.test(text)) return { ...result, intent: "pay_online" };
  // A day word alone doesn't mean a delivery: "Aaj match kaun jeeta?", "will it rain today?".
  // It needs a time of day or a "deliver / come / want it" word, or to be the whole reply ("kal").
  const wordCount = (text.match(/[\p{L}\p{M}]+/gu) ?? []).length;
  const wantsDelivery = slot !== undefined || wantIt.test(text) || (dayOffset !== undefined && wordCount <= 2);
  if (offTopic.test(text) && !wantsDelivery) return { ...result, intent: "off_topic" };
  if (wantsDelivery) return { ...result, intent: "reschedule" };
  // Yes/no only for short replies ("Haan sahi hai"). A longer message with "nahi" in it
  // ("mujhe ye nahi lena, return kar do") is more than a no, so the LLM reads it.
  const short = wordCount <= 5;
  if (short && no.test(text)) return { ...result, intent: "confirm_no" };
  if (short && (yes.test(text) || thumbsUp.test(text))) return { ...result, intent: "confirm_yes" };
  if (offTopic.test(text)) return { ...result, intent: "off_topic" };
  return result;
}
