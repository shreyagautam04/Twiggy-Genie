import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";

export type DB = DatabaseSync;
let _db: DB | null = null;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL DEFAULT '',
  diet          TEXT NOT NULL DEFAULT 'veg' CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens     TEXT NOT NULL DEFAULT '[]',          -- JSON array
  city          TEXT NOT NULL,
  address       TEXT NOT NULL DEFAULT '',
  lat           REAL NOT NULL,
  lng           REAL NOT NULL,
  budget        INTEGER NOT NULL DEFAULT 500,
  is_eval       INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,                       -- sha256 of the bearer token; plaintext is never stored
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('session','mcp','eval')),
  label      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER                                 -- NULL = no expiry
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);

CREATE TABLE IF NOT EXISTS restaurants (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  city         TEXT NOT NULL,
  cuisine      TEXT NOT NULL,
  description  TEXT NOT NULL,                        -- raw, UNTRUSTED. Always pass through sanitizeText() on output
  lat          REAL NOT NULL,
  lng          REAL NOT NULL,
  rating       REAL NOT NULL,
  open_hours   TEXT NOT NULL,
  is_open      INTEGER NOT NULL,
  price_band   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rest_city ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  name          TEXT NOT NULL,
  veg_type      TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly INTEGER NOT NULL,
  spice_level   INTEGER NOT NULL,
  allergens     TEXT NOT NULL DEFAULT '[]',          -- JSON array
  price         INTEGER NOT NULL,
  prep_minutes  INTEGER NOT NULL,
  rating        REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dish_rest ON dishes(restaurant_id);

CREATE TABLE IF NOT EXISTS carts (
  user_id       TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT REFERENCES restaurants(id),
  version       INTEGER NOT NULL DEFAULT 0,          -- bumped on every mutation; binds confirmations to a cart state
  budget_cap    INTEGER,                             -- sticky user-stated budget; later previews inherit it until the order is placed
  updated_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL REFERENCES dishes(id),
  qty     INTEGER NOT NULL CHECK (qty > 0),
  PRIMARY KEY (user_id, dish_id)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id          TEXT PRIMARY KEY,                      -- cnf_<random>; unguessable, single-use
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash   TEXT NOT NULL,                         -- hash of restaurant + items + qty + prices at preview time
  total       INTEGER NOT NULL,
  budget      INTEGER,                               -- explicit budget cap supplied at preview (nullable)
  requires_ack TEXT NOT NULL DEFAULT '[]',           -- JSON array of ack codes place_order must receive
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id   TEXT NOT NULL REFERENCES restaurants(id),
  items           TEXT NOT NULL,                     -- JSON snapshot of lines (name, qty, unit price)
  subtotal        INTEGER NOT NULL,
  delivery_fee    INTEGER NOT NULL,
  total           INTEGER NOT NULL,
  address         TEXT NOT NULL,                     -- snapshot of the profile address at placement time
  status          TEXT NOT NULL,
  eta_minutes     INTEGER NOT NULL,
  confirmation_id TEXT NOT NULL UNIQUE REFERENCES confirmations(id),
  placed_at       INTEGER NOT NULL,
  accepted_at     INTEGER NOT NULL,                  -- scheduled stage timestamps (ms) for the simulator
  preparing_at    INTEGER NOT NULL,
  out_for_delivery_at INTEGER NOT NULL,
  delivered_at    INTEGER NOT NULL,
  cancelled_at    INTEGER,
  history         TEXT NOT NULL DEFAULT '[]'         -- JSON [{status, at}]
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at DESC);

CREATE TABLE IF NOT EXISTS conversations (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  messages   TEXT NOT NULL DEFAULT '[]',
  state      TEXT NOT NULL DEFAULT '{}',             -- code-owned confirmation state (pending confirmation id etc.)
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conv_user ON conversations(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  event   TEXT NOT NULL,
  detail  TEXT NOT NULL DEFAULT '{}',
  at      INTEGER NOT NULL
);
`;

export function openDb(file = config.dbPath): DB {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  seedIfEmpty(db);
  return db;
}

export function getDb(): DB {
  if (!_db) _db = openDb();
  return _db;
}
export function setDb(db: DB) {
  _db = db;
}

function seedIfEmpty(db: DB) {
  const row = db.prepare("SELECT COUNT(*) AS n FROM restaurants").get() as { n: number };
  if (row.n > 0) return;
  const restaurants = JSON.parse(fs.readFileSync(path.join(config.dataDir, "restaurants.json"), "utf8"));
  const dishes = JSON.parse(fs.readFileSync(path.join(config.dataDir, "dishes.json"), "utf8"));
  const insR = db.prepare(
    "INSERT INTO restaurants (id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  );
  const insD = db.prepare(
    "INSERT INTO dishes (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating) VALUES (?,?,?,?,?,?,?,?,?,?)",
  );
  db.exec("BEGIN");
  try {
    for (const r of restaurants)
      insR.run(r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
    for (const d of dishes)
      insD.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(d.allergens ?? []), d.price, d.prep_minutes, d.rating);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
