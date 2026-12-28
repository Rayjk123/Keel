import { codingNames } from "./features/policies.ts";
import { session, failureClass } from "./reliability.ts";
// The harness knows about spans and events, never the transport. A future OTLP
// sink can translate the hex IDs, timestamps, durations and attributes here.
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdir, open, writeFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Features } from "./features/index.ts";
import type { Part, ToolCallPart } from "./messages.ts";
import type { Usage } from "./model.ts";

export type Fields = Record<string, unknown>;
export type Event = {
  version: 1;
  run_id: string;
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  sequence: number;
  step: number;
  elapsed_ms: number;
  duration_ms?: number;
  name: string;
  data: Fields;
};
export interface Sink {
  write(events: Event[]): Promise<void>;
  close(): Promise<void>;
}
export class MemorySink implements Sink {
  events: Event[] = [];
  async write(events: Event[]) {
    this.events.push(...events);
  }
  async close() {}
}

const id = (bytes = 8) => randomBytes(bytes).toString("hex");
const ms = (n: number) => Math.round(n * 1000) / 1000;
const active = new WeakMap<Usage, Recorder>();
export const trace = (usage: Usage) => active.get(usage);

// Full mode is a debugging aid. Keep it opt-in even with best-effort filtering.
export function redact(s: string) {
  return s
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,
      "[redacted]",
    )
    .replace(/\b(?:bearer|basic)\s+[^\s"']+/gi, "[redacted]")
    .replace(
      /(["']?(?<![\w-])[\w-]*(?:password|token|secret|api[_-]?key|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[redacted]",
    )
    .replace(/\b(?:sk-|ghp_|github_pat_|AKIA)[\w-]{8,}/g, "[redacted]")
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "[redacted]")
    .slice(0, 4096);
}

type Span = { id: string; start: number; name: string; parent?: string };
export class Recorder {
  sink: Sink;
  run: string = randomUUID();
  traceId = id(16);
  root: Span = { id: id(), name: "run", start: performance.now() };
  step = 0;
  reason = "model_finished";
  full = false;
  directory?: string;
  private sequence = 0;
  private queue: Event[] = [];
  private bytes = 0;
  private flight?: Promise<void>;
  private timer: NodeJS.Timeout;
  private seen = new Set<string>();
  private dropped = 0;
  private written = 0;
  private failed = false;
  constructor(sink: Sink, full = false, parent = process.env.TRACEPARENT) {
    this.sink = sink;
    this.full = full;
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(parent ?? "");
    if (match && !/^0+$/.test(match[1]) && !/^0+$/.test(match[2])) {
      this.traceId = match[1];
      this.root.parent = match[2];
    }
    this.timer = setInterval(() => this.flush(), 1000).unref();
  }

  private emit(span: Span, name: string, data: Fields, done = false) {
    const event: Event = {
      version: 1,
      run_id: this.run,
      trace_id: this.traceId,
      span_id: span.id,
      parent_span_id: span.parent,
      sequence: ++this.sequence,
      step: this.step,
      elapsed_ms: ms(performance.now() - this.root.start),
      duration_ms: done ? ms(performance.now() - span.start) : undefined,
      name,
      data,
    };
    const bytes = Buffer.byteLength(JSON.stringify(event)) + 1;
    if (this.failed || this.bytes + bytes > 256 * 1024) {
      this.dropped++;
      return;
    }
    this.bytes += bytes;
    this.queue.push(event);
    if (this.bytes >= 65536) this.flush();
  }

  private flush() {
    if (this.flight || !this.queue.length) return;
    const batch = this.queue.splice(0);
    const bytes = this.bytes;
    this.flight = Promise.resolve()
      .then(() => this.sink.write(batch))
      .then(() => {
        this.written += batch.length;
      })
      .catch(() => {
        this.failed = true;
        this.dropped += batch.length;
      })
      .finally(() => {
        this.bytes -= bytes;
        this.flight = undefined;
      });
  }

  event(name: string, data: Fields = {}, span = this.root) {
    this.emit(span, name, data);
  }
  start(name: string, data: Fields, parent = this.root): Span {
    const span = { name, id: id(), parent: parent.id, start: performance.now() };
    this.emit(span, name + ".started", data);
    return span;
  }
  end(span: Span, data: Fields) {
    this.emit(span, span.name + ".ended", data, true);
  }

  async tool(
    call: ToolCallPart,
    execute: () => Promise<Part>,
    isSubmission: (error: unknown) => boolean = () => false,
  ) {
    const tool = ["bash", "read", "edit", "write", "patch", "keel", ...codingNames].includes(
      call.name,
    )
      ? call.name
      : "unknown";
    const args = JSON.stringify(call.args) ?? "";
    const key = createHash("sha256")
      .update(tool + args)
      .digest("hex");
    const span = this.start("tool", {
      tool,
      repeated: this.seen.has(key),
      args_bytes: Buffer.byteLength(args),
      ...(this.full ? { args: redact(args) } : {}),
    });
    this.seen.add(key);
    try {
      const result = await execute();
      if (result.type === "tool_result") {
        const output = result.output;
        const exit =
          tool === "bash" ? /(?:^exit=|\[exit code: )(-?\d+)/.exec(output)?.[1] : undefined;
        this.end(span, {
          tool,
          error: !!result.isError,
          exit_code: exit === undefined ? undefined : Number(exit),
          output_bytes: Buffer.byteLength(output),
          clipped: /\[\d+ characters omitted\]/.test(output),
          ...(this.full ? { output: redact(output) } : {}),
        });
      }
      return result;
    } catch (error) {
      this.end(span, { tool, error: !isSubmission(error), submitted: isSubmission(error) });
      throw error;
    }
  }

  async close() {
    clearInterval(this.timer);
    do {
      this.flush();
      await this.flight;
    } while (this.queue.length);
    try {
      await this.sink.close();
    } catch {
      this.failed = true;
    }
    return {
      emitted: this.sequence,
      written: this.written,
      dropped: this.dropped,
      complete: !this.failed && !this.dropped,
    };
  }
}

export function stop(usage: Usage, reason: string, message: string) {
  const run = session(usage);
  if (run) run.reason = reason;
  const recorder = trace(usage);
  if (recorder) recorder.reason = reason;
  return message;
}

// Hash exactly the small TS source set shipped by the benchmark adapters.
// Loaded code is fixed for one worker process. No git binary needed in containers.
let fingerprint: Promise<string | undefined> | undefined;
async function sourceHash() {
  const hash = createHash("sha256");
  for (const dir of ["./", "./features/", "./protocols/"]) {
    const base = new URL(dir, import.meta.url);
    for (const file of (await readdir(base)).filter((name) => name.endsWith(".ts")).sort()) {
      hash
        .update(dir + file + "\0")
        .update(await readFile(new URL(file, base)))
        .update("\0");
    }
  }
  return hash.digest("hex");
}

export async function begin(
  usage: Usage,
  task: string,
  model: string,
  features: Features,
  maxSteps: number,
) {
  const mode = process.env.TRACE;
  if (mode !== "metrics" && mode !== "full") return;
  try {
    const root = process.env.TRACE_DIR || "traces";
    await mkdir(root, { recursive: true, mode: 0o700 });
    const runId = randomUUID();
    const directory = join(root, runId);
    await mkdir(directory, { mode: 0o700 });
    const file = await open(join(directory, "events.jsonl"), "wx", 0o600);
    const recorder = new Recorder(
      {
        async write(events) {
          await file.writeFile(events.map((e) => JSON.stringify(e) + "\n").join(""));
        },
        async close() {
          await file.close();
        },
      },
      mode === "full",
    );
    recorder.run = runId;
    recorder.directory = directory;
    active.set(usage, recorder);
    const prompt = session(usage)?.options.systemPrompt;
    fingerprint ??= sourceHash().catch(() => undefined);
    const manifest = {
      source_sha256: await fingerprint,
      version: 1,
      run_id: recorder.run,
      trace_id: recorder.traceId,
      started: new Date().toISOString(),
      experiment: process.env.EXPERIMENT_ID,
      task_id: process.env.TASK_ID ?? createHash("sha256").update(task).digest("hex").slice(0, 16),
      model,
      features: { ...features },
      controls: session(usage)?.control.settings,
      connection: session(usage)?.options.connection ?? "openai",
      system_prompt:
        typeof prompt === "object"
          ? "custom:" + createHash("sha256").update(prompt.text).digest("hex").slice(0, 16)
          : (prompt ?? "default"),
      native_tool_set: session(usage)?.options.tools?.native ?? "all",
      text_replies: session(usage)?.options.textReplies ?? "strict",
      max_output_tokens: session(usage)?.options.maxOutputTokens,
      activation: session(usage)?.options.activation,
      recovery: session(usage)?.options.recovery,
      completionPolicy: session(usage)?.completion,
      coding: session(usage)?.coding.policies,
      verification_graph: session(usage)?.coding.graph?.hash,
      max_steps: maxSteps,
      limits: session(usage)?.options.limits,
      replay: !!session(usage)?.tape?.replay,
      resumed: !!session(usage)?.restored,
      loop_repeats: session(usage)?.options.loopRepeats ?? 4,
      stale_steps: session(usage)?.options.staleSteps ?? 8,
      mode,
      effort: process.env.EFFORT,
      openrouter_provider: process.env.PROVIDER,
      revision: process.env.KEEL_REVISION,
      provider: process.env.TRACE_PROVIDER,
      ...(recorder.full ? { task: redact(task) } : {}),
    };
    recorder.event("run.started", manifest);
    const json = (name: string, data: unknown) =>
      writeFile(join(directory, name + ".json"), JSON.stringify(data) + "\n", {
        mode: 0o600,
        flag: "wx",
      });
    try {
      await json("manifest", manifest);
    } catch {
      console.error("trace: manifest unavailable");
    }
    return async () => {
      const { calibration, ...counts } = usage;
      const run = session(usage);
      const result = {
        termination: recorder.reason,
        classification: failureClass(recorder.reason),
        verification: run?.verification ?? "unverified",
        verification_graph: run?.coding.graph?.traced(recorder.full),
        resources: run?.lifecycle.totals,
        usage: counts,
        requests: run?.requests,
        tools: run?.tools,
      };
      if (["passed", "failed"].includes(result.verification))
        await json("verification", { run_id: recorder.run, result: result.verification }).catch(
          () => console.error("trace: verification unavailable"),
        );
      recorder.end(recorder.root, result);
      active.delete(usage);
      const recording = await recorder.close();
      if (!recording.complete) console.error("trace: incomplete recording");
      await json("summary", { ...result, recording }).catch(() =>
        console.error("trace: summary unavailable"),
      );
    };
  } catch {
    console.error("trace: could not start recording");
  }
}
