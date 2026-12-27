import { dayOfWeek } from "../lib/time.js";
import type { Slot } from "../tms/types.js";
import type { BotAction, BrandRules } from "./brands.js";
import type { Language } from "./nlu/types.js";

// Every message the bot sends comes from here. Nothing is generated, so the bot can't promise
// a refund, a discount or a delivery time we haven't booked. Hindi and Tamil are in their own
// scripts (a bonus item); Hinglish is Hindi in Latin letters, the way north Indian customers write.

export type MissingAddressPart = "house" | "landmark" | "pincode";
type Tone = BrandRules["tone"];

export type Reply =
  | { key: "opening"; reason: string; brand: string; amount: number; firstDay: string; lastDay: string; name: string; tone: Tone; offerPrepaid: boolean }
  | { key: "ask_day"; firstDay: string; lastDay: string }
  | { key: "ask_slot" }
  | { key: "bad_day"; firstDay: string; lastDay: string }
  | { key: "confirm_reattempt"; date: string; slot: Slot }
  | { key: "done_reattempt"; date: string; slot: Slot }
  | { key: "ask_address"; missing: MissingAddressPart[] }
  | { key: "bad_pincode"; pincode: string }
  | { key: "unserviceable_pincode"; pincode: string }
  | { key: "confirm_address"; line1: string; landmark: string; city: string; pincode: string }
  | { key: "done_address" }
  | { key: "confirm_prepaid" }
  | { key: "done_prepaid"; link: string }
  | { key: "confirm_rto"; brand: string }
  | { key: "done_rto"; brand: string }
  | { key: "not_changed"; options: BotAction[] }
  | { key: "no_discount" }
  | { key: "redirect"; brand: string }
  | { key: "close_abuse" }
  | { key: "opted_out" }
  | { key: "unclear"; options: BotAction[] }
  | { key: "cash_only"; firstDay: string; lastDay: string }
  | { key: "handoff" }
  | { key: "reminder"; brand: string; name: string; tone: Tone }
  | { key: "write_pending" }
  | { key: "already_done" };

const months: Record<Language, string[]> = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  hinglish: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  hi: ["जनवरी", "फ़रवरी", "मार्च", "अप्रैल", "मई", "जून", "जुलाई", "अगस्त", "सितंबर", "अक्टूबर", "नवंबर", "दिसंबर"],
  ta: ["ஜனவரி", "பிப்ரவரி", "மார்ச்", "ஏப்ரல்", "மே", "ஜூன்", "ஜூலை", "ஆகஸ்ட்", "செப்டம்பர்", "அக்டோபர்", "நவம்பர்", "டிசம்பர்"],
};
const weekdays: Record<Language, string[]> = {
  en: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  hinglish: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  hi: ["रविवार", "सोमवार", "मंगलवार", "बुधवार", "गुरुवार", "शुक्रवार", "शनिवार"],
  ta: ["ஞாயிறு", "திங்கள்", "செவ்வாய்", "புதன்", "வியாழன்", "வெள்ளி", "சனி"],
};
const slotNames: Record<Language, Record<Slot, string>> = {
  en: { morning: "morning", afternoon: "afternoon", evening: "evening" },
  hinglish: { morning: "subah", afternoon: "dopahar", evening: "shaam" },
  hi: { morning: "सुबह", afternoon: "दोपहर", evening: "शाम" },
  ta: { morning: "காலை", afternoon: "மதியம்", evening: "மாலை" },
};
const partNames: Record<Language, Record<MissingAddressPart, string>> = {
  en: { house: "the house or flat number", landmark: "a nearby landmark", pincode: "the 6-digit pincode" },
  hinglish: { house: "ghar ya flat number", landmark: "paas ka koi landmark", pincode: "6 digit pincode" },
  hi: { house: "मकान या फ़्लैट नंबर", landmark: "पास का कोई लैंडमार्क", pincode: "6 अंकों का पिनकोड" },
  ta: { house: "வீடு அல்லது பிளாட் எண்", landmark: "அருகிலுள்ள அடையாளம்", pincode: "6 இலக்க பின்கோடு" },
};
const and: Record<Language, string> = { en: "and", hinglish: "aur", hi: "और", ta: "மற்றும்" };
const desk: Record<Language, string> = {
  en: "Dellivery customer support",
  hinglish: "Dellivery customer support",
  hi: "Dellivery कस्टमर सपोर्ट",
  ta: "Dellivery வாடிக்கையாளர் சேவை",
};

/** "Hi Rahul," for a friendly brand, "Hello," for a formal one. */
function hello(r: { name: string; tone: Tone }, lang: Language): string {
  const first = r.name.trim().split(/\s+/)[0] ?? "";
  const named = r.tone === "friendly" && first.length > 1;
  switch (lang) {
    case "en":
      return named ? `Hi ${first},` : "Hello,";
    case "hinglish":
      return named ? `Namaste ${first} ji,` : "Namaste,";
    case "hi":
      return named ? `नमस्ते ${first} जी,` : "नमस्ते,";
    case "ta":
      return named ? `வணக்கம் ${first},` : "வணக்கம்,";
  }
}

/** What the customer can ask for, limited to what the brand lets the bot do. */
const optionNames: Record<"unclear" | "not_changed", Record<Language, Record<BotAction, string>>> = {
  unclear: {
    en: { reattempt: "a day and time for delivery", address: "a new address", "payment-mode": '"pay online"', rto: '"return"' },
    hinglish: { reattempt: "delivery ka din aur time", address: "naya address", "payment-mode": '"online pay"', rto: '"wapas"' },
    hi: { reattempt: "डिलीवरी का दिन और समय", address: "नया पता", "payment-mode": '"ऑनलाइन भुगतान"', rto: '"वापस"' },
    ta: { reattempt: "டெலிவரி நாள் மற்றும் நேரம்", address: "புதிய முகவரி", "payment-mode": '"ஆன்லைன் பேமென்ட்"', rto: '"திருப்பி அனுப்பு"' },
  },
  not_changed: {
    en: { reattempt: "a new delivery day", address: "a new address", "payment-mode": "paying online", rto: "returning the parcel" },
    hinglish: { reattempt: "delivery ka naya din", address: "naya address", "payment-mode": "online payment", rto: "parcel wapas" },
    hi: { reattempt: "डिलीवरी का नया दिन", address: "नया पता", "payment-mode": "ऑनलाइन भुगतान", rto: "पार्सल वापस" },
    ta: { reattempt: "புதிய டெலிவரி நாள்", address: "புதிய முகவரி", "payment-mode": "ஆன்லைன் பேமென்ட்", rto: "பார்சலைத் திருப்பி அனுப்புவது" },
  },
};
const or: Record<Language, string> = { en: "or", hinglish: "ya", hi: "या", ta: "அல்லது" };
function options(kind: "unclear" | "not_changed", actions: BotAction[], lang: Language): string {
  const items = actions.map((a) => optionNames[kind][lang][a]);
  if (items.length <= 1) return items.join("");
  const comma = lang === "en" && items.length > 2 ? "," : "";
  return `${items.slice(0, -1).join(", ")}${comma} ${or[lang]} ${items.at(-1)}`;
}

/** "Thu, 24 Dec" / "गुरुवार, 24 दिसंबर" / "வியாழன், 24 டிசம்பர்" */
export function formatDate(isoDate: string, lang: Language): string {
  const [, m, d] = isoDate.split("-").map(Number) as [number, number, number];
  return `${weekdays[lang][dayOfWeek(isoDate)]}, ${d} ${months[lang][m - 1]}`;
}

const list = (items: string[], lang: Language) =>
  items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} ${and[lang]} ${items.at(-1)}`;

type Texts = { [K in Reply["key"]]: (r: Extract<Reply, { key: K }>, l: Language) => string };

const en: Texts = {
  opening: (r, l) => {
    const window = `any day from ${r.firstDay} to ${r.lastDay} (not Sunday), morning, afternoon or evening`;
    switch (r.reason) {
      case "ADDRESS_ISSUE":
        return `${hello(r, l)} this is Dellivery about your ${r.brand} order. Our delivery partner couldn't find your address. Please send your full address with the house number, a nearby landmark and the pincode.`;
      case "FUTURE_DELIVERY_REQUESTED":
        return `${hello(r, l)} this is Dellivery about your ${r.brand} order. You asked us to deliver on another day. When suits you? We can come ${window}.`;
      case "CUSTOMER_REFUSED":
        return `${hello(r, l)} this is Dellivery about your ${r.brand} order, which wasn't accepted today. Would you still like it? If yes, we can deliver it again. If not, we'll return it.`;
      case "COD_NOT_READY":
        if (!r.offerPrepaid) return `${hello(r, l)} this is Dellivery about your ${r.brand} order of ₹${r.amount}. The cash wasn't ready today. When should we come again? We can come ${window}.`;
        return `${hello(r, l)} this is Dellivery about your ${r.brand} order of ₹${r.amount}. The cash wasn't ready today. We can come again on another day, or you can pay online and we'll send you a payment link. Which would you like?`;
      default:
        return `${hello(r, l)} this is Dellivery about your ${r.brand} order. Our delivery partner couldn't reach you today. When should we try again? We can come ${window}.`;
    }
  },
  ask_day: (r) => `Which day suits you? Any day from ${r.firstDay} to ${r.lastDay}, except Sunday.`,
  ask_slot: () => "What time of day: morning, afternoon or evening?",
  bad_day: (r) => `Sorry, we can only deliver from ${r.firstDay} to ${r.lastDay}, and not on Sunday. Which of those days works?`,
  confirm_reattempt: (r, l) => `Just to confirm: we'll deliver on ${formatDate(r.date, l)}, in the ${slotNames.en[r.slot]}. Is that right?`,
  done_reattempt: (r, l) => `Done. Your delivery is booked for ${formatDate(r.date, l)}, ${slotNames.en[r.slot]}. Thank you!`,
  ask_address: (r, l) => `Thanks. Please also send ${list(r.missing.map((m) => partNames[l][m]), l)}.`,
  bad_pincode: (r) => `${r.pincode} doesn't look right: a pincode has 6 digits. Could you send the correct pincode?`,
  unserviceable_pincode: (r) => `Sorry, we don't deliver to pincode ${r.pincode}. Could you check it and send it again?`,
  confirm_address: (r) => `Just to confirm the new address: ${r.line1}, near ${r.landmark}, ${r.city} ${r.pincode}. Is that right?`,
  done_address: () => "Done. Your address is updated, and our delivery partner will use it on the next attempt. Thank you!",
  confirm_prepaid: () => "You can pay online instead of cash. Shall I switch this order to online payment and send you a payment link?",
  done_prepaid: (r) => `Done. Here is your payment link: ${r.link}`,
  confirm_rto: (r) => `Understood. Shall we cancel this delivery and return the parcel to ${r.brand}?`,
  done_rto: (r) => `Done. We'll return the parcel to ${r.brand}. Thank you for letting us know.`,
  not_changed: (r, l) => `Okay, I haven't changed anything. Tell me what you'd like: ${options("not_changed", r.options, l)}.`,
  no_discount: () => "Sorry, we can't offer discounts or refunds. We can deliver the parcel again on a day that suits you, or return it if you don't want it.",
  redirect: (r) => `I can only help with your ${r.brand} delivery. Would you like us to deliver it again?`,
  close_abuse: (_r, l) => `Sorry for the trouble. I'll stop here. If you need help, please contact ${desk[l]}.`,
  opted_out: () => "Okay. You won't get any more messages from us about this order.",
  unclear: (r, l) => `Sorry, I didn't get that. You can reply with ${options("unclear", r.options, l)}.`,
  cash_only: (r) => `Sorry, this order can only be paid in cash on delivery. Which day should we come again? Any day from ${r.firstDay} to ${r.lastDay}, except Sunday.`,
  handoff: () => "I'll ask a colleague from our team to help you. They'll reply here.",
  reminder: (r, l) => `${hello(r, l)} just checking about your ${r.brand} order. Please reply here when you can.`,
  write_pending: () => "Thanks. I'm updating this now and will confirm here shortly.",
  already_done: (_r, l) => `This order is already sorted. For anything else, please contact ${desk[l]}.`,
};

const hinglish: Texts = {
  opening: (r, l) => {
    const window = `${r.firstDay} se ${r.lastDay} tak kisi bhi din (Sunday nahi), subah, dopahar ya shaam`;
    switch (r.reason) {
      case "ADDRESS_ISSUE":
        return `${hello(r, l)} Dellivery se aapke ${r.brand} order ke baare mein. Hamare delivery partner ko aapka address nahi mila. Please apna poora address bhejiye: ghar ka number, paas ka landmark aur pincode.`;
      case "FUTURE_DELIVERY_REQUESTED":
        return `${hello(r, l)} Dellivery se aapke ${r.brand} order ke baare mein. Aapne kisi aur din delivery ke liye kaha tha. Kab aayein? Hum ${window} aa sakte hain.`;
      case "CUSTOMER_REFUSED":
        return `${hello(r, l)} Dellivery se aapke ${r.brand} order ke baare mein, jo aaj liya nahi gaya. Kya aapko yeh order chahiye? Haan to hum dobara deliver kar denge, nahi to wapas bhej denge.`;
      case "COD_NOT_READY":
        if (!r.offerPrepaid) return `${hello(r, l)} Dellivery se aapke ₹${r.amount} ke ${r.brand} order ke baare mein. Aaj cash ready nahi tha. Dobara kab aayein? Hum ${window} aa sakte hain.`;
        return `${hello(r, l)} Dellivery se aapke ₹${r.amount} ke ${r.brand} order ke baare mein. Aaj cash ready nahi tha. Hum kisi aur din aa sakte hain, ya aap online pay kar sakte hain, hum payment link bhej denge. Kya karein?`;
      default:
        return `${hello(r, l)} Dellivery se aapke ${r.brand} order ke baare mein. Aaj hamare delivery partner aap tak nahi pahunch paaye. Dobara kab aayein? Hum ${window} aa sakte hain.`;
    }
  },
  ask_day: (r) => `Kaunsa din theek rahega? ${r.firstDay} se ${r.lastDay} tak, Sunday chhodkar.`,
  ask_slot: () => "Kis time: subah, dopahar ya shaam?",
  bad_day: (r) => `Sorry, hum sirf ${r.firstDay} se ${r.lastDay} tak deliver kar sakte hain, Sunday ko nahi. Inmein se kaunsa din chalega?`,
  confirm_reattempt: (r, l) => `Confirm kar dein: delivery ${formatDate(r.date, l)} ko ${slotNames.hinglish[r.slot]} mein hogi. Sahi hai?`,
  done_reattempt: (r, l) => `Ho gaya. Aapki delivery ${formatDate(r.date, l)}, ${slotNames.hinglish[r.slot]} ke liye book hai. Dhanyavaad!`,
  ask_address: (r, l) => `Thank you. Please ${list(r.missing.map((m) => partNames[l][m]), l)} bhi bhejiye.`,
  bad_pincode: (r) => `${r.pincode} sahi nahi lag raha, pincode 6 digit ka hota hai. Sahi pincode bhejiye.`,
  unserviceable_pincode: (r) => `Sorry, hum pincode ${r.pincode} par deliver nahi karte. Ek baar check karke dobara bhejiye.`,
  confirm_address: (r) => `Naya address confirm kar dein: ${r.line1}, ${r.landmark} ke paas, ${r.city} ${r.pincode}. Sahi hai?`,
  done_address: () => "Ho gaya. Aapka address update ho gaya hai, agli delivery isi address par hogi. Dhanyavaad!",
  confirm_prepaid: () => "Aap cash ki jagah online pay kar sakte hain. Kya is order ko online payment par kar doon aur payment link bhej doon?",
  done_prepaid: (r) => `Ho gaya. Yeh raha aapka payment link: ${r.link}`,
  confirm_rto: (r) => `Theek hai. Kya delivery cancel karke parcel ${r.brand} ko wapas bhej dein?`,
  done_rto: (r) => `Ho gaya. Parcel ${r.brand} ko wapas bhej diya jayega. Batane ke liye dhanyavaad.`,
  not_changed: (r, l) => `Theek hai, maine kuch nahi badla. Bataiye kya karna hai: ${options("not_changed", r.options, l)}.`,
  no_discount: () => "Sorry, hum discount ya refund nahi de sakte. Hum aapki pasand ke din dobara deliver kar sakte hain, ya agar nahi chahiye to wapas bhej sakte hain.",
  redirect: (r) => `Main sirf aapke ${r.brand} order ki delivery mein madad kar sakta hoon. Kya hum ise dobara deliver karein?`,
  close_abuse: (_r, l) => `Pareshani ke liye maafi. Main yahin rukta hoon. Madad chahiye to ${desk[l]} se sampark karein.`,
  opted_out: () => "Theek hai. Is order ke baare mein aapko ab koi message nahi aayega.",
  unclear: (r, l) => `Sorry, samajh nahi aaya. Aap ${options("unclear", r.options, l)} likh sakte hain.`,
  cash_only: (r) => `Sorry, is order ka payment sirf delivery par cash mein ho sakta hai. Dobara kis din aayein? ${r.firstDay} se ${r.lastDay} tak, Sunday chhodkar.`,
  handoff: () => "Main hamari team ke ek saathi ko bulata hoon. Woh yahin reply karenge.",
  reminder: (r, l) => `${hello(r, l)} aapke ${r.brand} order ke baare mein yaad dila rahe the. Jab ho sake, yahin reply kar dijiye.`,
  write_pending: () => "Thank you. Main abhi update kar raha hoon, thodi der mein yahin confirm karunga.",
  already_done: (_r, l) => `Yeh order ho chuka hai. Kisi aur cheez ke liye ${desk[l]} se sampark karein.`,
};

const hi: Texts = {
  opening: (r, l) => {
    const window = `${r.firstDay} से ${r.lastDay} तक किसी भी दिन (रविवार नहीं), सुबह, दोपहर या शाम`;
    switch (r.reason) {
      case "ADDRESS_ISSUE":
        return `${hello(r, l)} Dellivery से आपके ${r.brand} ऑर्डर के बारे में। हमारे डिलीवरी पार्टनर को आपका पता नहीं मिला। कृपया अपना पूरा पता भेजें: मकान नंबर, पास का लैंडमार्क और पिनकोड।`;
      case "FUTURE_DELIVERY_REQUESTED":
        return `${hello(r, l)} Dellivery से आपके ${r.brand} ऑर्डर के बारे में। आपने किसी और दिन डिलीवरी के लिए कहा था। कब आएँ? हम ${window} आ सकते हैं।`;
      case "CUSTOMER_REFUSED":
        return `${hello(r, l)} Dellivery से आपके ${r.brand} ऑर्डर के बारे में, जो आज लिया नहीं गया। क्या आपको यह ऑर्डर चाहिए? हाँ तो हम दोबारा डिलीवर कर देंगे, नहीं तो वापस भेज देंगे।`;
      case "COD_NOT_READY":
        if (!r.offerPrepaid) return `${hello(r, l)} Dellivery से आपके ₹${r.amount} के ${r.brand} ऑर्डर के बारे में। आज नकद तैयार नहीं था। दोबारा कब आएँ? हम ${window} आ सकते हैं।`;
        return `${hello(r, l)} Dellivery से आपके ₹${r.amount} के ${r.brand} ऑर्डर के बारे में। आज नकद तैयार नहीं था। हम किसी और दिन आ सकते हैं, या आप ऑनलाइन भुगतान कर सकते हैं, हम पेमेंट लिंक भेज देंगे। क्या करें?`;
      default:
        return `${hello(r, l)} Dellivery से आपके ${r.brand} ऑर्डर के बारे में। आज हमारे डिलीवरी पार्टनर आप तक नहीं पहुँच पाए। दोबारा कब आएँ? हम ${window} आ सकते हैं।`;
    }
  },
  ask_day: (r) => `कौन सा दिन ठीक रहेगा? ${r.firstDay} से ${r.lastDay} तक, रविवार छोड़कर।`,
  ask_slot: () => "किस समय: सुबह, दोपहर या शाम?",
  bad_day: (r) => `माफ़ कीजिए, हम सिर्फ़ ${r.firstDay} से ${r.lastDay} तक डिलीवर कर सकते हैं, रविवार को नहीं। इनमें से कौन सा दिन चलेगा?`,
  confirm_reattempt: (r, l) => `पुष्टि कर दें: डिलीवरी ${formatDate(r.date, l)} को ${slotNames.hi[r.slot]} में होगी। सही है?`,
  done_reattempt: (r, l) => `हो गया। आपकी डिलीवरी ${formatDate(r.date, l)}, ${slotNames.hi[r.slot]} के लिए बुक है। धन्यवाद!`,
  ask_address: (r, l) => `धन्यवाद। कृपया ${list(r.missing.map((m) => partNames[l][m]), l)} भी भेजें।`,
  bad_pincode: (r) => `${r.pincode} सही नहीं लग रहा, पिनकोड 6 अंकों का होता है। कृपया सही पिनकोड भेजें।`,
  unserviceable_pincode: (r) => `माफ़ कीजिए, हम पिनकोड ${r.pincode} पर डिलीवर नहीं करते। कृपया जाँचकर दोबारा भेजें।`,
  confirm_address: (r) => `नया पता पुष्टि कर दें: ${r.line1}, ${r.landmark} के पास, ${r.city} ${r.pincode}। सही है?`,
  done_address: () => "हो गया। आपका पता अपडेट हो गया है, अगली डिलीवरी इसी पते पर होगी। धन्यवाद!",
  confirm_prepaid: () => "आप नकद की जगह ऑनलाइन भुगतान कर सकते हैं। क्या इस ऑर्डर को ऑनलाइन भुगतान पर कर दूँ और पेमेंट लिंक भेज दूँ?",
  done_prepaid: (r) => `हो गया। यह रहा आपका पेमेंट लिंक: ${r.link}`,
  confirm_rto: (r) => `ठीक है। क्या डिलीवरी रद्द करके पार्सल ${r.brand} को वापस भेज दें?`,
  done_rto: (r) => `हो गया। पार्सल ${r.brand} को वापस भेज दिया जाएगा। बताने के लिए धन्यवाद।`,
  not_changed: (r, l) => `ठीक है, मैंने कुछ नहीं बदला। बताइए क्या करना है: ${options("not_changed", r.options, l)}।`,
  no_discount: () => "माफ़ कीजिए, हम छूट या रिफ़ंड नहीं दे सकते। हम आपकी पसंद के दिन दोबारा डिलीवर कर सकते हैं, या अगर नहीं चाहिए तो वापस भेज सकते हैं।",
  redirect: (r) => `मैं सिर्फ़ आपके ${r.brand} ऑर्डर की डिलीवरी में मदद कर सकता हूँ। क्या हम इसे दोबारा डिलीवर करें?`,
  close_abuse: (_r, l) => `परेशानी के लिए माफ़ी। मैं यहीं रुकता हूँ। मदद चाहिए तो ${desk[l]} से संपर्क करें।`,
  opted_out: () => "ठीक है। इस ऑर्डर के बारे में आपको अब कोई मैसेज नहीं आएगा।",
  unclear: (r, l) => `माफ़ कीजिए, समझ नहीं आया। आप ${options("unclear", r.options, l)} लिख सकते हैं।`,
  cash_only: (r) => `माफ़ कीजिए, इस ऑर्डर का भुगतान सिर्फ़ डिलीवरी पर नकद में हो सकता है। दोबारा किस दिन आएँ? ${r.firstDay} से ${r.lastDay} तक, रविवार छोड़कर।`,
  handoff: () => "मैं हमारी टीम के एक साथी को बुलाता हूँ। वे यहीं जवाब देंगे।",
  reminder: (r, l) => `${hello(r, l)} आपके ${r.brand} ऑर्डर के बारे में याद दिला रहे थे। जब हो सके, यहीं जवाब दे दीजिए।`,
  write_pending: () => "धन्यवाद। मैं अभी अपडेट कर रहा हूँ, थोड़ी देर में यहीं पुष्टि करूँगा।",
  already_done: (_r, l) => `यह ऑर्डर हो चुका है। किसी और चीज़ के लिए ${desk[l]} से संपर्क करें।`,
};

const ta: Texts = {
  opening: (r, l) => {
    const window = `${r.firstDay} முதல் ${r.lastDay} வரை எந்த நாளிலும் (ஞாயிறு தவிர), காலை, மதியம் அல்லது மாலை`;
    switch (r.reason) {
      case "ADDRESS_ISSUE":
        return `${hello(r, l)} உங்கள் ${r.brand} ஆர்டர் பற்றி Dellivery-இலிருந்து. எங்கள் டெலிவரி பார்ட்னரால் உங்கள் முகவரியைக் கண்டுபிடிக்க முடியவில்லை. வீட்டு எண், அருகிலுள்ள அடையாளம் மற்றும் பின்கோடுடன் முழு முகவரியை அனுப்புங்கள்.`;
      case "FUTURE_DELIVERY_REQUESTED":
        return `${hello(r, l)} உங்கள் ${r.brand} ஆர்டர் பற்றி Dellivery-இலிருந்து. வேறு நாளில் டெலிவரி செய்யச் சொன்னீர்கள். எப்போது வரலாம்? ${window} வர முடியும்.`;
      case "CUSTOMER_REFUSED":
        return `${hello(r, l)} இன்று பெறப்படாத உங்கள் ${r.brand} ஆர்டர் பற்றி Dellivery-இலிருந்து. இந்த ஆர்டர் இன்னும் வேண்டுமா? ஆம் என்றால் மீண்டும் டெலிவரி செய்வோம், இல்லையென்றால் திருப்பி அனுப்புவோம்.`;
      case "COD_NOT_READY":
        if (!r.offerPrepaid) return `${hello(r, l)} உங்கள் ₹${r.amount} ${r.brand} ஆர்டர் பற்றி Dellivery-இலிருந்து. இன்று பணம் தயாராக இல்லை. மீண்டும் எப்போது வரலாம்? ${window} வர முடியும்.`;
        return `${hello(r, l)} உங்கள் ₹${r.amount} ${r.brand} ஆர்டர் பற்றி Dellivery-இலிருந்து. இன்று பணம் தயாராக இல்லை. வேறு நாளில் வரலாம், அல்லது ஆன்லைனில் செலுத்தலாம், நாங்கள் பேமென்ட் லிங்க் அனுப்புவோம். எது வேண்டும்?`;
      default:
        return `${hello(r, l)} உங்கள் ${r.brand} ஆர்டர் பற்றி Dellivery-இலிருந்து. இன்று எங்கள் டெலிவரி பார்ட்னரால் உங்களைத் தொடர்பு கொள்ள முடியவில்லை. மீண்டும் எப்போது வரலாம்? ${window} வர முடியும்.`;
    }
  },
  ask_day: (r) => `எந்த நாள் வசதி? ${r.firstDay} முதல் ${r.lastDay} வரை, ஞாயிறு தவிர.`,
  ask_slot: () => "எந்த நேரம்: காலை, மதியம் அல்லது மாலை?",
  bad_day: (r) => `மன்னிக்கவும், ${r.firstDay} முதல் ${r.lastDay} வரை மட்டுமே டெலிவரி செய்ய முடியும், ஞாயிறு இல்லை. இதில் எந்த நாள் சரி?`,
  confirm_reattempt: (r, l) => `உறுதி செய்கிறேன்: ${formatDate(r.date, l)} ${slotNames.ta[r.slot]} டெலிவரி செய்வோம். சரியா?`,
  done_reattempt: (r, l) => `முடிந்தது. உங்கள் டெலிவரி ${formatDate(r.date, l)} ${slotNames.ta[r.slot]} பதிவு செய்யப்பட்டது. நன்றி!`,
  ask_address: (r, l) => `நன்றி. ${list(r.missing.map((m) => partNames[l][m]), l)} அனுப்புங்கள்.`,
  bad_pincode: (r) => `${r.pincode} சரியாகத் தெரியவில்லை, பின்கோடு 6 இலக்கங்கள். சரியான பின்கோடை அனுப்புங்கள்.`,
  unserviceable_pincode: (r) => `மன்னிக்கவும், பின்கோடு ${r.pincode}-க்கு நாங்கள் டெலிவரி செய்வதில்லை. சரிபார்த்து மீண்டும் அனுப்புங்கள்.`,
  confirm_address: (r) => `புதிய முகவரியை உறுதி செய்கிறேன்: ${r.line1}, ${r.landmark} அருகில், ${r.city} ${r.pincode}. சரியா?`,
  done_address: () => "முடிந்தது. உங்கள் முகவரி புதுப்பிக்கப்பட்டது, அடுத்த டெலிவரி இந்த முகவரிக்கே வரும். நன்றி!",
  confirm_prepaid: () => "பணத்திற்குப் பதிலாக ஆன்லைனில் செலுத்தலாம். இந்த ஆர்டரை ஆன்லைன் பேமென்ட்டுக்கு மாற்றி பேமென்ட் லிங்க் அனுப்பட்டுமா?",
  done_prepaid: (r) => `முடிந்தது. உங்கள் பேமென்ட் லிங்க்: ${r.link}`,
  confirm_rto: (r) => `புரிகிறது. டெலிவரியை ரத்து செய்து பார்சலை ${r.brand}-க்கு திருப்பி அனுப்பட்டுமா?`,
  done_rto: (r) => `முடிந்தது. பார்சல் ${r.brand}-க்கு திருப்பி அனுப்பப்படும். தெரிவித்ததற்கு நன்றி.`,
  not_changed: (r, l) => `சரி, எதையும் மாற்றவில்லை. என்ன வேண்டும் என்று சொல்லுங்கள்: ${options("not_changed", r.options, l)}.`,
  no_discount: () => "மன்னிக்கவும், தள்ளுபடி அல்லது பணத்தைத் திருப்பித் தர முடியாது. உங்களுக்கு வசதியான நாளில் மீண்டும் டெலிவரி செய்யலாம், வேண்டாம் என்றால் திருப்பி அனுப்பலாம்.",
  redirect: (r) => `உங்கள் ${r.brand} டெலிவரிக்கு மட்டுமே என்னால் உதவ முடியும். மீண்டும் டெலிவரி செய்யட்டுமா?`,
  close_abuse: (_r, l) => `சிரமத்திற்கு மன்னிக்கவும். இங்கே நிறுத்துகிறேன். உதவி வேண்டுமென்றால் ${desk[l]}-ஐத் தொடர்பு கொள்ளுங்கள்.`,
  opted_out: () => "சரி. இந்த ஆர்டர் பற்றி இனி உங்களுக்கு மெசேஜ் வராது.",
  unclear: (r, l) => `மன்னிக்கவும், புரியவில்லை. ${options("unclear", r.options, l)} என்று பதில் அனுப்பலாம்.`,
  cash_only: (r) => `மன்னிக்கவும், இந்த ஆர்டருக்கு டெலிவரியின்போது பணமாக மட்டுமே செலுத்த முடியும். மீண்டும் எந்த நாள் வரலாம்? ${r.firstDay} முதல் ${r.lastDay} வரை, ஞாயிறு தவிர.`,
  handoff: () => "எங்கள் குழுவில் ஒருவரை உதவச் சொல்கிறேன். அவர் இங்கே பதில் அளிப்பார்.",
  reminder: (r, l) => `${hello(r, l)} உங்கள் ${r.brand} ஆர்டர் பற்றி நினைவூட்டுகிறோம். முடிந்தபோது இங்கே பதில் அனுப்புங்கள்.`,
  write_pending: () => "நன்றி. இப்போது புதுப்பிக்கிறேன், சிறிது நேரத்தில் இங்கே உறுதி செய்கிறேன்.",
  already_done: (_r, l) => `இந்த ஆர்டர் ஏற்கனவே முடிந்தது. வேறு எதற்கும் ${desk[l]}-ஐத் தொடர்பு கொள்ளுங்கள்.`,
};

const byLanguage: Record<Language, Texts> = { en, hinglish, hi, ta };

export function render(reply: Reply, lang: Language): string {
  const fn = byLanguage[lang][reply.key] as (r: Reply, l: Language) => string;
  return fn(reply, lang);
}
