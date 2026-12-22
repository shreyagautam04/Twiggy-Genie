import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config } from "../config.js";
import { latestConversation, runTurn, type GenieEvent } from "../agent/genie.js";
import { addToCart, clearCart, getCart } from "../core/cart.js";
import { getMenu, searchRestaurants } from "../core/catalog.js";
import { TwiggyError } from "../core/errors.js";
import { cancelOrder, getOrder, listOrders, orderEvents, placeOrder, previewOrder, usuals } from "../core/orders.js";
import { authenticate, bearerFrom, createEvalUser, issueToken, login, publicUser, revokeToken, signup, updateProfile, type User } from "../core/users.js";
import { buildMcpServer } from "../mcp/server.js";

declare module "express-serve-static-core" {
  interface Request {
    user?: User;
  }
}

/** Tiny fixed-window limiter (per key). Enough to blunt password guessing and token farming. */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${req.ip}:${req.path}`;
    const t = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < t) hits.set(key, { n: 1, reset: t + windowMs });
    else if (++h.n > max) {
      res.setHeader("Retry-After", Math.ceil((h.reset - t) / 1000));
      return res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many requests, slow down." } });
    }
    if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < t) hits.delete(k);
    next();
  };
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  const user = authenticate(bearerFrom(req.header("authorization")));
  if (!user) return res.status(401).set("WWW-Authenticate", 'Bearer realm="twiggy"').json({ error: { code: "UNAUTHORIZED", message: "Missing or invalid bearer token" } });
  req.user = user;
  next();
}

const wrap = (fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response, next: NextFunction) => {
  try {
    const out = fn(req, res);
    if (out && typeof (out as any).catch === "function") (out as Promise<unknown>).catch(next);
  } catch (e) {
    next(e);
  }
};

function sse(res: Response) {
  res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.flushHeaders();
  return (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" });
    next();
  });
  app.use(express.json({ limit: "100kb" }));

  app.get("/healthz", (_req, res) => res.json({ ok: true, llm_configured: !!config.llm.apiKey }));

  /* ------------------------------ auth & profile ------------------------------ */
  const authLimit = limiter(20, 10 * 60_000);
  app.post("/api/auth/signup", authLimit, wrap((req, res) => {
    const r = signup(req.body ?? {});
    res.status(201).json({ user: publicUser(r.user), token: r.token });
  }));
  app.post("/api/auth/login", authLimit, wrap((req, res) => {
    const r = login(req.body?.email, req.body?.password);
    res.json({ user: publicUser(r.user), token: r.token });
  }));
  app.post("/api/auth/logout", requireAuth, wrap((req, res) => {
    revokeToken(bearerFrom(req.header("authorization"))!);
    res.json({ ok: true });
  }));
  app.get("/api/me", requireAuth, wrap((req, res) => res.json({ user: publicUser(req.user!), usuals: usuals(req.user!) })));
  app.put("/api/me", requireAuth, wrap((req, res) => res.json({ user: publicUser(updateProfile(req.user!.id, req.body ?? {})) })));
  /** A long-lived token to paste into Claude Desktop / Cursor / MCP Inspector. */
  app.post("/api/me/mcp-token", requireAuth, wrap((req, res) => res.status(201).json({ token: issueToken(req.user!.id, "mcp", String(req.body?.label ?? "mcp").slice(0, 40)), mcp_url: `${publicBase(req)}/mcp` })));

  /* ------------------------------ eval/test token ------------------------------ */
  app.post("/api/eval/token", limiter(120, 60_000), wrap((req, res) => {
    if (!config.evalTokenEnabled) throw new TwiggyError("DISABLED", "Eval tokens are disabled on this deployment", undefined, 404);
    if (config.evalSecret && req.header("x-eval-key") !== config.evalSecret) throw new TwiggyError("FORBIDDEN", "Invalid X-Eval-Key", undefined, 403);
    const b = req.body ?? {};
    const { user, token } = createEvalUser({ diet: b.diet ?? "veg", allergens: b.allergens, city: b.city ?? "Bengaluru", budget: b.budget, name: b.name, address: b.address, lat: b.lat, lng: b.lng });
    res.status(201).json({ token, user_id: user.id });
  }));

  /* ------------------------------ commerce REST API ------------------------------ */
  const api = express.Router();
  api.use(requireAuth);
  const num = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));
  const bool = (v: unknown) => (v === undefined ? undefined : v === "true" || v === "1" || v === true);
  api.get("/restaurants", wrap((req, res) => {
    const q = req.query as Record<string, string>;
    res.json(searchRestaurants(req.user!, {
      query: q.q ?? q.query, dish: q.dish, city: q.city, cuisine: q.cuisine, veg_only: bool(q.veg_only), max_price: num(q.max_price),
      min_rating: num(q.min_rating), max_eta_minutes: num(q.max_eta ?? q.max_eta_minutes), min_spice: num(q.min_spice), max_spice: num(q.max_spice),
      exclude_allergens: q.exclude_allergens ? q.exclude_allergens.split(",") : undefined, include_closed: bool(q.include_closed),
      sort: q.sort as any, limit: num(q.limit),
    }));
  }));
  api.get("/restaurants/:id/menu", wrap((req, res) => res.json(getMenu(req.user!, String(req.params.id), { include_ineligible: bool(req.query.include_ineligible), max_price: num(req.query.max_price) }))));
  api.get("/cart", wrap((req, res) => res.json(getCart(req.user!))));
  api.post("/cart/items", wrap((req, res) => res.json(addToCart(req.user!, req.body ?? {}))));
  api.delete("/cart", wrap((req, res) => { clearCart(req.user!); res.json(getCart(req.user!)); }));
  api.post("/orders/preview", wrap((req, res) => res.json(previewOrder(req.user!, { budget: num(req.body?.budget) }))));
  api.post("/orders", wrap((req, res) => res.status(201).json(placeOrder(req.user!, req.body ?? {}))));
  api.get("/orders", wrap((req, res) => res.json({ orders: listOrders(req.user!) })));
  api.get("/orders/:id", wrap((req, res) => res.json(getOrder(req.user!, String(req.params.id)))));
  api.post("/orders/:id/cancel", wrap((req, res) => res.json(cancelOrder(req.user!, String(req.params.id)))));

  /** G3: live order updates (SSE). Client uses fetch() so it can send the Authorization header. */
  api.get("/events", (req, res) => {
    const send = sse(res);
    send({ type: "hello" });
    const onUpdate = (e: { userId: string; order: unknown }) => e.userId === req.user!.id && send({ type: "order_update", order: e.order });
    orderEvents.on("update", onUpdate);
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => {
      clearInterval(ping);
      orderEvents.off("update", onUpdate);
    });
  });

  /* ------------------------------ Genie chat ------------------------------ */
  api.get("/chat/history", wrap((req, res) => res.json(latestConversation(req.user!) ?? { id: null, messages: [] })));
  api.post("/chat", limiter(60, 60_000), async (req, res) => {
    const message = String(req.body?.message ?? "").trim();
    if (!message) return res.status(400).json({ error: { code: "INVALID_INPUT", message: "message is required" } });
    const send = sse(res);
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    try {
      await runTurn(req.user!, message, req.body?.conversation_id, (e: GenieEvent) => send(e), ac.signal);
    } catch (e: any) {
      send({ type: "error", message: String(e?.message ?? e).slice(0, 300) });
    }
    res.end();
  });
  app.use("/api", api);

  /* ------------------------------ MCP (Streamable HTTP, stateless) ------------------------------ */
  app.use("/mcp", (req, res, next) => {
    res.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
      "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
      "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
    });
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });
  app.post("/mcp", requireAuth, async (req, res) => {
    const server = buildMcpServer(req.user!);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error("[mcp] request failed", e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
  const noStream = (_req: Request, res: Response) => res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this MCP server is stateless, use POST." }, id: null });
  app.get("/mcp", requireAuth, noStream);
  app.delete("/mcp", requireAuth, noStream);

  /* ------------------------------ static web app ------------------------------ */
  app.use(express.static(config.publicDir, { maxAge: "5m" }));

  app.use("/api", (_req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "Unknown endpoint" } }));

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof TwiggyError) return res.status(err.status).json({ error: err.toJSON() });
    if ((err as any)?.type === "entity.parse.failed") return res.status(400).json({ error: { code: "INVALID_JSON", message: "Request body is not valid JSON" } });
    console.error("[http] unhandled", err);
    res.status(500).json({ error: { code: "INTERNAL", message: "Internal server error" } });
  });
  return app;
}

function publicBase(req: Request) {
  return `${req.protocol}://${req.get("host")}`;
}
