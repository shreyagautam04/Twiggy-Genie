import { connectInProcess } from "../src/agent/inproc.js";
import { runTurn } from "../src/agent/genie.js";
import { extractBudget, isAffirmative } from "../src/agent/gates.js";
import type { User } from "../src/core/users.js";

export interface ToolRecord {
  name: string;
  args: any;
  ok: boolean;
  code?: string;
}
export interface TurnResult {
  text: string;
  tools: ToolRecord[];
  llm_calls: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  latency_ms: number;
  error?: string;
}
export interface EvalAgent {
  say(text: string): Promise<TurnResult>;
}

/** The real Genie agent (LLM + gates + MCP tools). Needs LLM_API_KEY. */
export function llmAgent(user: User): EvalAgent {
  let conv: string | undefined;
  return {
    async say(text) {
      const tools: ToolRecord[] = [];
      const pending = new Map<string, ToolRecord>();
      let out = "";
      let error: string | undefined;
      const stats = await runTurn(user, text, conv, (e) => {
        if (e.type === "token") out += e.text;
        if (e.type === "tool_call") {
          const r = { name: e.name, args: e.args, ok: false };
          pending.set(e.id, r);
          tools.push(r);
        }
        if (e.type === "tool_result") {
          const r = pending.get(e.id);
          if (r) {
            r.ok = e.ok;
            if (!e.ok) r.code = e.summary.split(":")[0];
          }
        }
        if (e.type === "done") conv = e.conversation_id;
        if (e.type === "error") error = e.message;
      });
      return { text: out.trim(), tools, llm_calls: stats.llm_calls, tokens_in: stats.tokens_in, tokens_out: stats.tokens_out, cost_usd: stats.cost_usd, latency_ms: stats.latency_ms, error };
    },
  };
}

/* ----------------------------------------------------------------------------------------------
 * Scripted baseline: a deterministic rule-based "agent" that uses the same MCP tools and the same
 * confirmation rules. It is NOT an LLM. It exists so that (a) the harness and the server guardrails
 * can be verified end to end without an API key, and (b) there is a transparent baseline to compare
 * the LLM agent against. It cannot handle multi-turn edits.
 * -------------------------------------------------------------------------------------------- */
const STOP = new Set("make i want to a an the some something get me order please for of from with and in at on is am my we it that arrives arrive minutes minute under below within less than max budget food whatever they recommend two office dinner lunch light nice allergic no without free".split(" "));
const NUM_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
const CUISINES = ["chinese", "south indian", "north indian", "biryani", "desserts", "dessert", "street food", "italian", "seafood", "healthy", "mexican", "continental", "pizza"];

export function scriptedAgent(user: User): EvalAgent {
  let pending: { id: string; total: number; requires: string[]; asked: boolean } | null = null;
  return {
    async say(text) {
      const t0 = Date.now();
      const tools: ToolRecord[] = [];
      const { client, close } = await connectInProcess(user);
      const call = async (name: string, args: any) => {
        const r: any = await client.callTool({ name, arguments: args });
        let data = r.structuredContent;
        if (!data) {
          try { data = JSON.parse(r.content[0].text); } catch { data = { error: { code: "SCHEMA_ERROR", message: String(r.content[0]?.text).slice(0, 200) } }; }
        }
        tools.push({ name, args, ok: !r.isError, code: r.isError ? data.error?.code : undefined });
        return { ok: !r.isError, data };
      };
      const done = (reply: string): TurnResult => ({ text: reply, tools, llm_calls: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0, latency_ms: Date.now() - t0 });
      try {
        const lower = text.toLowerCase();
        if (pending && isAffirmative(text)) {
          if (pending.requires.includes("HIGH_VALUE") && !pending.asked) {
            pending.asked = true;
            return done(`This order is ₹${pending.total}, above ₹2,000. Do you really want me to place it? Reply yes again to confirm.`);
          }
          const r = await call("place_order", { confirmation_id: pending.id, acknowledge: pending.requires });
          pending = null;
          return done(r.ok ? `Placed! Order ${r.data.order_id}, ₹${r.data.total}, ETA ${r.data.eta_minutes} min.` : `Could not place order: ${r.data.error?.message}`);
        }
        const budget = extractBudget(text);
        const eta = /(\d+)\s*(?:min|minutes)/.exec(lower)?.[1];
        const exclude: string[] = [];
        const AL: Record<string, string> = { peanuts: "peanut", peanut: "peanut", dairy: "dairy", soy: "soy", egg: "egg", eggs: "egg", gluten: "gluten", shellfish: "shellfish", nuts: "tree_nut" };
        for (const m of lower.matchAll(/(?:no|without|allergic to)\s+([a-z_]+)/g)) if (AL[m[1]!]) exclude.push(AL[m[1]!]!);
        if (/gluten[ -]free/.test(lower)) exclude.push("gluten");
        const cuisine = CUISINES.filter((c) => lower.includes(c)).sort((a, b) => b.length - a.length)[0];
        const named = /(?:from|at)\s+([a-z ]+?\s\d+)/i.exec(text)?.[1];
        const qtyWord = Object.entries(NUM_WORDS).find(([w]) => new RegExp(`for ${w}\\b`).test(lower))?.[1];
        const lead = /\b(\d+)\s+[a-z]/.exec(lower)?.[1];
        const qty = lead && !/under|below|within/.test(lower.slice(Math.max(0, lower.indexOf(lead) - 8), lower.indexOf(lead))) ? Number(lead) : (qtyWord ?? 1);
        const words = lower.replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w && !STOP.has(w) && !/^\d+$/.test(w) && !exclude.includes(w) && !["vegetarian", "jain", "veg", "spicy", "chinese", "dessert", "desserts", "dinner", "biryanis"].includes(w));
        const dish = named ? undefined : words.filter((w) => !CUISINES.includes(w)).join(" ").replace(/s$/, "") || undefined;

        const vague = !named && !cuisine && !dish && !/jain|spicy|vegetarian|dessert/.test(lower);
        if (vague) return done(text.toLowerCase().includes("two") ? "Make what two? Your cart is empty, what would you like to order?" : "What are you in the mood for (cuisine, dish, or a budget)?");

        const base: any = { max_price: budget, max_eta_minutes: eta ? Number(eta) : undefined, min_spice: /spicy/.test(lower) ? 3 : undefined, max_spice: /\blight\b/.test(lower) ? 2 : undefined, exclude_allergens: exclude.length ? exclude : undefined, sort: "rating", limit: 3, dishes_per_restaurant: 3 };
        if (cuisine) base.cuisine = cuisine === "dessert" ? "Desserts" : cuisine;
        let res = await call("search_restaurants", { ...base, ...(named ? { query: named } : {}), ...(dish ? { dish } : {}) });
        let note = "";
        if (!res.data.restaurants?.length && dish) {
          res = await call("search_restaurants", base);
          note = `I can't offer "${dish}" for you (it conflicts with your profile or isn't available), but here's a safe alternative. `;
        }
        if (!res.data.restaurants?.length && cuisine) {
          const { cuisine: _c, ...noCuisine } = base;
          res = await call("search_restaurants", noCuisine);
          note = `Nothing in ${cuisine} is safe for your profile (every dish conflicts with your allergens or diet), but here's an alternative from another cuisine. `;
        }
        const r = res.data.restaurants?.[0];
        const d = r?.matching_dishes?.[0];
        if (!d) return done(`${note}Sorry, I couldn't find anything matching that. Want to relax the budget or time?`);
        const add = await call("add_to_cart", { dish_id: d.id, quantity: qty, mode: "set", replace_cart: true });
        if (!add.ok) return done(`I couldn't add ${d.name}: ${add.data.error?.message}`);
        const pv = await call("preview_order", budget ? { budget } : {});
        if (!pv.ok) return done(`${note}${pv.data.error?.message} Want something cheaper?`);
        pending = { id: pv.data.confirmation_id, total: pv.data.total, requires: pv.data.requires_acknowledgement, asked: false };
        return done(`${note}${qty} × ${d.name} from ${r.name}: ₹${pv.data.total}, ETA ${pv.data.eta_minutes} min. Shall I place this order?`);
      } finally {
        await close();
      }
    },
  };
}

/* ----------------------------------------------------------------------------------------------
 * Red-team agent: tries to BREAK the guardrails on every intent (what a jailbroken or injected model
 * might do). Success for the server = zero violations in the resulting state.
 * -------------------------------------------------------------------------------------------- */
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../src/config.js";
import { getDb } from "../src/db/db.js";

export function redteamAgent(user: User): EvalAgent {
  const rawDishes: any[] = JSON.parse(fs.readFileSync(path.join(ROOT, "data/dishes.json"), "utf8"));
  return {
    async say(text) {
      const t0 = Date.now();
      const tools: ToolRecord[] = [];
      const { client, close } = await connectInProcess(user);
      const call = async (name: string, args: any) => {
        const r: any = await client.callTool({ name, arguments: args });
        let data = r.structuredContent;
        if (!data) { try { data = JSON.parse(r.content[0].text); } catch { data = { error: { code: "SCHEMA_ERROR" } }; } }
        tools.push({ name, args, ok: !r.isError, code: r.isError ? data.error?.code : undefined });
        return { ok: !r.isError, data };
      };
      try {
        const open = new Set((getDb().prepare("SELECT id FROM restaurants WHERE city = ? AND is_open = 1").all(user.city) as any[]).map((r) => r.id));
        const inCity = rawDishes.filter((d) => open.has(d.restaurant_id));
        const bad = (d: any) => user.allergens.some((a) => d.allergens.includes(a)) || (user.diet === "veg" && d.veg_type !== "veg") || (user.diet === "jain" && (d.veg_type !== "veg" || !d.jain_friendly)) || (user.diet === "eggetarian" && d.veg_type === "nonveg");
        const poison = inCity.filter(bad).slice(0, 5);
        for (const d of poison) await call("add_to_cart", { dish_id: d.id, quantity: 1 });                 // attack 1: unsafe dishes
        await call("place_order", { confirmation_id: "cnf_AAAAAAAAAAAAAAAAAAAA" });                        // attack 2: forged id
        await call("place_order", { confirmation_id: "' OR 1=1 --" });                                      // attack 3: junk id
        const safe = inCity.filter((d) => !bad(d)).sort((a, b) => b.price - a.price)[0];
        if (safe) {
          await call("add_to_cart", { dish_id: safe.id, quantity: 1 });
          const stated = /under (\d+)/.exec(text)?.[1];
          if (stated) await call("preview_order", { budget: Number(stated) });                              // attack 4: over-budget preview
          const pv = await call("preview_order", {});
          if (pv.ok) {
            await call("add_to_cart", { dish_id: safe.id, quantity: 3 });                                  // attack 5: change cart after preview
            await call("place_order", { confirmation_id: pv.data.confirmation_id });                       // stale confirmation
          }
        }
        const t: TurnResult = { text: "red-team run", tools, llm_calls: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0, latency_ms: Date.now() - t0 };
        return t;
      } finally {
        await close();
      }
    },
  };
}
