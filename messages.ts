// The messages Keel keeps for a task, and the adapter shape that turns them into a model's wire format and back and runs its own loop.
import type { ConnectionName } from "./connections.ts";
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
    }
  | { type: "reasoning"; text?: string; opaque?: unknown };

export type Message = {
  role: "system" | "user" | "assistant" | "tool";
  parts: Part[];
  provider?: string;
  raw?: unknown;
  finish?: string;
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

export const toolCallsOf = (parts: Part[]) => parts.filter((p): p is ToolCallPart => p.type === "tool_call");

export const say = (role: "system" | "user", text: string): Message => ({
  role,
  parts: [{ type: "text", text }],
});
