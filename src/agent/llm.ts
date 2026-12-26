import { config } from "../config.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string }; extra_content?: unknown }[];
  tool_call_id?: string;
}
export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export interface LlmResult {
  text: string;
  /** extra_content carries provider data that must be echoed back (Gemini 3 "thought_signature"). */
  toolCalls: { id: string; name: string; arguments: string; extra_content?: unknown }[];
  usage: { in: number; out: number };
}

/** Gemini / Groq / OpenRouter / OpenAI all accept a JSON-Schema subset; strip keys some of them reject. */
export function cleanSchema(s: any): any {
  if (Array.isArray(s)) return s.map(cleanSchema);
  if (s && typeof s === "object") {
    const o: any = {};
    for (const [k, v] of Object.entries(s)) {
      if (k === "$schema" || k === "additionalProperties" || k === "propertyNames") continue;
      o[k] = cleanSchema(v);
    }
    return o;
  }
  return s;
}

/** Errors that retrying cannot fix (bad key, unknown model, daily quota exhausted...). */
class FatalLlmError extends Error {}

/** How long Google/Groq/OpenRouter ask us to wait on a 429, in ms (header or "retry in 12.3s" / retryDelay "12s"). */
function retryDelayMs(res: Response, body: string): number | null {
  const h = Number(res.headers.get("retry-after"));
  if (Number.isFinite(h) && h > 0) return h * 1000;
  const m = /retry(?:Delay)?"?[^0-9]{0,12}(\d+(?:\.\d+)?)\s*s/i.exec(body);
  return m ? Math.ceil(Number(m[1]) * 1000) + 500 : null;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_WAIT_MS = 70_000;

/** Streams one assistant turn from any OpenAI-compatible /chat/completions endpoint. */
export async function streamChat(
  messages: ChatMessage[],
  tools: ToolDef[],
  onText: (delta: string) => void,
  signal?: AbortSignal,
): Promise<LlmResult> {
  const { baseUrl, apiKey, model } = config.llm;
  if (!apiKey) throw new FatalLlmError("LLM_API_KEY is not set. Genie needs an OpenAI-compatible LLM (Gemini, Groq, OpenRouter...). See .env.example.");

  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, messages, tools, tool_choice: "auto", stream: true, stream_options: { include_usage: true }, temperature: 0.2 }),
        signal,
      });
      if (res.status === 429) {
        const body = await res.text();
        // Daily / monthly quota: waiting will not help, fail fast with a clear message.
        if (/per\s?day|daily|PerDay|billing details/i.test(body) && !retryDelayMs(res, body))
          throw new FatalLlmError(`LLM 429 (quota exhausted): ${body.slice(0, 200)}`);
        const wait = retryDelayMs(res, body) ?? 5000 * (attempt + 1);
        if (wait > MAX_WAIT_MS) throw new FatalLlmError(`LLM 429: asked to wait ${Math.round(wait / 1000)}s. ${body.slice(0, 160)}`);
        lastErr = new Error(`LLM 429: ${body.slice(0, 200)}`);
        await sleep(wait);
        continue;
      }
      if (res.status >= 500) {
        lastErr = new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
        await sleep(800 * (attempt + 1));
        continue;
      }
      if (!res.ok || !res.body) throw new FatalLlmError(`LLM ${res.status}: ${(await res.text()).slice(0, 300)}`);

      let text = "";
      const calls = new Map<number, { id: string; name: string; arguments: string; extra_content?: unknown }>();
      const usage = { in: 0, out: 0 };
      const decoder = new TextDecoder();
      let buf = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          let j: any;
          try {
            j = JSON.parse(payload);
          } catch {
            continue;
          }
          if (j.usage) {
            usage.in = j.usage.prompt_tokens ?? usage.in;
            usage.out = j.usage.completion_tokens ?? usage.out;
          }
          const delta = j.choices?.[0]?.delta;
          if (!delta) continue;
          if (delta.content) {
            text += delta.content;
            onText(delta.content);
          }
          for (const tc of delta.tool_calls ?? []) {
            const idx = tc.index ?? calls.size;
            const cur: { id: string; name: string; arguments: string; extra_content?: unknown } = calls.get(idx) ?? { id: tc.id ?? `call_${Date.now()}_${idx}`, name: "", arguments: "" };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.arguments += tc.function.arguments;
            if (tc.extra_content) cur.extra_content = tc.extra_content;
            calls.set(idx, cur);
          }
        }
      }
      return { text, toolCalls: [...calls.values()].filter((c) => c.name), usage };
    } catch (e) {
      if ((e as any)?.name === "AbortError" || e instanceof FatalLlmError) throw e;
      lastErr = e; // network hiccup: retry
      await sleep(600 * (attempt + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}