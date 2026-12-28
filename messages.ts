// The messages Keel keeps for a task, and the adapter shape that turns them into a model's wire format and back and runs its own loop.
import type { Origin } from "./features/workspace.ts";
import type { ConnectionName } from "./connections.ts";
import type { CodingState } from "./features/coding.ts";
import type { Features } from "./features/index.ts";
import type { Usage } from "./model.ts";
import type { ToolDef } from "./tools.ts";

export type Part =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; args: unknown }
  | {
      type: "tool_result";
      callId: string;
      output: string;
      isError?: boolean;
      observation?: { id: number; tool: string; original?: string };
      image?: { mediaType: string; data: string };
    }
  | { type: "reasoning"; text?: string; opaque?: unknown };

export type Message = {
  role: "system" | "user" | "assistant" | "tool";
  parts: Part[];
  provider?: string;
  raw?: unknown;
  finish?: string;
  // Set on user messages that Keel injects itself (nudges, verification prompts, etc.).
  // The UI hides these so the user only sees their own messages.
  internal?: true;
};

export type Loop = (
  adapter: Adapter,
  task: string,
  maxSteps: number,
  usage: Usage,
  features: Features,
) => Promise<string>;

export interface Adapter {
  model?: string;
  connection?: ConnectionName;
  maxOutputTokens?: number;
  loop: Loop;
  toWire(messages: Message[], tools: ToolDef[]): object;
  fromWire(response: unknown): Message;
}

export type ToolCallPart = Extract<Part, { type: "tool_call" }>;
type TextPart = Extract<Part, { type: "text" }>;

export const textOf = (parts: Part[]) =>
  parts
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("");

export const toolCallsOf = (parts: Part[]) =>
  parts.filter((p): p is ToolCallPart => p.type === "tool_call");

// A conversation that outlives one task. Each task adds to the same messages and file reads.
export type Conversation = {
  messages: Message[];
  files: Map<string, string>;
  coding?: CodingState;
  unverified?: { hash: string; files: Map<string, string>; origin?: Origin; asked?: string[] }; // the files before the changes no check has accepted yet
  opened?: boolean; // whether the current request is in messages
  save?: () => void;
};

// Every tool call needs a result before the next request, even when the turn was stopped halfway.
export function settle(messages: Message[], done: Part[] = []) {
  const at = messages.map((m) => m.role).lastIndexOf("assistant");
  if (at < 0 || messages[at + 1]?.role === "tool") return;
  const calls = toolCallsOf(messages[at].parts);
  if (!calls.length) return;
  const found = (id: string) => done.find((p) => p.type === "tool_result" && p.callId === id);
  const finished = calls.filter((c) => found(c.id)).length;
  messages.splice(at + 1, 0, {
    role: "tool",
    parts: calls.map(
      (c, i): Part =>
        found(c.id) ?? {
          type: "tool_result",
          callId: c.id,
          isError: true,
          output:
            i > finished
              ? "Not run: the turn was stopped first."
              : "The turn was stopped before this returned a result. It may have run in part, so check before repeating it.",
        },
    ),
  });
}

export const say = (role: "system" | "user", text: string, internal?: true): Message => ({
  role,
  parts: [{ type: "text", text }],
  ...(internal ? { internal } : {}),
});
