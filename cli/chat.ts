// One conversation: every message you send runs Keel's loop once, on top of everything said and read before.
import { randomBytes } from "node:crypto";
import { execute } from "../agent.ts";
import type { Options } from "../config.ts";
import { adapterFor } from "../features/native-tools.ts";
import type { Features } from "../features/index.ts";
import type { Hook } from "../features/lifecycle.ts";
import { say, type Conversation, type Message } from "../messages.ts";
import { Halt } from "../trajectory.ts";
import type { Snapshots } from "./snapshots.ts";
import { appendUsage, type Change, type Saved, type Store } from "./store.ts";

export type Config = { model: string; features: Features; steps: number; options: Options };
export type Turn = Awaited<ReturnType<typeof execute>> & { change?: Change; nested?: string[] };
export type Listeners = { onMessage?: (message: Message) => void; hooks?: Hook[] };

const stamp = () => new Date().toISOString();
const newId = () =>
  stamp().slice(0, 16).replace(/[-:]/g, "").replace("T", "-") +
  "-" +
  randomBytes(3).toString("hex");

export class Chat {
  config: Config;
  readonly store: Store;
  readonly saved: Saved;
  readonly conversation: Conversation;
  readonly spent = { requests: 0, input: 0, output: 0 };
  private listeners: Listeners;
  private running?: AbortController;
  private pausedMs = 0;
  addPausedMs(ms: number): void {
    this.pausedMs += ms;
  }

  readonly changes: Change[];
  private snapshots?: Snapshots;
  private kept?: Conversation["unverified"];
  private news = "";
  missed?: "last" | "earlier"; // a message whose changes were not recorded
  // Mtime of the session file at last load or save; used to detect concurrent writes.
  knownMtime: number | undefined;

  constructor(
    config: Config,
    store: Store,
    listeners: Listeners = {},
    saved?: Saved,
    snapshots?: Snapshots,
  ) {
    this.snapshots = snapshots;
    this.config = config;
    this.store = store;
    this.listeners = listeners;
    this.saved = saved ?? {
      version: 1,
      id: newId(),
      folder: store.root,
      title: "",
      created: stamp(),
      updated: stamp(),
      turns: 0,
      messages: [],
    };
    this.knownMtime = store.mtime(this.saved.id);
    this.changes = this.saved.changes ??= [];
    this.conversation = {
      messages: this.saved.messages,
      files: new Map(),
      coding: this.saved.coding,
      unverified: saved && store.loadUnverified(saved.id),
      save: () => this.save(),
    };
    this.kept = this.conversation.unverified;
  }
  get busy() {
    return !!this.running;
  }
  save() {
    // Hidden reasoning and raw replies are never needed to go on.
    const messages = this.conversation.messages.map(({ role, parts, finish }) => ({
      role,
      finish,
      parts: parts.filter((p) => p.type !== "reasoning"),
    }));
    // Detect concurrent writes: if another process saved since we last loaded, refuse.
    const currentMtime = this.store.mtime(this.saved.id);
    if (
      this.knownMtime !== undefined &&
      currentMtime !== undefined &&
      currentMtime !== this.knownMtime
    ) {
      throw new Error("session modified by another instance of Keel — reload to continue");
    }
    this.saved.updated = stamp();
    if (this.kept !== this.conversation.unverified)
      this.store.saveUnverified(this.saved.id, (this.kept = this.conversation.unverified));
    this.store.save({
      ...this.saved,
      coding: this.conversation.coding && { ...this.conversation.coding, graph: undefined },
      messages,
    });
    const newMtime = this.store.mtime(this.saved.id);
    if (newMtime !== undefined) this.knownMtime = newMtime;
  }

  // Update in-memory state from a freshly loaded Saved (while idle).
  reloadFrom(newSaved: Saved) {
    const msgs = this.conversation.messages;
    msgs.splice(0, msgs.length, ...newSaved.messages);
    this.saved.title = newSaved.title;
    this.saved.updated = newSaved.updated;
    this.saved.turns = newSaved.turns;
    this.saved.coding = newSaved.coding;
    this.conversation.coding = newSaved.coding;
    this.changes.splice(0, this.changes.length, ...(newSaved.changes ?? []));
    // Reload the unverified state so checks run against the current snapshot.
    const unverified = this.store.loadUnverified(newSaved.id);
    this.conversation.unverified = unverified;
    this.kept = unverified;
    this.knownMtime = this.store.mtime(newSaved.id);
  }
  // Something the model should hear with your next message.
  tell(news: string) {
    this.news += `(${news})\n\n`;
  }
  // Undefined when there is nothing to compare, for example outside Git.
  private look() {
    return this.snapshots?.take().catch((e: Error) => {
      console.error("could not take a snapshot: " + e.message);
      return undefined;
    });
  }
  async send(text: string): Promise<Turn> {
    if (this.running) throw Error("still working on the last message");
    const controller = (this.running = new AbortController());
    const sendStartMs = Date.now();
    this.pausedMs = 0;
    let usageRecorded = false;
    this.saved.title ||= text.trim().split("\n")[0].slice(0, 80);
    this.saved.turns++;
    try {
      const { model, features, steps, options } = this.config;
      if (this.missed) this.missed = "earlier";
      const before = await this.look();
      const request = this.news + text;
      this.news = "";
      this.conversation.opened = false;
      // Edits in a nested repository are not in a snapshot, but still need checking.
      const inside = async () =>
        (before && (await this.snapshots?.nested().catch(() => undefined))) ||
        new Map<string, string>();
      const nested = await inside();
      const moved = async () => {
        const now = await inside();
        return [...new Set([...nested.keys(), ...now.keys()])].filter(
          (folder) => nested.get(folder) !== now.get(folder),
        );
      };
      let turn: Turn;
      let after: string | undefined;
      let change: Change | undefined;
      try {
        turn = await execute(adapterFor(features, model), request, steps, features, {
          ...options,
          ...this.listeners,
          conversation: this.conversation,
          signal: controller.signal,
          changed: before
            ? async () => (await this.look()) !== before || (await moved()).length > 0
            : undefined,
        });
      } finally {
        // Stopped before the loop began, so the model has yet to hear this.
        if (!this.conversation.opened) {
          this.conversation.messages.push(say("user", request));
          this.save();
        }
        // Even a stopped message may have changed files.
        after = before && (await this.look());
        if (this.snapshots && !after) {
          this.missed = "last";
          console.error("no undo for this message");
        }
        if (before && after && before !== after) {
          change = { before, after, request: text.slice(0, 200) };
          this.changes.push(change);
          this.save();
        }
      }
      turn.change = change;
      turn.nested = await moved();
      this.spent.requests += turn.usage.steps;
      this.spent.input += turn.usage.input_tokens;
      this.spent.output += turn.usage.output_tokens;
      // A provider that reports nothing leaves all counters at 0 despite real requests.
      const mainModelCalled = turn.usage.steps > 0;
      const hasMainTokenData =
        !mainModelCalled || turn.usage.input_tokens > 0 || turn.usage.output_tokens > 0;
      // partial = main model ran but didn't report counts; row is marked so the UI can annotate it.
      const partial = !hasMainTokenData;
      // Reviewer tokens are stored regardless: if the main model is silent, the reviewer's count
      // is still real data; the partial flag tells the UI that the total may undercount.
      const reviewerInput = turn.graph?.reviews?.input_tokens ?? 0;
      const reviewerOutput = turn.graph?.reviews?.output_tokens ?? 0;
      const totalInput = hasMainTokenData
        ? turn.usage.input_tokens + reviewerInput
        : reviewerInput || null;
      const totalOutput = hasMainTokenData
        ? turn.usage.output_tokens + reviewerOutput
        : reviewerOutput || null;
      appendUsage({
        at: new Date().toISOString(),
        input: totalInput,
        output: totalOutput,
        cacheRead: hasMainTokenData ? turn.usage.cache_read_tokens : null,
        cacheWrite: hasMainTokenData ? turn.usage.cache_write_tokens : null,
        model: this.config.model,
        partial,
        sessionId: this.saved.id,
        steps: turn.usage.steps,
        durationMs: Math.max(0, Date.now() - sendStartMs - this.pausedMs),
      });
      usageRecorded = true;
      return turn;
    } finally {
      // If execute() threw an unexpected exception, record null so the turn isn't silently lost.
      if (!usageRecorded)
        appendUsage({
          at: new Date().toISOString(),
          input: null,
          output: null,
          cacheRead: null,
          cacheWrite: null,
          model: this.config.model,
          partial: true,
          sessionId: this.saved.id,
          durationMs: Math.max(0, Date.now() - sendStartMs - this.pausedMs),
        });
      this.running = undefined;
    }
  }
  interrupt() {
    this.running?.abort(new Halt("cancelled"));
    return this.busy;
  }
}
