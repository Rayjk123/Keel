import { correctionFor } from "./protocols/index.ts";
import { Lifecycle } from "./features/lifecycle.ts";
import { say } from "./messages.ts";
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
import { graphHash, parseGraph } from "./features/verification-graph.ts";
import { completionPolicies, profile, type CompletionPolicy, type Options } from "./config.ts";
import { refreshFileAfterHook } from "./tools.ts";
import { fileArgs } from "./file-args.ts";

function briefCall(c: ToolCallPart): string {
  if (c.args && typeof c.args === "object" && !Array.isArray(c.args)) {
    const a = c.args as Record<string, unknown>;
    const val =
      c.name === "bash"
        ? String(a.command ?? "").slice(0, 60)
        : String(Object.values(a)[0] ?? "").slice(0, 40);
    if (val) return `${c.name}(${val})`;
  }
  return c.name;
}

const sessions = new WeakMap<Usage, Session>();
export const session = (u: Usage) => sessions.get(u);
export function failureClass(reason: string) {
  if (reason === "model_finished") return "none";
  if (
    reason === "tests_failed" ||
    reason === "verification_failed" ||
    reason === "verification_error"
  )
    return "verification";
  if (reason === "refused") return "agent_behavior";
  if (
    reason === "model_error" ||
    reason === "connection_error" ||
    reason === "provider_timeout" ||
    reason === "rate_limit"
  )
    return "provider";
  if (reason === "loop_detected" || reason === "no_progress" || reason === "no_command")
    return "agent_behavior";
  if (reason === "context_exhausted" || reason === "invalid_reply" || reason === "cut_off")
    return "protocol";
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
  resources?: Lifecycle["totals"];
  recoveries?: number;
  owner?: string;
  busy: boolean;
  history: string[];
  observed: string[];
  stale: number;
  elapsedMs?: number;
  lastTimeNote?: "half" | "low" | number;
  earlyDraftSent?: boolean;
  approachChanges?: number;
};
export class Session {
  lifecycle: Lifecycle;
  recoveries = 0;
  nextRequestOwner?: string;
  control: Control;
  coding: Coding;
  completion: CompletionPolicy;
  remainingMs() {
    return Number.isFinite(this.deadline)
      ? Math.max(0, Math.floor(this.deadline - performance.now()))
      : undefined;
  }
  timeNote(): string | undefined {
    if (!this.features.time_awareness) return undefined;
    const budget = this.options.timeBudgetMs;
    const elapsedMs = performance.now() - this.startedAt;
    if (!budget) {
      const ONE_MIN = 60_000;
      const prevMs = typeof this.lastTimeNote === "number" ? this.lastTimeNote : 0;
      const nextMs = prevMs === 0 ? ONE_MIN : prevMs * 2;
      if (elapsedMs < nextMs) return undefined;
      this.lastTimeNote = elapsedMs;
      const mins = Math.round(elapsedMs / 60_000);
      trace(this.usage)?.event("time_awareness", { elapsed_ms: Math.round(elapsedMs) });
      return `[Elapsed: ${mins === 1 ? "1 minute" : `${mins} minutes`}]`;
    }
    const pct = elapsedMs / budget;
    const remMs = Math.max(0, budget - elapsedMs);
    const remMin = Math.round(remMs / 60_000);
    const remStr =
      remMin <= 1 ? "less than a minute" : `about ${remMin} minute${remMin === 1 ? "" : "s"}`;
    if (pct >= 0.8 && this.lastTimeNote !== "low") {
      this.lastTimeNote = "low";
      trace(this.usage)?.event("time_awareness", {
        pct: Math.round(pct * 100),
        remaining_ms: remMs,
      });
      return `[Time: ${remStr} remaining — wrap up and produce your final answer.]`;
    }
    if (pct >= 0.5 && this.lastTimeNote !== "half" && this.lastTimeNote !== "low") {
      this.lastTimeNote = "half";
      trace(this.usage)?.event("time_awareness", {
        pct: Math.round(pct * 100),
        remaining_ms: remMs,
      });
      return `[Time: about half your time has passed. ${remStr} remaining.]`;
    }
    return undefined;
  }
  options: Options;
  features: Features;
  usage: Usage;
  task: string;
  tape?: Tape;
  identity: string;
  signal?: AbortSignal;
  timer?: NodeJS.Timeout;
  requests = 0;
  tools = 0;
  verification = "unverified";
  reason = "model_finished";
  restored?: State;
  request?: Message;
  partial: Part[] = [];
  private history: string[] = [];
  private observed = new Set<string>();
  private stale = 0;
  private path?: string;
  private deadline = Infinity;
  private checkpoint?: State;
  private startedAt: number;
  private lastTimeNote?: "half" | "low" | number;
  private approachChanges = 0;
  static readonly MAX_APPROACH_CHANGES = 2;
  private earlyDraftSent = false;

  constructor(u: Usage, f: Features, o: Options, task: string, model: string) {
    this.usage = u;
    this.task = task;
    this.lifecycle = new Lifecycle(u, o.hooks, !!o.replay);
    if ([o.record, o.replay, o.checkpoint, o.resume].filter(Boolean).length > 1)
      throw Error("conflicting state files");
    if (o.replay) {
      this.tape = new Tape(o, task, model, f);
      const {
        activation,
        recovery,
        coding,
        verificationGraph,
        context,
        tools,
        systemPrompt,
        textReplies,
        connection,
        maxOutputTokens,
        resourceFeedback,
        completionPolicy,
      } = this.tape.data.controls ?? {};
      if (context !== undefined && (!context || typeof context !== "object"))
        throw Error("invalid recorded context");
      profile({
        ...(completionPolicy !== undefined ? { completionPolicy } : {}),
        features: context === undefined ? {} : { context_management: context },
        ...(tools !== undefined ? { tools } : {}),
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        ...(textReplies !== undefined ? { textReplies } : {}),
        ...(resourceFeedback !== undefined ? { resourceFeedback } : {}),
      });
      o = {
        ...o,
        activation: o.activation ?? activation,
        recovery: o.recovery ?? recovery,
        completionPolicy: o.completionPolicy ?? completionPolicy,
        coding: { ...coding, ...o.coding },
        verificationGraph:
          o.verificationGraph ?? (verificationGraph && parseGraph(verificationGraph)),
        context: o.context ?? context,
        tools: o.tools ?? tools,
        systemPrompt: o.systemPrompt ?? systemPrompt,
        textReplies: o.textReplies ?? textReplies,
        connection: o.connection ?? connection,
        maxOutputTokens: o.maxOutputTokens ?? maxOutputTokens,
        resourceFeedback: o.resourceFeedback ?? resourceFeedback,
      };
    }
    if (o.context) profile({ features: { context_management: o.context } });
    if (o.coding) profile({ features: o.coding });
    const defaultPolicy = f.self_review ? "self_review" : f.native_tools ? "summary" : "none";
    this.completion = o.completionPolicy ?? defaultPolicy;
    if (!completionPolicies.includes(this.completion)) throw Error("invalid completionPolicy");
    if (f.self_review !== undefined && f.self_review !== (this.completion === "self_review"))
      throw Error("completionPolicy conflicts with self_review");
    this.options = o;
    this.features = f;
    this.startedAt = o._startedAtMs ?? performance.now();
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
      if (!!(recorded.features ?? f).personal_instructions !== !!f.personal_instructions)
        throw new Halt("replay_mismatch", "personal instructions were switched on or off");
      const graph = recorded.controls?.verificationGraph;
      if (this.coding.graph && (!graph || graphHash(graph) !== this.coding.graph.hash))
        throw new Halt("replay_mismatch", "verification graph changed");
    }
    const modelSettings = (c: Options = {}) => ({
      ...(c.systemPrompt && c.systemPrompt !== "default" ? { systemPrompt: c.systemPrompt } : {}),
      ...(c.tools?.native === "bash" ? { native: "bash" } : {}),
      ...(c.textReplies && c.textReplies !== "strict" ? { textReplies: c.textReplies } : {}),
      ...(c.connection && c.connection !== "openai" ? { connection: c.connection } : {}),
      ...(c.maxOutputTokens ? { maxOutputTokens: c.maxOutputTokens } : {}),
    });
    const chosen = modelSettings(o);
    if (
      this.tape?.replay &&
      JSON.stringify(chosen) !== JSON.stringify(modelSettings(this.tape.data.controls))
    )
      throw new Halt("replay_mismatch", "prompt, tool set, reply rules or connection changed");
    const extensions = { activation: o.activation, recovery: o.recovery };
    if (this.tape?.replay) {
      const c = this.tape.data.controls;
      if (
        JSON.stringify(extensions) !==
        JSON.stringify({ activation: c?.activation, recovery: c?.recovery })
      )
        throw new Halt("replay_mismatch", "research controls changed");
      if (
        (JSON.stringify(o.context) !== JSON.stringify(c?.context) ||
          this.tape.data.features?.context_management !== f.context_management) &&
        (o.context?.strategy ||
          c?.context?.strategy ||
          o.context?.threshold ||
          c?.context?.threshold)
      )
        throw new Halt("replay_mismatch", "context strategy changed");
    }
    if (o.activation || o.recovery)
      profile({
        ...(o.activation ? { activation: o.activation } : {}),
        ...(o.recovery ? { recovery: o.recovery } : {}),
      });
    if (
      o.activation &&
      (!f.native_tools || o.activation.some((k) => this.coding.policies[k]?.control !== "model"))
    )
      throw Error("activation requires native, enabled model-controlled features");
    if (
      o.recovery?.trigger === "test_failure" &&
      (!this.coding.policies.test_feedback ||
        this.coding.policies.test_feedback.control === "model")
    )
      throw Error("test_failure requires automatic test feedback");
    if (o.recovery?.trigger === "invalid_tool_call" && !f.native_tools)
      throw Error("invalid_tool_call requires native_tools");
    if (f.image_view && o.connection === "claude-code")
      throw Error("image_view is not supported with the claude-code connection");
    if (
      o.recovery?.strategy === "rollback" &&
      (!f.native_tools || !this.coding.policies.git?.allowUndo)
    )
      throw Error("rollback requires native git allowUndo");
    if (o.conversation) {
      if (!f.native_tools || o.record || o.replay || o.checkpoint || o.resume)
        throw Error("a conversation needs native tools and keeps its own state");
      const old = o.conversation.coding;
      // A plan that Keel enforces belongs to the message it was made for.
      const stale =
        this.coding.policies.planning?.control === "harness" && old?.steps.some((s) => !s.done);
      if (old)
        this.coding.state = {
          ...old,
          failures: 0,
          preSubmitCheckDone: false,
          ...(stale ? { steps: [] } : {}),
        };
      o.conversation.coding = this.coding.state;
    }
    this.control = new Control(this);
    this.identity = createHash("sha256")
      .update(
        JSON.stringify([
          task,
          model,
          // Left out when off, so checkpoints from before the switch existed still resume.
          { ...f, personal_instructions: f.personal_instructions || undefined },
          process.cwd(),
          ...(o.activation || o.recovery ? [extensions] : []),
          ...(!this.control.enabled && (o.context?.strategy || o.context?.threshold)
            ? [this.control.policy]
            : []),
          ...(this.completion === defaultPolicy ? [] : [this.completion]),
          ...(this.coding.enabled ? [this.coding.identity] : []),
          ...(this.control.enabled ? [this.control.settings] : []),
          ...(Object.keys(chosen).length ? [chosen] : []),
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
          this.coding.graph?.restore();
        }
        if (this.control.enabled) {
          if (
            !saved.control ||
            !Number.isSafeInteger(saved.control.next) ||
            saved.control.next < 1 ||
            !Array.isArray(saved.control.loaded)
          )
            throw new Halt("checkpoint_error", "invalid control snapshot");
          if (
            saved.control.active !== undefined &&
            (!Array.isArray(saved.control.active) ||
              saved.control.active.some((k: string) => !o.activation?.some((n) => n === k)))
          )
            throw new Halt("checkpoint_error", "invalid activated features");
          this.control.state = saved.control;
        }
        if (
          saved.recoveries !== undefined &&
          (!Number.isInteger(saved.recoveries) ||
            saved.recoveries < 0 ||
            saved.recoveries > (o.recovery?.attempts ?? 0))
        )
          throw new Halt("checkpoint_error", "invalid recovery count");
        this.recoveries = saved.recoveries ?? 0;
        if (saved.resources !== undefined) this.lifecycle.restore(saved.resources);
        this.nextRequestOwner = saved.owner;
        this.restored = saved;
        Object.assign(u, saved.usage);
        this.requests = saved.requests;
        this.tools = saved.tools;
        this.history = saved.history;
        this.observed = new Set(saved.observed);
        this.stale = saved.stale;
        if (saved.elapsedMs !== undefined) this.startedAt = performance.now() - saved.elapsedMs;
        if (saved.lastTimeNote !== undefined) this.lastTimeNote = saved.lastTimeNote;
        if (saved.earlyDraftSent !== undefined) this.earlyDraftSent = saved.earlyDraftSent;
        if (saved.approachChanges !== undefined) this.approachChanges = saved.approachChanges;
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
      (u.input_tokens * l.inputUsdPerMillion! + u.output_tokens * l.outputUsdPerMillion!) / 1e6 >=
        l.costUsd
    )
      throw new Halt("cost_limit");
  }
  // Start a task, or add it to the conversation it belongs to.
  open(system: Message, request: Message) {
    this.request = request;
    const messages = this.options.conversation?.messages;
    if (!messages) return [system, request];
    // A resumed conversation follows today's instructions, not the saved ones.
    messages.splice(0, messages[0]?.role === "system" ? 1 : 0, system);
    messages.push(request);
    this.options.conversation!.opened = true;
    return messages;
  }
  save(state: State, busy = false) {
    this.options.conversation?.save?.();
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
      resources: this.lifecycle.totals,
      recoveries: this.recoveries,
      owner: this.nextRequestOwner,
      history: this.history,
      observed: [...this.observed],
      stale: this.stale,
      requests: this.requests,
      tools: this.tools,
      usage: this.usage,
      elapsedMs: performance.now() - this.startedAt,
      lastTimeNote: this.lastTimeNote,
      earlyDraftSent: this.earlyDraftSent,
      approachChanges: this.approachChanges,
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
  private async measured(call: ToolCallPart, fn: () => Promise<Part>) {
    const name = this.coding.decode(call).name;
    const op = (call.args as { action?: string })?.action;
    const owner =
      name === "keel"
        ? op === "activate" || op === "deactivate"
          ? "activation"
          : op === "drop" || op === "restore" || op === "replace" || op === "list"
            ? "context_management"
            : "tool_discovery"
        : codingNames.some((n) => n === name)
          ? name
          : name === "rollback"
            ? "recovery"
            : "native_tools";
    const start = performance.now();
    this.lifecycle.emit("before_tool", owner, "dispatch");
    let part: Part | undefined;
    try {
      return (part = await fn());
    } finally {
      const result = part?.type === "tool_result" ? part : undefined;
      this.lifecycle.emit(
        "after_tool",
        owner,
        result?.isError ? "error" : result ? "returned" : "interrupted",
        { tools: 1, bytes: Buffer.byteLength(result?.output ?? ""), ms: performance.now() - start },
      );
    }
  }
  private intervene(trigger: string, messages: Message[], correction?: string) {
    const policy = this.options.recovery;
    if (!policy || policy.trigger !== trigger) return false;
    if (this.recoveries >= policy.attempts) {
      this.lifecycle.emit("decision", "recovery", "exhausted");
      return false;
    }
    this.recoveries++;
    this.history = [];
    this.stale = 0;
    this.nextRequestOwner = "recovery";
    this.lifecycle.emit("decision", "recovery", policy.strategy + "_" + trigger);
    messages.push(
      say(
        "user",
        correction ??
          (policy.strategy === "replan"
            ? "Reassess the evidence and choose a different approach. State a revised plan before continuing."
            : policy.strategy === "retry"
              ? "Inspect the failure and retry with corrected arguments. Do not repeat successful side effects."
              : "Check the rollback result and repair the cause before resubmitting."),
      ),
    );
    return true;
  }
  earlyDraftNote(step: number): string | undefined {
    if (!this.features.early_draft || this.earlyDraftSent || step !== 2) return undefined;
    this.earlyDraftSent = true;
    trace(this.usage)?.event("early_draft", { step });
    return "[Draft] Create a rough first draft of the final output now. You will improve it in subsequent steps — do not submit it yet.";
  }
  changeApproach(
    trigger: "loop" | "stale",
    period: number,
    messages: Message[],
    calls?: ToolCallPart[],
  ) {
    if (!this.features.change_of_approach) return false;
    if (this.approachChanges >= Session.MAX_APPROACH_CHANGES) return false;
    this.approachChanges++;
    this.history = [];
    this.stale = 0;
    const example = calls?.length ? ` (e.g. ${briefCall(calls[0])})` : "";
    const description =
      trigger === "loop"
        ? `You have been repeating the same ${period}-step cycle${example}.`
        : `Your last several steps have not changed the state${example}.`;
    this.nextRequestOwner = "recovery";
    this.lifecycle.emit("decision", "change_of_approach", trigger);
    trace(this.usage)?.event("change_of_approach", { trigger, attempt: this.approachChanges });
    messages.push(
      say(
        "user",
        `${description} Try a completely different approach to make progress. Do not repeat what has not worked.`,
        true,
      ),
    );
    return true;
  }
  recoverInvalidCall(text: string, messages: Message[]) {
    const policy = this.options.recovery;
    if (policy?.trigger !== "invalid_tool_call" || !policy.protocol) return false;
    const hint = correctionFor(policy.protocol, text);
    if (!hint) return false;
    if (!this.intervene(policy.trigger, messages, hint))
      throw new Halt("invalid_reply", "Repeated textual tool request");
    return true;
  }
  async recoverTest(messages: Message[]) {
    if (!this.intervene("test_failure", messages) || this.options.recovery?.strategy !== "rollback")
      return;
    this.before("tool");
    const call: ToolCallPart = { type: "tool_call", name: "rollback", id: "rollback", args: {} };
    const execute = async (): Promise<Part> => ({
      type: "tool_result",
      callId: call.id,
      output: await this.coding.rollback(),
    });
    const part = await this.measured(call, () =>
      this.tape ? this.tape.tool(call, execute) : execute(),
    );
    if (part.type === "tool_result") {
      this.lifecycle.emit(
        "decision",
        "recovery",
        part.output.startsWith("Restored") ? "restored" : "rollback_unavailable",
      );
      messages.push(say("user", part.output, true));
    }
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
    const result = await this.measured(call, () => (rec ? rec.tool(call, dispatch) : dispatch()));
    if (result.type !== "tool_result") throw new Halt("invalid_reply");
    return result;
  }
  // One recorded step of the verification graph. Replay returns what was recorded and runs nothing.
  async graphStep(args: Record<string, unknown>, step: () => Promise<object>, command: boolean) {
    if (command) this.before("tool");
    else this.check();
    // Reading files is safe to repeat, so only a check makes the checkpoint unsafe to resume.
    if (this.checkpoint && "node" in args) this.save(this.checkpoint, true);
    const call: ToolCallPart = {
      type: "tool_call",
      name: "verification_graph",
      id: "automatic",
      args,
    };
    const execute = async (): Promise<Part> => ({
      type: "tool_result",
      callId: call.id,
      // Record a step that could not run, so replay stops in the same place.
      output: JSON.stringify(
        await step().catch((e) => {
          if (e instanceof Halt && e.reason === "verification_error") return { halted: e.message };
          throw e;
        }),
      ),
    });
    const dispatch = () => (this.tape ? this.tape.tool(call, execute) : execute());
    const part = await (command ? this.measured(call, dispatch) : dispatch());
    if (part.type !== "tool_result") throw new Halt("invalid_reply");
    const result = JSON.parse(part.output);
    if (typeof result.halted === "string") throw new Halt("verification_error", result.halted);
    return result;
  }
  async batch(
    calls: ToolCallPart[],
    messages: Message[],
    execute: (c: ToolCallPart) => Promise<Part>,
  ) {
    const cap = this.features.execution_budgets ? this.options.limits?.tools : undefined;
    if (cap && this.tools + calls.length > cap) throw new Halt("tool_limit");
    if (this.checkpoint) this.save(this.checkpoint, true);
    this.options.conversation?.save?.();
    const results: Part[] = [];
    this.partial = results;
    const available =
      this.control.progressive || this.options.activation
        ? this.control.schemas().map((t) => t.name)
        : undefined;
    let defer = false;
    for (const call of calls) {
      this.before("tool");
      const hidden = this.control.hides(call.name);
      if (this.coding.enabled && !hidden) defer = (await this.coding.prepare(call)) || defer;
      const normal = async () => this.control.invoke(call, messages, available) ?? execute(call);
      const unavailable = async (): Promise<Part> => ({
        type: "tool_result",
        callId: call.id,
        output: `error: unknown tool "${call.name}". Available tools: bash`,
        isError: true,
      });
      let ran = true;
      const refused = async (): Promise<Part | undefined> => {
        const output = hidden ? undefined : await this.options.guard?.check(call, this.signal);
        if (output !== undefined) {
          ran = false;
          return { type: "tool_result", callId: call.id, output, isError: true };
        }
        // Before-tool hooks run after the guard passes; a non-zero exit or crash blocks the call.
        if (!this.tape?.replay) {
          const hookOutput = await this.options.toolHooks?.before(call, this.signal);
          if (hookOutput !== undefined) {
            ran = false;
            trace(this.usage)?.event("tool.hook_blocked", { name: call.name });
            return {
              type: "tool_result",
              callId: call.id,
              output: "Hook blocked this call: " + hookOutput,
              isError: true,
            };
          }
        }
        return undefined;
      };
      const dispatch = async () =>
        hidden
          ? unavailable()
          : ((await refused()) ??
            (this.coding.enabled
              ? this.coding.dispatch(call, available, normal, defer)
              : normal()));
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
        if (this.coding.enabled) this.coding.observe(call, part, ran);
        this.control.tag(call, part);
        // After-tool hooks report a problem to the model; they cannot undo the tool call.
        if (!this.tape?.replay && ran && part.type === "tool_result") {
          const problem = await this.options.toolHooks?.after(
            call,
            part.output,
            part.isError ?? false,
            this.signal,
          );
          if (problem !== undefined) {
            trace(this.usage)?.event("tool.hook_reported", { name: call.name });
            return { ...part, output: part.output + "\n[hook] " + problem };
          }
          // Refresh the fileState for file-writing calls so a formatter after-hook doesn't
          // leave Keel thinking the file is in a state the formatter already changed.
          // fileArgs returns all paths from write/edit/patch calls.
          if (!part.isError) {
            for (const p of fileArgs(call)) refreshFileAfterHook(p);
          }
        }
        return part;
      };
      const rec = trace(this.usage);
      try {
        results.push(
          await this.measured(call, () =>
            rec ? rec.tool(call, run, (e) => e instanceof Submitted) : run(),
          ),
        );
      } catch (error) {
        this.check();
        throw error;
      }
    }
    return results;
  }
  observe(calls: ToolCallPart[], parts: Part[], messages?: Message[]) {
    const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
    const outputs = parts.map((p) =>
      p.type === "tool_result" ? [p.isError ?? false, p.output] : null,
    );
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
    if (messages) {
      const loopFired = this.features.loop_detection && period;
      const staleFired =
        this.features.progress_detection && this.stale >= (this.options.staleSteps ?? 8);
      if (
        (loopFired || staleFired) &&
        (this.intervene("stall", messages) ||
          this.changeApproach(loopFired ? "loop" : "stale", period ?? 0, messages, calls))
      )
        return;
      if (outputs.some((p) => p?.[0]) && this.intervene("tool_error", messages)) return;
    }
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
    this.save({
      step: saved.step,
      messages: saved.messages,
      pending: saved.pending,
      streak: saved.streak,
    });
  }
  finish() {
    if (this.path) {
      const tmp = this.path + "." + randomUUID();
      writeFileSync(tmp, JSON.stringify({ version: 1, finished: true }), {
        flag: "wx",
        mode: 0o600,
      });
      renameSync(tmp, this.path);
    }
  }
  async verify(answer: string) {
    if (!this.features.completion_verification || !this.options.verify || this.tape?.replay) return;
    this.check();
    const refused = await this.options.guard?.checks(this.options.verify, this.signal);
    if (refused) {
      this.verification = "error";
      throw new Halt("verification_error", refused);
    }
    const run = this.options.guard?.launch(this.options.verify);
    const result = await command(
      run?.argv ?? this.options.verify,
      120000,
      this.signal,
      JSON.stringify({ answer, tools: this.tools, requests: this.requests }) + "\n",
      { env: run?.env },
    );
    this.check();
    this.verification =
      result.error || result.signal ? "error" : result.status === 0 ? "passed" : "failed";
    trace(this.usage)?.event("verification.completed", {
      result: this.verification,
      exit_code: result.status,
    });
    if (this.verification !== "passed") throw new Halt("verification_" + this.verification);
  }
}
