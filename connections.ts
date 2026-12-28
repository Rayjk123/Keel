// How a request reaches the model. Keel builds one chat history, and each connection carries it and returns the same reply shape.
import { anthropic } from "./anthropic.ts";
import { claudeCode } from "./claude-code.ts";
import type { Features } from "./features/index.ts";
import { readReply, streamFields, type WireReply } from "./features/streaming.ts";

export type WireCall = {
  id?: string;
  type?: string;
  function: { name: string; arguments: unknown };
};
export type WireMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: WireCall[];
  tool_call_id?: string;
  reasoning?: string;
  reasoning_details?: unknown;
};
export type WireTool = {
  type: string;
  function: { name: string; description: string; parameters: object };
};
export type Wire = { model: string; messages: WireMessage[]; tools?: WireTool[] };
export type Call = {
  wire: Wire;
  features: Features;
  baseUrl?: string;
  apiKey?: string;
  effort?: string;
  provider?: string;
  maxOutputTokens?: number;
  signal: AbortSignal;
  alive: () => void;
  note: (facts: Record<string, unknown>) => void;
  spent: (usage: WireReply["usage"]) => void;
};
export type Connection = {
  send(call: Call): Promise<Response>;
  read(res: Response, call: Call): Promise<WireReply>;
};

const openai: Connection = {
  send: ({ wire, features, baseUrl, apiKey, effort, provider, signal }) =>
    fetch(`${baseUrl ?? "http://localhost:8000/v1"}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey ?? "none"}`,
        Connection: "close",
      },
      body: JSON.stringify({
        ...wire,
        ...streamFields(features),
        ...(effort ? { reasoning_effort: effort } : {}),
        ...(provider ? { provider: { order: [provider] } } : {}),
      }),
      signal,
    }),
  read: (res, { alive }) => readReply(res, alive),
};

export const connections = { openai, anthropic, "claude-code": claudeCode };
export type ConnectionName = keyof typeof connections;
export const connectionNames = Object.keys(connections) as ConnectionName[];
