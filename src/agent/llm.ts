import { config } from "../config.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}
export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export interface LlmResult {
  text: string;
  toolCalls: { id: string; name: string; arguments: string }[];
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

/** Streams one assistant turn from any OpenAI-compatible /chat/completions endpoint. */
export async function streamChat(
  messages: ChatMessage[],
  tools: ToolDef[],
  onText: (delta: string) => void,
  signal?: AbortSignal,
): Promise<LlmResult> {
  const { baseUrl, apiKey, model } = config.llm;
  if (!apiKey) throw new Error("LLM_API_KEY is not set. Genie needs an OpenAI-compatible LLM (Gemini, Groq, OpenRouter...). See .env.example.");

  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, messages, tools, tool_choice: "auto", stream: true, stream_options: { include_usage: true }, temperature: 0.2 }),
        signal,
      });
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      if (!res.ok || !res.body) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 300)}`);

      let text = "";
      const calls = new Map<number, { id: string; name: string; arguments: string }>();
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
            const cur = calls.get(idx) ?? { id: tc.id ?? `call_${Date.now()}_${idx}`, name: "", arguments: "" };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.arguments += tc.function.arguments;
            calls.set(idx, cur);
          }
        }
      }
      return { text, toolCalls: [...calls.values()].filter((c) => c.name), usage };
    } catch (e) {
      if ((e as any)?.name === "AbortError") throw e;
      lastErr = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 600));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
