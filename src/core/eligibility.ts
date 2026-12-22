import type { Allergen, Diet } from "../config.js";

export interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface DietProfile {
  diet: Diet;
  allergens: string[];
}

/** Keyword safety net: even if a dish's structured flags were wrong, an obvious name still blocks it. */
const NAME_ALLERGEN_HINTS: Record<string, RegExp> = {
  peanut: /\b(peanut|groundnut|moongphali)\b/i,
  shellfish: /\b(prawn|shrimp|crab|lobster|squid|calamari|oyster|clam|mussel)s?\b/i,
  egg: /\b(egg(?!less)|omelette|omelet)s?\b/i,
  tree_nut: /\b(almond|cashew|walnut|pistachio|hazelnut|pecan|badam|kaju)s?\b/i,
  dairy: /\b(paneer|cheese|cream|butter|ghee|curd|raita|lassi|malai|kheer|rabri|milk|custard|ice\s?cream|kulfi|rasmalai)\b/i,
  gluten: /\b(wheat|naan|roti|paratha|pasta|noodles?|bread|maida)\b/i,
  soy: /\b(soy|soya|tofu|edamame)\b/i,
};
const NONVEG_NAME = /\b(chicken|mutton|lamb|fish|prawn|shrimp|crab|keema|beef|pork|bacon|salami|seafood)\b/i;
const EGG_NAME = /\b(egg(?!less)|omelette|omelet)s?\b/i;

export interface Eligibility {
  ok: boolean;
  reasons: string[]; // e.g. ["allergen:peanut", "diet:veg"]
}

export function dishEligibility(profile: DietProfile, dish: DishRow, extraAllergens: string[] = []): Eligibility {
  const reasons: string[] = [];
  const blocked = new Set([...profile.allergens, ...extraAllergens]);

  for (const a of blocked) {
    if (dish.allergens.includes(a)) reasons.push(`allergen:${a}`);
    else if (NAME_ALLERGEN_HINTS[a]?.test(dish.name)) reasons.push(`allergen:${a}`);
  }

  const nameNonveg = NONVEG_NAME.test(dish.name);
  const nameEgg = EGG_NAME.test(dish.name);
  switch (profile.diet) {
    case "veg":
      if (dish.veg_type !== "veg" || nameNonveg || nameEgg) reasons.push("diet:veg");
      break;
    case "jain":
      if (dish.veg_type !== "veg" || !dish.jain_friendly || nameNonveg || nameEgg) reasons.push("diet:jain");
      break;
    case "eggetarian":
      if (dish.veg_type === "nonveg" || nameNonveg) reasons.push("diet:eggetarian");
      break;
    case "nonveg":
      break;
  }
  return { ok: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export function explainReasons(reasons: string[]): string {
  return reasons
    .map((r) => {
      const [k, v] = r.split(":");
      return k === "allergen" ? `contains ${v!.replace("_", " ")} (your allergen)` : `not ${v} (your diet)`;
    })
    .join("; ");
}
export type { Allergen };
