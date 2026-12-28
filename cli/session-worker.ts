// Worker process for one Keel session.
// Spawned by server.ts via child_process.fork() — one process per open session.
// The worker changes its cwd to the session's project folder so that every tool
// that calls process.cwd() (tools.ts, features/workspace.ts, etc.) gets the right path.
//
// IPC protocol (parent → worker):
//   {type:"send",    text}
//   {type:"permission", promptId, allow, always?, message?}
//   {type:"interrupt"}
//   {type:"undo"}
//   {type:"redo"}
//   {type:"diff",    all?}
//
// IPC protocol (worker → parent):
//   {type:"ready",   id}             — session opened, id assigned
//   {type:"busy",    value}          — chat.busy changed
//   {type:"message", role, parts}    — new message
//   {type:"thinking",value}          — model thinking start/stop
//   {type:"permission_request", id, question}  — guard asking
//   {type:"turn_end", ...}           — turn finished
//   {type:"error",   message}        — unhandled error
//   {type:"undo_result", ok, files?, error?}
//   {type:"redo_result", ok, files?, error?}
//   {type:"diff_result", diff}
//   {type:"session_updated"}         — disk reload for external edits

import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { Chat } from "./chat.ts";
import { loadConfig, loadSettings } from "./config.ts";
import { Guard, KEEL_ENV, readable, type Answer, type Question } from "./guard.ts";
import { HookRunner } from "./hooks.ts";
import { apiKeyForConnection } from "./models.ts";
import { Snapshots } from "./snapshots.ts";
import { Toolbox } from "./toolbox.ts";
import { Store } from "./store.ts";

type InitMsg = {
  type: "init";
  folder: string;
  sessionId?: string;
  keelHome: string;
  env: Record<string, string | undefined>;
};

type InMsg =
  | InitMsg
  | { type: "send"; text: string }
  | { type: "permission"; promptId: string; allow: boolean; always?: boolean; message?: string }
  | { type: "interrupt" }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "diff"; all?: boolean }
  | { type: "check_reload" }
  | { type: "set_model"; model: string; connection?: string; baseUrl?: string };

function emit(msg: object) {
  process.send?.(msg);
}

async function init(msg: InitMsg) {
  // Switch cwd to the session's folder so process.cwd() is correct for all tools.
  process.chdir(msg.folder);

  // Restore only the env vars the worker needs; prune secrets not in passEnv.
  for (const [k, v] of Object.entries(msg.env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (msg.keelHome) process.env.KEEL_HOME = msg.keelHome;

  const store = new Store(msg.folder);
  const settings = loadSettings(store);
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of KEEL_ENV) if (!settings.permissions.passEnv?.includes(name)) delete env[name];

  const config = loadConfig(store);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "keel-sess-"));

  const pendingPermissions = new Map<
    string,
    { question: Question; resolve: (a: Answer) => void; pauseStart: number }
  >();
  let permCounter = 0;
  // Forward reference so the ask() abort handler can pause the timer even though
  // ask() is defined before chat is constructed.
  const chatRef: { current: Chat | undefined } = { current: undefined };

  const ask = (q: Question, signal?: AbortSignal): Promise<Answer> => {
    const id = "p" + ++permCounter;
    emit({ type: "permission_request", id, question: q });
    return new Promise<Answer>((resolve, reject) => {
      pendingPermissions.set(id, { question: q, resolve, pauseStart: Date.now() });
      signal?.addEventListener("abort", () => {
        const entry = pendingPermissions.get(id);
        if (entry) {
          chatRef.current?.addPausedMs(Date.now() - entry.pauseStart);
          pendingPermissions.delete(id);
        }
        reject(signal.reason);
      });
    });
  };

  const guard = new Guard(store.root, settings.permissions, env, scratch, ask);
  const toolbox = new Toolbox(guard);
  if (settings.web) toolbox.addWeb(config.options.connection === "claude-code");
  await toolbox.connect(
    settings.mcpServers,
    env,
    (msg) => process.stderr.write("[mcp] " + msg + "\n"),
    process.env,
  );

  const globalHooks = settings.hooks ?? [];
  const projectHooks = config.options.hookDefs ?? [];
  const toolHooks =
    globalHooks.length || projectHooks.length
      ? new HookRunner(globalHooks, projectHooks, {
          root: store.root,
          approvalPath: projectHooks.length ? store.file("approved-hooks") : undefined,
          scratch,
          sandboxed: guard.sandboxed,
        })
      : undefined;

  const snapshots = Snapshots.open(store.root, store.file("snapshots"));
  const saved = msg.sessionId ? store.load(msg.sessionId) : undefined;

  // Restore the model choice the user made in a previous open of this session.
  // All three parts (model, connection, baseUrl) must move together so the
  // worker never falls back to the folder profile's service.
  let restoredConnection: import("../connections.ts").ConnectionName | undefined;
  if (saved?.model) {
    process.env.MODEL = saved.model;
    if (saved.baseUrl) process.env.BASE_URL = saved.baseUrl;
    else delete process.env.BASE_URL;
    if (saved.connection) {
      restoredConnection = saved.connection as import("../connections.ts").ConnectionName;
      const apiKey = apiKeyForConnection(restoredConnection, process.env, saved.baseUrl);
      if (apiKey !== undefined) process.env.API_KEY = apiKey;
      else delete process.env.API_KEY;
    }
  }

  const sessionOptions = {
    ...config.options,
    guard,
    extra: toolbox,
    toolHooks,
    ...(restoredConnection ? { connection: restoredConnection } : {}),
  };
  const sessionConfig = {
    ...config,
    ...(saved?.model ? { model: saved.model } : {}),
    options: sessionOptions,
  };

  const listeners = {
    onMessage: (m: import("../messages.ts").Message) => {
      emit({
        type: "message",
        role: m.role,
        ...(m.internal ? { internal: true } : {}),
        parts: m.parts.filter((p) => p.type !== "reasoning"),
      });
    },
    hooks: [
      (sig: import("../features/lifecycle.ts").Signal) => {
        if (sig.phase === "before_model") emit({ type: "thinking", value: true });
        else if (sig.phase === "after_model" || sig.phase === "finish")
          emit({ type: "thinking", value: false });
      },
    ],
  };

  const chat = new Chat(sessionConfig, store, listeners, saved, snapshots);
  chatRef.current = chat;
  let undone: import("./store.ts").Change[] = [];

  // For new sessions (no prior saved data), persist immediately so the
  // history endpoint can serve the empty message list right after creation.
  if (!msg.sessionId) chat.save();

  emit({ type: "ready", id: chat.saved.id });

  // Handle external disk edits (checked when parent sends "open").
  function reloadIfNeeded() {
    if (!chat.busy) {
      const currentMtime = chat.store.mtime(chat.saved.id);
      if (currentMtime !== undefined && currentMtime !== chat.knownMtime) {
        try {
          const newSaved = chat.store.load(chat.saved.id);
          chat.reloadFrom(newSaved);
          undone = [];
          emit({ type: "session_updated" });
        } catch {}
      }
    }
  }

  process.on("message", async (raw: unknown) => {
    const msg = raw as InMsg;

    if (msg.type === "check_reload") {
      reloadIfNeeded();
      return;
    }

    if (msg.type === "send") {
      undone = [];
      emit({ type: "busy", value: true });
      try {
        const turn = await chat.send(msg.text);
        const diff =
          turn.change && snapshots
            ? await snapshots.diff(turn.change.before, turn.change.after, true).catch(() => "")
            : "";
        emit({
          type: "turn_end",
          termination: turn.termination,
          verification: turn.verification,
          diff: diff ? readable(diff.trimEnd()) : undefined,
          skipped: snapshots?.skipped ?? [],
          nested: turn.nested ?? [],
          sessions: Store.listAll(),
        });
      } catch (e) {
        emit({ type: "error", message: (e as Error).message });
        emit({ type: "turn_end", termination: "error", sessions: Store.listAll() });
      } finally {
        emit({ type: "busy", value: false });
      }
      return;
    }

    if (msg.type === "permission") {
      const entry = pendingPermissions.get(msg.promptId);
      if (!entry) return;
      pendingPermissions.delete(msg.promptId);
      // Credit the time the user spent reading and answering the prompt so it
      // doesn't inflate the session's working-time metric.
      chat.addPausedMs(Date.now() - entry.pauseStart);
      const answer: Answer = msg.allow
        ? { allow: true, always: msg.always }
        : { allow: false, message: msg.message };
      entry.resolve(answer);
      return;
    }

    if (msg.type === "interrupt") {
      chat.interrupt();
      return;
    }

    if (msg.type === "undo" || msg.type === "redo") {
      if (chat.busy) {
        emit({
          type: msg.type === "undo" ? "undo_result" : "redo_result",
          ok: false,
          error: "session is busy",
        });
        return;
      }
      if (!snapshots) {
        emit({
          type: msg.type === "undo" ? "undo_result" : "redo_result",
          ok: false,
          error: "no git repository",
        });
        return;
      }
      const list = msg.type === "undo" ? chat.changes : undone;
      const change = list.at(-1);
      if (!change) {
        emit({
          type: msg.type === "undo" ? "undo_result" : "redo_result",
          ok: false,
          error: "nothing to " + msg.type,
        });
        return;
      }
      try {
        const { files, edited } =
          msg.type === "undo"
            ? await snapshots.restore(change.before, change.after)
            : await snapshots.restore(change.after, change.before);
        if (edited.length) {
          emit({
            type: msg.type === "undo" ? "undo_result" : "redo_result",
            ok: false,
            error: "files changed since: " + edited.join(", "),
          });
          return;
        }
        list.pop();
        const target = msg.type === "undo" ? undone : chat.changes;
        target.push(change);
        try {
          chat.save();
        } catch (saveErr) {
          // chat.save() failed (e.g. mtime conflict). Roll back in-memory and workspace changes.
          target.pop();
          list.push(change);
          await (msg.type === "undo"
            ? snapshots.restore(change.after, change.before)
            : snapshots.restore(change.before, change.after)
          ).catch(() => {});
          emit({
            type: msg.type === "undo" ? "undo_result" : "redo_result",
            ok: false,
            error: (saveErr as Error).message,
          });
          return;
        }
        chat.tell(
          `The developer ${msg.type === "undo" ? "undid" : "brought back"} the file changes made for: ${JSON.stringify(change.request)}`,
        );
        emit({ type: msg.type === "undo" ? "undo_result" : "redo_result", ok: true, files });
      } catch (e) {
        emit({
          type: msg.type === "undo" ? "undo_result" : "redo_result",
          ok: false,
          error: (e as Error).message,
        });
      }
      return;
    }

    if (msg.type === "diff") {
      if (!snapshots) {
        emit({ type: "diff_result", diff: "" });
        return;
      }
      const change = msg.all ? chat.changes[0] : chat.changes.at(-1);
      const last = chat.changes.at(-1);
      if (!change || !last) {
        emit({ type: "diff_result", diff: "" });
        return;
      }
      const diff = await snapshots.diff(change.before, last.after).catch(() => "");
      emit({ type: "diff_result", diff: readable(diff) });
      return;
    }

    if (msg.type === "set_model") {
      if (chat.busy) {
        emit({ type: "model_set", ok: false, error: "session is busy" });
        return;
      }
      try {
        const conn =
          (msg.connection as import("../connections.ts").ConnectionName | undefined) ??
          chat.config.options.connection;

        // Route the API key by destination so each service gets its own key and no
        // key leaks to a different service or to the commands/hooks the model runs.
        const apiKey = apiKeyForConnection(
          conn as import("../connections.ts").ConnectionName | "openrouter",
          process.env,
          msg.baseUrl,
        );
        if (apiKey !== undefined) process.env.API_KEY = apiKey;
        else delete process.env.API_KEY;

        process.env.MODEL = msg.model;
        if (msg.baseUrl) process.env.BASE_URL = msg.baseUrl;
        else delete process.env.BASE_URL;

        // Clear per-model options that don't carry across connections.
        delete process.env.EFFORT;
        delete process.env.CONTEXT_WINDOW;

        // Update the connection in chat config (determines which wire is used).
        chat.config = {
          ...chat.config,
          model: msg.model,
          options: {
            ...chat.config.options,
            connection: conn,
          },
        };
        // Persist model/connection/baseUrl together so all three are restored on reopen.
        (chat.saved as import("./store.ts").Saved).model = msg.model;
        (chat.saved as import("./store.ts").Saved).connection = conn;
        (chat.saved as import("./store.ts").Saved).baseUrl = msg.baseUrl;
        chat.save();
        emit({ type: "model_set", ok: true, model: msg.model });
      } catch (e) {
        emit({ type: "model_set", ok: false, error: (e as Error).message });
      }
      return;
    }
  });

  // Initial reload check (simulates what the parent does on SSE connect).
  reloadIfNeeded();
}

process.on("message", (raw: unknown) => {
  const msg = raw as { type: string };
  if (msg.type === "init") {
    init(msg as InitMsg).catch((e) => {
      process.send?.({ type: "error", message: (e as Error).message });
      process.exit(1);
    });
  }
});
