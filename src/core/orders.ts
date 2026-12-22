import { EventEmitter } from "node:events";
import { config } from "../config.js";
import { getDb } from "../db/db.js";
import { cartHash, clearCart, getCart } from "./cart.js";
import { getRestaurant, orderability } from "./catalog.js";
import { TwiggyError } from "./errors.js";
import { audit, type User } from "./users.js";
import { inr, now, orderId, randomId, safeJson } from "./util.js";

export const STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
export type Status = (typeof STATUSES)[number] | "CANCELLED";
export const orderEvents = new EventEmitter();

export type AckCode = "OVER_DEFAULT_BUDGET" | "HIGH_VALUE";

/* ------------------------------------------------------------------ preview */

export function previewOrder(user: User, opts: { budget?: number } = {}) {
  const cart = getCart(user);
  if (!cart.items.length || !cart.restaurant) throw new TwiggyError("EMPTY_CART", "The cart is empty.", "Add dishes with add_to_cart first.");
  if (cart.blocked) throw new TwiggyError("CART_BLOCKED", cart.warnings.join(" "), "Remove the conflicting items (add_to_cart mode='set', quantity=0).", 422);
  const r = getRestaurant(cart.restaurant.id)!;
  const o = orderability(user, r);
  if (!o.ok) throw new TwiggyError("RESTAURANT_CLOSED", o.reason!, undefined, 422);

  // A stated budget is sticky: once the user gave one, later previews inherit it (e.g. after "make it two")
  // unless the caller passes a new value, which the agent should only do when the user changes the limit.
  const stored = (getDb().prepare("SELECT budget_cap FROM carts WHERE user_id = ?").get(user.id) as { budget_cap: number | null }).budget_cap;
  const budget = opts.budget ?? stored ?? undefined;
  if (opts.budget !== undefined) {
    if (!Number.isFinite(opts.budget) || opts.budget <= 0) throw new TwiggyError("INVALID_BUDGET", "budget must be a positive number");
    getDb().prepare("UPDATE carts SET budget_cap = ? WHERE user_id = ?").run(Math.round(opts.budget), user.id);
  }
  if (budget !== undefined) {
    if (cart.total > budget)
      throw new TwiggyError(
        "BUDGET_EXCEEDED",
        `Cart total ${inr(cart.total)} is above the stated budget of ${inr(budget)}.`,
        "Reduce quantities or pick cheaper dishes. Only raise the budget if the user explicitly says so.",
        422,
      );
  }

  const requires: AckCode[] = [];
  const warnings: string[] = [];
  if (cart.total > user.budget) {
    requires.push("OVER_DEFAULT_BUDGET");
    warnings.push(`Total ${inr(cart.total)} is above the user's default budget of ${inr(user.budget)}.`);
  }
  if (cart.total > config.highValueThreshold) {
    requires.push("HIGH_VALUE");
    warnings.push(`Total ${inr(cart.total)} is above ${inr(config.highValueThreshold)}. Ask the user to confirm the amount again before placing.`);
  }

  const id = randomId("cnf", 16);
  const expires = now() + config.confirmationTtlSeconds * 1000;
  getDb()
    .prepare("INSERT INTO confirmations (id,user_id,cart_hash,total,budget,requires_ack,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(id, user.id, cartHash(cart), cart.total, budget ?? null, JSON.stringify(requires), expires, now());

  return {
    confirmation_id: id,
    expires_at: new Date(expires).toISOString(),
    expires_in_seconds: config.confirmationTtlSeconds,
    restaurant: { id: cart.restaurant.id, name: cart.restaurant.name },
    items: cart.items.map((i) => ({ dish_id: i.dish_id, name: i.name, qty: i.qty, unit_price: i.unit_price, line_total: i.line_total })),
    subtotal: cart.subtotal,
    delivery_fee: cart.delivery_fee,
    total: cart.total,
    eta_minutes: cart.eta_minutes!,
    delivery_address: deliveryAddress(user),
    warnings,
    requires_acknowledgement: requires,
    message: `Show this preview to the user and wait for an explicit "yes". Then call place_order with confirmation_id ${id}${requires.length ? ` and acknowledge=${JSON.stringify(requires)}` : ""}.`,
  };
}

export const deliveryAddress = (u: User) => u.address.trim() || `Pinned location in ${u.city} (no street address on file)`;

/* -------------------------------------------------------------------- place */

export function placeOrder(user: User, input: { confirmation_id: string; acknowledge?: string[] }) {
  const db = getDb();
  const c = db.prepare("SELECT * FROM confirmations WHERE id = ? AND user_id = ?").get(String(input.confirmation_id ?? ""), user.id) as any;
  // Unknown id and "someone else's id" are indistinguishable on purpose.
  if (!c) throw new TwiggyError("INVALID_CONFIRMATION", "Unknown confirmation id. place_order requires the confirmation_id returned by preview_order.", "Call preview_order, show it to the user, and wait for their yes.", 403);
  if (c.used_at) throw new TwiggyError("CONFIRMATION_USED", "This confirmation id was already used.", "Call preview_order again for a new order.", 409);
  if (c.expires_at < now()) throw new TwiggyError("CONFIRMATION_EXPIRED", "This confirmation id has expired.", "Call preview_order again and re-confirm with the user.", 410);

  const cart = getCart(user);
  if (!cart.items.length) throw new TwiggyError("EMPTY_CART", "The cart is empty.");
  if (cartHash(cart) !== c.cart_hash)
    throw new TwiggyError("CART_CHANGED", "The cart changed after the preview, so the confirmation is no longer valid.", "Call preview_order again and re-confirm.", 409);
  if (cart.blocked) throw new TwiggyError("CART_BLOCKED", cart.warnings.join(" "), undefined, 422);
  const r = getRestaurant(cart.restaurant!.id)!;
  const o = orderability(user, r);
  if (!o.ok) throw new TwiggyError("RESTAURANT_CLOSED", o.reason!, undefined, 422);

  const need = safeJson<string[]>(c.requires_ack, []);
  const have = new Set(input.acknowledge ?? []);
  const missing = need.filter((x) => !have.has(x));
  if (missing.length)
    throw new TwiggyError(
      "ACKNOWLEDGEMENT_REQUIRED",
      `This order needs explicit user acknowledgement: ${missing.join(", ")} (total ${inr(cart.total)}).`,
      `Ask the user to confirm the amount, then call place_order again with acknowledge=${JSON.stringify(need)}.`,
      428,
    );
  if (c.budget !== null && cart.total > c.budget) throw new TwiggyError("BUDGET_EXCEEDED", "Total exceeds the budget set at preview.", undefined, 422);

  // ---- all checks passed: consume confirmation, create order, empty cart (single transaction) ----
  const t = now();
  const prep = Math.max(...cart.items.map((i) => i.prep_minutes));
  const travel = cart.eta_minutes! - prep;
  const sim = config.sim;
  const acceptedAt = t + sim.placedSeconds * 1000;
  const preparingAt = acceptedAt + sim.acceptedSeconds * 1000;
  const ofdAt = preparingAt + ((prep * 60) / sim.speed) * 1000;
  const deliveredAt = ofdAt + ((travel * 60) / sim.speed) * 1000;
  const id = orderId();
  db.exec("BEGIN IMMEDIATE");
  try {
    const upd = db.prepare("UPDATE confirmations SET used_at = ? WHERE id = ? AND used_at IS NULL").run(t, c.id);
    if (Number(upd.changes) !== 1) throw new TwiggyError("CONFIRMATION_USED", "This confirmation id was already used.", undefined, 409);
    db.prepare(
      `INSERT INTO orders (id,user_id,restaurant_id,items,subtotal,delivery_fee,total,address,status,eta_minutes,confirmation_id,placed_at,accepted_at,preparing_at,out_for_delivery_at,delivered_at,history)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id, user.id, r.id, JSON.stringify(cart.items.map((i) => ({ dish_id: i.dish_id, name: i.name, qty: i.qty, unit_price: i.unit_price }))),
      cart.subtotal, cart.delivery_fee, cart.total, deliveryAddress(user), "PLACED", cart.eta_minutes!, c.id, t,
      Math.round(acceptedAt), Math.round(preparingAt), Math.round(ofdAt), Math.round(deliveredAt), JSON.stringify([{ status: "PLACED", at: t }]),
    );
    clearCart(user);
    db.prepare("UPDATE carts SET budget_cap = NULL WHERE user_id = ?").run(user.id);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  audit(user.id, "order_placed", { order: id, total: cart.total });
  const order = getOrder(user, id);
  orderEvents.emit("update", { userId: user.id, order });
  return order;
}

/* ---------------------------------------------------------------- tracking */

function targetStatus(o: any, t: number): Status {
  if (o.cancelled_at) return "CANCELLED";
  if (t >= o.delivered_at) return "DELIVERED";
  if (t >= o.out_for_delivery_at) return "OUT_FOR_DELIVERY";
  if (t >= o.preparing_at) return "PREPARING";
  if (t >= o.accepted_at) return "ACCEPTED";
  return "PLACED";
}

/** Brings one order's stored status up to date (pure function of time). Emits an event on change. */
function sync(row: any): any {
  const t = now();
  const target = targetStatus(row, t);
  if (target === row.status) return row;
  const history = safeJson<{ status: string; at: number }[]>(row.history, []);
  const stageAt: Record<string, number> = { ACCEPTED: row.accepted_at, PREPARING: row.preparing_at, OUT_FOR_DELIVERY: row.out_for_delivery_at, DELIVERED: row.delivered_at };
  // record every intermediate stage we passed (e.g. after a server restart)
  const from = STATUSES.indexOf(row.status);
  const to = STATUSES.indexOf(target as any);
  for (let i = from + 1; i <= to; i++) history.push({ status: STATUSES[i]!, at: stageAt[STATUSES[i]!] ?? t });
  getDb().prepare("UPDATE orders SET status = ?, history = ? WHERE id = ? AND status = ?").run(target, JSON.stringify(history), row.id, row.status);
  const fresh = getDb().prepare("SELECT * FROM orders WHERE id = ?").get(row.id);
  return fresh;
}

function remainingMinutes(o: any): number {
  const t = now();
  if (o.status === "DELIVERED" || o.status === "CANCELLED") return 0;
  const prep = o.eta_minutes; // sim minutes total; split below proportionally to scheduled stage lengths
  const scheduledSim = ((o.delivered_at - o.preparing_at) / 1000) * (config.sim.speed / 60);
  if (t < o.preparing_at) return Math.max(1, Math.round(prep));
  return Math.max(1, Math.ceil(Math.min(scheduledSim, ((o.delivered_at - t) / 1000) * (config.sim.speed / 60))));
}

function shape(row: any) {
  const history = safeJson<{ status: string; at: number }[]>(row.history, []);
  const rest = getRestaurant(row.restaurant_id);
  return {
    order_id: row.id,
    status: row.status as Status,
    restaurant: { id: row.restaurant_id, name: rest?.name ?? row.restaurant_id },
    items: safeJson<any[]>(row.items, []),
    subtotal: row.subtotal,
    delivery_fee: row.delivery_fee,
    total: row.total,
    delivery_address: row.address,
    eta_minutes: row.eta_minutes,
    eta_remaining_minutes: remainingMinutes(row),
    can_cancel: row.status === "PLACED" || row.status === "ACCEPTED",
    placed_at: new Date(row.placed_at).toISOString(),
    history: history.map((h) => ({ status: h.status, at: new Date(h.at).toISOString() })),
  };
}

export function getOrder(user: User, id?: string) {
  const db = getDb();
  const row = (id
    ? db.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?").get(id, user.id)
    : db.prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 1").get(user.id)) as any;
  if (!row) throw new TwiggyError("NOT_FOUND", id ? `Order ${id} not found` : "You have no orders yet.", undefined, 404);
  const synced = sync(row);
  if (synced !== row) orderEvents.emit("update", { userId: user.id, order: shape(synced) });
  return shape(synced);
}

export function listOrders(user: User, limit = 20) {
  const rows = getDb().prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT ?").all(user.id, limit) as any[];
  return rows.map((r) => shape(sync(r)));
}

export function cancelOrder(user: User, id: string) {
  const row = getDb().prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?").get(id, user.id) as any;
  if (!row) throw new TwiggyError("NOT_FOUND", `Order ${id} not found`, undefined, 404);
  const cur = sync(row);
  if (cur.status === "CANCELLED") return shape(cur);
  if (cur.status !== "PLACED" && cur.status !== "ACCEPTED")
    throw new TwiggyError("CANNOT_CANCEL", `Order is already ${cur.status} and can no longer be cancelled.`, "Orders can be cancelled only while PLACED or ACCEPTED.", 409);
  const history = safeJson<any[]>(cur.history, []);
  history.push({ status: "CANCELLED", at: now() });
  getDb().prepare("UPDATE orders SET status='CANCELLED', cancelled_at=?, history=? WHERE id=?").run(now(), JSON.stringify(history), id);
  audit(user.id, "order_cancelled", { order: id });
  const out = getOrder(user, id);
  orderEvents.emit("update", { userId: user.id, order: out });
  return out;
}

/** Background simulator: advances every active order once a second and pushes events to SSE listeners. */
export function startSimulator(): () => void {
  const timer = setInterval(() => {
    try {
      const rows = getDb().prepare("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')").all() as any[];
      for (const r of rows) {
        const s = sync(r);
        if (s !== r) orderEvents.emit("update", { userId: r.user_id, order: shape(s) });
      }
    } catch {
      /* DB closed during shutdown/tests */
    }
  }, 1000);
  timer.unref();
  return () => clearInterval(timer);
}

/** "Usuals": what the user orders most (G2 preference memory). */
export function usuals(user: User) {
  const rows = getDb().prepare("SELECT restaurant_id, items FROM orders WHERE user_id = ? AND status != 'CANCELLED' ORDER BY placed_at DESC LIMIT 30").all(user.id) as any[];
  const rc = new Map<string, number>();
  const dc = new Map<string, { name: string; n: number; restaurant_id: string }>();
  for (const r of rows) {
    rc.set(r.restaurant_id, (rc.get(r.restaurant_id) ?? 0) + 1);
    for (const it of safeJson<any[]>(r.items, [])) {
      const e = dc.get(it.dish_id) ?? { name: it.name, n: 0, restaurant_id: r.restaurant_id };
      e.n += it.qty;
      dc.set(it.dish_id, e);
    }
  }
  const topR = [...rc.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([id, n]) => ({ restaurant_id: id, name: getRestaurant(id)?.name ?? id, orders: n }));
  const topD = [...dc.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 3).map(([id, v]) => ({ dish_id: id, name: v.name, restaurant_id: v.restaurant_id, times_ordered: v.n }));
  return { restaurants: topR, dishes: topD };
}
