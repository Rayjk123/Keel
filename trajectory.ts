// Private fixtures capture ordered model replies and tool observations, not HTTP
// headers or hidden reasoning. Replay never dispatches a real tool or request.
import { openSync, closeSync, readFileSync, writeFileSync } from "node:fs";
import type { WireReply } from "./features/streaming.ts";
import type { ToolCallPart, Part } from "./messages.ts";
import type { Features } from "./features/index.ts";
import type { Options } from "./config.ts";

export class Halt extends Error {
  reason: string;
  usage?: WireReply["usage"];
  constructor(reason: string, message = reason.replaceAll("_", " ")) {
    super(message);
    this.reason = reason;
  }
}
export class Submitted {
  summary: string;
  constructor(summary: string) {
    this.summary = summary;
  }
}

type Entry =
  | { kind: "model"; purpose: string; reply: WireReply }
  | {
      kind: "fault";
      status?: number;
      retryAfter?: string;
      reply?: WireReply;
      halt?: string;
      fault?: "disconnect" | "broken_stream" | "malformed" | "timeout";
    }
  | {
      kind: "tool";
      name: string;
      args: unknown;
      output: string;
      error?: boolean;
      submitted?: boolean;
    };

type Fixture = {
  version: 1;
  task: string;
  model: string;
  window?: number;
  features?: Features;
  controls?: Pick<
    Options,
    | "activation"
    | "recovery"
    | "completionPolicy"
    | "context"
    | "resourceFeedback"
    | "tools"
    | "systemPrompt"
    | "textReplies"
    | "connection"
    | "maxOutputTokens"
    | "coding"
    | "verificationGraph"
  >;
  windows?: number[];
  project?: string[];
  scopes?: Record<number, string[]>;
  entries: Entry[];
};
export function readFixture(path: string): Fixture {
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (
    data?.version !== 1 ||
    typeof data.task !== "string" ||
    typeof data.model !== "string" ||
    !Array.isArray(data.entries)
  )
    throw Error("invalid replay fixture");
  return data;
}
export class Tape {
  data: Fixture;
  replay: boolean;
  private fd?: number;
  cursor = 0;
  windowIndex = 0;
  constructor(opts: Options, task: string, model: string, features: Features) {
    this.replay = !!opts.replay;

    this.data = opts.replay
      ? readFixture(opts.replay)
      : {
          version: 1,
          task,
          model,
          features,
          controls: {
            completionPolicy: opts.completionPolicy,
            activation: opts.activation,
            recovery: opts.recovery,
            coding: opts.coding,
            verificationGraph: opts.verificationGraph,
            context: opts.context,
            tools: opts.tools,
            systemPrompt: opts.systemPrompt,
            textReplies: opts.textReplies,
            connection: opts.connection,
            maxOutputTokens: opts.maxOutputTokens,
            resourceFeedback: opts.resourceFeedback,
          },
          windows: [],
          entries: [],
        };
    if (this.data.task !== task) throw new Halt("replay_mismatch", "task does not match fixture");
    if (opts.record) this.fd = openSync(opts.record, "wx", 0o600);
  }
  private next() {
    const entry = this.data.entries[this.cursor++];
    if (!entry) throw new Halt("replay_mismatch", "fixture exhausted at event " + this.cursor);
    return entry;
  }
  private add(entry: Entry) {
    if (this.fd !== undefined) this.data.entries.push(entry);
  }
  save() {
    if (this.fd === undefined) return;
    try {
      writeFileSync(this.fd, JSON.stringify(this.data) + "\n");
    } finally {
      closeSync(this.fd);
      this.fd = undefined;
    }
  }
  check() {
    if (this.replay && this.cursor !== this.data.entries.length)
      throw new Halt("replay_mismatch", "unused fixture events");
  }
  response(purpose: string): Response {
    const e = this.next();
    if (e.kind === "fault") {
      if (e.halt) throw Object.assign(new Halt(e.halt), { usage: e.reply?.usage });
      if (e.reply) return Response.json(e.reply, { headers: { "retry-after": "0" } });
      if (e.fault === "disconnect") throw new TypeError("injected disconnect");
      if (e.fault === "timeout") throw new DOMException("injected timeout", "TimeoutError");
      if (e.fault === "broken_stream")
        return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      if (e.fault === "malformed") return new Response("{");
      return new Response("injected failure", {
        status: e.status ?? 503,
        headers: { "retry-after": e.retryAfter ?? "0" },
      });
    }
    if (e.kind !== "model" || e.purpose !== purpose)
      throw new Halt("replay_mismatch", "expected " + purpose + " at event " + this.cursor);
    return Response.json(e.reply);
  }
  record(purpose: string, reply: WireReply) {
    if (this.fd === undefined) return;
    const choices = reply.choices?.map(({ message, finish_reason }) => {
      const { content, tool_calls } = message as { content?: string; tool_calls?: unknown };
      return { message: { content, tool_calls }, finish_reason };
    });
    this.add({ kind: "model", purpose, reply: { choices, usage: reply.usage } });
  }
  fault(status: number, reply?: WireReply) {
    this.add(
      (status >= 400 && status < 600) || reply?.usage
        ? { kind: "fault", ...(status ? { status } : {}), ...(reply ? { reply } : {}) }
        : { kind: "fault", fault: "disconnect" },
    );
  }
  halted(halt: string, usage: WireReply["usage"]) {
    this.add({ kind: "fault", halt, reply: { usage } });
  }
  async tool(call: ToolCallPart, execute: () => Promise<Part>): Promise<Part> {
    if (this.replay) {
      const e = this.next();
      if (
        e.kind !== "tool" ||
        e.name !== call.name ||
        JSON.stringify(e.args) !== JSON.stringify(call.args) ||
        typeof e.output !== "string"
      )
        throw new Halt("replay_mismatch", "tool differs at event " + this.cursor);
      if (e.submitted) throw new Submitted(e.output);
      return { type: "tool_result", callId: call.id, output: e.output, isError: e.error };
    }
    const base = { kind: "tool" as const, name: call.name, args: call.args };
    try {
      const p = await execute();
      if (p.type === "tool_result") this.add({ ...base, output: p.output, error: p.isError });
      return p;
    } catch (e) {
      if (e instanceof Submitted) this.add({ ...base, output: e.summary, submitted: true });
      throw e;
    }
  }
}
