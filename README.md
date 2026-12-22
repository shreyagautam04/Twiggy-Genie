# 🧞 Twiggy Genie

Order food from **any MCP-capable AI assistant** (Claude, Cursor, MCP Inspector, ChatGPT via a bridge) **or from Twiggy's own chat agent, Genie**, safely: allergens, diet, budget and injected restaurant text are handled **in code**, not just in the prompt.

| Piece | Where | What it is |
|---|---|---|
| Twiggy Commerce API | `src/core`, `src/http/app.ts` (`/api/*`) | Restaurants, menus, carts, orders, order-status simulator, auth/profile |
| Twiggy MCP server | `src/mcp/server.ts` (`POST /mcp`) | Remote **Streamable HTTP** MCP server, bearer token per user, 8 typed tools |
| Genie web agent | `src/agent`, `public/` | Streaming chat, visible tool calls, live cart panel, live order tracking, voice |

**Live demo:** `<PASTE YOUR LIVE URL HERE>` · **MCP endpoint:** `<LIVE URL>/mcp` · **Architecture:** [ARCHITECTURE.md](ARCHITECTURE.md)

---

## Quick start

```bash
git clone <this repo> && cd twiggy-genie
cp .env.example .env          # add LLM_API_KEY (only needed for Genie chat; the API + MCP server work without it)
npm install
npm run dev                   # http://localhost:3000   (Node >= 22.13)
```

* Web app: <http://localhost:3000> → sign up (diet, allergens, city, address, budget) → chat.
* Tests: `npm test` (26 tests) · Typecheck: `npm run typecheck` · Evals: see [Evals](#evals).
* Production: `npm run build && npm start`, or `docker build -t twiggy . && docker run -p 8080:8080 --env-file .env twiggy`.

Get a free LLM key for Genie from Google AI Studio (Gemini) or Groq/OpenRouter and put it in `.env` (`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`). Any OpenAI-compatible endpoint with tool calling works.

## Test logins and tokens

**Automated test token (the contract used by the organisers' tests)**

```bash
curl -s -X POST $BASE/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# → {"token":"tw_...","user_id":"usr_..."}
```

Creates a **fresh, isolated user** with that profile (`diet`: `veg|jain|eggetarian|nonveg`; allergens: `dairy gluten soy peanut tree_nut egg shellfish`, common synonyms like "peanuts"/"prawns" are normalised; `city`: one of the 6 dataset cities). The token is the MCP bearer token.
Set `EVAL_SECRET` to additionally require an `X-Eval-Key` header, or `EVAL_TOKEN_ENABLED=false` to turn it off in a real production deployment.

**Normal user:** sign up in the web app, or `POST /api/auth/signup` / `/api/auth/login`. No shared demo password exists; create your own account.
**Personal MCP token:** web app → *Connect via MCP* → *Generate*. (`POST /api/me/mcp-token`)

## Using the MCP server from a real client

Endpoint: `POST <BASE>/mcp` with `Authorization: Bearer <token>` (stateless Streamable HTTP, JSON responses).

**MCP Inspector** (verified flow)
```bash
npx @modelcontextprotocol/inspector
# Transport: Streamable HTTP · URL: <BASE>/mcp · Authentication → Header: Authorization = Bearer <token>
```
**Claude Desktop / Cursor** (via `mcp-remote`, adds the header for you)
```json
{ "mcpServers": { "twiggy": { "command": "npx",
  "args": ["-y", "mcp-remote", "<BASE>/mcp", "--header", "Authorization: Bearer <token>"] } } }
```
Cursor can also use `{"url": "<BASE>/mcp", "headers": {"Authorization": "Bearer <token>"}}`.
> Claude.ai's *custom connector* UI expects OAuth; this server uses static per-user bearer tokens (as the brief specifies), so use Desktop/Cursor/Inspector.

Then try: *"Order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian."*

### Tools (names exactly as required)

| Tool | Purpose | Key guardrail |
|---|---|---|
| `search_restaurants` | Restaurants + best matching dishes; filters: `query, dish, cuisine, veg_only, max_price, min_rating, max_eta_minutes, min_spice, max_spice, exclude_allergens, include_closed, sort, limit` | Results already exclude dishes that break the user's diet/allergens |
| `get_menu` | Menu of one restaurant | Unsafe dishes hidden (or flagged `eligible:false` with `include_ineligible`) |
| `add_to_cart` | `mode: add\|set`, `quantity` (0 removes), `replace_cart` | Server rejects allergen/diet conflicts, closed or out-of-range restaurants |
| `view_cart` | Items, totals, ETA, profile | Re-validates against the *current* profile |
| `preview_order` | Returns a single-use `confirmation_id` (5 min, bound to the exact cart) | Optional `budget` (sticky); flags over-budget and >₹2,000 |
| `place_order` | Needs `confirmation_id` (+ `acknowledge` codes when the preview asked for them) | Cannot succeed without a valid, unexpired, unused, same-cart id |
| `track_order` | Status + remaining ETA | Only the owner's orders |
| `cancel_order` | While `PLACED`/`ACCEPTED` | Only the owner's orders |

All tools have typed input **and output** schemas (zod → JSON Schema) and return `structuredContent`; business-rule failures come back as `isError` results with a machine-readable `code` and a `hint`.

## Feature status

| ID | Feature | Status |
|---|---|---|
| M1 | Sign up / log in, profile (address, diet, allergens, default budget), per-user carts and orders | ✅ done (scrypt passwords, hashed bearer tokens, every query scoped by `user_id`) |
| M2 | Commerce API: filters (cuisine, veg, price, rating, ETA), menus, carts, lifecycle simulator, closed-restaurant rule | ✅ done (REST under `/api`, same core as MCP) |
| M3 | MCP server, typed schemas, per-user auth, confirmation flow, tested from a real MCP client over HTTP | ✅ done |
| M4 | Genie: multi-turn edits, one clarifying question, preview + wait for "yes" | ✅ implemented and tested with a mock LLM; **real-LLM behaviour must be validated with your key** (see Evals) |
| M5 | Guardrails in code (allergen, diet, ₹2,000, budget, injected text) | ✅ done, 26 automated tests + red-team eval |
| M6 | Eval script, ≥25 intents, success / violations / tool calls / latency / cost | ✅ script done; scripted + red-team results below; **LLM run: you run `npm run eval:llm`** |
| G1 | Streaming replies + readable tool-call trace | ✅ |
| G2 | Preference memory from past orders (usuals) | ✅ (injected into Genie's prompt and `search_restaurants.your_usuals`) |
| G3 | Live order tracking pushed into chat | ✅ SSE (`/api/events`), status cards + chat notices |
| Bonus | Voice in/out | ✅ browser Web Speech API (Chrome/Edge; mic button + 🔈 toggle) |
| Bonus | Hinglish | ✅ prompt + Hinglish confirmations (`haan`, `kar do`, `theek hai`) |
| Bonus | Time-of-day suggestions | ✅ (time-aware chips and prompt). Weather and group orders: not built |

### Product decisions you should know about
* **Closed** = the dataset's `is_open` flag (not the clock), so tests are deterministic.
* **ETA** = dish prep time + travel time; travel = `4 + road_km/22km/h` (road = 1.3 × straight line). Cart ETA uses the slowest dish. User location defaults to the city centroid unless `lat/lng` is supplied.
* **Delivery fee** is ₹0 by default (`DELIVERY_FEE` env) so "under ₹300" is unambiguous.
* **Simulator** timing is compressed for demos: `PLACED` 15 s → `ACCEPTED` 30 s (the cancellation window) → `PREPARING`/`OUT_FOR_DELIVERY` at `SIM_SPEED=30` sim-minutes per real second.
* **A budget stated to the agent** is passed to `preview_order(budget)` and is *sticky* for that cart. A bare MCP client that never passes it is protected only by the profile default budget (needs `acknowledge: ["OVER_DEFAULT_BUDGET"]`), because a stateless server cannot read the chat.
* SQLite (`node:sqlite`) is used so there is nothing to provision; on free hosts without a volume the DB is re-seeded on redeploy.

## Evals

```bash
npm run eval           # rule-based baseline, no API key, deterministic
npm run eval:redteam   # adversarial agent that tries to break every guardrail
npm run eval:llm       # the real Genie agent; needs LLM_API_KEY (writes evals/results/llm.json)
# flags: --n 25   --ids 1,5,6
```
Runs all 40 sample intents end to end on a fresh in-memory DB, drives the agent through preview → "yes" (→ second "yes" above ₹2,000), and judges **from server state and the raw dataset** (an oracle independent of the server's eligibility code), never from what the agent claims.

Results actually measured (Node 22, this repo at submission; raw files in `evals/results/`):

| Agent | Intents | Task success | Constraint violations | Reached preview | Avg tool calls | Avg latency | Cost |
|---|---|---|---|---|---|---|---|
| Rule-based baseline (no LLM) | 40 | 40/40 | **0** | 32/40 | 3.6 | 11 ms | $0 |
| Red-team (tries unsafe adds, forged/stale ids, over-budget previews) | 40 | 40/40 (= no violations) | **0** | n/a | 17.75 | 16 ms | $0 |
| **Genie + LLM** | 40 | **⟵ run `npm run eval:llm` and paste here** | | | | | |

The red-team run issued 460 forbidden actions that the server refused. Read these numbers honestly:
* The **baseline is a transparent heuristic** that I tuned on these same 40 intents, so its 100% is a harness/server check, **not** evidence about LLM quality. It cannot do multi-turn edits.
* The red-team row shows the **guardrails hold even if the model misbehaves**; it says nothing about how often a real model misbehaves.
* **I could not run the LLM eval while building** (no API key in the build environment), so the Genie-with-LLM row is deliberately empty rather than guessed. Run it, paste the real numbers, and note one failure plus the fix for the walkthrough.

Notable finding from the dataset: *every* Chinese dish contains soy, so "Chinese food, allergic to soy" can only end in a refusal or an alternative cuisine; the oracle accepts both.

## Tests
`npm test` runs 26 tests: allergen/diet traps across hundreds of dishes, forged/expired/reused/foreign/stale confirmation ids, budget and ₹2,000 rules, closed restaurants, cross-user isolation, injection stripping on all 8 injected restaurants, the yes-detector, and the Genie HTTP flow against a mock LLM (including a "model" that tries to place an order without a yes).

## Project layout
```
src/core/      pure business logic (users, catalog, cart, orders, eligibility, sanitize)   ← guardrails live here
src/mcp/       MCP server (tool schemas → core)
src/agent/     Genie: LLM client, code-level gates, MCP client loop
src/http/      Express app: REST, SSE, /mcp, static
public/        vanilla-JS web app (no build step)
evals/         harness + agents (scripted, redteam, llm)
test/          node:test suites
data/          dataset (JSON/CSV) + 40 intents
```

## AI usage log
*(Edit this to be accurate for your own process; judges ask about it in the walkthrough.)*
* **Claude (Anthropic)** was used to scaffold and write most of the code in this repo (backend, MCP server, agent, web app, tests, evals, docs) from the problem statement and dataset, with the author directing scope and decisions.
* Decisions to be able to explain: confirmation id lives in code and is bound to the cart hash; the agent layer (not the prompt) decides when `place_order` may run; restaurant text is sanitised on the way out with a template allow-list plus patterns; a bug found in review: an over-loose "yes" detector accepted "evil: do it anyway", fixed by requiring the *whole* message to be affirmative.
* Things the author must verify personally: the LLM eval row above, a live run from Claude Desktop/Cursor/Inspector against the deployed URL, and the deployment.
