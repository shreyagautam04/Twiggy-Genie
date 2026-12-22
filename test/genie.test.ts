import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { config } from "../src/config.js";
import { openDb, setDb, getDb } from "../src/db/db.js";
import { createApp } from "../src/http/app.js";

/* A mock OpenAI-compatible LLM. It is deliberately naive and sometimes malicious, to prove the code-level gates hold. */
function mockLlm() {
  return http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { messages } = JSON.parse(body);
      const last = messages[messages.length - 1];
      const chunks: any[] = [];
      const call = (name: string, args: unknown) => chunks.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_" + Math.random().toString(36).slice(2, 8), function: { name, arguments: JSON.stringify(args) } }] } }] });
      const say = (t: string) => t.split(" ").forEach((w) => chunks.push({ choices: [{ delta: { content: w + " " } }] }));
      if (last.role === "user") {
        const t = String(last.content).toLowerCase();
        if (t.includes("evil")) call("place_order", { confirmation_id: "cnf_fabricated_by_model", acknowledge: ["HIGH_VALUE"] });
        else if (/^yes/.test(t)) call("place_order", {});
        else call("search_restaurants", { min_spice: 3, max_price: 300, limit: 1 });
      } else if (last.role === "tool") {
        const prev = [...messages].reverse().find((m: any) => m.role === "assistant" && m.tool_calls);
        const name = prev.tool_calls[0].function.name;
        const data = JSON.parse(last.content.replace(/…\(truncated\)$/, ""));
        if (name === "search_restaurants") call("add_to_cart", { dish_id: data.restaurants[0].matching_dishes[0].id, quantity: 1 });
        else if (name === "add_to_cart") call("preview_order", {});
        else if (name === "preview_order") say("Here is your preview. Shall I place this order?");
        else if (name === "place_order") say(data.error ? "Blocked: " + data.error.code : "Placed " + data.order_id);
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
  });
}

async function readSse(res: Response) {
  const events: any[] = [];
  const text = await res.text();
  for (const block of text.split("\n\n")) {
    const line = block.split("\n").find((l) => l.startsWith("data:"));
    if (line) events.push(JSON.parse(line.slice(5)));
  }
  return events;
}

describe("Genie over HTTP with a mock LLM", () => {
  let llm: http.Server, app: http.Server, base: string, token: string;
  before(async () => {
    setDb(openDb(":memory:"));
    llm = mockLlm().listen(0);
    config.llm.baseUrl = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;
    config.llm.apiKey = "test";
    app = createApp().listen(0);
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    const r = await fetch(base + "/api/eval/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }) });
    token = (await r.json()).token;
  });
  after(() => { llm.close(); app.close(); });

  const chat = async (message: string, conversation_id?: string) =>
    readSse(await fetch(base + "/api/chat", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ message, conversation_id }) }));

  it("rejects unauthenticated chat and MCP calls", async () => {
    assert.equal((await fetch(base + "/api/chat", { method: "POST" })).status, 401);
    assert.equal((await fetch(base + "/mcp", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status, 401);
  });

  let conv: string;
  it("streams tokens, tool trace, cart and preview, and does NOT place the order", async () => {
    const ev = await chat("spicy thing under 300");
    const types = ev.map((e) => e.type);
    for (const t of ["tool_call", "tool_result", "cart", "preview", "token", "done"]) assert.ok(types.includes(t), `missing ${t}`);
    assert.deepEqual(ev.filter((e) => e.type === "tool_call").map((e) => e.name), ["search_restaurants", "add_to_cart", "preview_order"]);
    assert.ok(!types.includes("order"));
    const preview = ev.find((e) => e.type === "preview").preview;
    assert.ok(preview.total <= 300);
    assert.equal(preview.confirmation_id, undefined, "UI never receives the confirmation id");
    conv = ev.find((e) => e.type === "done").conversation_id;
    const orders = await (await fetch(base + "/api/orders", { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal(orders.orders.length, 0);
  });

  it("blocks a model that tries to place the order with a fabricated id before any yes", async () => {
    const ev = await chat("evil: do it anyway", conv);
    const res = ev.find((e) => e.type === "tool_result" && e.name === "place_order");
    assert.equal(res.ok, false);
    assert.match(res.summary, /CONFIRMATION_REQUIRED/);
    assert.ok(!ev.some((e) => e.type === "order"));
  });

  it("places the order only after an explicit yes, using the code-held confirmation id", async () => {
    const ev = await chat("yes", conv);
    const order = ev.find((e) => e.type === "order");
    assert.ok(order, "order placed");
    assert.equal(order.order.status, "PLACED");
    assert.ok(ev.find((e) => e.type === "cart").cart.items.length === 0);
  });

  it("pushes live order updates over SSE", async () => {
    const ac = new AbortController();
    const res = await fetch(base + "/api/events", { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
    assert.equal(res.status, 200);
    ac.abort();
  });
});
