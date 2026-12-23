// Masks personal data before a message leaves our system (LLM prompts) or reaches a log line.
// The brief: no phone numbers or addresses to third-party AI.
//
// Two layers: patterns catch numbers, emails and house numbers in any message, and the
// customer's own details from the NDR (name, address, city) are masked by value, because a
// street name or a city doesn't look like anything a pattern can catch.

export interface KnownPii {
  name?: string;
  phone?: string;
  address?: { line1?: string | null; landmark?: string | null; city?: string | null; pincode?: string | null };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const patterns: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+\.[\w.]+/g, "<EMAIL>"],
  // Indian mobile numbers, with or without +91 and spaces.
  [/(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}\b/g, "<PHONE>"],
  // House / flat / plot numbers: "Flat 302", "H.No. 14", "#12", "B-17".
  [/\b(?:flat|house|plot|door|h\.?\s?no\.?|no\.)\s*[-:#]?\s*[a-z]?-?\d+[a-z]?\b/gi, "<HOUSE>"],
  [/#\s?\d+/g, "<HOUSE>"],
  [/\b[A-Z]-?\d{1,4}\b/g, "<HOUSE>"],
  // Any run of 5+ digits (pincodes, account numbers, long numbers).
  [/\d{5,}/g, "<NUMBER>"],
];

export function maskPii(text: string, known: KnownPii = {}): string {
  let out = text;

  const values = [
    known.phone,
    known.address?.line1,
    known.address?.landmark,
    known.address?.pincode,
    known.address?.city,
    // Each part of the line, so "Shanti Apartments" is masked even when typed alone.
    ...(known.address?.line1?.split(",") ?? []),
    ...(known.name?.split(/\s+/) ?? []),
  ]
    .map((v) => v?.trim())
    .filter((v): v is string => Boolean(v) && v!.length >= 3)
    // Longest first, so a full line is replaced before its parts.
    .sort((a, b) => b.length - a.length);

  for (const v of values) {
    const tag = known.name?.split(/\s+/).includes(v) ? "<NAME>" : "<ADDRESS>";
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escape(v)}(?![\\p{L}\\p{N}])`, "giu"), tag);
  }
  for (const [re, tag] of patterns) out = out.replace(re, tag);
  return out;
}
