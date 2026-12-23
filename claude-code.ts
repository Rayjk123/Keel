// connection "claude-code": ask the signed-in claude command for each reply, with its own tools off, while Keel keeps the loop, prompt, tools and checks.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finishOf, mergeUsage, overflowed, usageOf, withUsage } from "./anthropic.ts";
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
  usage?: Parameters<typeof usageOf>[0];
};

const PASSED =
  /^(?:PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_\w+|TERM|CLAUDE_CONFIG_DIR|XDG_\w+|NODE_EXTRA_CA_CERTS|SSL_CERT_\w+|(?:https?|no)_proxy)$/i;
export const PLAN_SOURCES: unknown[] = ["none", "oauth"];
const REPLY_TOOL = "StructuredOutput";
const TIMEOUT_MS = 30 * 60_000;
export const ISOLATED = [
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
const HISTORY_NOTE =
  "This is the conversation so far, as JSON. Write the next assistant reply.\n\n";

export const childEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.keys(process.env)
      .filter((name) => PASSED.test(name))
      .map((name) => [name, process.env[name]]),
  );

export async function checkSignIn(signal: AbortSignal) {
  const out = await command(["claude", "auth", "status"], 30_000, signal, undefined, {
    env: childEnv(),
  });
  if (out.error) throw new Halt("connection_error", "could not run claude: " + out.error.message);
  let found: { loggedIn?: unknown; authMethod?: unknown; apiProvider?: unknown } = {};
  try {
    found = JSON.parse(out.stdout) ?? {};
  } catch {}
  if (
    out.status !== 0 ||
    found.loggedIn !== true ||
    found.authMethod !== "claude.ai" ||
    found.apiProvider !== "firstParty"
  )
    throw new Halt(
      "connection_error",
      `Claude Code is not signed in with a Claude plan (sign-in: ${found.authMethod ?? "unknown"}). Run: claude auth login`,
    );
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

function checkStart(init: Line) {
  if (!PLAN_SOURCES.includes(init.apiKeySource))
    throw new Halt(
      "connection_error",
      "Claude Code used an API key instead of your plan. Run: claude auth login",
    );
  const tools = (init.tools ?? []) as string[];
  if (tools.some((t) => t !== REPLY_TOOL) || (init.mcp_servers as unknown[] | undefined)?.length)
    throw new Halt("connection_error", "Claude Code loaded tools of its own: " + tools.join(", "));
}

const isStart = (l: Line) => l.type === "system" && l.subtype === "init";

type Tokens = Parameters<typeof usageOf>[0];
type Progress = { type?: string; message?: { usage?: Tokens }; usage?: Tokens };

function total(all: Tokens[]): Tokens {
  const sum: Record<string, number> = {};
  for (const one of all)
    for (const [name, n] of Object.entries(one ?? {})) sum[name] = (sum[name] ?? 0) + Number(n);
  return sum;
}

function watch(stop: AbortController, spent: Call["spent"]) {
  const replies: Tokens[] = [];
  const decoder = new TextDecoder();
  let buffer = "";
  return (bytes: Buffer) => {
    const lines = (buffer + decoder.decode(bytes, { stream: true })).split("\n");
    buffer = lines.pop() ?? "";
    for (const text of lines) {
      let line: Line | undefined;
      try {
        line = JSON.parse(text);
      } catch {}
      if (!line) continue;
      const event = line.type === "stream_event" ? (line.event as Progress | undefined) : undefined;
      if (event?.type === "message_start")
        replies.push(mergeUsage(undefined, event.message?.usage));
      if (event?.type === "message_delta") replies.push(mergeUsage(replies.pop(), event.usage));
      if (event) spent(usageOf(total(replies)));
      if (line.type === "result") spent(usageOf(line.usage as Tokens));
      if (!isStart(line)) continue;
      try {
        checkStart(line);
      } catch (error) {
        stop.abort(error);
      }
    }
  };
}

function toKeel(lines: Line[], result: Result, structured: boolean, note: Call["note"]): WireReply {
  const inits = lines.filter(isStart);
  if (inits.length !== 1)
    throw new Halt("connection_error", "Claude Code didn't say how it was signed in");
  const [init] = inits;
  checkStart(init);
  if (result.is_error) {
    const text = String(result.result ?? "unknown error");
    const status = result.api_error_status;
    if (status === 429 || /\b(?:usage|session|weekly) limit\b/i.test(text))
      throw new Halt("rate_limit", text);
    return { error: { code: status || 400, message: text }, usage: usageOf(result.usage) };
  }
  const version = String(init.claude_code_version);
  note({
    claude_code: /^\d+(?:\.\d+){1,3}$/.test(version) ? version : "unknown",
    history: "one JSON user message",
    adds: [
      "agent identity line",
      "environment note",
      ...(structured ? ["structured reply tool"] : []),
    ],
    turns: Number(result.num_turns) || 0,
  });
  if (result.stop_reason === "model_context_window_exceeded") return overflowed(result.usage);
  const reply = result.structured_output;
  const sent = Array.isArray(reply?.tool_calls) ? reply.tool_calls : [];
  const delivered =
    structured && reply && ["tool_use", "end_turn"].includes(result.stop_reason ?? "");
  const finish = finishOf(
    delivered ? (sent.length ? "tool_use" : "end_turn") : result.stop_reason,
    sent.length,
  );
  if (structured && !reply && (finish === "stop" || finish === "tool_calls"))
    throw new Halt("invalid_reply", "claude returned no structured reply");
  const calls = finish === "tool_calls" ? sent : [];
  const text = structured ? String(reply?.text ?? "") : (result.result ?? "");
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
        finish_reason: finish,
      },
    ],
    usage: usageOf(result.usage),
  };
}

function linesOf(stdout: string): Line[] {
  try {
    return stdout
      .split("\n")
      .filter((l) => l.trimStart().startsWith("{"))
      .map((l) => JSON.parse(l) as Line);
  } catch {
    throw new Halt("invalid_reply", "claude sent output that isn't valid JSON");
  }
}

export const claudeCode: Connection = {
  async send({ wire, effort, signal, alive, note, spent }: Call) {
    await checkSignIn(signal);
    const tools = wire.tools?.length ? wire.tools : undefined;
    const system = wire.messages.flatMap((m) =>
      m.role === "system" && m.content ? [m.content] : [],
    );
    const history = wire.messages
      .filter((m) => m.role !== "system")
      .map(({ reasoning, reasoning_details, ...m }) => m);
    const stop = new AbortController();
    const folder = mkdtempSync(join(tmpdir(), "keel-claude-"));
    try {
      const prompt = join(folder, "system.txt");
      writeFileSync(prompt, [...system, ...(tools ? [TOOL_NOTE] : [])].join("\n\n"), {
        mode: 0o600,
      });
      const out = await command(
        [
          "claude",
          "-p",
          "--model",
          wire.model,
          ...ISOLATED,
          "--system-prompt-file",
          prompt,
          ...(effort ? ["--effort", effort] : []),
          ...(tools ? ["--json-schema", JSON.stringify(schemaFor(tools))] : []),
        ],
        TIMEOUT_MS,
        AbortSignal.any([signal, stop.signal]),
        HISTORY_NOTE + JSON.stringify(history),
        { env: childEnv(), onData: alive, onOutput: watch(stop, spent) },
      );
      if (out.error) throw out.error;
      const lines = linesOf(out.stdout);
      const results = lines.filter((l) => l.type === "result") as Result[];
      const [result] = results;
      if (results.length === 1 && (out.status === 0 || result.is_error))
        return Response.json(withUsage(result.usage, () => toKeel(lines, result, !!tools, note)));
      const message = `claude failed (${out.signal ?? "exit code " + out.status}) ${out.stderr.trim().slice(-500)}`;
      return Response.json({ error: { code: 400, message }, usage: usageOf(result?.usage) });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
  read: (res, { alive }) => readReply(res, alive),
};
