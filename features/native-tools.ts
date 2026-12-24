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

const TRANSCRIPT_PATH = "/work/transcript.json";

type TranscriptEntry = { role: string; content: string };

function serializeTranscript(messages: Message[]): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    const content =
      m.role === "tool"
        ? m.parts
            .flatMap((p) => (p.type === "tool_result" ? [p.output] : []))
            .join("\n")
        : textOf(m.parts);
    if (content !== undefined) out.push({ role: m.role, content });
  }
  return out;
}

function writeTranscript(messages: Message[], path: string): string {
  const data = JSON.stringify(serializeTranscript(messages), null, 2);
  writeFileSync(path, data, "utf8");
  return data;
}

function applyTranscriptEdit(original: Message[], path: string): Message[] | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  let entries: TranscriptEntry[];
  try {
    entries = JSON.parse(raw);
    if (!Array.isArray(entries)) return undefined;
  } catch {
    return undefined;
  }
  const system = original.find((m) => m.role === "system");
  const rebuilt: Message[] = system ? [system] : [];
  for (const e of entries) {
    if (e.role === "tool") {
      rebuilt.push({
        role: "tool",
        parts: [{ type: "tool_result", callId: "edited", output: e.content, isError: false }],
      });
    } else if (e.role === "user" || e.role === "assistant") {
      rebuilt.push(say(e.role as "user" | "assistant", e.content));
    }
  }
  return rebuilt;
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
    run.open(say("system", systemPromptFor("native", run.options)), say("user", task));
  const next = managedChat(features);
  const rec = trace(usage);
  const rejected = new RejectedCalls();
  let pending = run.restored?.pending;
  const startTime = Date.now();
  let lastTranscript: string | undefined;
  for (let step = run.restored?.step ?? 0; step < maxSteps; step++) {
    run.save({ messages, step, pending });
    run.check();
    if (rec) rec.step = step + 1;
    // Editable transcript: apply any edits the model made since the last write.
    if (features.editable_transcript && lastTranscript !== undefined) {
      let current: string;
      try { current = readFileSync(TRANSCRIPT_PATH, "utf8"); } catch { current = ""; }
      if (current !== lastTranscript) {
        const edited = applyTranscriptEdit(messages, TRANSCRIPT_PATH);
        if (edited) {
          messages.length = 0;
          messages.push(...edited);
        }
        lastTranscript = current;
      }
    }
    let msg: Message;
    try {
      msg = await next(adapter, messages, usage);
      rejected.clear();
    } catch (error) {
      rejected.answer(error, messages);
      pending = undefined;
      continue;
    }
    const cutOff = cutOffNote(msg, features);
    if (cutOff) {
      pending = undefined;
      messages.push(cutOff);
      continue;
    }
    const calls = toolCallsOf(msg.parts);
    // Keep malformed text on the tape, but do not prime the retry with it.
    if (!calls.length && run.recoverInvalidCall(textOf(msg.parts), messages)) {
      pending = undefined;
      continue;
    }
    messages.push(msg);
    run.options.onMessage?.(msg);
    if (calls.length) {
      pending = undefined;
      const timeoutCap = run.options.commandTimeoutCap;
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
          timeoutCap !== undefined
            ? { ...(c.args as Record<string, unknown>), timeout: timeoutCap }
            : c.args;
        const result = await asyncShell(
          bashArgs,
          run.signal,
          guard && ((argv) => guard.launch(argv, c)),
        );
        const output = guard ? guard.explain(c, result.output) : result.output;
        return { type: "tool_result", callId: c.id, ...result, output };
      });
      messages.push({ role: "tool", parts });
      run.options.onMessage?.({ role: "tool", parts });
      // Meter: append a status footer so the model can see turn, tokens, and elapsed time.
      if (features.turn_meter) {
        const elapsedS = Math.round((Date.now() - startTime) / 1000);
        const totalTokens = (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0);
        const footer = `Turn ${step + 1} | ${totalTokens.toLocaleString()} ctx tokens | local | ${elapsedS}s elapsed`;
        messages.push(say("user", footer, true));
      }
      // Editable transcript: write after tool results so the model sees the current state.
      if (features.editable_transcript) {
        try { lastTranscript = writeTranscript(messages, TRANSCRIPT_PATH); } catch { /* non-fatal */ }
      }
      try {
        run.observe(calls, parts, messages);
      } finally {
        run.save({ messages, step: step + 1 });
      }
      continue;
    }
    if (pending !== undefined || run.completion === "none") {
      if (await run.coding.finish(messages, textOf(msg.parts) || pending))
        return textOf(msg.parts) || pending || "finished without a summary";
      pending = undefined;
      continue;
    }
    pending = textOf(msg.parts);
    messages.push(say("user", run.coding.confirmation!, true));
  }
  run.save({ messages, step: maxSteps, pending });
  return stop(usage, "step_limit", "stopped: step limit reached");
}
