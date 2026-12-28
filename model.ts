import { setTimeout as waitFor } from "node:timers/promises";
import { flattened } from "./anthropic.ts";
import { session } from "./reliability.ts";
import { Halt } from "./trajectory.ts";
import { trace, redact } from "./observability.ts";
import { textOf, toolCallsOf } from "./messages.ts";
// One request to the model: send the history, read the reply, count its tokens, and retry when the server fails.
import { writeFileSync } from "node:fs";
import type { Features } from "./features/index.ts";
import { forReplay } from "./features/reasoning-replay.ts";
import { connections, type Wire } from "./connections.ts";
import { readReply, type WireReply } from "./features/streaming.ts";
import type { Adapter, Message } from "./messages.ts";
import { TOOLS } from "./tools.ts";
import { ContextOverflow, ModelError } from "./errors.ts";
import { RejectedCall, rejectedCall } from "./features/rejected-call.ts";

export { ContextOverflow, ModelError };

export type Usage = {
  steps: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  trims: number;
  compactions: number;
  calibration?: { chars: number; tokens: number };
  context_window?: number;
  window_source?: string;
  openrouter_lookup_failures?: number;
  emergency_trims?: number;
  overflow_retries?: number;
  failed_compactions?: number;
  summary_requests?: number;
  summary_input_tokens?: number;
  summary_output_tokens?: number;
};

export const newUsage = (): Usage => ({
  steps: 0,
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  trims: 0,
  compactions: 0,
});

// Estimate the same messages the adapter sends. The tool schema is fixed for a run,
// so changes in history size should not multiply that overhead.
type Purpose = "agent" | "summary";

export function payload(
  adapter: Adapter,
  messages: Message[],
  features: Features,
  purpose: Purpose = "agent",
  usage?: Usage,
  charge?: (feature: string, bytes: number) => void,
) {
  const control = purpose === "agent" && usage ? session(usage)?.control : undefined;
  const wire = adapter.toWire(
    forReplay(control?.decorate(messages, charge) ?? messages, features),
    control?.schemas() ?? TOOLS,
  ) as Wire;
  if (purpose === "summary") delete wire.tools;
  return wire;
}

// base64 at ~1.33 chars/byte wildly inflates the estimate; replace each image with a fixed
// token cost that is a reasonable upper bound for a medium-sized image.
const IMAGE_TOKEN_ESTIMATE = 1500;
// 1500 tokens * 3 chars/token * 1.33 (base64 overhead) ≈ 6000 chars
const IMAGE_PLACEHOLDER = "X".repeat(IMAGE_TOKEN_ESTIMATE * 3);
const IMAGE_DATA_RE = /"data:[^;]+;base64,[^"]{200,}"/g;

function stripImageData(json: string): string {
  return json.replace(IMAGE_DATA_RE, `"${IMAGE_PLACEHOLDER}"`);
}

export function estimate(
  adapter: Adapter,
  messages: Message[],
  usage: Usage,
  features: Features,
  purpose: Purpose = "agent",
) {
  const wire = payload(adapter, messages, features, purpose, usage);
  const chars = stripImageData(JSON.stringify(wire.messages)).length;
  const fixed = wire.tools ? JSON.stringify(wire.tools).length : 0;
  const last = purpose === "agent" ? usage.calibration : undefined;
  if (!last) return Math.ceil((chars + fixed) / 3);
  // Anchor at the last reported prompt. Scale only the variable part on
  // removal, and keep a conservative floor for newly added text.
  const rate = Math.max(0.15, (last.tokens - fixed / 3) / last.chars);
  const delta = chars - last.chars;
  return Math.ceil(
    Math.max((chars + fixed) / 6, last.tokens + delta * (delta < 0 ? rate : Math.max(rate, 1 / 3))),
  );
}

function isOpenRouterUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const h = new URL(baseUrl).hostname;
    return h === "openrouter.ai" || h === "eu.openrouter.ai";
  } catch {
    return false;
  }
}

export function saveUsage(usage: Usage) {
  const { calibration, ...counts } = usage;
  if (process.env.USAGE_FILE) writeFileSync(process.env.USAGE_FILE, JSON.stringify(counts) + "\n");
}

const RETRIES = 3;
export function retryDelay(
  attempt: number,
  base: number,
  adaptive: boolean,
  header: string | null,
) {
  if (!adaptive) return base * attempt;
  const backoff = base * 2 ** (attempt - 1);
  const server =
    header === null
      ? 0
      : /^\d+$/.test(header)
        ? Number(header) * 1000
        : Date.parse(header) - Date.now();
  return Math.min(60000, Math.max(backoff, Number.isFinite(server) ? server : 0));
}

function count(usage: Usage, u: WireReply["usage"], sentChars: number) {
  usage.steps++;
  if (u?.prompt_tokens && sentChars)
    usage.calibration = { chars: sentChars, tokens: u.prompt_tokens };
  usage.input_tokens += u?.prompt_tokens ?? 0;
  usage.output_tokens += u?.completion_tokens ?? 0;
  usage.cache_read_tokens += u?.prompt_tokens_details?.cached_tokens ?? 0;
  usage.cache_write_tokens += u?.prompt_tokens_details?.cache_write_tokens ?? 0;
  saveUsage(usage);
}

export const OVERFLOW =
  /context[_ ](?:length|window)[_ ]exceeded|maximum context length|exceeds?.{0,30}context (?:size|length|window)|(?:input|prompt) (?:is )?too long/i;

export async function chat(
  adapter: Adapter,
  messages: Message[],
  usage: Usage,
  features: Features,
  purpose: Purpose = "agent",
): Promise<Message> {
  const connection = connections[adapter.connection ?? "openai"];
  const { EFFORT: effort, PROVIDER: rawProvider, BASE_URL: baseUrl, API_KEY: apiKey } = process.env;
  const provider = isOpenRouterUrl(baseUrl) ? rawProvider : undefined;
  const retryDelayMs = Number(process.env.RETRY_DELAY_MS ?? 2000);
  const idleTimeoutMs = Number(process.env.IDLE_TIMEOUT_MS ?? 300_000);
  const stalled = `no data from the model server for ${idleTimeoutMs / 1000} seconds`;
  const injected: [string, number][] = [];
  const wire = payload(adapter, messages, features, purpose, usage, (feature, bytes) =>
    injected.push([feature, bytes]),
  );
  const rec = trace(usage);
  const route = session(usage)?.options.connection ?? adapter.connection ?? "openai";
  const claude = route !== "openai";
  if (rec) {
    const unsent = route === "claude-code" || (route === "anthropic" && flattened(wire));
    const reasoning = messages.flatMap((m) => m.parts).filter((p) => p.type === "reasoning");
    const bytes = reasoning.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)), 0);
    rec.event("reasoning.replay", {
      enabled: features.reasoning_replay,
      available_bytes: bytes,
      replayed_bytes: features.reasoning_replay && !unsent ? bytes : 0,
    });
  }
  const run = session(usage);
  if (purpose === "agent" && run?.control.enabled)
    rec?.event("capability.advertised", {
      tools: run.control.schemas().map((t) => t.name),
      actions: run.control.actions,
    });
  let retryAfter: string | null = null;
  const note = (facts: Record<string, unknown>) =>
    rec?.event("connection.reply", { connection: adapter.connection, ...facts });
  let last = "";
  let problem: string | undefined;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    run?.before("request");
    if (attempt) {
      const delay = run?.tape?.replay
        ? 0
        : retryDelay(attempt, retryDelayMs, features.adaptive_retry, retryAfter);
      const wait = rec?.start("retry", {
        attempt: attempt + 1,
        delay_ms: delay,
        adaptive: features.adaptive_retry,
      });
      try {
        await waitFor(delay, undefined, { signal: run?.signal });
      } finally {
        if (wait) rec!.end(wait, {});
      }
      run?.check();
      retryAfter = null;
    }
    const owner = purpose === "summary" ? "context_management" : (run?.nextRequestOwner ?? "agent");
    if (run) {
      for (const [feature, promptBytes] of injected)
        run.lifecycle.emit("decision", feature, "injected", { promptBytes });
      for (const schema of wire.tools ?? []) {
        const name = (schema as { function?: { name: string } })?.function?.name;
        const feature =
          name === "keel"
            ? "tool_discovery"
            : TOOLS.some((t) => t.name === name)
              ? "native_tools"
              : (name ?? "other_tool");
        run.lifecycle.emit("schema", feature, "advertised", {
          schemaBytes: Buffer.byteLength(JSON.stringify(schema)),
        });
      }
    }
    const began = performance.now();
    run?.lifecycle.emit("before_model", owner, purpose);
    const span = rec?.start("model", {
      purpose,
      attempt: attempt + 1,
      streaming: features.streaming,
      messages: wire.messages.length,
      tools: wire.tools?.length ?? 0,
      schema_bytes: wire.tools ? Buffer.byteLength(JSON.stringify(wire.tools)) : 0,
    });
    let headers: number | undefined;
    let firstChunk: number | undefined;
    const idle = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => idle.abort(new DOMException(stalled, "TimeoutError")),
        idleTimeoutMs,
      );
    };
    let status = 0;
    let reply: WireReply | undefined;
    let spent: WireReply["usage"];
    let partial: WireReply["usage"];
    try {
      alive();
      const onData = () => {
        if (span && firstChunk === undefined)
          firstChunk = Math.round((performance.now() - span.start) * 100) / 100;
        alive();
      };
      const call = {
        wire,
        features,
        baseUrl,
        apiKey,
        effort,
        provider,
        maxOutputTokens: adapter.maxOutputTokens,
        alive: onData,
        note,
        spent: (u: WireReply["usage"]) => (partial = u ?? partial),
        signal: run?.signal ? AbortSignal.any([idle.signal, run.signal]) : idle.signal,
      };
      const res = run?.tape?.replay ? run.tape.response(purpose) : await connection.send(call);
      if (span) headers = Math.round((performance.now() - span.start) * 100) / 100;
      status = res.status;
      retryAfter = res.headers.get("retry-after");
      if (res.ok)
        reply = await (run?.tape?.replay ? readReply(res, onData) : connection.read(res, call));
      else {
        const body = await res.text();
        last = `${res.status} ${body.slice(0, 2000)}`;
        problem = rejectedCall(body);
      }
    } catch (e) {
      if (e instanceof Halt) {
        spent = e.usage ?? partial;
        if (spent) count(usage, spent, 0);
        if (claude && !run?.signal?.aborted) run?.tape?.halted(e.reason, spent);
        if (span) rec!.end(span, { error: true, purpose, category: e.reason });
        throw e;
      }
      const err = e as Error;
      status = 0;
      last = `${err.name}: ${err.message}${err.cause instanceof Error ? ` (${err.cause.name}: ${err.cause.message})` : ""}`;
    } finally {
      clearTimeout(timer);
      spent ??= reply?.usage ?? partial;
      run?.lifecycle.emit("after_model", owner, purpose, {
        ms: performance.now() - began,
        requests: 1,
        input: spent?.prompt_tokens ?? 0,
        output: spent?.completion_tokens ?? 0,
        missing: spent?.prompt_tokens == null || spent.completion_tokens == null ? 1 : 0,
      });
    }
    if (status >= 200 && status < 300 && !reply) {
      if (span) rec!.end(span, { purpose, error: true, category: "invalid_reply" });
      throw new Halt("invalid_reply");
    }
    if (reply && !reply.error) {
      if (!reply.choices?.[0]?.message || typeof reply.choices[0].message !== "object") {
        if (span) rec!.end(span, { purpose, error: true, category: "invalid_reply" });
        throw new Halt("invalid_reply");
      }
      run?.tape?.record(purpose, reply);
      if (purpose === "summary") {
        usage.summary_requests = (usage.summary_requests ?? 0) + 1;
        usage.summary_input_tokens =
          (usage.summary_input_tokens ?? 0) + (reply.usage?.prompt_tokens ?? 0);
        usage.summary_output_tokens =
          (usage.summary_output_tokens ?? 0) + (reply.usage?.completion_tokens ?? 0);
      }
      count(usage, reply.usage, purpose === "agent" ? JSON.stringify(wire.messages).length : 0);
      let message: Message;
      try {
        message = adapter.fromWire(reply);
      } catch (error) {
        if (span)
          rec!.end(span, {
            purpose,
            error: true,
            category: "invalid_reply",
            status,
            input_tokens: reply.usage?.prompt_tokens,
            output_tokens: reply.usage?.completion_tokens,
          });
        if (error instanceof Halt) throw error;
        throw new Halt("invalid_reply");
      }
      if (rec && span) {
        const calls = toolCallsOf(message.parts);
        rec.end(span, {
          purpose,
          status,
          headers_ms: headers,
          first_chunk_ms: firstChunk,
          finish: message.finish,
          input_tokens: reply.usage?.prompt_tokens,
          output_tokens: reply.usage?.completion_tokens,
          cache_read_tokens: reply.usage?.prompt_tokens_details?.cached_tokens,
          cache_write_tokens: reply.usage?.prompt_tokens_details?.cache_write_tokens,
          calls: calls.length,
          serving_provider: reply.provider,
          ...(rec.full ? { response: redact(textOf(message.parts)) } : {}),
        });
        if (message.finish === "length")
          rec.event("cutoff.detected", { retry: purpose === "agent" && features.cut_off_retry });
      }
      if (run && purpose === "agent") run.nextRequestOwner = undefined;
      run?.account(reply.usage?.prompt_tokens, reply.usage?.completion_tokens);
      if (claude && message.finish === "refusal")
        throw new Halt("refused", "the model declined the request");
      if (claude && message.finish === "length" && purpose === "agent" && !features.cut_off_retry)
        throw new Halt("cut_off", "the reply hit its output limit");
      return message;
    }
    if (claude && spent) count(usage, spent, 0);
    if (reply?.error) {
      status = Number(reply.error.code) || 500;
      last = `${status} ${JSON.stringify({ error: reply.error }).slice(0, 2000)}`;
      problem = rejectedCall(JSON.stringify({ error: reply.error }));
    }
    if (span)
      rec!.end(span, {
        purpose,
        status,
        headers_ms: headers,
        first_chunk_ms: firstChunk,
        error: true,
        category: problem
          ? "rejected_call"
          : idle.signal.aborted
            ? "timeout"
            : status
              ? "provider"
              : headers === undefined
                ? "transport"
                : "response",
      });
    run?.check();
    const overflow = OVERFLOW.test(last);
    const message = problem
      ? "error parsing tool call: err=" + problem
      : overflow
        ? "prompt is too long"
        : "recorded failure";
    const failure = { code: status || 500, message };
    run?.tape?.fault(status, claude || problem ? { error: failure, usage: spent } : undefined);
    if (claude && spent) run?.account(spent.prompt_tokens, spent.completion_tokens);
    console.error(
      `model request failed (${last.slice(0, 200)}), attempt ${attempt + 1} of ${RETRIES + 1}`,
    );
    if (problem && purpose === "agent") throw new RejectedCall(last, problem);
    problem = undefined;
    if (features.context_management && status && overflow) {
      throw new ContextOverflow(last);
    }
    if (status && status < 500 && status !== 429 && !(features.adaptive_retry && status === 408))
      break;
  }
  throw new ModelError(last);
}
