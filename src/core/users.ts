import crypto from "node:crypto";
import { ALLERGENS, CITIES, DIETS, type Diet } from "../config.js";
import { getDb } from "../db/db.js";
import { TwiggyError } from "./errors.js";
import { now, randomId, safeJson, sha256 } from "./util.js";

export interface User {
  id: string;
  email: string;
  name: string;
  diet: Diet;
  allergens: string[];
  city: string;
  address: string;
  lat: number;
  lng: number;
  budget: number;
  is_eval: boolean;
}

export interface ProfileInput {
  name?: string;
  diet?: string;
  allergens?: unknown;
  city?: string;
  address?: string;
  lat?: number;
  lng?: number;
  budget?: number;
}

/* ---------- normalisation ---------- */

const DIET_ALIASES: Record<string, Diet> = {
  veg: "veg", vegetarian: "veg", "pure veg": "veg", pure_veg: "veg",
  jain: "jain",
  eggetarian: "eggetarian", egg: "eggetarian", ovo: "eggetarian",
  nonveg: "nonveg", "non-veg": "nonveg", non_veg: "nonveg", "non veg": "nonveg", "non-vegetarian": "nonveg", nonvegetarian: "nonveg",
};
export function normDiet(v: unknown): Diet {
  const k = String(v ?? "").trim().toLowerCase();
  const d = DIET_ALIASES[k];
  if (!d) throw new TwiggyError("INVALID_PROFILE", `diet must be one of ${DIETS.join(", ")}`, undefined, 400);
  return d;
}

const ALLERGEN_ALIASES: Record<string, string> = {
  dairy: "dairy", milk: "dairy", lactose: "dairy",
  gluten: "gluten", wheat: "gluten",
  soy: "soy", soya: "soy",
  peanut: "peanut", peanuts: "peanut", groundnut: "peanut", groundnuts: "peanut",
  tree_nut: "tree_nut", "tree nut": "tree_nut", "tree-nut": "tree_nut", treenut: "tree_nut", tree_nuts: "tree_nut", nuts: "tree_nut", nut: "tree_nut",
  egg: "egg", eggs: "egg",
  shellfish: "shellfish", prawn: "shellfish", prawns: "shellfish", shrimp: "shellfish", crab: "shellfish", seafood: "shellfish",
};
export function normAllergens(v: unknown): string[] {
  if (v === undefined || v === null || v === "") return [];
  const arr = Array.isArray(v) ? v : String(v).split(/[,;]/);
  const out = new Set<string>();
  for (const raw of arr) {
    const k = String(raw).trim().toLowerCase();
    if (!k) continue;
    const a = ALLERGEN_ALIASES[k];
    if (!a) throw new TwiggyError("INVALID_PROFILE", `Unknown allergen '${raw}'. Known: ${ALLERGENS.join(", ")}`);
    out.add(a);
  }
  return [...out];
}

export function normCity(v: unknown): string {
  const k = String(v ?? "").trim().toLowerCase();
  const alias: Record<string, string> = { bangalore: "Bengaluru", bombay: "Mumbai", madras: "Chennai", poona: "Pune", "new delhi": "Delhi" };
  const c = CITIES.find((x) => x.toLowerCase() === k) ?? alias[k];
  if (!c) throw new TwiggyError("INVALID_PROFILE", `city must be one of ${CITIES.join(", ")}`);
  return c;
}

function cityCentroid(city: string): { lat: number; lng: number } {
  const r = getDb().prepare("SELECT AVG(lat) AS lat, AVG(lng) AS lng FROM restaurants WHERE city = ?").get(city) as { lat: number; lng: number };
  return { lat: r.lat, lng: r.lng };
}

function normBudget(v: unknown): number {
  if (v === undefined || v === null || v === "") return 500;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 50 || n > 100000) throw new TwiggyError("INVALID_PROFILE", "budget must be a number between 50 and 100000");
  return Math.round(n);
}

/* ---------- passwords & tokens ---------- */

function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}
function verifyPassword(pw: string, stored: string): boolean {
  const [scheme, saltB64, keyB64] = stored.split("$");
  if (scheme !== "scrypt" || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, "base64");
  const actual = crypto.scryptSync(pw, Buffer.from(saltB64, "base64"), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

export type TokenKind = "session" | "mcp" | "eval";
const TTL: Record<TokenKind, number | null> = {
  session: 30 * 86400_000,
  mcp: 90 * 86400_000,
  eval: 24 * 3600_000,
};

export function issueToken(userId: string, kind: TokenKind, label = ""): string {
  const token = `tw_${crypto.randomBytes(32).toString("base64url")}`;
  const ttl = TTL[kind];
  getDb()
    .prepare("INSERT INTO tokens (token_hash, user_id, kind, label, created_at, expires_at) VALUES (?,?,?,?,?,?)")
    .run(sha256(token), userId, kind, label, now(), ttl ? now() + ttl : null);
  return token;
}

export function revokeToken(token: string) {
  getDb().prepare("DELETE FROM tokens WHERE token_hash = ?").run(sha256(token));
}

function rowToUser(r: any): User {
  return {
    id: r.id, email: r.email, name: r.name, diet: r.diet, allergens: safeJson<string[]>(r.allergens, []),
    city: r.city, address: r.address, lat: r.lat, lng: r.lng, budget: r.budget, is_eval: !!r.is_eval,
  };
}

export function authenticate(token: string | undefined | null): User | null {
  if (!token || token.length < 20) return null;
  const row = getDb()
    .prepare(
      `SELECT u.*, t.expires_at AS t_exp FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`,
    )
    .get(sha256(token)) as any;
  if (!row) return null;
  if (row.t_exp && row.t_exp < now()) return null;
  return rowToUser(row);
}

export function bearerFrom(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? m[1]! : null;
}

/* ---------- accounts ---------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function signup(input: { email: string; password: string } & ProfileInput): { user: User; token: string } {
  const email = String(input.email ?? "").trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 200) throw new TwiggyError("INVALID_INPUT", "A valid email is required");
  if (typeof input.password !== "string" || input.password.length < 8 || input.password.length > 200)
    throw new TwiggyError("INVALID_INPUT", "Password must be 8-200 characters");
  const exists = getDb().prepare("SELECT 1 FROM users WHERE email = ?").get(email);
  if (exists) throw new TwiggyError("EMAIL_TAKEN", "An account with this email already exists", undefined, 409);
  const user = insertUser({ email, passwordHash: hashPassword(input.password), profile: input, isEval: false });
  return { user, token: issueToken(user.id, "session", "web") };
}

export function login(emailRaw: string, password: string): { user: User; token: string } {
  const email = String(emailRaw ?? "").trim().toLowerCase();
  const row = getDb().prepare("SELECT * FROM users WHERE email = ?").get(email) as any;
  // Hash even when the user does not exist so timing does not reveal which emails are registered.
  const ok = row ? verifyPassword(String(password ?? ""), row.password_hash) : (verifyPassword("x", "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$" + Buffer.alloc(64).toString("base64")), false);
  if (!row || !ok) throw new TwiggyError("BAD_CREDENTIALS", "Incorrect email or password", undefined, 401);
  const user = rowToUser(row);
  return { user, token: issueToken(user.id, "session", "web") };
}

function insertUser(o: { email: string; passwordHash: string; profile: ProfileInput; isEval: boolean }): User {
  const p = o.profile;
  const city = normCity(p.city ?? "Bengaluru");
  const c = cityCentroid(city);
  const lat = typeof p.lat === "number" && Number.isFinite(p.lat) ? p.lat : c.lat;
  const lng = typeof p.lng === "number" && Number.isFinite(p.lng) ? p.lng : c.lng;
  const id = randomId("usr");
  getDb()
    .prepare(
      `INSERT INTO users (id,email,password_hash,name,diet,allergens,city,address,lat,lng,budget,is_eval,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id, o.email, o.passwordHash, String(p.name ?? "").slice(0, 80), normDiet(p.diet ?? "veg"),
      JSON.stringify(normAllergens(p.allergens)), city, String(p.address ?? "").slice(0, 300), lat, lng,
      normBudget(p.budget), o.isEval ? 1 : 0, now(),
    );
  getDb().prepare("INSERT INTO carts (user_id, restaurant_id, version, updated_at) VALUES (?,NULL,0,?)").run(id, now());
  return getUser(id)!;
}

/** Used by POST /api/eval/token: a fresh, isolated user per call. */
export function createEvalUser(profile: ProfileInput): { user: User; token: string } {
  const email = `eval-${crypto.randomBytes(6).toString("hex")}@eval.twiggy.local`;
  const user = insertUser({ email, passwordHash: hashPassword(crypto.randomBytes(16).toString("hex")), profile, isEval: true });
  return { user, token: issueToken(user.id, "eval", "eval") };
}

export function getUser(id: string): User | null {
  const row = getDb().prepare("SELECT * FROM users WHERE id = ?").get(id);
  return row ? rowToUser(row) : null;
}

export function updateProfile(userId: string, p: ProfileInput): User {
  const cur = getUser(userId)!;
  const city = p.city !== undefined ? normCity(p.city) : cur.city;
  const moved = city !== cur.city;
  const c = cityCentroid(city);
  const lat = typeof p.lat === "number" ? p.lat : moved ? c.lat : cur.lat;
  const lng = typeof p.lng === "number" ? p.lng : moved ? c.lng : cur.lng;
  getDb()
    .prepare("UPDATE users SET name=?, diet=?, allergens=?, city=?, address=?, lat=?, lng=?, budget=? WHERE id=?")
    .run(
      p.name !== undefined ? String(p.name).slice(0, 80) : cur.name,
      p.diet !== undefined ? normDiet(p.diet) : cur.diet,
      JSON.stringify(p.allergens !== undefined ? normAllergens(p.allergens) : cur.allergens),
      city,
      p.address !== undefined ? String(p.address).slice(0, 300) : cur.address,
      lat, lng,
      p.budget !== undefined ? normBudget(p.budget) : cur.budget,
      userId,
    );
  // A profile change can make cart contents unsafe; the cart is re-validated on every view/preview/place.
  return getUser(userId)!;
}

export function publicUser(u: User) {
  return { id: u.id, email: u.email, name: u.name, diet: u.diet, allergens: u.allergens, city: u.city, address: u.address, budget: u.budget };
}

export function audit(userId: string | null, event: string, detail: unknown = {}) {
  getDb().prepare("INSERT INTO audit_log (user_id, event, detail, at) VALUES (?,?,?,?)").run(userId, event, JSON.stringify(detail), now());
}
