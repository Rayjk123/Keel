// connection "claude-code": ask the signed-in claude command for each reply, with its own tools off, while Keel keeps the loop, prompt, tools and checks.
import { randomUUID } from "node:crypto";
import type { Call, Connection, Wire } from "./connections.ts";
import { readReply, type WireReply } from "./features/streaming.ts";
import { command } from "./subprocess.ts";
import { Halt } from "./trajectory.ts";

type Line = Record<string, unknown> & { type?: string; subtype?: string };
type Result = {
  is_error?: boolean;
  api_error_status?: number | null;
  result?: string;
  structured_output?: { text?: unknown; tool_calls?: unknown };
  stop_reason?: string | null;
  num_turns?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
};

const PLAN = ["claude.ai", "oauth_token"];
const SIGN_IN = ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"];
const REPLY_TOOL = "StructuredOutput";
const TIMEOUT_MS = 30 * 60_000;
const ISOLATED = [
  "--tools",
  "",
  "--strict-mcp-config",
  "--safe-mode",
  "--setting-sources",
  "",
  "--disable-slash-commands",
  "--no-session-persistence",
  "--output-format",
  "stream-json",
  "--include-partial-messages",
  "--verbose",
];
const TOOL_NOTE =
  "Send your reply through the structured output tool. Put your message in text, and the tools you want to run in " +
  "tool_calls. They are run for you and their results arrive with the next request. " +
  "To reply without calling a tool, send an empty tool_calls list.";
const HISTORY_NOTE = "This is the conversation so far, as JSON. Write the next assistant reply.\n\n";

function planOnly(): NodeJS.ProcessEnv {
  const blocked = /^(?:ANTHROPIC_|CLAUDE|API_KEY$)/;
  const entries = Object.entries(process.env);
  return Object.fromEntries(entries.filter(([name]) => SIGN_IN.includes(name) || !blocked.test(name)));
}

let signedIn = false;
async function checkSignIn(signal: AbortSignal) {
  if (signedIn) return;
  const out = await command(["claude", "auth", "status"], 30_000, signal, undefined, { env: planOnly() });
  if (out.error) throw new Halt("connection_error", "could not run claude: " + out.error.message);
  let method: unknown;
  try {
    method = JSON.parse(out.stdout).authMethod;
  } catch {}
  if (!PLAN.includes(String(method)))
    throw new Halt(
      "connection_error",
      `Claude Code is not signed in with a Claude plan (sign-in: ${method ?? "unknown"}). Run: claude auth login`,
    );
  signedIn = true;
}

const schemaFor = (tools: NonNullable<Wire["tools"]>) => ({
  type: "object",
  additionalProperties: false,
  required: ["text", "tool_calls"],
  properties: {
    text: { type: "string" },
    tool_calls: {
      type: "array",
      items: {
        anyOf: tools.map(({ function: f }) => ({
          type: "object",
          description: f.description,
          additionalProperties: false,
          required: ["name", "arguments"],
          properties: { name: { const: f.name }, arguments: f.parameters },
        })),
      },
    },
  },
});

function toKeel(lines: Line[], structured: boolean): WireReply {
  const init = lines.find((l) => l.type === "system" && l.subtype === "init");
  const result = lines.filter((l) => l.type === "result").at(-1) as Result | undefined;
  if (!result) throw new Error("claude ended without a result");
  const status = result.api_error_status;
  if (result.is_error) {
    const text = String(result.result ?? "unknown error");
    if (status === 429 || /\b(?:usage|session|weekly) limit\b/i.test(text)) throw new Halt("rate_limit", text);
    return { error: { code: status && status < 500 ? status : 400, message: text } };
  }
  const tools = (init?.tools ?? []) as string[];
  if (!init || tools.some((t) => t !== REPLY_TOOL) || (init.mcp_servers as unknown[] | undefined)?.length)
    throw new Halt("connection_error", "Claude Code loaded tools of its own: " + tools.join(", "));
  const reply = result.structured_output;
  if (structured && result.stop_reason !== "refusal" && result.stop_reason !== "max_tokens" && !reply)
    throw new Halt("invalid_reply", "claude returned no structured reply");
  const calls = Array.isArray(reply?.tool_calls) ? reply.tool_calls : [];
  const text = structured ? String(reply?.text ?? "") : (result.result ?? "");
  const u = result.usage;
  return {
    choices: [
      {
        message: {
          role: "assistant",
          content: text || (calls.length ? null : ""),
          ...(calls.length
            ? {
                tool_calls: calls.map((c: { name: string; arguments: unknown }) => ({
                  id: "call_" + randomUUID().slice(0, 12),
                  type: "function",
                  function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
                })),
              }
            : {}),
        },
        finish_reason:
          result.stop_reason === "max_tokens"
            ? "length"
            : result.stop_reason === "refusal"
              ? "refusal"
              : calls.length
                ? "tool_calls"
                : "stop",
      },
    ],
    usage:
      u?.input_tokens === undefined
        ? undefined
        : {
            prompt_tokens:
              u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
            completion_tokens: u.output_tokens,
            prompt_tokens_details: {
              cached_tokens: u.cache_read_input_tokens ?? 0,
              cache_write_tokens: u.cache_creation_input_tokens ?? 0,
            },
          },
    notes: {
      claude_code: init.claude_code_version,
      history: "one JSON user message",
      adds: ["agent identity line", "environment note", ...(structured ? ["structured reply tool"] : [])],
      turns: result.num_turns,
    },
  };
}

export const claudeCode: Connection = {
  async send({ wire, effort, signal, alive }: Call) {
    await checkSignIn(signal);
    const tools = wire.tools?.length ? wire.tools : undefined;
    const system = wire.messages.flatMap((m) => (m.role === "system" && m.content ? [m.content] : []));
    const history = wire.messages
      .filter((m) => m.role !== "system")
      .map(({ reasoning, reasoning_details, ...m }) => m);
    const out = await command(
      [
        "claude",
        "-p",
        "--model",
        wire.model,
        ...ISOLATED,
        "--system-prompt",
        [...system, ...(tools ? [TOOL_NOTE] : [])].join("\n\n"),
        ...(effort ? ["--effort", effort] : []),
        ...(tools ? ["--json-schema", JSON.stringify(schemaFor(tools))] : []),
      ],
      TIMEOUT_MS,
      signal,
      HISTORY_NOTE + JSON.stringify(history),
      { env: planOnly(), onData: alive },
    );
    if (out.error) throw out.error;
    const lines = out.stdout
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as Line);
    if (!lines.some((l) => l.type === "result"))
      return Response.json({
        error: { code: 400, message: "claude failed: " + (out.stderr || out.stdout).trim().slice(-500) },
      });
    return Response.json(toKeel(lines, !!tools));
  },
  read: readReply,
};
