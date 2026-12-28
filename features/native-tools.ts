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
import {
  cleanupBackgroundProcesses,
  listKeptProcesses,
  runBackgroundTool,
  type BgContext,
} from "./interactive-bash.ts";
import { runImageView } from "./image-view.ts";
import { Halt } from "../trajectory.ts";
import { cutOffNote } from "./cut-off-retry.ts";
import { RejectedCalls } from "./rejected-call.ts";
import type { Features } from "./index.ts";
import type { TextReplies } from "./registry.ts";
import { reasoningOf, reasoningParts, type Reasoning } from "./reasoning-replay.ts";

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
          return m.parts.flatMap((p): NativeWireMessage[] => {
            if (p.type !== "tool_result") return [];
            if (p.image) {
              return [
                {
                  role: "tool",
                  tool_call_id: p.callId,
                  content: [
                    { type: "text", text: p.output },
                    {
                      type: "image_url",
                      image_url: {
                        url: `data:${p.image.mediaType};base64,${p.image.data}`,
                        detail: "auto",
                      },
                    },
                  ] as unknown as string,
                },
              ];
            }
            return [{ role: "tool", tool_call_id: p.callId, content: p.output }];
          });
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
  const bgRecord = rec
    ? (name: string, data?: Record<string, unknown>) => rec.event(name, data ?? {})
    : undefined;
  // Set of process ids started in this run (issue 9: list only current run's procs).
  const runProcs = new Set<number>();
  // Per-process unrestricted flag: set when bash_background completes, read by bash_send.
  // A process is unrestricted when guard.isFree() on the bash_background call is true —
  // meaning the user approved it outside the sandbox.
  const runProcUnrestricted = new Map<number, boolean>();
  // Build a BgContext bound to this run's guard.
  const makeBgContext = (call: { id: string; name: string; args?: unknown }): BgContext => {
    const guard = run.options.guard;
    return {
      launch: guard ? (argv) => guard.launch(argv, call) : undefined,
      sandboxed: guard?.sandboxed,
      signal: run.signal,
      record: bgRecord,
      runProcs,
      // Ask before keep_running (process outlives session, so always ask).
      checkKeepRunning: guard
        ? async (command, signal) =>
            guard.question(
              "keep_running " + command,
              {
                title: "Leave this running after Keel exits?",
                detail: command,
                why: "the process will keep running after the session ends",
              },
              signal,
            )
        : undefined,
      checkInput: guard
        ? async (text, procId, signal) => {
            // Look up whether the original bash_background call was free (unrestricted).
            const procIsUnrestricted = runProcUnrestricted.get(procId) ?? false;
            const synthetic: ToolCallPart = {
              type: "tool_call",
              id: "bash_send_check",
              name: "bash",
              args: { command: text, ...(procIsUnrestricted ? { unrestricted: true } : {}) },
            };
            return guard.check(synthetic, signal);
          }
        : undefined,
    };
  };
  try {
    for (let step = run.restored?.step ?? 0; step < maxSteps; step++) {
      run.save({ messages, step, pending });
      run.check();
      // Skip guidance injections while a finish confirmation is pending.
      if (pending === undefined) {
        const timeNote = run.timeNote();
        if (timeNote) messages.push(say("user", timeNote, true));
        const draftNote = run.earlyDraftNote(step);
        if (draftNote) messages.push(say("user", draftNote, true));
      }
      if (rec) rec.step = step + 1;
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
        const parts = await run.batch(calls, messages, async (c) => {
          const extra = run.options.extra;
          if (
            extra?.definitions.some((t) => t.name === c.name) &&
            !(c.args instanceof BadArguments)
          ) {
            console.error(describeCall(c));
            return { type: "tool_result", callId: c.id, ...(await extra.run(c, run.signal)) };
          }
          if (
            run.features.interactive_bash &&
            ["bash_background", "bash_read", "bash_send", "bash_stop"].includes(c.name) &&
            !(c.args instanceof BadArguments)
          ) {
            console.error(describeCall(c));
            const guard = run.options.guard;
            const r = await runBackgroundTool(
              c.name,
              c.args as Record<string, unknown>,
              makeBgContext(c),
            );
            if (c.name === "bash_background") {
              // Record whether this process is unrestricted (guard.isFree set after check).
              if (guard && !r.isError && r.output.startsWith("pid:")) {
                const procId = Number(r.output.slice(4).trim());
                runProcUnrestricted.set(procId, guard.isFree(c));
              }
              if (guard) r.output = guard.explain(c, r.output);
            }
            return { type: "tool_result", callId: c.id, ...r };
          }
          if (
            run.features.image_view &&
            c.name === "view_image" &&
            !(c.args instanceof BadArguments)
          ) {
            console.error(describeCall(c));
            const r = runImageView(c.args as Record<string, unknown>, bgRecord);
            return { type: "tool_result", callId: c.id, ...r };
          }
          if (c.name !== "bash" || c.args instanceof BadArguments) return runNativeTool(c);
          console.error(describeCall(c));
          const guard = run.options.guard;
          const result = await asyncShell(
            c.args,
            run.signal,
            guard && ((argv) => guard.launch(argv, c)),
          );
          const output = guard ? guard.explain(c, result.output) : result.output;
          return { type: "tool_result", callId: c.id, ...result, output };
        });
        messages.push({ role: "tool", parts });
        run.options.onMessage?.({ role: "tool", parts });
        try {
          run.observe(calls, parts, messages);
        } finally {
          run.save({ messages, step: step + 1 });
        }
        continue;
      }
      if (pending !== undefined || run.completion === "none") {
        const preCheck = run.coding.preFinishCheck();
        if (preCheck) {
          messages.push(say("user", preCheck, true));
          pending = undefined;
          continue;
        }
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
  } finally {
    if (features.interactive_bash) {
      // Kill non-kept background processes from this run; leave kept ones running.
      cleanupBackgroundProcesses(true, runProcs);
      const kept = listKeptProcesses(runProcs);
      if (kept.length) {
        const lines = kept
          .map((p) => `  pid ${p.pid} (bg id ${p.id}), log: ${p.logPath}`)
          .join("\n");
        console.error(`background processes still running:\n${lines}`);
        bgRecord?.("tool.interactive_bash.kept_running", { count: kept.length });
      }
    }
  }
}
