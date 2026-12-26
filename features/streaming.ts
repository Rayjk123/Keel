// streaming: ask for every reply as a stream and rebuild it piece by piece, so a request fails only when the connection goes quiet. Off, Keel waits for one whole reply.
import type { Features } from "./index.ts";

type WireUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
};
type WireError = { message?: string; code?: unknown };
export type WireReply = {
  choices?: { message: object; finish_reason?: string }[];
  usage?: WireUsage | null;
  error?: WireError;
  provider?: string;
};
type Delta = {
  content?: string | null;
  reasoning?: string | null;
  reasoning_details?: ({ index?: number } & Record<string, unknown>)[];
  tool_calls?: {
    index?: number;
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }[];
};
type Chunk = {
  choices?: { delta?: Delta; finish_reason?: string | null }[];
  usage?: WireUsage | null;
  error?: WireError;
  provider?: string;
};

const JOINED = ["text", "summary", "signature", "data"];

function validateIndex(index: number): void {
  if (!Number.isInteger(index) || index < 0 || index > 1023) {
    throw new Error("invalid stream index");
  }
}

export function streamFields(features: Features): object {
  return features.streaming ? { stream: true, stream_options: { include_usage: true } } : {};
}

export async function readReply(res: Response, alive: () => void = () => {}): Promise<WireReply> {
  if (!res.headers.get("content-type")?.includes("text/event-stream")) return res.json();
  let content = "";
  let reasoning = "";
  let finish: string | undefined;
  let usage: WireUsage | null | undefined;
  let provider: string | undefined;
  const calls: { id: string; type: string; function: { name: string; arguments: string } }[] = [];
  const details: Record<string, unknown>[] = [];
  let error: WireError | undefined;
  let done = false;
  const take = (line: string) => {
    const data = line.startsWith("data:") ? line.slice(5).trim() : "";
    if (done || !data) return;
    const chunk = data === "[DONE]" ? {} : (JSON.parse(data) as Chunk);
    error = chunk.error;
    provider = chunk.provider ?? provider;
    done = data === "[DONE]" || !!error;
    usage = chunk.usage ?? usage;
    const choice = chunk.choices?.[0];
    finish = choice?.finish_reason ?? finish;
    const delta = choice?.delta ?? {};
    content += delta.content ?? "";
    reasoning += delta.reasoning ?? "";
    for (const c of delta.tool_calls ?? []) {
      const index =
        c.index === undefined ? (c.id || !calls.length ? calls.length : calls.length - 1) : c.index;
      validateIndex(index);
      const call = (calls[index] ??= {
        id: "",
        type: "function",
        function: { name: "", arguments: "" },
      });
      call.id = c.id || call.id;
      call.type = c.type || call.type;
      call.function.name += c.function?.name ?? "";
      call.function.arguments += c.function?.arguments ?? "";
    }
    for (const { index = 0, ...part } of delta.reasoning_details ?? []) {
      validateIndex(index);
      const into = (details[index] ??= {});
      for (const [k, v] of Object.entries(part))
        into[k] = JOINED.includes(k) && typeof into[k] === "string" ? into[k] + String(v) : v;
    }
  };
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of res.body ?? []) {
    alive();
    const lines = (buffer + decoder.decode(bytes, { stream: true })).split("\n");
    buffer = lines.pop() ?? "";
    lines.forEach(take);
    if (done) break;
  }
  take(buffer + decoder.decode());
  if (error) return { error };
  if (!finish) throw new Error("the stream ended before the reply was finished");
  const message = {
    role: "assistant",
    content: calls.length ? content || null : content,
    ...(calls.length ? { tool_calls: calls.filter(Boolean) } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(details.length ? { reasoning_details: details.filter(Boolean) } : {}),
  };
  return { choices: [{ message, finish_reason: finish }], usage, provider };
}
