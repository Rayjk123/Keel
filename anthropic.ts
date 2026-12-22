// connection "anthropic": send Keel's history, prompt and tools to the Claude Messages API and read the reply back in Keel's own shape.
import type { Call, Connection, Wire, WireMessage } from "./connections.ts";
import type { WireReply } from "./features/streaming.ts";
import { Halt } from "./trajectory.ts";

type Block = Record<string, unknown> & { type: string };
type Turn = { role: "user" | "assistant"; content: Block[] };
type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};
type Reply = {
  content: Block[];
  stop_reason?: string | null;
  stop_details?: { category?: string | null } | null;
  usage?: Usage;
  input_transformations?: { type?: string }[];
};
type Failure = { type?: string; message?: string };
type StreamEvent = {
  type: string;
  index?: number;
  message?: Reply;
  content_block?: Block;
  delta?: Record<string, unknown> & { type?: string };
  usage?: Usage;
  error?: Failure;
  input_transformations?: { type?: string }[];
};

const VERSION = "2026-10-21";
const BINDING = "thinking-binding-controls-2026-08-01";
const MAX_OUTPUT_TOKENS = 32_000;
const FINISH: Record<string, string> = {
  end_turn: "stop",
  stop_sequence: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  refusal: "refusal",
};
const STATUS: Record<string, number> = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  overloaded_error: 529,
};
const APPENDED: Record<string, [string, string]> = {
  text_delta: ["text", "text"],
  thinking_delta: ["thinking", "thinking"],
  signature_delta: ["signature", "signature"],
};

const isThinking = (b: Block) => b.type === "thinking" || b.type === "redacted_thinking";

function inputOf(raw: unknown): object {
  try {
    const value = typeof raw === "string" ? JSON.parse(raw || "{}") : raw;
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function assistantBlocks(m: WireMessage): Block[] {
  const calls = (m.tool_calls ?? []).map((c) => ({
    type: "tool_use",
    id: c.id,
    name: c.function.name,
    input: inputOf(c.function.arguments),
  }));
  const kept = m.reasoning_details as { blocks?: Block[] } | undefined;
  if (Array.isArray(kept?.blocks))
    return kept.blocks.flatMap((b): Block[] => {
      if (b.type !== "tool_use") return [b];
      const call = calls.find((c) => c.id === b.id);
      return call ? [{ ...call, name: b.name }] : [];
    });
  return [...(m.content ? [{ type: "text", text: m.content }] : []), ...calls];
}

function asText(m: WireMessage): Block[] {
  const calls = (m.tool_calls ?? []).map(
    (c) => `[called ${c.function.name} with ${JSON.stringify(inputOf(c.function.arguments))}]`,
  );
  const text = [m.role === "tool" ? `[result]\n${m.content ?? ""}` : m.content, ...calls].filter(Boolean);
  return text.length ? [{ type: "text", text: text.join("\n") }] : [];
}

export function toClaude(wire: Wire) {
  const plain = !wire.tools?.length && wire.messages.some((m) => m.tool_calls?.length);
  const system = wire.messages.flatMap((m) => (m.role === "system" && m.content ? [m.content] : []));
  const messages: Turn[] = [];
  for (const m of wire.messages) {
    if (m.role === "system") continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const content = plain
      ? asText(m)
      : m.role === "assistant"
        ? assistantBlocks(m)
        : m.role === "tool"
          ? [{ type: "tool_result", tool_use_id: m.tool_call_id, content: m.content ?? "" }]
          : m.content
            ? [{ type: "text", text: m.content }]
            : [];
    if (!content.length) continue;
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...content);
    else messages.push({ role, content });
  }
  return {
    model: wire.model,
    ...(system.length ? { system: system.join("\n\n") } : {}),
    messages,
    ...(wire.tools?.length
      ? {
          tools: wire.tools.map(({ function: f }) => ({
            name: f.name,
            description: f.description,
            input_schema: f.parameters,
          })),
        }
      : {}),
  };
}

function toKeel(reply: Reply): WireReply {
  if (reply.stop_reason === "model_context_window_exceeded")
    return { error: { code: 400, message: "prompt is too long: the reply ran out of context window" } };
  const finish = FINISH[reply.stop_reason ?? ""];
  if (!finish || !Array.isArray(reply.content))
    throw new Halt("invalid_reply", `unexpected stop reason ${reply.stop_reason}`);
  const blocks = reply.content.filter((b) => b.type !== "text" || b.text);
  const calls = blocks.filter((b) => b.type === "tool_use");
  const text = blocks.flatMap((b) => (b.type === "text" ? [b.text as string] : [])).join("");
  const u = reply.usage;
  const dropped = reply.input_transformations?.length ?? 0;
  return {
    choices: [
      {
        message: {
          role: "assistant",
          content: text || (calls.length ? null : ""),
          ...(calls.length
            ? {
                tool_calls: calls.map((c) => ({
                  id: c.id,
                  type: "function",
                  function: {
                    name: c.name,
                    arguments: typeof c.input === "string" ? c.input : JSON.stringify(c.input ?? {}),
                  },
                })),
              }
            : {}),
          ...(blocks.some(isThinking)
            ? {
                reasoning_details: {
                  blocks: blocks.map((b) =>
                    b.type === "tool_use" ? { type: b.type, id: b.id, name: b.name } : b,
                  ),
                },
              }
            : {}),
        },
        finish_reason: finish,
      },
    ],
    usage:
      u?.input_tokens === undefined
        ? undefined
        : {
            prompt_tokens:
              u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
            completion_tokens: u.output_tokens,
            prompt_tokens_details: {
              cached_tokens: u.cache_read_input_tokens ?? 0,
              cache_write_tokens: u.cache_creation_input_tokens ?? 0,
            },
          },
    ...(dropped || reply.stop_details?.category
      ? {
          notes: {
            ...(dropped ? { reasoning_blocks_dropped: dropped } : {}),
            ...(reply.stop_details?.category ? { refusal: reply.stop_details.category } : {}),
          },
        }
      : {}),
  };
}

const failed = (error: Failure = {}): WireReply => ({
  error: { code: STATUS[error.type ?? ""] ?? 500, message: `${error.type}: ${error.message}` },
});

async function readStream(res: Response, alive: () => void): Promise<WireReply> {
  const reply: Reply = { content: [] };
  const json = new Map<number, string>();
  let failure: Failure | undefined;
  let done = false;
  const take = (line: string) => {
    if (done || !line.startsWith("data:")) return;
    const event = JSON.parse(line.slice(5)) as StreamEvent;
    const index = event.index ?? 0;
    reply.input_transformations = event.input_transformations ?? reply.input_transformations;
    if (event.type === "message_start") {
      reply.usage = { ...event.message?.usage };
      reply.input_transformations = event.message?.input_transformations ?? reply.input_transformations;
    } else if (event.type === "content_block_start" && event.content_block) {
      reply.content[index] = { ...event.content_block };
    } else if (event.type === "content_block_delta" && event.delta) {
      const block = reply.content[index];
      if (!block) throw new Error("the stream sent part of a block it never started");
      const [field, from] = APPENDED[event.delta.type ?? ""] ?? [];
      if (field) block[field] = String(block[field] ?? "") + String(event.delta[from!] ?? "");
      if (event.delta.type === "input_json_delta")
        json.set(index, (json.get(index) ?? "") + String(event.delta.partial_json ?? ""));
    } else if (event.type === "message_delta") {
      reply.stop_reason = (event.delta?.stop_reason as string | undefined) ?? reply.stop_reason;
      reply.stop_details = (event.delta?.stop_details as Reply["stop_details"]) ?? reply.stop_details;
      reply.usage = { ...reply.usage, ...event.usage };
    } else if (event.type === "error") failure = event.error ?? {};
    done = event.type === "message_stop" || !!failure;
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
  if (failure) return failed(failure);
  if (!done || !reply.stop_reason) throw new Error("the stream ended before the reply was finished");
  for (const [index, raw] of json) if (raw) reply.content[index].input = raw;
  reply.content = reply.content.filter(Boolean);
  return toKeel(reply);
}

export const anthropic: Connection = {
  send: ({ wire, features, effort, maxOutputTokens, signal }: Call) =>
    fetch(`${process.env.BASE_URL ?? "https://api.anthropic.com/v1"}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.API_KEY ?? "none",
        "anthropic-version": VERSION,
        "anthropic-beta": BINDING,
        Connection: "close",
      },
      body: JSON.stringify({
        ...toClaude(wire),
        max_tokens: maxOutputTokens ?? MAX_OUTPUT_TOKENS,
        thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
        cache_control: { type: "ephemeral" },
        ...(effort ? { output_config: { effort } } : {}),
        ...(features.streaming ? { stream: true } : {}),
      }),
      signal,
    }),
  async read(res, alive) {
    if (res.headers.get("content-type")?.includes("text/event-stream")) return readStream(res, alive);
    const body = (await res.json()) as Reply & { type?: string; error?: Failure };
    return body.type === "error" ? failed(body.error) : toKeel(body);
  },
};
