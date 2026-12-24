import { Submitted } from "./trajectory.ts";
import { command as launch, type Output } from "./subprocess.ts";
import { session, Session } from "./reliability.ts";
import { redact, trace, stop } from "./observability.ts";
// Text mode, the original harness: the model writes one fenced bash block per reply, and finishes by echoing a completion command.
import { spawnSync } from "node:child_process";
import { managedChat } from "./features/context-management.ts";
import type { Features } from "./features/index.ts";
import { cutOffNote } from "./features/cut-off-retry.ts";
import { RejectedCalls, TEXT } from "./features/rejected-call.ts";
import { reasoningOf, reasoningParts, type Reasoning } from "./features/reasoning-replay.ts";
import {
  say,
  textOf,
  toolCallsOf,
  type Adapter,
  type Message,
  type Part,
  type ToolCallPart,
} from "./messages.ts";
import type { Usage } from "./model.ts";
import type { TextReplies } from "./features/registry.ts";
import { DONE, NO_COMMAND, systemPromptFor } from "./prompts.ts";

type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string | null;
  tool_calls?: { function: unknown }[];
} & Reasoning;

const COMMAND_BLOCK = /```bash\s*\n([\s\S]*?)\n```/g;
const MAX_CONSECUTIVE_NO_COMMAND = 3;
const MAX_OUTPUT_CHARS = 10_000;

const readers: Record<TextReplies, (content: string) => { commands: string[]; text: string }> = {
  strict: (content) => ({
    commands: [...content.matchAll(COMMAND_BLOCK)].map((match) => match[1]),
    text: content.replace(COMMAND_BLOCK, "").trim(),
  }),
};

export type Rejection = {
  reason:
    | "tool_call"
    | "empty"
    | "several_blocks"
    | "unfinished_block"
    | "other_block"
    | "tool_markup"
    | "no_block";
  bash_blocks: number;
  other_blocks: number;
};

export function rejection(content: string, replies: TextReplies = "strict", calls = 0): Rejection {
  const bash = readers[replies](content).commands.length;
  const fences = [...content.matchAll(/^[ \t]*```[ \t]*([^\s`]*)/gm)].map((m) => m[1]);
  const opened = fences.filter((tag) => tag === "bash").length;
  const other = Math.max(0, Math.ceil((fences.length - opened * 2) / 2));
  const markup =
    /<\|?(?:tool_call|function|channel|invoke)|to=functions?\.|"(?:cmd|command|tool_name|tool_calls)"\s*:/;
  const reason = calls
    ? "tool_call"
    : !content.trim()
      ? "empty"
      : bash > 1
        ? "several_blocks"
        : opened > bash
          ? "unfinished_block"
          : other
            ? "other_block"
            : markup.test(content)
              ? "tool_markup"
              : "no_block";
  return { reason, bash_blocks: bash, other_blocks: other };
}

const MAX_REJECTED_CHARS = 4_000;

export function rejectedReply(content: string, facts: Rejection): string {
  const safe = redact(content.slice(0, MAX_REJECTED_CHARS * 2));
  const shown =
    safe.length > MAX_REJECTED_CHARS || content.length > MAX_REJECTED_CHARS * 2
      ? safe.slice(0, MAX_REJECTED_CHARS) + "\n[cut]"
      : safe;
  return [
    `${facts.reason} (${facts.bash_blocks} bash, ${facts.other_blocks} other)`,
    ...shown.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/),
  ]
    .map((line) => "rejected reply | " + line.replace(/[\x00-\x08\x0e-\x1f\x7f-\x9f]/g, "\ufffd"))
    .join("\n");
}

export function textAdapter(model: string, replies: TextReplies = "strict"): Adapter {
  const PROVIDER = "text-fenced";
  let nextCallId = 0;
  return {
    model,
    loop: textLoop,
    toWire(messages) {
      const wire: ChatMessage[] = messages.map((m) => {
        if (m.role === "tool") {
          const outputs = m.parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : []));
          return { role: "user", content: outputs.join("\n") };
        }
        const blocks = toolCallsOf(m.parts).map(
          (c) => "```bash\n" + (c.args as { command: string }).command + "\n```",
        );
        return {
          role: m.role,
          content: [textOf(m.parts), ...blocks].filter(Boolean).join("\n\n"),
          ...reasoningOf(m.parts),
        };
      });
      return { model, messages: wire };
    },

    fromWire(response) {
      const choice = (response as { choices: { message: ChatMessage; finish_reason?: string }[] })
        .choices[0];
      const msg = choice.message;
      const { commands, text } = readers[replies](msg.content ?? "");
      const parts = reasoningParts(msg);
      if (text) parts.push({ type: "text", text });
      if (commands.length === 1) {
        parts.push({
          type: "tool_call",
          id: `text_call_${nextCallId++}`,
          name: "bash",
          args: { command: commands[0] },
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

export function runBash(command: string): string {
  console.error(`$ ${command}`);
  const r = spawnSync("bash", ["-c", command], {
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 50 * 1024 * 1024,
  });
  return bashOutput(r);
}
function bashOutput(r: Output) {
  const [firstLine, ...rest] = (r.stdout ?? "").split("\n");
  if (!r.error && r.status === 0 && firstLine.trim() === DONE)
    throw new Submitted(rest.join("\n").trim());
  const out = r.error ? `error: ${r.error.message}` : `exit=${r.status}\n${r.stdout}${r.stderr}`;
  return out.slice(-MAX_OUTPUT_CHARS);
}

async function runTextTool(call: ToolCallPart, signal?: AbortSignal): Promise<Part> {
  const result = (output: string, isError = false): Part => ({
    type: "tool_result",
    callId: call.id,
    output,
    isError,
  });
  if (call.name !== "bash") return result(`error: unknown tool ${call.name}`, true);
  const command = (call.args as { command?: unknown } | null)?.command;
  if (typeof command !== "string")
    return result('error: expected arguments {"command": "<string>"}', true);
  console.error("$ " + command);
  return result(bashOutput(await launch(["bash", "-c", command], 120000, signal)));
}

export async function textLoop(
  adapter: Adapter,
  task: string,
  maxSteps: number,
  usage: Usage,
  features: Features,
): Promise<string> {
  const run = session(usage) ?? new Session(usage, features, {}, task, "custom");
  const messages: Message[] = run.restored?.messages ?? [
    say("system", systemPromptFor("text", run.options)),
    say("user", task),
  ];
  const next = managedChat(features);
  const rec = trace(usage);
  let pending = run.restored?.pending ?? (run.coding.state.reviewed ? "" : undefined);
  delete run.coding.state.reviewed;
  let noCommandStreak = run.restored?.streak ?? 0;
  const rejected = new RejectedCalls(TEXT);
  for (let step = run.restored?.step ?? 0; step < maxSteps; step++) {
    try {
      run.save({ messages, step, pending, streak: noCommandStreak });
      run.check();
      if (rec) rec.step = step + 1;
      let msg: Message;
      try {
        msg = await next(adapter, messages, usage);
        rejected.clear();
      } catch (error) {
        rejected.answer(error, messages);
        continue;
      }
      const cutOff = cutOffNote(msg, features);
      if (cutOff) {
        messages.push(cutOff);
        continue;
      }
      const calls = toolCallsOf(msg.parts);
      if (calls.length) {
        noCommandStreak = 0;
        messages.push(msg);
        const parts = await run.batch(calls, messages, (c) => runTextTool(c, run.signal));
        pending = undefined;
        messages.push({ role: "tool", parts });
        try {
          run.observe(calls, parts, messages);
        } finally {
          run.save({ messages, step: step + 1, streak: noCommandStreak });
        }
        continue;
      }
      const raw = msg.raw as ChatMessage | undefined;
      const called = raw?.tool_calls ?? [];
      const said = raw?.content ?? textOf(msg.parts);
      const reply = called.length
        ? [said, JSON.stringify(called.map((c) => c.function))].filter(Boolean).join("\n")
        : said;
      const facts = rejection(said, run.options.textReplies, called.length);
      rec?.event("reply.rejected", {
        ...facts,
        chars: reply.length,
        ...(rec.full ? { reply: redact(reply) } : {}),
      });
      console.error(rejectedReply(reply, facts));
      if (++noCommandStreak >= MAX_CONSECUTIVE_NO_COMMAND)
        return stop(
          usage,
          "no_command",
          `stopped: no command in ${noCommandStreak} consecutive replies`,
        );
      messages.push(say("user", NO_COMMAND, true));
    } catch (e) {
      if (!(e instanceof Submitted)) throw e;
      const answer = e.summary || textOf(messages[messages.length - 1].parts);
      if (run.completion !== "none" && pending === undefined) {
        pending = answer;
        messages.push(say("user", run.coding.confirmation! + " Submit again when done.", true));
        continue;
      }
      if (await run.coding.finish(messages, answer)) return answer;
      pending = undefined;
    }
  }
  run.save({ messages, step: maxSteps, pending, streak: noCommandStreak });
  return stop(usage, "step_limit", "stopped: step limit reached");
}
