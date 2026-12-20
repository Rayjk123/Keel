import { trace, stop } from "./observability.ts";
// Text mode, the original harness: the model writes one fenced bash block per reply, and finishes by echoing a completion command.
import { spawnSync } from "node:child_process";
import { managedChat } from "./features/context-management.ts";
import type { Features } from "./features/index.ts";
import { cutOffNote } from "./features/cut-off-retry.ts";
import { reasoningOf, reasoningParts, type Reasoning } from "./features/reasoning-replay.ts";
import { say, textOf, toolCallsOf, type Adapter, type Message, type Part, type ToolCallPart } from "./messages.ts";
import type { Usage } from "./model.ts";
import { DONE, NO_COMMAND, TEXT_SYSTEM } from "./prompts.ts";

type ChatMessage = { role: "system" | "user" | "assistant"; content: string | null } & Reasoning;

const COMMAND_BLOCK = /```bash\s*\n([\s\S]*?)\n```/g;
const MAX_CONSECUTIVE_NO_COMMAND = 3;
const MAX_OUTPUT_CHARS = 10_000;

export function textAdapter(model: string): Adapter {
  const PROVIDER = "text-fenced";
  let nextCallId = 0;
  return {
    loop: textLoop,
    toWire(messages) {
      const wire: ChatMessage[] = messages.map((m) => {
        if (m.role === "tool") {
          const outputs = m.parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : []));
          return { role: "user", content: outputs.join("\n") };
        }
        const blocks = toolCallsOf(m.parts).map((c) => "```bash\n" + (c.args as { command: string }).command + "\n```");
        return { role: m.role, content: [textOf(m.parts), ...blocks].filter(Boolean).join("\n\n"), ...reasoningOf(m.parts) };
      });
      return { model, messages: wire };
    },

    fromWire(response) {
      const choice = (response as { choices: { message: ChatMessage; finish_reason?: string }[] }).choices[0];
      const msg = choice.message;
      const content = msg.content ?? "";
      const commands = [...content.matchAll(COMMAND_BLOCK)].map((match) => match[1]);
      const text = content.replace(COMMAND_BLOCK, "").trim();
      const parts = reasoningParts(msg);
      if (text) parts.push({ type: "text", text });
      if (commands.length === 1) {
        parts.push({ type: "tool_call", id: `text_call_${nextCallId++}`, name: "bash", args: { command: commands[0] } });
      }
      return { role: "assistant", parts, provider: PROVIDER, raw: msg, finish: choice.finish_reason };
    },
  };
}

class Submitted {
  summary: string;
  constructor(summary: string) {
    this.summary = summary;
  }
}

export function runBash(command: string): string {
  console.error(`$ ${command}`);
  const r = spawnSync("bash", ["-c", command], { encoding: "utf8", timeout: 120_000, maxBuffer: 50 * 1024 * 1024 });
  const [firstLine, ...rest] = (r.stdout ?? "").split("\n");
  if (!r.error && r.status === 0 && firstLine.trim() === DONE) throw new Submitted(rest.join("\n").trim());
  const out = r.error ? `error: ${r.error.message}` : `exit=${r.status}\n${r.stdout}${r.stderr}`;
  return out.slice(-MAX_OUTPUT_CHARS);
}

function runTextTool(call: ToolCallPart): Part {
  const result = (output: string, isError = false): Part => ({ type: "tool_result", callId: call.id, output, isError });
  if (call.name !== "bash") return result(`error: unknown tool ${call.name}`, true);
  const command = (call.args as { command?: unknown } | null)?.command;
  if (typeof command !== "string") return result('error: expected arguments {"command": "<string>"}', true);
  return result(runBash(command));
}

export async function textLoop(adapter: Adapter, task: string, maxSteps: number, usage: Usage, features: Features): Promise<string> {
  const messages: Message[] = [say("system", TEXT_SYSTEM), say("user", task)];
  const next = managedChat(features);
  const rec = trace(usage);
  let noCommandStreak = 0;
  try {
    for (let step = 0; step < maxSteps; step++) {
      if (rec) rec.step = step + 1;
      const msg = await next(adapter, messages, usage);
      const cutOff = cutOffNote(msg, features);
      if (cutOff) {
        messages.push(cutOff);
        continue;
      }
      const calls = toolCallsOf(msg.parts);
      if (calls.length) {
        noCommandStreak = 0;
        messages.push(msg);
        messages.push({ role: "tool", parts: calls.map(c => rec ? rec.tool(c, () => runTextTool(c), e => e instanceof Submitted) : runTextTool(c)) });
        continue;
      }
      if (++noCommandStreak >= MAX_CONSECUTIVE_NO_COMMAND) return stop(usage, "no_command", `stopped: no command in ${noCommandStreak} consecutive replies`);
      messages.push(say("user", NO_COMMAND));
    }
  } catch (e) {
    if (e instanceof Submitted) return e.summary || textOf(messages[messages.length - 1].parts);
    throw e;
  }
  return stop(usage, "step_limit", "stopped: step limit reached");
}
