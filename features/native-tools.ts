import { readFileSync, writeFileSync } from "node:fs";
import { session, Session } from "../reliability.ts";
import { trace, stop } from "../observability.ts";
// native_tools: send bash, read, write, edit and patch as native tools and read structured tool calls back. Off, Keel runs in text mode.
import { managedChat } from "./context-management.ts";
import {
  say,
  textOf,
  toolCallsOf,
  type Adapter,
  type Message,
  type Part,
  type ToolCallPart,
} from "../messages.ts";
import type { Usage } from "../model.ts";
import { systemPromptFor } from "../prompts.ts";
import { textAdapter } from "../text-mode.ts";
import { asyncShell, runTool } from "../tools.ts";
import { Halt } from "../trajectory.ts";
import { cutOffNote } from "./cut-off-retry.ts";
import { RejectedCalls } from "./rejected-call.ts";
import type { Features } from "./index.ts";
import type { TextReplies } from "./registry.ts";
import { reasoningOf, reasoningParts, type Reasoning } from "./reasoning-replay.ts";

// Transcript lives outside /work so it is never a task deliverable, never appears in the
// model's own file listings, and does not get picked up by grading.
const TRANSCRIPT_PATH = "/tmp/keel-transcript.json";

type WireToolCallFull = { id: string; type: "function"; function: { name: string; arguments: string } };
type TranscriptWireMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: WireToolCallFull[] }
  | { role: "tool"; tool_call_id: string; content: string };

function messagesToTranscript(messages: Message[]): TranscriptWireMessage[] {
  let callId = 0;
  return messages.flatMap((m): TranscriptWireMessage[] => {
    if (m.role === "system") return [];
    if (m.role === "user") return [{ role: "user", content: textOf(m.parts) ?? "" }];
    if (m.role === "tool") {
      return m.parts.flatMap((p): TranscriptWireMessage[] =>
        p.type === "tool_result"
          ? [{ role: "tool", tool_call_id: p.callId, content: p.output }]
          : [],
      );
    }
    if (m.role === "assistant") {
      const calls = toolCallsOf(m.parts).map((c) => ({
        id: c.id ?? `call_${callId++}`,
        type: "function" as const,
        function: { name: c.name, arguments: c.args instanceof BadArguments ? c.args.raw : JSON.stringify(c.args ?? {}) },
      }));
      const text = textOf(m.parts);
      const reasoning = reasoningOf(m.parts);
      if (calls.length) return [{ role: "assistant", content: text || null, tool_calls: calls, ...reasoning }];
      return [{ role: "assistant", content: text ?? null, ...reasoning }];
    }
    return [];
  });
}

function writeTranscript(messages: Message[], path: string): string {
  const data = JSON.stringify(messagesToTranscript(messages), null, 2);
  writeFileSync(path, data, "utf8");
  return data;
}

// Returns rebuilt messages on a valid edit, Error on parse/validation failure, undefined if unchanged.
function readTranscriptEdit(path: string, lastTranscript: string, original: Message[]): Message[] | Error | undefined {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return undefined; }
  if (raw === lastTranscript) return undefined;
  let wire: TranscriptWireMessage[];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Error("transcript must be a JSON array");
    for (const [i, w] of parsed.entries()) {
      if (!w || typeof w !== "object" || typeof w.role !== "string")
        return new Error(`entry ${i}: must have a role string`);
      if (w.role === "user" && typeof w.content !== "string")
        return new Error(`entry ${i}: user content must be a string`);
      if (w.role === "assistant" && w.content !== null && typeof w.content !== "string")
        return new Error(`entry ${i}: assistant content must be a string or null`);
      if (w.role === "tool" && (typeof w.tool_call_id !== "string" || typeof w.content !== "string"))
        return new Error(`entry ${i}: tool entry needs tool_call_id and content strings`);
      if (!["user", "assistant", "tool"].includes(w.role))
        return new Error(`entry ${i}: unknown role "${w.role}"`);
    }
    wire = parsed;
  } catch (e) {
    return new Error("invalid JSON: " + (e as Error).message);
  }
  // Validate tool_call / tool_result pairing: every tool_result needs a tool_call with matching id,
  // and every tool_call in an assistant message needs a tool_result.
  const calledIds = new Set(wire.flatMap((w) => (w.role === "assistant" ? (w.tool_calls ?? []).map((c) => c.id) : [])));
  const resultIds = wire.filter((w) => w.role === "tool").map((w) => (w as { tool_call_id: string }).tool_call_id);
  for (const rid of resultIds) {
    if (!calledIds.has(rid))
      return new Error(`tool result for call_id "${rid}" has no matching tool_call — remove both or neither`);
  }
  for (const cid of calledIds) {
    if (!resultIds.includes(cid))
      return new Error(`tool_call id "${cid}" has no tool result — remove both or neither`);
  }
  const system = original.find((m) => m.role === "system");
  const rebuilt: Message[] = system ? [system] : [];
  for (const w of wire) {
    if (w.role === "user") {
      rebuilt.push(say("user", w.content));
    } else if (w.role === "assistant") {
      const parts = reasoningParts(w as Parameters<typeof reasoningParts>[0]);
      if (w.content) parts.push({ type: "text", text: w.content });
      for (const call of w.tool_calls ?? []) {
        parts.push({ type: "tool_call", id: call.id, name: call.function.name, args: parseArguments(call.function.arguments) });
      }
      rebuilt.push({ role: "assistant", parts });
    } else if (w.role === "tool") {
      rebuilt.push({ role: "tool", parts: [{ type: "tool_result", callId: w.tool_call_id, output: w.content, isError: false }] });
    }
  }
  return rebuilt;
}

// Wrap an adapter to strip the `timeout` parameter from the bash tool, used when the
// framework fixes the timeout and the model should not know it can be changed.
function withFixedBashTimeout(adapter: Adapter): Adapter {
  return {
    ...adapter,
    toWire(messages, tools) {
      const filtered = tools.map((t) => {
        if (t.name !== "bash") return t;
        const { timeout: _drop, ...props } = (t.parameters?.properties ?? {}) as Record<string, unknown>;
        const req = ((t.parameters?.required as string[]) ?? []).filter((r) => r !== "timeout");
        return { ...t, parameters: { ...t.parameters, properties: props, required: req } };
      });
      return adapter.toWire(messages, filtered);
    },
  };
}

type WireToolCall = { id?: string; type?: string; function: { name: string; arguments: unknown } };
type NativeWireMessage =
  | { role: "system" | "user"; content: string }
  | ({ role: "assistant"; content: string | null; tool_calls?: WireToolCall[] } & Reasoning)
  | { role: "tool"; tool_call_id: string; content: string };

export function adapterFor(features: Features, model: string, replies?: TextReplies): Adapter {
  return features.native_tools ? nativeAdapter(model) : textAdapter(model, replies);
}

export class BadArguments {
  raw: string;
  reason: string;
  constructor(raw: string, reason: string) {
    this.raw = raw;
    this.reason = reason;
  }
}

function parseArguments(raw: unknown): unknown {
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return new BadArguments(raw, (e as Error).message);
  }
}

export function nativeAdapter(model: string): Adapter {
  const PROVIDER = "openai-tools";
  let nextCallId = 0;
  return {
    model,
    loop: nativeLoop,
    toWire(messages, tools) {
      const wire: NativeWireMessage[] = messages.flatMap((m): NativeWireMessage[] => {
        if (m.role === "tool") {
          return m.parts.flatMap((p): NativeWireMessage[] =>
            p.type === "tool_result"
              ? [{ role: "tool", tool_call_id: p.callId, content: p.output }]
              : [],
          );
        }
        if (m.role === "assistant") {
          const calls = toolCallsOf(m.parts).map((c) => ({
            id: c.id,
            type: "function",
            function: {
              name: c.name,
              arguments: c.args instanceof BadArguments ? c.args.raw : JSON.stringify(c.args ?? {}),
            },
          }));
          const text = textOf(m.parts);
          const reasoning = reasoningOf(m.parts);
          if (calls.length)
            return [{ role: "assistant", content: text || null, tool_calls: calls, ...reasoning }];
          return [{ role: "assistant", content: text, ...reasoning }];
        }
        return [{ role: m.role, content: textOf(m.parts) }];
      });
      return {
        model,
        messages: wire,
        tools: tools.map((t) => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
      };
    },

    fromWire(response) {
      const choice = (
        response as {
          choices: {
            message: { content?: string | null; tool_calls?: WireToolCall[] } & Reasoning;
            finish_reason?: string;
          }[];
        }
      ).choices[0];
      const msg = choice.message;
      const parts = reasoningParts(msg);
      const text = (msg.content ?? "").trim();
      if (text) parts.push({ type: "text", text });
      const callIds = new Set<string>();
      for (const call of msg.tool_calls ?? []) {
        const id = call.id || `call_${nextCallId++}`;
        if (callIds.has(id)) throw new Halt("invalid_reply", "Duplicate tool call id");
        callIds.add(id);
        parts.push({
          type: "tool_call",
          id,
          name: (call.function?.name ?? "").split(/[<"'\s]/)[0],
          args: parseArguments(call.function?.arguments),
        });
      }
      return {
        role: "assistant",
        parts,
        provider: PROVIDER,
        raw: msg,
        finish: choice.finish_reason,
      };
    },
  };
}

function describeCall(call: ToolCallPart): string {
  const a = (call.args ?? {}) as Record<string, unknown>;
  if (call.name === "bash" && typeof a.command === "string") return `$ ${a.command}`;
  if (typeof a.path === "string") return `> ${call.name} ${a.path}`;
  if (call.name === "patch" && typeof a.patch === "string") {
    const files = [
      ...a.patch.matchAll(/^\*\*\*\s*(?:Update|Add|Delete|Move)\s+File:\s*(.+)$/gm),
    ].map((m) => m[1]);
    return `> patch ${files.join(", ")}`;
  }
  return `> ${call.name}`;
}

export function runNativeTool(call: ToolCallPart): Part {
  console.error(describeCall(call));
  if (call.args instanceof BadArguments) {
    return {
      type: "tool_result",
      callId: call.id,
      output: `error: the arguments for ${call.name} are not valid JSON (${call.args.reason}). Send them again as a JSON object.`,
      isError: true,
    };
  }
  const { output, isError } = runTool(call.name, call.args);
  return { type: "tool_result", callId: call.id, output, isError };
}

export async function nativeLoop(
  adapter: Adapter,
  task: string,
  maxSteps: number,
  usage: Usage,
  features: Features,
): Promise<string> {
  const run = session(usage) ?? new Session(usage, features, {}, task, "custom");
  const messages: Message[] =
    run.restored?.messages ??
    run.open(
      say(
        "system",
        systemPromptFor("native", run.options) +
          (run.options.systemPromptSuffix ? "\n\n" + run.options.systemPromptSuffix : ""),
      ),
      say("user", task),
    );
  const next = managedChat(features);
  const rec = trace(usage);
  const rejected = new RejectedCalls();
  let pending = run.restored?.pending;
  const startTime = Date.now();
  let lastTranscript: string | undefined;
  // contextMessages is what the LLM sees; diverges from messages when the model edits the transcript.
  // messages is the trace (original history). Both are identical until the first edit.
  let contextMessages: Message[] = messages;
  let ctxDiverged = false;
  // commandTimeoutFixed: use a fixed bash timeout and don't expose the timeout param to the model.
  const timeoutFixed = run.options.commandTimeoutFixed;
  const effectiveAdapter = timeoutFixed !== undefined ? withFixedBashTimeout(adapter) : adapter;
  // Per-request input token count (for meter "ctx" display).
  let lastCtxTokens = 0;
  // Write the transcript before the first LLM call so changes by bash are detectable on the first turn.
  if (features.editable_transcript) {
    try { lastTranscript = writeTranscript(contextMessages, TRANSCRIPT_PATH); } catch { /* non-fatal */ }
  }
  for (let step = run.restored?.step ?? 0; step < maxSteps; step++) {
    run.save({ messages: contextMessages, step, pending });
    run.check();
    if (rec) rec.step = step + 1;
    let msg: Message;
    const preCallInputTokens = usage.input_tokens ?? 0;
    try {
      msg = await next(effectiveAdapter, contextMessages, usage);
      lastCtxTokens = (usage.input_tokens ?? 0) - preCallInputTokens;
      rejected.clear();
    } catch (error) {
      rejected.answer(error, messages);
      if (ctxDiverged) rejected.answer(error, contextMessages);
      pending = undefined;
      continue;
    }
    const cutOff = cutOffNote(msg, features);
    if (cutOff) {
      pending = undefined;
      messages.push(cutOff);
      if (ctxDiverged) contextMessages.push(cutOff);
      continue;
    }
    const calls = toolCallsOf(msg.parts);
    // Keep malformed text on the tape, but do not prime the retry with it.
    if (!calls.length && run.recoverInvalidCall(textOf(msg.parts), ctxDiverged ? contextMessages : messages)) {
      pending = undefined;
      continue;
    }
    messages.push(msg);
    if (ctxDiverged) contextMessages.push(msg);
    run.options.onMessage?.(msg);
    if (calls.length) {
      pending = undefined;
      const parts = await run.batch(calls, messages, async (c) => {
        const extra = run.options.extra;
        if (
          extra?.definitions.some((t) => t.name === c.name) &&
          !(c.args instanceof BadArguments)
        ) {
          console.error(describeCall(c));
          return { type: "tool_result", callId: c.id, ...(await extra.run(c, run.signal)) };
        }
        if (c.name !== "bash" || c.args instanceof BadArguments) return runNativeTool(c);
        console.error(describeCall(c));
        const guard = run.options.guard;
        const bashArgs =
          timeoutFixed !== undefined
            ? { ...(c.args as Record<string, unknown>), timeout: timeoutFixed }
            : c.args;
        const result = await asyncShell(
          bashArgs,
          run.signal,
          guard && ((argv) => guard.launch(argv, c)),
        );
        const output = guard ? guard.explain(c, result.output) : result.output;
        return { type: "tool_result", callId: c.id, ...result, output };
      });
      const toolMsg: Message = { role: "tool", parts };
      messages.push(toolMsg);
      if (ctxDiverged) contextMessages.push(toolMsg);
      run.options.onMessage?.(toolMsg);
      // Editable transcript: check for edits the model made via bash BEFORE overwriting.
      // The check and write must both happen here, after tool execution.
      if (features.editable_transcript) {
        if (lastTranscript !== undefined) {
          const editResult = readTranscriptEdit(TRANSCRIPT_PATH, lastTranscript, contextMessages);
          if (editResult instanceof Error) {
            const note = say("user", `[transcript edit was rejected: ${editResult.message}]`, true);
            messages.push(note);
            if (ctxDiverged) contextMessages.push(note);
          } else if (editResult !== undefined) {
            const note = say("user", "[transcript was edited by model]", true);
            messages.push(note);
            contextMessages = editResult;
            ctxDiverged = true;
          }
        }
        try { lastTranscript = writeTranscript(contextMessages, TRANSCRIPT_PATH); } catch { /* non-fatal */ }
      }
      // Meter: show the current context size (prompt tokens of the last request) and cumulative totals.
      if (features.turn_meter) {
        const elapsedS = Math.round((Date.now() - startTime) / 1000);
        const totalIn = (usage.input_tokens ?? 0).toLocaleString();
        const totalOut = (usage.output_tokens ?? 0).toLocaleString();
        const footer = `Turn ${step + 1} | ctx: ${lastCtxTokens.toLocaleString()} tok in | cumulative: ${totalIn} in + ${totalOut} out | local | ${elapsedS}s`;
        const meterMsg = say("user", footer, true);
        messages.push(meterMsg);
        if (ctxDiverged) contextMessages.push(meterMsg);
      }
      try {
        run.observe(calls, parts, ctxDiverged ? contextMessages : messages);
      } finally {
        run.save({ messages: contextMessages, step: step + 1 });
      }
      continue;
    }
    if (pending !== undefined || run.completion === "none") {
      if (await run.coding.finish(ctxDiverged ? contextMessages : messages, textOf(msg.parts) || pending))
        return textOf(msg.parts) || pending || "finished without a summary";
      pending = undefined;
      continue;
    }
    pending = textOf(msg.parts);
    const confirmMsg = say("user", run.coding.confirmation!, true);
    messages.push(confirmMsg);
    if (ctxDiverged) contextMessages.push(confirmMsg);
  }
  run.save({ messages: contextMessages, step: maxSteps, pending });
  return stop(usage, "step_limit", "stopped: step limit reached");
}
