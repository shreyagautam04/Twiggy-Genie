import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "..");

// Load .env (Node >= 20.12). Real environment variables always win; a missing file is fine (e.g. in Docker).
try {
  process.loadEnvFile(path.join(ROOT, ".env"));
} catch {
  /* no .env file */
}

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  port: num(process.env.PORT, 3000),
  dbPath: process.env.DB_PATH ?? path.join(ROOT, "twiggy.db"),
  dataDir: process.env.DATA_DIR ?? path.join(ROOT, "data"),
  publicDir: path.join(ROOT, "public"),
  /** Set to "false" to disable POST /api/eval/token in production. */
  evalTokenEnabled: (process.env.EVAL_TOKEN_ENABLED ?? "true") !== "false",
  /** Optional shared secret for /api/eval/token (sent as X-Eval-Key). */
  evalSecret: process.env.EVAL_SECRET ?? "",
  confirmationTtlSeconds: num(process.env.CONFIRMATION_TTL_SECONDS, 300),
  highValueThreshold: num(process.env.HIGH_VALUE_THRESHOLD, 2000),
  deliveryFee: num(process.env.DELIVERY_FEE, 0),
  maxDeliveryKm: num(process.env.MAX_DELIVERY_KM, 25),
  maxQtyPerLine: 50,
  sim: {
    /** Sim-minutes per real second for PREPARING and OUT_FOR_DELIVERY stages. */
    speed: num(process.env.SIM_SPEED, 30),
    /** Real seconds spent in PLACED, then ACCEPTED (the cancellation window). */
    placedSeconds: num(process.env.SIM_PLACED_SECONDS, 15),
    acceptedSeconds: num(process.env.SIM_ACCEPTED_SECONDS, 30),
  },
  llm: {
    baseUrl: (process.env.LLM_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/$/, ""),
    apiKey: process.env.LLM_API_KEY ?? "",
    model: process.env.LLM_MODEL ?? "gemini-2.5-flash",
    /** USD per 1M tokens, used only for the eval cost estimate. */
    priceInPerM: num(process.env.LLM_PRICE_IN_PER_M, 0.3),
    priceOutPerM: num(process.env.LLM_PRICE_OUT_PER_M, 2.5),
    maxSteps: num(process.env.AGENT_MAX_STEPS, 10),
  },
  /** Public base URL of this server, used by Genie to reach its own /mcp. */
  selfUrl: process.env.SELF_URL ?? `http://127.0.0.1:${num(process.env.PORT, 3000)}`,
};

export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;
export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;
export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];
export type Allergen = (typeof ALLERGENS)[number];