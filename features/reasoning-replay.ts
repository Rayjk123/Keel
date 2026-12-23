// reasoning_replay: keep the model's reasoning with its reply and send it back on every later turn. Off, it is dropped from the history.
import type { Message, Part } from "../messages.ts";
import type { Features } from "./index.ts";

export type Reasoning = { reasoning?: string; reasoning_details?: unknown };
type ReasoningPart = Extract<Part, { type: "reasoning" }>;

export function reasoningOf(parts: Part[]): Reasoning {
  const r = parts.find((p): p is ReasoningPart => p.type === "reasoning");
  return r ? { reasoning: r.text, reasoning_details: r.opaque } : {};
}

export function reasoningParts(msg: Reasoning): Part[] {
  const text = typeof msg.reasoning === "string" && msg.reasoning ? msg.reasoning : undefined;
  const details = msg.reasoning_details;
  const opaque = Array.isArray(details) && !details.length ? undefined : (details ?? undefined);
  return text || opaque ? [{ type: "reasoning", text, opaque }] : [];
}

export function forReplay(messages: Message[], features: Features): Message[] {
  if (features.reasoning_replay) return messages;
  return messages.map((m) => ({ ...m, parts: m.parts.filter((p) => p.type !== "reasoning") }));
}
