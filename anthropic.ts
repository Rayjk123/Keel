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
  const text = [m.role === "tool" ? `[result]\n${m.content ?? ""}` : m.content, ...calls].filter(
    Boolean,
  );
  return text.length ? [{ type: "text", text: text.join("\n") }] : [];
}

export const flattened = (wire: Wire) =>
  !wire.tools?.length && wire.messages.some((m) => !!m.tool_calls?.length);

// Convert OpenAI-style image_url items in a tool_result content array to Anthropic format.
function toolResultContent(raw: unknown): string | object[] {
  if (!Array.isArray(raw)) return (raw as string | null) ?? "";
  return (raw as Array<Record<string, unknown>>).map((item) => {
    if (item.type === "image_url") {
      const url = (item.image_url as { url?: string } | undefined)?.url ?? "";
      const comma = url.indexOf(",");
      if (comma >= 0) {
        const mediaType = url.slice(5, url.indexOf(";"));
        const data = url.slice(comma + 1);
        return { type: "image", source: { type: "base64", media_type: mediaType, data } };
      }
    }
    return item;
  });
}

export function toClaude(wire: Wire) {
  const plain = flattened(wire);
  const system = wire.messages.flatMap((m) =>
    m.role === "system" && m.content ? [m.content] : [],
  );
  const messages: Turn[] = [];
  for (const m of wire.messages) {
    if (m.role === "system") continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const content = plain
      ? asText(m)
      : m.role === "assistant"
        ? assistantBlocks(m)
        : m.role === "tool"
          ? [
              {
                type: "tool_result",
                tool_use_id: m.tool_call_id,
                content: toolResultContent(m.content),
              },
            ]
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

const tokens = (n: unknown) =>
  Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : undefined;

export const mergeUsage = (before?: Usage, after?: Usage): Usage => ({
  ...before,
  ...Object.fromEntries(Object.entries(after ?? {}).filter(([, n]) => tokens(n) !== undefined)),
});

export function usageOf(u?: Usage): WireReply["usage"] {
  const input = tokens(u?.input_tokens);
  if (input === undefined) return undefined;
  const read = tokens(u?.cache_read_input_tokens) ?? 0;
  const written = tokens(u?.cache_creation_input_tokens) ?? 0;
  return {
    prompt_tokens: input + read + written,
    completion_tokens: tokens(u?.output_tokens),
    prompt_tokens_details: { cached_tokens: read, cache_write_tokens: written },
  };
}

export function finishOf(reason: string | null | undefined, calls: number): string {
  const finish = Object.hasOwn(FINISH, reason ?? "") ? FINISH[reason!] : undefined;
  if (!finish) throw new Halt("invalid_reply", `unexpected stop reason ${reason}`);
  if (finish === "tool_calls" && !calls)
    throw new Halt("invalid_reply", "a tool reply without a tool call");
  if (finish === "stop" && calls)
    throw new Halt("invalid_reply", "a tool call in a finished reply");
  return finish;
}

export const overflowed = (usage?: Usage): WireReply => ({
  error: { code: 400, message: "prompt is too long: the reply ran out of context window" },
  usage: usageOf(usage),
});

export function withUsage<T>(usage: Usage | undefined, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof Halt) error.usage = usageOf(usage);
    throw error;
  }
}

function toKeel(reply: Reply, note: Call["note"]): WireReply {
  const dropped = Array.isArray(reply.input_transformations)
    ? reply.input_transformations.length
    : 0;
  if (dropped) note({ reasoning_blocks_dropped: dropped });
  if (reply.stop_reason === "model_context_window_exceeded") return overflowed(reply.usage);
  if (!Array.isArray(reply.content)) throw new Halt("invalid_reply");
  const blocks = reply.content.filter((b) => b.type !== "text" || b.text);
  const used = blocks.filter((b) => b.type === "tool_use");
  const finish = finishOf(reply.stop_reason, used.length);
  const calls = finish === "tool_calls" ? used : [];
  const text = blocks.flatMap((b) => (b.type === "text" ? [b.text as string] : [])).join("");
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
                    arguments:
                      typeof c.input === "string" ? c.input : JSON.stringify(c.input ?? {}),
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
    usage: usageOf(reply.usage),
  };
}

const failed = (error: Failure = {}): WireReply => ({
  error: { code: STATUS[error.type ?? ""] ?? 500, message: `${error.type}: ${error.message}` },
});

async function readStream(res: Response, { alive, note, spent }: Call): Promise<WireReply> {
  const reply: Reply = { content: [] };
  const json = new Map<number, string>();
  const open = new Set<number>();
  let failure: Failure | undefined;
  let done = false;
  let started = false;
  const take = (line: string) => {
    if (done || !line.startsWith("data:")) return;
    const event = JSON.parse(line.slice(5)) as StreamEvent;
    if (!started && !["message_start", "ping", "error"].includes(event.type ?? ""))
      throw new Error("the stream sent a reply before starting it");
    const index = event.index ?? 0;
    reply.input_transformations = event.input_transformations ?? reply.input_transformations;
    if (event.type === "message_start") {
      if (started) throw new Error("the stream started twice");
      started = true;
      reply.usage = mergeUsage(undefined, event.message?.usage);
      spent(usageOf(reply.usage));
      reply.stop_reason = event.message?.stop_reason;
      reply.input_transformations =
        event.message?.input_transformations ?? reply.input_transformations;
    } else if (event.type === "content_block_start" && event.content_block) {
      if (reply.stop_reason != null || open.size || index !== reply.content.length || index > 1023)
        throw new Error("the stream sent blocks out of order");
      reply.content.push({ ...event.content_block });
      open.add(index);
    } else if (event.type === "content_block_delta" && event.delta) {
      const block = reply.content[index];
      if (!open.has(index)) throw new Error("the stream sent part of a block that isn't open");
      const [field, from] = APPENDED[event.delta.type ?? ""] ?? [];
      if (field) block[field] = String(block[field] ?? "") + String(event.delta[from!] ?? "");
      if (event.delta.type === "input_json_delta")
        json.set(index, (json.get(index) ?? "") + String(event.delta.partial_json ?? ""));
    } else if (event.type === "content_block_stop") {
      if (!open.delete(index)) throw new Error("the stream closed a block that isn't open");
    } else if (event.type === "message_delta") {
      const reason = (event.delta?.stop_reason ?? undefined) as string | undefined;
      if (reason !== undefined && reason !== (reply.stop_reason ?? reason))
        throw new Error("the stream gave two stop reasons");
      reply.stop_reason ??= reason;
      reply.usage = mergeUsage(reply.usage, event.usage);
      spent(usageOf(reply.usage));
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
  if (!done || !reply.stop_reason || open.size)
    throw new Error("the stream ended before the reply was finished");
  for (const [index, raw] of json) if (raw) reply.content[index].input = raw;
  return withUsage(reply.usage, () => toKeel(reply, note));
}

export const anthropic: Connection = {
  send: ({ wire, features, baseUrl, apiKey, effort, maxOutputTokens, signal }: Call) =>
    fetch(`${baseUrl ?? "https://api.anthropic.com/v1"}/messages`, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey ?? "none",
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
  async read(res, call) {
    if (res.headers.get("content-type")?.includes("text/event-stream"))
      return readStream(res, call);
    const body = (await res.json()) as Reply & { type?: string; error?: Failure };
    return body.type === "error"
      ? failed(body.error)
      : withUsage(body.usage, () => toKeel(body, call.note));
  },
};
