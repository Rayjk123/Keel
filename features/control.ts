import type { Session } from "../reliability.ts";
import type { ContextPolicy } from "../config.ts";
import type { Message, Part, ToolCallPart } from "../messages.ts";
import { say, textOf } from "../messages.ts";
import { trace } from "../observability.ts";
import { TOOLS, type ToolDef } from "../tools.ts";
import { BACKGROUND_TOOLS } from "./interactive-bash.ts";
import { IMAGE_VIEW_TOOL } from "./image-view.ts";

type Result = Extract<Part, { type: "tool_result" }>;
export type ControlState = { next: number; loaded: string[]; active?: string[] };

// Only observation bodies can change. Call IDs, tool envelopes, task and
// instructions are immutable through this interface.
export class Control {
  run: Session;
  policy: ContextPolicy;
  state: ControlState = { next: 1, loaded: [] };
  constructor(run: Session) {
    this.run = run;
    const { features: f, options: o } = run;
    this.policy = !f.context_management
      ? { control: "off" }
      : o.context && o.context.control !== "off"
        ? o.context
        : { control: "harness" };
    if (!f.native_tools && o.tools?.exposure === "progressive")
      throw Error("progressive tool exposure requires native_tools");
    if (!f.native_tools && o.tools?.native === "bash")
      throw Error("tools.native requires native_tools");
    if (!f.native_tools && f.time_awareness) throw Error("time_awareness requires native_tools");
    if (!f.native_tools && f.early_draft) throw Error("early_draft requires native_tools");
    if (!f.native_tools && f.interactive_bash)
      throw Error("interactive_bash requires native_tools");
    if (!f.native_tools && f.image_view) throw Error("image_view requires native_tools");
  }
  get settings() {
    return {
      context: this.policy,
      tools: this.run.options.tools,
      resourceFeedback: this.run.options.resourceFeedback ?? false,
    };
  }
  get editable() {
    return ["model", "hybrid"].includes(this.policy.control);
  }
  get progressive() {
    return this.run.options.tools?.exposure === "progressive";
  }
  get loading() {
    return this.run.options.tools?.exposure !== undefined;
  }
  get builtins(): ToolDef[] {
    const base =
      this.run.options.tools?.native === "bash" ? TOOLS.filter((t) => t.name === "bash") : TOOLS;
    const extra: ToolDef[] = [
      ...(this.run.features.interactive_bash ? BACKGROUND_TOOLS : []),
      ...(this.run.features.image_view ? [IMAGE_VIEW_TOOL] : []),
    ];
    const tools = extra.length ? [...base, ...extra] : base;
    return this.run.options.guard?.describe(tools) ?? tools;
  }
  hides(name: string) {
    return !this.builtins.some((t) => t.name === name) && TOOLS.some((t) => t.name === name);
  }
  get enabled() {
    return (
      !!this.run.options.activation ||
      this.editable ||
      this.loading ||
      !!this.run.options.resourceFeedback
    );
  }
  active(name: string) {
    return (
      !this.run.options.activation?.some((n) => n === name) || !!this.state.active?.includes(name)
    );
  }
  get catalog(): ToolDef[] {
    const own = this.run.coding.enabled
      ? [...this.builtins, ...this.run.coding.definitions.filter((t) => this.active(t.name))]
      : this.builtins;
    const extra = this.run.options.extra?.definitions;
    return extra?.length ? [...own, ...extra] : own;
  }
  get actions() {
    return [
      "help",
      "status",
      ...(this.run.options.activation ? ["activate", "deactivate"] : []),
      ...(this.editable ? ["list", "drop", "replace", "restore"] : []),
      ...(this.loading ? ["load"] : []),
    ];
  }
  get help() {
    return [
      "help shows this catalog. status shows resources.",
      ...(this.run.options.activation
        ? [
            "Use activate or deactivate with feature. Effective next turn. Allowed: " +
              this.run.options.activation.join(", ") +
              ". Active: " +
              (this.state.active ?? []).join(", "),
          ]
        : []),
      ...(this.editable
        ? [
            "list shows past tool output IDs. drop archives one output by id. replace archives it and substitutes a shorter summary. restore restores an archived id.",
          ]
        : []),
      ...(this.loading
        ? [
            "load with tool name makes its schema available on the next request. Available: " +
              this.catalog.map((t) => t.name).join(", "),
          ]
        : []),
    ].join(" ");
  }
  schemas(): ToolDef[] {
    if (!this.enabled) return this.catalog;
    if (!this.run.features.native_tools) return [];
    const visible = this.catalog.filter(
      (t) => !this.progressive || t.name === "bash" || this.state.loaded.includes(t.name),
    );
    return [
      ...visible,
      {
        name: "keel",
        description: this.help,
        parameters: {
          type: "object",
          additionalProperties: false,
          required: ["action"],
          properties: {
            action: { type: "string", enum: this.actions },
            ...(this.run.options.activation
              ? { feature: { type: "string", enum: this.run.options.activation } }
              : {}),
            ...(this.editable
              ? {
                  id: { type: "integer", minimum: 1 },
                  summary: { type: "string", maxLength: 2000 },
                }
              : {}),
            ...(this.loading
              ? { tool: { type: "string", enum: this.catalog.map((t) => t.name) } }
              : {}),
          },
        },
      },
    ];
  }
  status() {
    const { usage, tools, requests, features, options } = this.run;
    const limits = features.execution_budgets ? options.limits : undefined;
    return {
      lastPromptTokens: usage.calibration?.tokens,
      window: usage.context_window,
      requests,
      tools,
      tokens: usage.input_tokens + usage.output_tokens,
      limits,
      remainingMs: this.run.remainingMs(),
      ...(options.activation
        ? {
            activation: {
              active: options.activation.filter((name) => this.active(name)),
              inactive: options.activation.filter((name) => !this.active(name)),
            },
          }
        : {}),
    };
  }
  decorate(messages: Message[], charge?: (feature: string, bytes: number) => void) {
    messages = this.run.coding.decorate(messages, charge);
    if (!this.enabled || messages[0]?.role !== "system") return messages;
    const notes: string[] = [];
    if (!this.run.features.native_tools)
      notes.push(
        "Use one standalone fenced bash line: keel help, keel status" +
          (this.editable
            ? ", keel list, keel drop ID, keel replace ID SUMMARY, keel restore ID"
            : "") +
          ". These are built-in runtime actions.",
      );
    if (this.run.features.native_tools && this.loading)
      notes.push(
        "Call keel with action load and tool name before using a missing tool. Wait for its schema.",
      );
    if (this.run.options.resourceFeedback)
      notes.push("Keel status " + JSON.stringify(this.status()));
    if (!notes.length) return messages;
    if (charge)
      for (const note of notes)
        charge(
          note.startsWith("Keel status") ? "resource_feedback" : "tool_discovery",
          Buffer.byteLength(note),
        );
    return [say("system", [textOf(messages[0].parts), ...notes].join("\n")), ...messages.slice(1)];
  }
  private args(call: ToolCallPart): unknown {
    if (this.run.features.native_tools) return call.name === "keel" ? call.args : undefined;
    const command = (call.args as { command?: unknown })?.command;
    if (typeof command !== "string" || !/^keel(?:\s|$)/.test(command.trim())) return;
    const [, action = "help", id, ...words] = command.trim().split(/\s+/);
    return {
      action,
      ...(id ? { id: Number(id) } : {}),
      ...(words.length ? { summary: words.join(" ") } : {}),
    };
  }
  tag(call: ToolCallPart, p: Part) {
    if (this.editable && p.type === "tool_result" && this.args(call) === undefined)
      p.observation = { id: this.state.next++, tool: call.name };
  }
  invoke(call: ToolCallPart, messages: Message[], available?: string[]): Result | undefined {
    if (!this.enabled) return;
    const result = (output: string, isError = false): Result => ({
      type: "tool_result",
      callId: call.id,
      output,
      isError,
    });
    const rec = trace(this.run.usage);
    const raw = this.args(call);
    if (raw === undefined) {
      if (available && !available.includes(call.name)) {
        rec?.event("capability.blocked", { reason: "unloaded" });
        return result("Tool unavailable. Use keel help then load it.", true);
      }
      return;
    }
    const a = (raw ?? {}) as Record<string, unknown>;
    const action =
      typeof a.action === "string" && this.actions.includes(a.action) ? a.action : "invalid";
    const done = (value: unknown, error = false, metrics: Record<string, number | string> = {}) => {
      rec?.event("capability.invoked", { action, error, ...metrics });
      return result(typeof value === "string" ? value : JSON.stringify(value), error);
    };
    const fields =
      action === "activate" || action === "deactivate"
        ? ["feature"]
        : action === "load"
          ? ["tool"]
          : action === "replace"
            ? ["id", "summary"]
            : ["drop", "restore"].includes(action)
              ? ["id"]
              : [];
    // Some providers populate optional schema fields on every call. Only
    // consume the arguments owned by this action, never infer a different one.
    const declared = [
      "action",
      ...(this.run.options.activation ? ["feature"] : []),
      ...(this.editable ? ["id", "summary"] : []),
      ...(this.loading ? ["tool"] : []),
    ];
    const extra = Object.keys(a).filter((k) => k !== "action" && !fields.includes(k));
    if (action === "invalid" || extra.some((k) => !declared.includes(k)))
      return done("Invalid action or arguments. Use help.", true);
    if (extra.length) rec?.event("capability.unused_fields", { action, fields: extra });
    if (action === "activate" || action === "deactivate") {
      const feature = this.run.options.activation?.find((n) => n === a.feature);
      if (!feature) return done("Feature is not delegated", true);
      const active = new Set(this.state.active);
      if (action === "activate") {
        active.add(feature);
        if (this.progressive && !this.state.loaded.includes(feature))
          this.state.loaded.push(feature);
      } else {
        active.delete(feature);
        this.state.loaded = this.state.loaded.filter((n) => n !== feature);
      }
      this.state.active = [...active];
      this.run.usage.calibration = undefined;
      this.run.lifecycle.emit("decision", feature, action);
      return done(feature + " " + action + "d for next turn");
    }
    if (action === "help") return done(this.help);
    if (action === "status") return done(this.status());
    if (action === "load") {
      const tool = this.catalog.find((t) => t.name === a.tool);
      if (!tool) return done("Unknown tool. Use help.", true);
      if (!this.state.loaded.includes(tool.name)) this.state.loaded.push(tool.name);
      this.run.usage.calibration = undefined;
      return done(tool.name + " available on next request", false, { tool: tool.name });
    }
    const entries = messages
      .flatMap((m) => (m.role === "tool" ? m.parts : []))
      .filter((p): p is Result => p.type === "tool_result" && !!p.observation);
    if (action === "list")
      return done(
        entries.map((p) => ({
          id: p.observation!.id,
          tool: p.observation!.tool,
          chars: p.output.length,
          archived: p.observation!.original !== undefined,
        })),
      );
    const item = entries.find((p) => p.observation!.id === a.id);
    if (!item) return done("Unknown observation id. Use list.", true);
    const meta = item.observation!;
    const before = item.output.length;
    if (action === "restore") {
      if (meta.original === undefined) return done("No archived output.", true);
      item.output = meta.original;
      delete meta.original;
    } else {
      if (meta.original !== undefined) return done("Already archived.", true);
      if (
        action === "replace" &&
        (typeof a.summary !== "string" || !a.summary.trim() || a.summary.length > 2000)
      )
        return done("Provide a short summary.", true);
      const replacement =
        action === "drop"
          ? "[archived " + meta.id + "]"
          : "[model summary " + meta.id + "] " + a.summary;
      if (replacement.length >= before) return done("Replacement must be shorter.", true);
      meta.original = item.output;
      item.output = replacement;
    }
    return done("Updated observation " + meta.id, false, {
      id: meta.id,
      before_chars: before,
      after_chars: item.output.length,
    });
  }
}
