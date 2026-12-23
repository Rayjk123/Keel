// Answers model requests from outside the container: scripted replies, local Ollama or a hosted endpoint under a spending cap.
import { OVERFLOW } from "../../model.ts";
import type { Price } from "./plan.ts";
import type { Ask, Reply } from "./sandbox.ts";
import type { Files, Task } from "./tasks.ts";

export type Exchange = {
  request: { messages: number; last: unknown; tools: string[] };
  status: number;
  reply?: { message: unknown; finish?: string; usage?: unknown };
  error?: string;
  fault?: "provider" | "cap" | "model" | "cancelled";
  ms: number;
};
export class CapReached extends Error {}
type Settings = { maxReplyTokens: number; temperature?: number };
type Wire = {
  model: string;
  messages: {
    role: string;
    content: unknown;
    tool_calls?: { function: { name: string; arguments: string } }[];
  }[];
  tools?: { function: { name: string } }[];
};

const DONE = "echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT";
const json = (body: object, status = 200): Reply => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});

const applying = (files: Files) =>
  Object.entries(files)
    .map(
      ([path, body]) =>
        `mkdir -p "$(dirname '${path}')" && printf %s '${body}' | base64 -d > '${path}'`,
    )
    .join(" && ");

export const scripts = ["solve", "wrong", "idle", "two-blocks", "sh-fence"] as const;
export function scripted(name: string, task: Task): Ask {
  if (!scripts.some((s) => s === name)) throw Error("Unknown scripted model " + name);
  const work =
    name === "idle" ? undefined : applying(name === "wrong" ? task.wrong : task.solution);
  return async (_path, body) => {
    const wire = JSON.parse(body) as Wire;
    const said = JSON.stringify(wire.messages.filter((m) => m.role === "assistant"));
    const applied = !work || said.includes("base64 -d");
    const reply = (message: object) => json({ choices: [{ message, finish_reason: "stop" }] });
    const call = (tool: string, args: object) =>
      reply({
        content: null,
        tool_calls: [{ function: { name: tool, arguments: JSON.stringify(args) } }],
      });
    if (wire.tools) {
      if (applied) return reply({ content: "Done." });
      if (!wire.tools.some((t) => t.function.name === "bash"))
        return call("keel", { action: "load", tool: "bash" });
      return call("bash", { command: work });
    }
    const fence = name === "sh-fence" ? "sh" : "bash";
    const block = (text: string) => "```" + fence + "\n" + text + "\n```";
    if (name === "two-blocks")
      return reply({ content: ["Working.", block("ls"), block("pwd")].join("\n\n") });
    return reply({ content: "Working.\n\n" + block(applied ? DONE : work) });
  };
}

export class Spending {
  spent = 0;
  cap: number;
  save: (spent: number) => void;
  constructor(cap: number, spent: number, save: (spent: number) => void = () => {}) {
    if (![cap, spent].every((n) => Number.isFinite(n) && n >= 0))
      throw Error("The saved spending is not a valid amount");
    this.cap = cap;
    this.spent = spent;
    this.save = save;
  }
  reserve(price: Price, bytes: number, output: number) {
    const most = ((bytes + 2000) * price.input + output * price.output) / 1e6;
    if (this.spent + most > this.cap)
      throw new CapReached(
        `Spending cap: $${this.spent.toFixed(4)} used, and the next request could cost $${most.toFixed(4)} of the $${this.cap} cap`,
      );
    this.save(this.spent + most);
    this.spent += most;
    return (usage?: { prompt_tokens?: unknown; completion_tokens?: unknown }) => {
      const count = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) >= 0;
      if (!count(usage?.prompt_tokens) || !count(usage.completion_tokens)) return;
      const real =
        (usage.prompt_tokens * price.input + usage.completion_tokens * price.output) / 1e6;
      this.save(this.spent + real - most);
      this.spent += real - most;
    };
  }
}

export function live(
  endpoint: string,
  key: string | undefined,
  settings: Settings,
  charge?: { price: Price; spending: Spending },
): Ask {
  return async (path, body, signal) => {
    if (path !== "/v1/chat/completions")
      return json({ error: { message: "Only chat completions are available" } }, 404);
    const { stream, stream_options, ...wire } = JSON.parse(body);
    const out = JSON.stringify({
      ...wire,
      stream: false,
      max_tokens: settings.maxReplyTokens,
      ...(settings.temperature === undefined ? {} : { temperature: settings.temperature }),
    });
    const settle = charge?.spending.reserve(
      charge.price,
      Buffer.byteLength(out),
      settings.maxReplyTokens,
    );
    const res = await fetch(endpoint + "/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { Authorization: "Bearer " + key } : {}),
      },
      body: out,
      signal,
    });
    const text = await res.text();
    let usage;
    try {
      usage = JSON.parse(text).usage;
    } catch {}
    settle?.(usage);
    return {
      status: res.status,
      contentType: res.headers.get("content-type") ?? "application/json",
      retryAfter: res.headers.get("retry-after") ?? undefined,
      body: text,
    };
  };
}

export function faultOf(status: number, body: string): Exchange["fault"] {
  if (status === 429 || [502, 503, 504].includes(status)) return "provider";
  if (OVERFLOW.test(body)) return "model";
  return status >= 400 && /pars\w* tool call/i.test(body) ? "model" : "provider";
}

export function recording(ask: Ask, exchanges: Exchange[]): Ask {
  return async (path, body, signal) => {
    const started = performance.now();
    const wire = JSON.parse(body) as Wire;
    const entry: Exchange = {
      request: {
        messages: wire.messages.length,
        last: wire.messages.at(-1),
        tools: wire.tools?.map((t) => t.function.name) ?? [],
      },
      status: 0,
      ms: 0,
    };
    exchanges.push(entry);
    try {
      const reply = await ask(path, body, signal);
      entry.status = reply.status;
      try {
        const parsed = JSON.parse(reply.body);
        const choice = parsed.choices?.[0];
        if (choice?.message)
          entry.reply = {
            message: choice.message,
            finish: choice.finish_reason,
            usage: parsed.usage,
          };
        else entry.error = reply.body.slice(0, 4000);
      } catch {
        entry.error = reply.body.slice(0, 4000);
      }
      if (entry.error !== undefined) entry.fault = faultOf(reply.status, reply.body);
      return reply;
    } catch (e) {
      entry.error = String(e);
      entry.fault = e instanceof CapReached ? "cap" : signal.aborted ? "cancelled" : "provider";
      throw e;
    } finally {
      entry.ms = Math.round(performance.now() - started);
    }
  };
}

export async function ollamaDigests(tags: string[], host: string) {
  const get = async (path: string) =>
    (await fetch(host + path, { signal: AbortSignal.timeout(5000) })).json();
  const { models } = (await get("/api/tags")) as {
    models: { name: string; digest: string; remote_host?: string; remote_model?: string }[];
  };
  const { models: loaded } = (await get("/api/ps")) as { models: { name: string }[] };
  if (loaded.length)
    throw Error(
      `Ollama is busy with ${loaded.map((m) => m.name).join(", ")}. Wait for that work to finish first`,
    );
  return Object.fromEntries(
    tags.map((tag) => {
      const found = models.find((m) => m.name === tag);
      if (!found?.digest || found.remote_host || found.remote_model)
        throw Error("Not an installed local model: " + tag);
      return ["ollama/" + tag, found.digest];
    }),
  );
}
