import { codingNames, policy } from "./features/policies.ts";
import { Coding, type CodingState } from "./features/coding.ts";
import { Control, type ControlState } from "./features/control.ts";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { trace } from "./observability.ts";
import { command } from "./subprocess.ts";
import { Halt, Submitted, Tape } from "./trajectory.ts";
import type { Features } from "./features/index.ts";
import type { Usage } from "./model.ts";
import type { Message, Part, ToolCallPart } from "./messages.ts";
import { completionPolicies, profile, type CompletionPolicy, type Options } from "./config.ts";

const sessions = new WeakMap<Usage, Session>();
export const session = (u: Usage) => sessions.get(u);
export function failureClass(reason: string) {
  if (reason === "model_finished") return "none";
  if (reason === "tests_failed" || reason === "verification_failed" || reason === "verification_error")
    return "verification";
  if (reason === "model_error" || reason === "provider_timeout" || reason === "rate_limit") return "provider";
  if (reason === "loop_detected" || reason === "no_progress" || reason === "no_command")
    return "agent_behavior";
  if (reason === "context_exhausted" || reason === "invalid_reply") return "protocol";
  if (reason.endsWith("_limit") || reason === "usage_missing") return "budget";
  if (reason === "cancelled") return "cancelled";
  if (reason === "replay_mismatch" || reason === "checkpoint_error") return "harness";
  return "unknown";
}

type State = { step: number; messages: Message[]; pending?: string; streak?: number };
type Snapshot = State & {
  control?: ControlState;
  coding?: CodingState;
  version: 1;
  identity: string;
  usage: Usage;
  requests: number;
  tools: number;
  busy: boolean;
  history: string[];
  observed: string[];
  stale: number;
};
export class Session {
  control: Control;
  coding: Coding;
  completion: CompletionPolicy;
  remainingMs() {
    return Number.isFinite(this.deadline)
      ? Math.max(0, Math.floor(this.deadline - performance.now()))
      : undefined;
  }
  options: Options;
  features: Features;
  usage: Usage;
  tape?: Tape;
  identity: string;
  signal?: AbortSignal;
  timer?: NodeJS.Timeout;
  requests = 0;
  tools = 0;
  verification = "unverified";
  reason = "model_finished";
  restored?: State;
  private history: string[] = [];
  private observed = new Set<string>();
  private stale = 0;
  private path?: string;
  private deadline = Infinity;
  private checkpoint?: State;

  constructor(u: Usage, f: Features, o: Options, task: string, model: string) {
    this.usage = u;
    if ([o.record, o.replay, o.checkpoint, o.resume].filter(Boolean).length > 1)
      throw Error("conflicting state files");
    if (o.replay) {
      this.tape = new Tape(o, task, model, f);
      const { coding, context, tools, resourceFeedback, completionPolicy } = this.tape.data.controls ?? {};
      if (context !== undefined && (!context || typeof context !== "object"))
        throw Error("invalid recorded context");
      profile({
        ...(completionPolicy !== undefined ? { completionPolicy } : {}),
        features: context === undefined ? {} : { context_management: context },
        ...(tools !== undefined ? { tools } : {}),
        ...(resourceFeedback !== undefined ? { resourceFeedback } : {}),
      });
      o = {
        ...o,
        completionPolicy: o.completionPolicy ?? completionPolicy,
        coding: { ...coding, ...o.coding },
        context: o.context ?? context,
        tools: o.tools ?? tools,
        resourceFeedback: o.resourceFeedback ?? resourceFeedback,
      };
    }
    const defaultPolicy = f.self_review ? "self_review" : f.native_tools ? "summary" : "none";
    this.completion = o.completionPolicy ?? defaultPolicy;
    if (!completionPolicies.includes(this.completion)) throw Error("invalid completionPolicy");
    if (f.self_review !== undefined && f.self_review !== (this.completion === "self_review"))
      throw Error("completionPolicy conflicts with self_review");
    this.options = o;
    this.features = f;
    this.coding = new Coding(this);
    if (this.tape?.replay) {
      const recorded = this.tape.data;
      const fallback = (recorded.features ?? f).self_review
        ? "self_review"
        : (recorded.features ?? f).native_tools
          ? "summary"
          : "none";
      if (this.completion !== (recorded.controls?.completionPolicy ?? fallback))
        throw new Halt("replay_mismatch", "completion policy changed");
      for (const name of codingNames) {
        const on = recorded.features?.[name];
        const expected = on ? policy(name, recorded.controls?.coding?.[name] ?? true) : undefined;
        if (JSON.stringify(expected) !== JSON.stringify(this.coding.policies[name]))
          throw new Halt("replay_mismatch", "coding policy changed: " + name);
      }
    }
    this.control = new Control(this);
    this.identity = createHash("sha256")
      .update(
        JSON.stringify([
          task,
          model,
          f,
          process.cwd(),
          ...(this.completion === defaultPolicy ? [] : [this.completion]),
          ...(this.coding.enabled ? [this.coding.identity] : []),
          ...(this.control.enabled ? [this.control.settings] : []),
        ]),
      )
      .digest("hex");
    if (o.record) this.tape = new Tape({ ...o, coding: this.coding.policies }, task, model, f);
    if (o.checkpoint || o.resume) {
      if (!f.checkpoints || this.tape)
        throw new Halt("checkpoint_error", "checkpoints require their switch and a live run");
      this.path = o.checkpoint ?? o.resume;
      if (o.resume) {
        const saved = JSON.parse(readFileSync(o.resume, "utf8")) as Snapshot;
        if (
          saved.version !== 1 ||
          saved.busy !== false ||
          saved.identity !== this.identity ||
          !Array.isArray(saved.messages) ||
          !Number.isSafeInteger(saved.step) ||
          saved.step < 0 ||
          ![
            saved.tools,
            saved.requests,
            saved.stale,
            saved.usage?.steps,
            saved.usage?.input_tokens,
            saved.usage?.output_tokens,
          ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
          !Array.isArray(saved.history) ||
          !Array.isArray(saved.observed)
        )
          throw new Halt("checkpoint_error", "unsafe or mismatched checkpoint");
        if (this.coding.enabled) {
          if (
            !saved.coding ||
            !Array.isArray(saved.coding.scopes) ||
            !Array.isArray(saved.coding.steps) ||
            !Array.isArray(saved.coding.changes) ||
            !Array.isArray(saved.coding.memory) ||
            !Number.isSafeInteger(saved.coding.failures) ||
            saved.coding.failures < 0
          )
            throw new Halt("checkpoint_error", "invalid coding state");
          this.coding.state = saved.coding;
        }
        if (this.control.enabled) {
          if (
            !saved.control ||
            !Number.isSafeInteger(saved.control.next) ||
            saved.control.next < 1 ||
            !Array.isArray(saved.control.loaded)
          )
            throw new Halt("checkpoint_error", "invalid control snapshot");
          this.control.state = saved.control;
        }
        this.restored = saved;
        Object.assign(u, saved.usage);
        this.requests = saved.requests;
        this.tools = saved.tools;
        this.history = saved.history;
        this.observed = new Set(saved.observed);
        this.stale = saved.stale;
      } else writeFileSync(this.path!, '{"busy":true}', { flag: "wx", mode: 0o600 });
    }
    const signals: AbortSignal[] = [];
    if (f.cancellation && o.signal) signals.push(o.signal);
    if (f.execution_budgets && o.limits?.milliseconds) {
      this.deadline = performance.now() + o.limits.milliseconds;
      const deadline = new AbortController();
      this.timer = setTimeout(() => deadline.abort(new Halt("time_limit")), o.limits.milliseconds);
      signals.push(deadline.signal);
    }
    if (signals.length) this.signal = AbortSignal.any(signals);
    sessions.set(u, this);
  }

  check() {
    if (performance.now() >= this.deadline) throw new Halt("time_limit");
    if (this.signal?.aborted)
      throw this.signal.reason instanceof Halt ? this.signal.reason : new Halt("cancelled");
  }
  before(kind: "request" | "tool") {
    this.check();
    const l = this.features.execution_budgets ? this.options.limits : undefined;
    if (kind === "request") {
      this.account(0, 0);
      if (l?.requests && this.requests >= l.requests) throw new Halt("request_limit");
      this.requests++;
    } else {
      if (l?.tools && this.tools >= l.tools) throw new Halt("tool_limit");
      this.tools++;
    }
  }
  account(input?: number, output?: number) {
    this.check();
    const l = this.features.execution_budgets ? this.options.limits : undefined;
    if (!l?.tokens && !l?.costUsd) return;
    if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input! < 0 || output! < 0)
      throw new Halt("usage_missing");
    const u = this.usage;
    if (l.tokens && u.input_tokens + u.output_tokens >= l.tokens) throw new Halt("token_limit");
    if (
      l.costUsd &&
      (u.input_tokens * l.inputUsdPerMillion! + u.output_tokens * l.outputUsdPerMillion!) / 1e6 >= l.costUsd
    )
      throw new Halt("cost_limit");
  }
  save(state: State, busy = false) {
    if (!this.path) return;
    this.checkpoint = state;
    const tmp = this.path + "." + randomUUID();
    const snapshot: Snapshot = {
      ...state,
      version: 1,
      identity: this.identity,
      coding: this.coding.enabled ? this.coding.state : undefined,
      control: this.control.enabled ? this.control.state : undefined,
      busy,
      history: this.history,
      observed: [...this.observed],
      stale: this.stale,
      requests: this.requests,
      tools: this.tools,
      usage: this.usage,
      messages: state.messages.map(({ role, parts, finish }) => ({
        role,
        finish,
        parts: parts.filter((p) => p.type !== "reasoning"),
      })),
    };
    writeFileSync(tmp, JSON.stringify(snapshot), { flag: "wx", mode: 0o600 });
    renameSync(tmp, this.path);
    trace(this.usage)?.event("checkpoint.saved", { step: state.step, busy });
  }
  async feedback() {
    this.before("tool");
    if (this.checkpoint) this.save(this.checkpoint, true);
    const call: ToolCallPart = {
      name: "test_feedback",
      id: "automatic",
      args: { automatic: true },
      type: "tool_call",
    };
    const execute = async (): Promise<Part> => ({
      type: "tool_result",
      callId: call.id,
      ...(await this.coding.tests()),
    });
    const dispatch = () => (this.tape ? this.tape.tool(call, execute) : execute());
    const rec = trace(this.usage);
    const result = await (rec ? rec.tool(call, dispatch) : dispatch());
    if (result.type !== "tool_result") throw new Halt("invalid_reply");
    return result;
  }
  async batch(calls: ToolCallPart[], messages: Message[], execute: (c: ToolCallPart) => Promise<Part>) {
    const cap = this.features.execution_budgets ? this.options.limits?.tools : undefined;
    if (cap && this.tools + calls.length > cap) throw new Halt("tool_limit");
    if (this.checkpoint) this.save(this.checkpoint, true);
    const results: Part[] = [];
    const available = this.control.progressive ? this.control.schemas().map((t) => t.name) : undefined;
    let defer = false;
    for (const call of calls) {
      this.before("tool");
      if (this.coding.enabled) defer = (await this.coding.prepare(call)) || defer;
      const normal = async () => this.control.invoke(call, messages, available) ?? execute(call);
      const dispatch = () =>
        this.coding.enabled ? this.coding.dispatch(call, available, normal, defer) : normal();
      const run = async () => {
        const part = this.tape ? await this.tape.tool(call, dispatch) : await dispatch();
        if (this.tape?.replay) {
          // Replay only applies in-memory operations. A newly blocked call must
          // never look successful just because the recorded observation did.
          const applied =
            this.coding.enabled &&
            (this.coding.decode(call) !== call || codingNames.some((n) => n === call.name))
              ? undefined
              : this.control.invoke(call, messages, available);
          if (applied && part.type === "tool_result" && !!applied.isError !== !!part.isError)
            throw new Halt("replay_mismatch", "runtime action outcome differs");
        }
        if (this.coding.enabled) this.coding.observe(call, part);
        this.control.tag(call, part);
        return part;
      };
      const rec = trace(this.usage);
      try {
        results.push(await (rec ? rec.tool(call, run, (e) => e instanceof Submitted) : run()));
      } catch (error) {
        this.check();
        throw error;
      }
    }
    return results;
  }
  observe(calls: ToolCallPart[], parts: Part[]) {
    const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
    const outputs = parts.map((p) => (p.type === "tool_result" ? [p.isError ?? false, p.output] : null));
    const key = hash([calls.map((c) => [c.name, c.args]), outputs]);
    // Distinct successful edits often have identical acknowledgments.
    const mutation = calls.some(
      (c, i) =>
        ["write", "edit", "patch", "working_memory", "planning"].includes(
          this.coding.enabled ? this.coding.decode(c).name : c.name,
        ) && !outputs[i]?.[0],
    );
    const observation = mutation ? key : hash(outputs);
    const fresh = !this.observed.has(observation);
    this.observed.add(observation);
    this.stale = fresh ? 0 : this.stale + 1;
    this.history.push(key);
    const repeats = this.options.loopRepeats ?? 4;
    let period = 0;
    for (let n = 1; n <= 3 && n * repeats <= this.history.length; n++) {
      const tail = this.history.slice(-n * repeats);
      if (tail.every((x, i) => x === tail[i % n])) {
        period = n;
        break;
      }
    }
    trace(this.usage)?.event("progress.evaluated", {
      new_observation: fresh,
      stale_steps: this.stale,
      cycle_length: period,
    });
    if (this.features.loop_detection && period) throw new Halt("loop_detected");
    if (this.features.progress_detection && this.stale >= (this.options.staleSteps ?? 8))
      throw new Halt("no_progress");
  }
  // On a controlled stop preserve the last safe conversation boundary, even
  // when the request consumed budget before its reply could be applied.
  persistCounters() {
    if (!this.path || !this.checkpoint) return;
    const saved = JSON.parse(readFileSync(this.path, "utf8")) as Snapshot;
    if (saved.busy !== false || saved.identity !== this.identity) return;
    this.save({ step: saved.step, messages: saved.messages, pending: saved.pending, streak: saved.streak });
  }
  finish() {
    if (this.path) {
      const tmp = this.path + "." + randomUUID();
      writeFileSync(tmp, JSON.stringify({ version: 1, finished: true }), { flag: "wx", mode: 0o600 });
      renameSync(tmp, this.path);
    }
  }
  async verify(answer: string) {
    if (!this.features.completion_verification || !this.options.verify || this.tape?.replay) return;
    this.check();
    const result = await command(
      this.options.verify,
      120000,
      this.signal,
      JSON.stringify({ answer, tools: this.tools, requests: this.requests }) + "\n",
    );
    this.check();
    this.verification = result.error || result.signal ? "error" : result.status === 0 ? "passed" : "failed";
    trace(this.usage)?.event("verification.completed", { result: this.verification, exit_code: result.status });
    if (this.verification !== "passed") throw new Halt("verification_" + this.verification);
  }
}
