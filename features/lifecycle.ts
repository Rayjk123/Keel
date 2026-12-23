import type { Usage } from "../model.ts";
import { trace } from "../observability.ts";
import { registry } from "./registry.ts";
export type Phase =
  | "schema"
  | "start"
  | "before_model"
  | "after_model"
  | "before_tool"
  | "after_tool"
  | "decision"
  | "finish";
export type Charge = {
  ms?: number;
  bytes?: number;
  schemaBytes?: number;
  promptBytes?: number;
  input?: number;
  output?: number;
  requests?: number;
  tools?: number;
  missing?: number;
};
export type Signal = Readonly<{
  phase: Phase;
  feature: string;
  reason: string;
  cost: Readonly<Charge>;
}>;
export type Hook = (event: Signal) => void;
const zero: Required<Charge> = {
  ms: 0,
  bytes: 0,
  schemaBytes: 0,
  promptBytes: 0,
  input: 0,
  output: 0,
  requests: 0,
  tools: 0,
  missing: 0,
};
const known = new Set([...registry.map((r) => r.name), "agent", "other_tool"]);

// Hook payloads contain only stable labels and counters. Observers cannot change a decision.
export class Lifecycle {
  totals: Record<string, Required<Charge>> = Object.create(null);
  private usage: Usage;
  private hooks: Hook[];
  replay: boolean;
  constructor(usage: Usage, hooks: Hook[] = [], replay = false) {
    this.replay = replay;
    this.usage = usage;
    this.hooks = [...hooks];
  }
  restore(saved: Lifecycle["totals"]) {
    if (!saved || typeof saved !== "object" || Array.isArray(saved))
      throw Error("invalid resources");
    const restored: Lifecycle["totals"] = Object.create(null);
    const keys = Object.keys(zero) as (keyof Charge)[];
    for (const [name, entry] of Object.entries(saved)) {
      if (!known.has(name) || !entry) throw Error("invalid resource entry");
      const copy = { ...entry };
      if (Object.keys(copy).length !== keys.length) throw Error("invalid resource entry");
      for (const key of keys) {
        const count = copy[key];
        if (count < 0 || !(key === "ms" ? Number.isFinite(count) : Number.isSafeInteger(count)))
          throw Error("invalid resource count");
      }
      restored[name] = copy;
    }
    Object.assign(this.totals, restored);
  }
  emit(phase: Phase, feature: string, reason: string, cost: Charge = {}) {
    if (this.replay && cost.ms !== undefined) cost = { ...cost, ms: 0 };
    if (!known.has(feature)) feature = "other_tool";
    const signal = Object.freeze({ phase, feature, reason, cost: Object.freeze({ ...cost }) });
    if (Object.keys(cost).length) {
      const total = (this.totals[feature] ??= { ...zero });
      for (const k of Object.keys(total) as (keyof Charge)[]) total[k] += cost[k] ?? 0;
    }
    const rec = trace(this.usage);
    if (phase === "decision") rec?.event("feature.decision", { feature, reason, ...cost });
    for (const hook of this.hooks) {
      try {
        const v = hook(signal);
        if (v !== undefined)
          Promise.resolve(v).catch(() => rec?.event("feature.hook_error", { phase }));
      } catch {
        rec?.event("feature.hook_error", { phase });
      }
    }
  }
}
