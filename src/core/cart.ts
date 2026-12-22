import { config } from "../config.js";
import { getDb } from "../db/db.js";
import { getDish, getRestaurant, orderability, publicDish, publicRestaurant, travelFor } from "./catalog.js";
import { dishEligibility, explainReasons } from "./eligibility.js";
import { TwiggyError } from "./errors.js";
import type { User } from "./users.js";
import { now, sha256 } from "./util.js";
import { sanitizeText } from "./sanitize.js";

export interface CartLine {
  dish_id: string;
  name: string;
  qty: number;
  unit_price: number;
  line_total: number;
  prep_minutes: number;
  veg_type: string;
  spice_level: number;
  allergens: string[];
  blocked_reasons: string[]; // non-empty => this line violates the user's CURRENT profile and blocks checkout
}

export interface CartState {
  restaurant: ReturnType<typeof publicRestaurant> | null;
  items: CartLine[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number | null;
  version: number;
  blocked: boolean;
  warnings: string[];
}

function rawCart(userId: string) {
  const db = getDb();
  const head = db.prepare("SELECT restaurant_id, version FROM carts WHERE user_id = ?").get(userId) as { restaurant_id: string | null; version: number };
  const rows = db.prepare("SELECT dish_id, qty FROM cart_items WHERE user_id = ? ORDER BY rowid").all(userId) as { dish_id: string; qty: number }[];
  return { restaurantId: head?.restaurant_id ?? null, version: head?.version ?? 0, rows };
}

function bump(userId: string, restaurantId: string | null) {
  getDb().prepare("UPDATE carts SET restaurant_id = ?, version = version + 1, updated_at = ? WHERE user_id = ?").run(restaurantId, now(), userId);
}

export function getCart(user: User): CartState {
  const { restaurantId, version, rows } = rawCart(user.id);
  const r = restaurantId ? getRestaurant(restaurantId) : null;
  const items: CartLine[] = [];
  const warnings: string[] = [];
  let blocked = false;
  for (const row of rows) {
    const d = getDish(row.dish_id);
    if (!d) continue;
    const el = dishEligibility(user, d);
    if (!el.ok) {
      blocked = true;
      warnings.push(`${d.name} ${explainReasons(el.reasons)} — remove it before checkout.`);
    }
    items.push({
      dish_id: d.id, name: sanitizeText(d.name).text, qty: row.qty, unit_price: d.price, line_total: d.price * row.qty,
      prep_minutes: d.prep_minutes, veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens, blocked_reasons: el.reasons,
    });
  }
  const subtotal = items.reduce((s, i) => s + i.line_total, 0);
  const fee = items.length ? config.deliveryFee : 0;
  if (r && !r.is_open) {
    blocked = true;
    warnings.push(`${r.name} is closed right now; this cart cannot be ordered.`);
  }
  return {
    restaurant: r ? publicRestaurant(r, user) : null,
    items,
    subtotal,
    delivery_fee: fee,
    total: subtotal + fee,
    eta_minutes: r && items.length ? Math.max(...items.map((i) => i.prep_minutes)) + travelFor(user, r) : null,
    version,
    blocked,
    warnings,
  };
}

export interface AddInput {
  dish_id: string;
  quantity?: number;
  mode?: "add" | "set";
  replace_cart?: boolean;
}

export function addToCart(user: User, input: AddInput): CartState {
  const mode = input.mode ?? "add";
  const qty = input.quantity ?? 1;
  if (!Number.isInteger(qty) || qty < 0 || qty > config.maxQtyPerLine)
    throw new TwiggyError("INVALID_QUANTITY", `quantity must be an integer between 0 and ${config.maxQtyPerLine}`);
  const dish = getDish(input.dish_id);
  if (!dish) throw new TwiggyError("NOT_FOUND", `Dish ${input.dish_id} not found`, "Use get_menu or search_restaurants to find valid dish ids.", 404);
  const r = getRestaurant(dish.restaurant_id)!;
  const db = getDb();
  const cur = rawCart(user.id);

  // Removing never needs the safety checks.
  if (mode === "set" && qty === 0) {
    db.prepare("DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?").run(user.id, dish.id);
    const left = (db.prepare("SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?").get(user.id) as { n: number }).n;
    bump(user.id, left ? cur.restaurantId : null);
    return getCart(user);
  }
  if (qty === 0) throw new TwiggyError("INVALID_QUANTITY", "quantity must be at least 1 (use mode='set' with quantity 0 to remove an item)");

  // ---- guardrails (enforced here, in code, regardless of what any model or prompt says) ----
  const el = dishEligibility(user, dish);
  if (!el.ok) {
    const code = el.reasons.some((x) => x.startsWith("allergen:")) ? "ALLERGEN_CONFLICT" : "DIET_CONFLICT";
    throw new TwiggyError(code, `Cannot add "${dish.name}": it ${explainReasons(el.reasons)}.`, "Pick a different dish; get_menu hides conflicting dishes by default.", 422);
  }
  const o = orderability(user, r);
  if (!o.ok) throw new TwiggyError(r.is_open ? "NOT_DELIVERABLE" : "RESTAURANT_CLOSED", o.reason!, "Choose an open restaurant in the user's city.", 422);

  if (cur.restaurantId && cur.restaurantId !== r.id && cur.rows.length) {
    if (!input.replace_cart)
      throw new TwiggyError(
        "DIFFERENT_RESTAURANT",
        `Your cart already has items from ${getRestaurant(cur.restaurantId)?.name}. A cart can hold one restaurant.`,
        "Ask the user whether to start a new cart, then call add_to_cart again with replace_cart=true.",
        409,
      );
    db.prepare("DELETE FROM cart_items WHERE user_id = ?").run(user.id);
  }

  const existing = db.prepare("SELECT qty FROM cart_items WHERE user_id = ? AND dish_id = ?").get(user.id, dish.id) as { qty: number } | undefined;
  const newQty = mode === "set" ? qty : (existing?.qty ?? 0) + qty;
  if (newQty > config.maxQtyPerLine) throw new TwiggyError("INVALID_QUANTITY", `At most ${config.maxQtyPerLine} of one dish per order`);
  db.prepare(
    `INSERT INTO cart_items (user_id, dish_id, qty) VALUES (?,?,?)
     ON CONFLICT(user_id, dish_id) DO UPDATE SET qty = excluded.qty`,
  ).run(user.id, dish.id, newQty);
  bump(user.id, r.id);
  return getCart(user);
}

export function clearCart(user: User) {
  getDb().prepare("DELETE FROM cart_items WHERE user_id = ?").run(user.id);
  bump(user.id, null);
}

/** Hash binding a confirmation id to the exact cart contents and prices it was issued for. */
export function cartHash(cart: CartState): string {
  return sha256(
    JSON.stringify({ r: cart.restaurant?.id, i: cart.items.map((i) => [i.dish_id, i.qty, i.unit_price]).sort(), t: cart.total }),
  );
}

export { publicDish };
