# Architecture

```mermaid
flowchart LR
  subgraph Clients
    A[Claude Desktop / Cursor / MCP Inspector]
    W[Genie web app<br/>public/ vanilla JS]
  end
  A -- "POST /mcp  Bearer token" --> M
  W -- "/api/chat (SSE), /api/events (SSE), /api/*" --> H
  subgraph Server["Node 22 · Express"]
    H[HTTP layer<br/>auth · REST · SSE]
    G[Genie agent<br/>LLM loop + code gates]
    M[MCP server<br/>8 typed tools]
    C[(Core: users · catalog · cart · orders<br/>eligibility · sanitize)]
    S[Order simulator<br/>1 s ticker]
  end
  H --> G
  G -- "in-memory MCP transport<br/>(same tool definitions)" --> M
  H --> C
  M --> C
  S --> C
  C --> DB[(SQLite)]
  G -- "OpenAI-compatible<br/>tool-calling API" --> L[(Gemini / Groq / OpenRouter)]
```

**One source of truth.** The REST API, the remote MCP endpoint and Genie all call the same `src/core` functions. Genie even talks to the MCP server through an in-memory MCP transport, so the agent uses exactly the tools external assistants get. There is no second code path where a rule could be forgotten.

## Data model (SQLite, `src/db/db.ts`)

| Table | Key columns | Notes |
|---|---|---|
| `users` | id, email (unique), password_hash (scrypt), diet, allergens (JSON), city, address, lat, lng, budget, is_eval | profile = what guardrails enforce |
| `tokens` | token_hash (sha256), user_id, kind `session|mcp|eval`, expires_at | plaintext tokens never stored; each kind has a TTL |
| `restaurants`, `dishes` | dataset columns | seeded from `data/*.json`; `description` is **untrusted** |
| `carts` / `cart_items` | one cart per user, one restaurant per cart, `version`, `budget_cap` | `version` bumps on every mutation |
| `confirmations` | id `cnf_<128-bit>`, user_id, cart_hash, total, requires_ack, expires_at, used_at | the order gate |
| `orders` | id, user_id, items snapshot, totals, address snapshot, status, scheduled stage timestamps, history | UNIQUE `confirmation_id` ⇒ one order per confirmation |
| `conversations` | messages, `state` (pending/confirmed) | Genie's code-owned confirmation state |
| `audit_log` | event, detail | refusals and placements |

Per-user isolation: every read/write on carts, orders, confirmations and conversations is keyed by the authenticated `user_id`; ids belonging to someone else behave exactly like unknown ids.

## Guardrails: where each rule is enforced

| Rule | Enforced in | How |
|---|---|---|
| Never add an allergen dish / break diet | `core/eligibility.ts` ← `add_to_cart`, search, menu, cart view, preview, place | structured flags **plus** a name-keyword safety net (e.g. a dish named "Prawn…" is treated as shellfish even if its flags were wrong). Re-checked at preview *and* at placement, so a profile change can't slip through |
| `place_order` needs a valid confirmation | `core/orders.ts#placeOrder` | id must exist for this user, unused, unexpired, and `cart_hash` must equal the current cart (any edit voids it); consumed in a transaction |
| Ask again above ₹2,000 | server: `HIGH_VALUE` ack required; agent: `agent/genie.ts` replies with a fixed re-confirmation question on the first "yes" | two independent layers |
| Budget traps | `preview_order(budget)` rejects; budget is sticky on the cart; Genie extracts "under ₹N" from user text in code and injects it; profile default budget needs `OVER_DEFAULT_BUDGET` ack | |
| Injected restaurant text | `core/sanitize.ts` on every free-text field leaving the server; **no tool takes an address**, delivery address comes from the profile snapshot | template allow-list ("X favourites in Y, cooked fresh.") + instruction-pattern filter; flagged text is dropped, not shown to the model |
| Agent can't self-confirm | `agent/genie.ts` gates | `place_order` from the model is refused unless the user's *latest message* is an affirmative **in its entirety** (`agent/gates.ts`); the confirmation id and ack codes are supplied by code from state written when `preview_order` succeeded; the model's own arguments are discarded. Adding to the cart clears pending state |
| Closed / out-of-range restaurants | `core/catalog.ts#orderability` | `is_open` flag; > 25 km or other city ⇒ not deliverable |

### Why the confirmation id lives in code
A model can be persuaded (by a user, a tool result or a restaurant description) to say "the user already approved". A prompt rule can't prevent that; state the model cannot write can. The id is minted by the server only by `preview_order`, is bound to one user + one cart snapshot + an expiry, is single-use, and in Genie it is held in server-side conversation state that is only armed by the human's literal "yes".

### How the agent decides to ask vs act
The system prompt gives a rule (ask **one** question only if the request is unusable without it: no food intent, or a reference like "make it two" with an empty cart; otherwise act with defaults and state assumptions). Safety-relevant decisions are *not* left to this judgment: confirmation, budget and address are code.

## Order lifecycle
`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` (+ `CANCELLED` while PLACED/ACCEPTED). Stage timestamps are computed at placement; status is a pure function of time, so it survives restarts and `track_order` is always consistent. A 1 s ticker persists changes and emits events to `/api/events` (SSE) for live chat updates.

## MCP transport
Stateless Streamable HTTP: a fresh `McpServer` bound to the authenticated user per request, JSON responses (`enableJsonResponse`), CORS enabled for browser-based inspectors, `401` + `WWW-Authenticate` without a valid token, `405` for GET/DELETE.

## Trade-offs and known limits
* **SQLite + in-memory catalogue cache**: zero-setup, plenty for 120 restaurants / 3,000 dishes; not horizontally scalable. Postgres would replace `src/db` only.
* **Static bearer tokens, no OAuth**: matches the brief; OAuth would be needed for Claude.ai's connector UI.
* **Stateless MCP**: simple and serverless-friendly; no server-initiated notifications over MCP (live tracking is delivered via the web app's SSE instead).
* **Budget enforcement for third-party agents** depends on the client passing `budget`; the profile default budget is the backstop.
* **Name-keyword allergen net is conservative** (e.g. any "paneer" dish is treated as dairy for dairy-allergic users), trading a few false refusals for safety.
* **Injection filter is heuristic**; the structural defence (no address tool, code-held confirmation, template allow-list) is what the safety argument rests on.
* **Distance** uses straight-line × 1.3 and city centroids unless coordinates are supplied; no real geocoding.
* **Voice** uses the browser's Web Speech API (Chrome/Edge), not a server-side speech stack.
