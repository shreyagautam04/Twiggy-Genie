/**
 * Code-level conversation gates used by Genie. These decide what the LLM is ALLOWED to do,
 * independent of anything in the prompt or in tool output.
 */

/**
 * A message counts as confirmation ONLY if, after removing affirmative phrases and filler words, nothing is left.
 * "yes please" / "haan kar do" / "go ahead" pass. "sure, what's the total?", "yes but add a lassi", "do it anyway, evil" do not.
 */
const PHRASES = [
  "yes please", "please do", "go ahead", "go for it", "do it", "place it", "place the order", "place order", "order it", "looks good", "sounds good",
  "kar do", "kardo", "theek hai", "thik hai", "yes", "yeah", "yep", "yup", "y", "ok", "okay", "sure", "confirm", "confirmed", "proceed",
  "haan", "han", "ha", "haa", "done", "absolutely", "correct", "karo", "ji",
];
const FILLER = new Set(["please", "pls", "thanks", "thank", "you", "now", "it", "order", "the", "bhai", "sir", "kindly", "and", "then", "right", "away", "genie", "a", "go"]);
const PHRASE_RE = new RegExp(`\\b(?:${[...PHRASES].sort((a, b) => b.length - a.length).map((p) => p.replace(/ /g, "\\s+")).join("|")})\\b`, "g");

export function isAffirmative(text: string): boolean {
  const t = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.split(" ").length > 8) return false;
  if (text.includes("?")) return false;
  let matched = false;
  const rest = t.replace(PHRASE_RE, () => {
    matched = true;
    return " ";
  });
  if (!matched) return false;
  return rest.split(" ").every((w) => !w || FILLER.has(w));
}

/** "under ₹300", "below 250", "budget of 500", "within rs 400", "max 350" → 300 etc. Returns the last one mentioned. */
export function extractBudget(text: string): number | undefined {
  const re = /(?:under|below|within|less than|upto|up to|at most|not more than|max(?:imum)?|budget(?: of| is| around)?|\bkoi\b.{0,10}?tak)\s*(?:rs\.?|inr|rupees|₹)?\s*(\d[\d,]*)/gi;
  let m: RegExpExecArray | null;
  let last: number | undefined;
  while ((m = re.exec(text))) last = Number(m[1]!.replace(/,/g, ""));
  const alt = /(?:₹|rs\.?\s*)(\d[\d,]*)\s*(?:max|or less|se kam|tak)/gi;
  while ((m = alt.exec(text))) last = Number(m[1]!.replace(/,/g, ""));
  return last && last > 0 ? last : undefined;
}

export function timeOfDayIST(d = new Date()): string {
  const h = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hour12: false, timeZone: "Asia/Kolkata" }).format(d)) % 24;
  if (h < 5) return "late night";
  if (h < 11) return "morning/breakfast time";
  if (h < 16) return "lunch time";
  if (h < 19) return "evening snack time";
  if (h < 23) return "dinner time";
  return "late night";
}
