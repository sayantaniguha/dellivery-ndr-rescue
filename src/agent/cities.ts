// The cities in the pilot data, with the names customers type for them and their pincode
// prefixes. The TMS pincode check doesn't say which city a pincode is in, so a corrected address
// in another city would otherwise be written with the old city.

const CITIES: [city: string, names: string[], prefixes: string[]][] = [
  ["Mumbai", ["mumbai", "bombay", "मुंबई", "மும்பை"], ["400"]],
  ["Delhi", ["delhi", "new delhi", "दिल्ली", "नई दिल्ली", "டெல்லி"], ["110"]],
  ["Bengaluru", ["bengaluru", "bangalore", "बेंगलुरु", "बैंगलोर", "பெங்களூரு", "பெங்களூர்"], ["560"]],
  ["Chennai", ["chennai", "madras", "चेन्नई", "சென்னை"], ["600"]],
  ["Hyderabad", ["hyderabad", "हैदराबाद", "ஹைதராபாத்"], ["500"]],
  ["Pune", ["pune", "पुणे", "புனே"], ["411"]],
  ["Kolkata", ["kolkata", "calcutta", "कोलकाता", "கொல்கத்தா"], ["700"]],
  ["Lucknow", ["lucknow", "लखनऊ", "லக்னோ"], ["226"]],
  ["Jaipur", ["jaipur", "जयपुर", "ஜெய்ப்பூர்"], ["302"]],
  ["Patna", ["patna", "पटना", "பாட்னா"], ["800"]],
  ["Coimbatore", ["coimbatore", "कोयंबटूर", "கோயம்புத்தூர்", "கோவை"], ["641"]],
  ["Ahmedabad", ["ahmedabad", "अहमदाबाद", "அகமதாபாத்"], ["380"]],
];

/** "Bangalore", "சென்னை" → the city's usual name; undefined if it isn't just a city name. */
export function cityNamed(text: string): string | undefined {
  const t = text.trim().toLowerCase();
  return CITIES.find(([, names]) => names.includes(t))?.[0];
}

/** The city for a pincode, when its first three digits are one we know. */
export function cityForPincode(pincode: string): string | undefined {
  const prefix = pincode.slice(0, 3);
  return CITIES.find(([, , prefixes]) => prefixes.includes(prefix))?.[0];
}
