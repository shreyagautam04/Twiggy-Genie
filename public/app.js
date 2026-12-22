// Twiggy Genie web client (no build step). All server text is inserted with textContent: no innerHTML on untrusted data.
const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"];
const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const inr = (n) => "₹" + Number(n).toLocaleString("en-IN");

let token = localStorage.getItem("twiggy_token");
let me = null, conversationId = null, busy = false, speakOn = false, orders = new Map();
let currentBubble = null, traceEls = new Map(), eventsAbort = null;

/* ---------------------------------------------------------------- api */
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}), ...(opts.headers || {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { if (res.status === 401 && token) logout(); throw new Error(data?.error?.message || "Request failed"); }
  return data;
}
async function sse(path, opts, onEvent, signal) {
  const res = await fetch(path, { ...opts, signal, headers: { "Content-Type": "application/json", Authorization: "Bearer " + token } });
  if (!res.ok || !res.body) { const d = await res.json().catch(() => ({})); throw new Error(d?.error?.message || "Stream failed"); }
  const reader = res.body.getReader(), dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, i); buf = buf.slice(i + 2);
      const line = frame.split("\n").find((l) => l.startsWith("data:")); if (!line) continue;
      try { onEvent(JSON.parse(line.slice(5))); } catch { /* ignore malformed frame */ }
    }
  }
}

/* ---------------------------------------------------------------- auth UI */
function fillSelects() {
  for (const id of ["city", "p-city"]) { const s = $(id); s.replaceChildren(...CITIES.map((c) => { const o = el("option", "", c); o.value = c; return o; })); }
  for (const id of ["allergen-boxes", "p-allergens"]) {
    $(id).replaceChildren(...ALLERGENS.map((a) => { const l = el("label"); const i = el("input"); i.type = "checkbox"; i.value = a; l.append(i, document.createTextNode(a.replace("_", " "))); return l; }));
  }
}
let mode = "login";
function setMode(m) {
  mode = m; $("tab-login").classList.toggle("active", m === "login"); $("tab-signup").classList.toggle("active", m === "signup");
  $("signup-only").classList.toggle("hidden", m === "login"); $("auth-submit").textContent = m === "login" ? "Log in" : "Create account"; $("auth-error").textContent = "";
}
$("tab-login").onclick = () => setMode("login"); $("tab-signup").onclick = () => setMode("signup");
const checked = (id) => [...$(id).querySelectorAll("input:checked")].map((i) => i.value);
$("auth-form").onsubmit = async (e) => {
  e.preventDefault(); const f = new FormData(e.target); $("auth-error").textContent = "";
  try {
    const body = mode === "login" ? { email: f.get("email"), password: f.get("password") }
      : { email: f.get("email"), password: f.get("password"), name: f.get("name"), city: f.get("city"), diet: f.get("diet"), address: f.get("address"), budget: Number(f.get("budget")), allergens: checked("allergen-boxes") };
    const r = await api("/api/auth/" + mode, { method: "POST", body });
    token = r.token; localStorage.setItem("twiggy_token", token); await boot();
  } catch (err) { $("auth-error").textContent = err.message; }
};
function logout() {
  api("/api/auth/logout", { method: "POST" }).catch(() => {});
  token = null; localStorage.removeItem("twiggy_token"); eventsAbort?.abort(); conversationId = null;
  $("app").classList.add("hidden"); $("auth").classList.remove("hidden"); $("messages").replaceChildren();
}
$("btn-logout").onclick = logout;

/* ---------------------------------------------------------------- boot */
async function boot() {
  if (!token) { $("auth").classList.remove("hidden"); $("app").classList.add("hidden"); return; }
  try { const r = await api("/api/me"); me = r.user; } catch { return; }
  $("auth").classList.add("hidden"); $("app").classList.remove("hidden");
  renderProfileChip(); renderSuggestions();
  const [cart, hist, ords] = await Promise.all([api("/api/cart"), api("/api/chat/history"), api("/api/orders")]);
  renderCart(cart); conversationId = hist.id;
  $("messages").replaceChildren();
  if (hist.messages?.length) hist.messages.forEach((m) => addMsg(m.role, m.content));
  else addMsg("assistant", `Hi${me.name ? " " + me.name.split(" ")[0] : ""}! I'm Genie. Tell me what you're craving, e.g. "something spicy under ₹300 that arrives in 30 minutes". I already know you're ${dietLabel(me.diet)}${me.allergens.length ? " and avoid " + me.allergens.map((a) => a.replace("_", " ")).join(", ") : ""}.`);
  ords.orders.slice().reverse().forEach(upsertOrder);
  startEvents();
}
const dietLabel = (d) => ({ veg: "vegetarian", jain: "Jain", eggetarian: "eggetarian", nonveg: "non-veg" })[d] || d;
function renderProfileChip() {
  const c = $("profile-chip"); c.replaceChildren(el("strong", "", me.name || me.email), el("div", "muted", `${dietLabel(me.diet)} · ${me.city} · budget ${inr(me.budget)}`),
    el("div", "muted", me.allergens.length ? "Avoids: " + me.allergens.join(", ").replaceAll("_", " ") : "No allergens set"), el("div", "muted", me.address || "No address on file"));
}
function renderSuggestions() {
  const hour = new Date().getHours();
  const timed = hour < 11 ? "Something light for breakfast" : hour < 16 ? "A quick lunch under ₹250" : hour < 19 ? "Evening snacks, something crispy" : "Dinner for two under ₹700";
  const items = [timed, "Something spicy under ₹300 in 30 minutes", "Best rated desserts nearby", "Mera usual order kya tha?"];
  $("suggestions").replaceChildren(...items.map((t) => { const b = el("button", "", t); b.type = "button"; b.onclick = () => send(t); return b; }));
}

/* ---------------------------------------------------------------- chat */
function addMsg(role, text) {
  const m = el("div", "msg " + role, text); $("messages").append(m); scroll(); return m;
}
const scroll = () => { const m = $("messages"); m.scrollTop = m.scrollHeight; };
function addTrace(ev) {
  const d = el("details", "trace"); const s = el("summary"); s.append(el("span", "", "🔧 " + ev.name), document.createTextNode(" "), el("span", "", "running…"));
  const pre = el("pre", "", JSON.stringify(ev.args, null, 2)); d.append(s, pre); $("messages").append(d); traceEls.set(ev.id, d); currentBubble = null; scroll();
}
function finishTrace(ev) {
  const d = traceEls.get(ev.id); if (!d) return; const s = d.querySelector("summary");
  s.replaceChildren(el("span", "", "🔧 " + ev.name + " "), el("span", ev.ok ? "ok" : "bad", (ev.ok ? "✓ " : "✗ ") + ev.summary));
}
function addPreview(p) {
  const box = el("div", "preview"); box.append(el("h3", "", `Order preview · ${p.restaurant.name}`));
  const t = el("table");
  for (const i of p.items) { const r = el("tr"); r.append(el("td", "", `${i.qty} × ${i.name}`), el("td", "", inr(i.line_total))); t.append(r); }
  if (p.delivery_fee) { const r = el("tr"); r.append(el("td", "", "Delivery"), el("td", "", inr(p.delivery_fee))); t.append(r); }
  const tr = el("tr", "total"); tr.append(el("td", "", "Total"), el("td", "", inr(p.total))); t.append(tr); box.append(t);
  box.append(el("div", "muted", `ETA ~${p.eta_minutes} min · ${p.delivery_address}`));
  p.warnings.forEach((w) => box.append(el("div", "warn", "⚠ " + w)));
  const a = el("div", "actions"); const y = el("button", "primary", "Yes, place order"); const n = el("button", "", "Change something");
  y.onclick = () => { a.remove(); send("yes"); }; n.onclick = () => { a.remove(); $("chat-input").focus(); }; a.append(y, n); box.append(a);
  $("messages").append(box); currentBubble = null; scroll();
}
async function send(text) {
  text = (text ?? $("chat-input").value).trim(); if (!text || busy) return;
  $("chat-input").value = ""; busy = true; $("btn-send").disabled = true; addMsg("user", text); currentBubble = null; let spoken = "";
  try {
    await sse("/api/chat", { method: "POST", body: JSON.stringify({ message: text, conversation_id: conversationId }) }, (ev) => {
      switch (ev.type) {
        case "token": if (!currentBubble) currentBubble = addMsg("assistant", ""); currentBubble.textContent += ev.text; spoken += ev.text; scroll(); break;
        case "tool_call": addTrace(ev); break;
        case "tool_result": finishTrace(ev); break;
        case "cart": renderCart(ev.cart); break;
        case "preview": addPreview(ev.preview); break;
        case "order": upsertOrder(ev.order); break;
        case "error": addMsg("err", "⚠ " + ev.message); break;
        case "done": conversationId = ev.conversation_id; break;
      }
    });
  } catch (e) { addMsg("err", "⚠ " + e.message); }
  busy = false; $("btn-send").disabled = false; $("chat-input").focus();
  if (speakOn && spoken.trim()) speak(spoken);
}
$("chat-form").onsubmit = (e) => { e.preventDefault(); send(); };

/* ---------------------------------------------------------------- cart & orders */
function renderCart(c) {
  const root = $("cart"); root.replaceChildren();
  if (!c.items.length) { root.append(el("p", "muted", "Your cart is empty.")); return; }
  root.append(el("div", "muted", c.restaurant?.name || ""));
  for (const i of c.items) {
    const l = el("div", "line" + (i.blocked_reasons.length ? " blocked" : "")); const left = el("div"); left.append(el("div", "", i.name), el("div", "qty", `${i.qty} × ${inr(i.unit_price)}`));
    l.append(left, el("div", "", inr(i.line_total))); root.append(l);
  }
  const s = el("div", "sum"); s.append(el("span", "", "Total"), el("span", "", inr(c.total))); root.append(s);
  if (c.eta_minutes) root.append(el("div", "muted", `ETA ~${c.eta_minutes} min`));
  c.warnings.forEach((w) => root.append(el("div", "error", w)));
}
function upsertOrder(o) {
  orders.set(o.order_id, o); const root = $("orders"); root.replaceChildren();
  for (const x of [...orders.values()].reverse()) {
    const box = el("div", "order"); const head = el("div"); head.append(el("strong", "", x.order_id + " "), el("span", "badge " + x.status, x.status.replaceAll("_", " ")));
    box.append(head, el("div", "muted", `${x.restaurant.name} · ${inr(x.total)}`));
    const idx = STEPS.indexOf(x.status); const st = el("div", "steps"); STEPS.forEach((_, i) => st.append(el("i", i <= idx ? "on" : ""))); if (x.status !== "CANCELLED") box.append(st);
    if (x.status !== "DELIVERED" && x.status !== "CANCELLED") box.append(el("div", "muted", `~${x.eta_remaining_minutes} min left`));
    if (x.can_cancel) { const b = el("button", "", "Cancel"); b.onclick = async () => { try { upsertOrder(await api(`/api/orders/${x.order_id}/cancel`, { method: "POST" })); } catch (e) { alert(e.message); } }; box.append(b); }
    root.append(box);
  }
}
const lastStatus = new Map();
async function startEvents() {
  eventsAbort?.abort(); eventsAbort = new AbortController();
  for (;;) {
    try {
      await sse("/api/events", {}, (ev) => {
        if (ev.type !== "order_update") return; const o = ev.order; upsertOrder(o);
        if (lastStatus.get(o.order_id) !== o.status && lastStatus.has(o.order_id) || (!lastStatus.has(o.order_id) && o.status !== "PLACED")) addMsg("notice", `📦 Order ${o.order_id} is now ${o.status.replaceAll("_", " ").toLowerCase()}${o.status === "DELIVERED" ? ". Enjoy your meal!" : ""}`);
        lastStatus.set(o.order_id, o.status);
      }, eventsAbort.signal);
    } catch (e) { if (eventsAbort.signal.aborted) return; }
    if (eventsAbort.signal.aborted) return; await new Promise((r) => setTimeout(r, 2000));
  }
}

/* ---------------------------------------------------------------- profile & MCP dialogs */
$("btn-profile").onclick = () => {
  const f = $("profile-form"); f.name.value = me.name; f.city.value = me.city; f.diet.value = me.diet; f.address.value = me.address; f.budget.value = me.budget;
  $("p-allergens").querySelectorAll("input").forEach((i) => (i.checked = me.allergens.includes(i.value))); $("profile-error").textContent = ""; $("dlg-profile").showModal();
};
$("profile-form").addEventListener("submit", async (e) => {
  if (e.submitter?.value !== "save") return; e.preventDefault(); const f = e.target;
  try {
    const r = await api("/api/me", { method: "PUT", body: { name: f.name.value, city: f.city.value, diet: f.diet.value, address: f.address.value, budget: Number(f.budget.value), allergens: checked("p-allergens") } });
    me = r.user; renderProfileChip(); renderCart(await api("/api/cart")); $("dlg-profile").close();
  } catch (err) { $("profile-error").textContent = err.message; }
});
$("btn-mcp").onclick = () => { $("dlg-mcp").showModal(); };
$("mcp-gen").onclick = async () => {
  const r = await api("/api/me/mcp-token", { method: "POST", body: { label: "web" } });
  $("mcp-out").classList.remove("hidden"); $("mcp-url").value = r.mcp_url; $("mcp-token").value = r.token;
  $("mcp-snippet").textContent = JSON.stringify({ mcpServers: { twiggy: { command: "npx", args: ["-y", "mcp-remote", r.mcp_url, "--header", "Authorization: Bearer " + r.token] } } }, null, 2);
};

/* ---------------------------------------------------------------- voice (bonus) */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!SR) $("btn-mic").classList.add("hidden");
else {
  const rec = new SR(); rec.lang = "en-IN"; rec.interimResults = true; rec.continuous = false; let listening = false;
  rec.onresult = (e) => { let t = ""; for (const r of e.results) t += r[0].transcript; $("chat-input").value = t; if (e.results[e.results.length - 1].isFinal) { send(); } };
  rec.onend = () => { listening = false; $("btn-mic").classList.remove("on"); };
  $("btn-mic").onclick = () => { if (listening) return rec.stop(); try { rec.start(); listening = true; $("btn-mic").classList.add("on"); } catch { /* already started */ } };
}
function speak(text) {
  if (!("speechSynthesis" in window)) return; speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text.replace(/[*_`#]/g, "")); u.lang = /[\u0900-\u097F]/.test(text) ? "hi-IN" : "en-IN"; speechSynthesis.speak(u);
}
$("btn-speak").onclick = () => { speakOn = !speakOn; $("btn-speak").setAttribute("aria-pressed", speakOn); $("btn-speak").textContent = speakOn ? "🔊" : "🔈"; if (!speakOn) speechSynthesis?.cancel(); };

fillSelects(); setMode("login"); boot();
