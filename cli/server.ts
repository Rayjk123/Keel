// Local HTTP server for the Keel web UI.
// Listens only on 127.0.0.1 to prevent other devices from connecting.
// CSRF protection: random token required on all state-changing requests,
// and the Origin header must match the server's own origin.
// DNS rebinding protection: Host header must be 127.0.0.1:<port>.
// Each session runs in its own child process (session-worker.ts) so that
// process.cwd() is correct for every tool call regardless of which project
// folder the session belongs to.

import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, loadSettings } from "./config.ts";
import { KEEL_ENV, type Question } from "./guard.ts";
import { detectConnections, readFolderModel, saveFolderModel } from "./models.ts";
import { loadPersonal, savePersonal } from "./personal.ts";
import { defaults as keelDefaults } from "./setup.ts";
import { readSessionStats, readUsageBuckets, Store } from "./store.ts";

// A live session: one child process per open session.
export type ServerSession = {
  // Child process running session-worker.ts.
  child: import("node:child_process").ChildProcess;
  // The session ID (assigned by the worker on "ready").
  id: string;
  // Session folder (may differ from the server's cwd).
  folder: string;
  // HTTP SSE clients subscribed to this session.
  clients: Set<ServerResponse>;
  // Permission prompts the worker is waiting on.
  // Stored here so a reconnecting client gets a replay.
  pendingPermissions: Map<string, { question: Question }>;
  // Whether the agent is currently running.
  busy: boolean;
  // Pending one-shot IPC replies: resolve/reject keyed by request type.
  pending: {
    undo?: { resolve: (r: { ok: boolean; files?: string[]; error?: string }) => void };
    redo?: { resolve: (r: { ok: boolean; files?: string[]; error?: string }) => void };
    diff?: { resolve: (diff: string) => void };
    setModel?: { resolve: (r: { ok: boolean; model?: string; error?: string }) => void };
  };
  // Current model (updated when worker confirms set_model).
  model?: string;
  // Last known mtime of the session file (checked on SSE reconnect to detect external edits).
  knownMtime?: number;
};

function sse(res: ServerResponse, event: object) {
  if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function broadcast(clients: Set<ServerResponse>, event: object) {
  for (const c of clients) sse(c, event);
}

const MAX_BODY = 1 * 1024 * 1024; // 1 MiB
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk;
      if (body.length > MAX_BODY) {
        req.destroy();
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, data: unknown, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-cache" });
  res.end(body);
}

function notFound(res: ServerResponse) {
  json(res, { error: "not found" }, 404);
}

function forbidden(res: ServerResponse) {
  json(res, { error: "forbidden" }, 403);
}

// ID of a session within the store (also used as a key in our map).
// A "new" session does not exist in the store yet; we create a Chat and
// add it to the map once the first message is sent.
function validateFolder(folder: string): string {
  if (!path.isAbsolute(folder)) throw new Error("folder must be an absolute path");
  try {
    const real = fs.realpathSync(folder);
    if (!fs.statSync(real).isDirectory()) throw new Error("not a directory: " + real);
    return real;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw Object.assign(new Error("This session's folder no longer exists: " + folder), {
        folderMissing: true,
        missingFolder: folder,
      });
    }
    throw e;
  }
}

export async function startServer(
  cwd: string,
  opts: { testMode?: boolean } = {},
): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  const testMode = opts.testMode ?? false;
  const store = new Store(cwd);
  const settings = loadSettings(store);
  const env = { ...process.env };
  for (const name of KEEL_ENV) if (!settings.permissions.passEnv?.includes(name)) delete env[name];

  // Load config once at startup — validates the profile and resolves the model name.
  const config = loadConfig(store);

  const token = randomBytes(16).toString("hex");
  const active = new Map<string, ServerSession>();

  // Kill all worker processes when the server exits (including Ctrl-C / SIGTERM).
  const onExit = () => {
    for (const sess of active.values()) {
      try {
        sess.child.kill();
      } catch {}
    }
  };
  process.on("exit", onExit);
  process.once("SIGINT", () => {
    onExit();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    onExit();
    process.exit(0);
  });
  // Serve the bundled UI HTML.
  const uiPath = path.resolve(fileURLToPath(import.meta.url), "../../ui/index.html");
  const markdownPath = path.resolve(fileURLToPath(import.meta.url), "../../ui/markdown.ts");
  const markedUmdPath = path.resolve(fileURLToPath(import.meta.url), "../../ui/marked.umd.js");
  const uiHtml = (): { html: string; nonce: string } => {
    const src = fs.readFileSync(uiPath, "utf8");
    const nonce = randomBytes(16).toString("base64url");
    // Inject token and per-request nonce so the CSP matches the script tags.
    const html = src.replace("__KEEL_TOKEN__", token).replace(/__KEEL_NONCE__/g, nonce);
    return { html, nonce };
  };

  // DNS-rebinding protection: reject requests with a Host that is not ours.
  // A browser under DNS-rebinding attack sends the attacker's domain as Host.
  function hostOk(req: IncomingMessage): boolean {
    const h = req.headers.host ?? "";
    return h === `127.0.0.1:${port}`;
  }

  // Cross-site request protection: Origin (or Referer fallback) must match.
  function originOk(req: IncomingMessage): boolean {
    const h = req.headers.origin ?? req.headers.referer ?? "";
    return !h || h === origin || h.startsWith(origin + "/");
  }

  // POST/state-changing token check (header).
  function tokenOk(req: IncomingMessage): boolean {
    return req.headers["x-keel-token"] === token; // hyphenated: bracket notation required
  }

  // GET token check (URL query param — custom headers can't be set on EventSource or simple fetches).
  function tokenOkGet(url: URL): boolean {
    return url.searchParams.get("token") === token;
  }

  function getSession(id: string): ServerSession | undefined {
    return active.get(id);
  }

  // Tracks in-flight openSession calls so concurrent requests for the same ID
  // share one result instead of spawning duplicate workers.
  const opening = new Map<string, Promise<ServerSession>>();

  // Absolute path to the session worker script.
  const workerPath = path.resolve(fileURLToPath(import.meta.url), "../session-worker.ts");

  async function openSession(
    sessionId: string | undefined,
    newFolder?: string,
  ): Promise<ServerSession> {
    if (sessionId) {
      const existing = active.get(sessionId);
      if (existing) return existing;
      const inFlight = opening.get(sessionId);
      if (inFlight) return inFlight;
    }

    // Determine which folder this session lives in.
    let sessFolder: string;
    if (sessionId) {
      const folder = Store.findFolder(sessionId);
      if (!folder) throw new Error("session not found: " + sessionId);
      sessFolder = validateFolder(folder);
    } else if (newFolder) {
      sessFolder = validateFolder(newFolder);
    } else {
      sessFolder = store.root;
    }

    const work = (async () => {
      const clients = new Set<ServerResponse>();
      const pendingPermissions = new Map<string, { question: Question }>();

      // Spawn a worker process for this session. It will process.chdir(sessFolder)
      // so all tool calls (workspace.ts, verifier.ts, tools.ts) use the right cwd.
      const child = fork(workerPath, [], { stdio: ["pipe", "pipe", "pipe", "ipc"] });

      // Forward worker stderr to our stderr for visibility.
      child.stderr?.on("data", (d: Buffer) => process.stderr.write(d));

      const sess: ServerSession = {
        child,
        id: "",
        folder: sessFolder,
        clients,
        pendingPermissions,
        busy: false,
        pending: {},
      };

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("session worker did not respond in time")),
          30_000,
        );
        child.on("message", (raw: unknown) => {
          const msg = raw as { type: string; [k: string]: unknown };

          if (msg.type === "ready") {
            clearTimeout(timer);
            const id = msg.id as string;
            sess.id = id;
            sess.knownMtime = Store.mtimeById(id);
            active.set(id, sess);
            resolve();
            return;
          }

          if (msg.type === "error" && !sess.id) {
            clearTimeout(timer);
            reject(new Error(msg.message as string));
            return;
          }

          // Forward all subsequent events to SSE clients.
          if (msg.type === "message" || msg.type === "thinking") {
            broadcast(clients, msg);
            return;
          }

          if (msg.type === "turn_end") {
            sess.busy = false;
            broadcast(clients, msg);
            return;
          }

          if (msg.type === "busy") {
            sess.busy = msg.value as boolean;
            return;
          }

          if (msg.type === "permission_request") {
            const id = msg.id as string;
            pendingPermissions.set(id, { question: msg.question as Question });
            broadcast(clients, { type: "permission", id, question: msg.question });
            return;
          }

          if (msg.type === "session_updated") {
            sess.knownMtime = Store.mtimeById(sess.id);
            broadcast(clients, { type: "session_updated" });
            return;
          }

          if (msg.type === "error") {
            broadcast(clients, { type: "error", message: msg.message });
            return;
          }

          if (msg.type === "undo_result") {
            sess.pending.undo?.resolve(
              msg as unknown as { ok: boolean; files?: string[]; error?: string },
            );
            delete sess.pending.undo;
            return;
          }

          if (msg.type === "redo_result") {
            sess.pending.redo?.resolve(
              msg as unknown as { ok: boolean; files?: string[]; error?: string },
            );
            delete sess.pending.redo;
            return;
          }

          if (msg.type === "diff_result") {
            sess.pending.diff?.resolve(msg.diff as string);
            delete sess.pending.diff;
            return;
          }

          if (msg.type === "model_set") {
            if (msg.ok) {
              sess.model = msg.model as string;
              broadcast(clients, { type: "model_changed", model: msg.model });
            }
            sess.pending.setModel?.resolve(
              msg as unknown as { ok: boolean; model?: string; error?: string },
            );
            delete sess.pending.setModel;
            return;
          }
        });

        child.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });

        child.on("exit", (code, signal) => {
          const wasOpen = !!sess.id;
          if (sess.id) active.delete(sess.id);
          opening.delete(sess.id || (sessionId ?? ""));
          if (!wasOpen) {
            // Worker crashed before sending "ready" — fail the openSession() promise.
            clearTimeout(timer);
            reject(new Error("session worker exited with code " + (code ?? signal)));
            return;
          }
          // Broadcast an error for unexpected exits: nonzero exit code, or a signal
          // other than SIGTERM (which is the clean-shutdown path from close()).
          const unexpected =
            (code !== null && code !== 0) || (signal !== null && signal !== "SIGTERM");
          // Resolve any in-flight pending promises so their HTTP connections close.
          const exitError = "session stopped unexpectedly";
          for (const key of ["undo", "redo", "setModel"] as const) {
            const p = sess.pending[key];
            if (p) {
              sess.pending[key] = undefined;
              (p as { resolve: (r: { ok: boolean; error: string }) => void }).resolve({
                ok: false,
                error: exitError,
              });
            }
          }
          if (sess.pending.diff) {
            sess.pending.diff.resolve("");
            sess.pending.diff = undefined;
          }
          if (unexpected) {
            sess.busy = false;
            broadcast(sess.clients, {
              type: "error",
              message:
                "Session stopped unexpectedly" +
                (code !== null ? " (exit " + code + ")" : signal ? " (" + signal + ")" : "") +
                ". Reopen the session to continue.",
            });
          }
        });

        // Send init message to worker.
        child.send({
          type: "init",
          folder: sessFolder,
          sessionId,
          keelHome: process.env.KEEL_HOME ?? "",
          env: { ...process.env },
        });
      });

      return sess;
    })();

    // Register this in-flight promise so concurrent requests for the same id wait on it.
    if (sessionId) {
      opening.set(sessionId, work);
      work.finally(() => opening.delete(sessionId));
    }
    return work;
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");

    // DNS rebinding protection: reject any request whose Host is not ours.
    if (!hostOk(req)) return forbidden(res);

    const url = new URL(req.url ?? "/", origin);
    const method = req.method ?? "GET";
    const parts = url.pathname.split("/").filter(Boolean);

    // Serve UI.
    if (method === "GET" && parts.length === 0) {
      const { html, nonce } = uiHtml();
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'`,
      });
      res.end(html);
      return;
    }

    // Serve the markdown renderer as a plain browser script.
    // Prepend the vendored marked UMD bundle (sets window.marked), then strip
    // TypeScript syntax from markdown.ts so it runs as a plain browser script.
    if (method === "GET" && url.pathname === "/markdown.js") {
      const umd = fs.readFileSync(markedUmdPath, "utf8");
      const src = fs.readFileSync(markdownPath, "utf8");
      // Strip TypeScript syntax so the file runs as a plain browser script.
      // Rules are ordered: imports → exports → params → return types → array types.
      const stripped = src
        // Remove ES module import lines (marked is provided by the UMD bundle).
        .replace(/^import\s+.*\n/gm, "")
        // Remove export keyword from function declarations.
        .replace(/^export function /gm, "function ")
        // Strip single-parameter type annotations: (name: Type) or (name: Type[]).
        // NOTE: markdown.ts must use only single-parameter typed functions; multi-
        // parameter type annotations are not stripped and would break the browser script.
        .replace(/\((\w+): \w+(?:\[\])?\)/g, "($1)")
        // Strip return type annotations: ): Type { or ): Type[] {
        .replace(/\): \w+(?:\[\])?(\s*)\{/g, ")$1{")
        // Strip typed array variable declarations: const/let name: Type[]
        .replace(/\b(const|let) (\w+): \w+\[\]/g, "$1 $2")
        // Strip typed object-array declarations: const/let name: { ... }[]
        .replace(/\b(const|let) (\w+): \{[^}]+\}\[\]/g, "$1 $2");
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(umd + "\n" + stripped);
      return;
    }

    // All /api/* requests require matching Origin.
    if (!originOk(req)) return forbidden(res);

    // GET /api/sessions/search?q=<query> — keyword search across all saved sessions.
    if (
      method === "GET" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts[2] === "search" &&
      parts.length === 3
    ) {
      if (!tokenOkGet(url)) return forbidden(res);
      const q = url.searchParams.get("q") ?? "";
      return json(res, { results: Store.search(q) });
    }

    // GET /api/status — project name, model, session list (all projects), known folders.
    if (method === "GET" && parts[0] === "api" && parts[1] === "status" && parts.length === 2) {
      if (!tokenOkGet(url)) return forbidden(res);
      const sessions = Store.listAll();
      // Distinct folders that already have sessions, plus the current folder.
      const folders = [...new Set([store.root, ...sessions.map((s) => s.folder)])];
      return json(res, {
        project: path.basename(store.root),
        model: config.model,
        folder: store.root,
        sessions,
        folders,
      });
    }

    // GET /api/sessions/:id/history — load saved messages without opening a session.
    if (
      method === "GET" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts[3] === "history" &&
      parts.length === 4
    ) {
      if (!tokenOkGet(url)) return forbidden(res);
      const id = parts[2];
      // History is always read from disk — the worker saves to the store after every turn.
      try {
        const folder = Store.findFolder(id);
        const sessStore = folder ? new Store(validateFolder(folder)) : store;
        const saved = sessStore.load(id);
        const liveModel = active.get(id)?.model;
        const folderProfile = readFolderModel(sessStore);
        const folderModel = folderProfile?.model;
        return json(res, {
          title: saved.title,
          folder: saved.folder,
          model: liveModel ?? saved.model ?? folderModel,
          connection: saved.connection ?? folderProfile?.connection,
          baseUrl: saved.baseUrl ?? folderProfile?.baseUrl,
          messages: saved.messages.map((m) => ({
            role: m.role,
            ...(m.internal ? { internal: true } : {}),
            parts: m.parts.filter((p) => p.type !== "reasoning"),
          })),
        });
      } catch (e) {
        // If the original project folder is gone, still serve the history (read-only).
        if ((e as { folderMissing?: boolean }).folderMissing) {
          const saved = Store.loadRaw(id);
          if (saved) {
            return json(res, {
              title: saved.title,
              folderMissing: true,
              folder: saved.folder,
              messages: saved.messages.map((m) => ({
                role: m.role,
                ...(m.internal ? { internal: true } : {}),
                parts: m.parts.filter((p) => p.type !== "reasoning"),
              })),
            });
          }
        }
        return notFound(res);
      }
    }

    // GET /api/sessions/:id/events — SSE stream.
    if (
      method === "GET" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts[3] === "events" &&
      parts.length === 4
    ) {
      if (!tokenOkGet(url)) return forbidden(res);
      const id = parts[2];
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("\n");

      let sess = active.get(id);
      if (!sess) {
        // Open the existing session in a new worker.
        try {
          sess = await openSession(id);
        } catch (e) {
          const err = e as { folderMissing?: boolean; missingFolder?: string };
          const message = err.folderMissing
            ? "This session's folder no longer exists: " + (err.missingFolder ?? "unknown")
            : "session not found";
          sse(res, { type: "error", message });
          res.end();
          return;
        }
      }
      sess.clients.add(res);
      sse(res, { type: "connected", busy: sess.busy });
      // Re-send any permission prompts the agent is waiting on, so a reconnecting
      // client does not leave the agent stuck with no one to ask.
      for (const [permId, { question }] of sess.pendingPermissions) {
        sse(res, { type: "permission", id: permId, question });
      }
      // Check for external disk edits (e.g. the terminal wrote to this session).
      // Compare mtime inline — avoids an IPC round-trip that can be slow under load.
      // Still send check_reload so the worker reloads its in-memory chat state.
      if (!sess.busy) {
        const currentMtime = Store.mtimeById(sess.id);
        if (currentMtime !== undefined && currentMtime !== sess.knownMtime) {
          sess.knownMtime = currentMtime;
          broadcast(sess.clients, { type: "session_updated" });
        }
        sess.child.send({ type: "check_reload" });
      }
      req.on("close", () => sess!.clients.delete(res));
      return;
    }

    // POST /api/sessions — start a new session.
    if (method === "POST" && parts[0] === "api" && parts[1] === "sessions" && parts.length === 2) {
      if (!tokenOk(req)) return forbidden(res);
      let body: { folder?: string } = {};
      try {
        body = JSON.parse(await readBody(req));
      } catch {}
      const folder = typeof body.folder === "string" ? body.folder : undefined;
      try {
        const sess = await openSession(undefined, folder);
        return json(res, { id: sess.id });
      } catch (e) {
        return json(res, { error: (e as Error).message }, 400);
      }
    }

    // POST /api/sessions/:id/open — open (resume) an existing session.
    if (
      method === "POST" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts[3] === "open" &&
      parts.length === 4
    ) {
      if (!tokenOk(req)) return forbidden(res);
      const id = parts[2];
      try {
        const sess = await openSession(id);
        return json(res, { id: sess.id });
      } catch {
        return notFound(res);
      }
    }

    // POST /api/sessions/:id/send — send a message.
    if (
      method === "POST" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts[3] === "send" &&
      parts.length === 4
    ) {
      if (!tokenOk(req)) return forbidden(res);
      const id = parts[2];
      const sess = getSession(id);
      if (!sess) return notFound(res);
      if (sess.busy) return json(res, { error: "busy" }, 409);
      let body: { text?: string } = {};
      try {
        body = JSON.parse(await readBody(req));
      } catch {}
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) return json(res, { error: "empty message" }, 400);

      // Echo the user message over SSE immediately so the UI shows it at once.
      broadcast(sess.clients, { type: "message", role: "user", parts: [{ type: "text", text }] });

      // Forward to worker; response arrives as turn_end over SSE.
      sess.busy = true;
      sess.child.send({ type: "send", text });
      return json(res, { ok: true });
    }

    // POST /api/sessions/:id/interrupt — stop.
    if (
      method === "POST" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts[3] === "interrupt" &&
      parts.length === 4
    ) {
      if (!tokenOk(req)) return forbidden(res);
      const id = parts[2];
      const sess = getSession(id);
      if (!sess) return notFound(res);
      sess.child.send({ type: "interrupt" });
      return json(res, { ok: true });
    }

    // POST /api/sessions/:id/permission — answer a permission prompt.
    if (
      method === "POST" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts[3] === "permission" &&
      parts.length === 4
    ) {
      if (!tokenOk(req)) return forbidden(res);
      const id = parts[2];
      const sess = getSession(id);
      if (!sess) return notFound(res);
      let body: { promptId?: string; allow?: boolean; always?: boolean; message?: string } = {};
      try {
        body = JSON.parse(await readBody(req));
      } catch {}
      if (!body.promptId || !sess.pendingPermissions.has(body.promptId))
        return json(res, { error: "unknown prompt" }, 404);
      sess.pendingPermissions.delete(body.promptId);
      sess.child.send({
        type: "permission",
        promptId: body.promptId,
        allow: !!body.allow,
        always: body.always,
        message: body.message,
      });
      return json(res, { ok: true });
    }

    // POST /api/sessions/:id/undo and /redo
    if (
      method === "POST" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts.length === 4 &&
      (parts[3] === "undo" || parts[3] === "redo")
    ) {
      if (!tokenOk(req)) return forbidden(res);
      const id = parts[2];
      const sess = getSession(id);
      if (!sess) return notFound(res);
      const name = parts[3] as "undo" | "redo";
      // Guard against concurrent undo/redo: a second request would overwrite the resolver
      // and the first request would never receive a response.
      if (name === "undo" ? sess.pending.undo : sess.pending.redo)
        return json(res, { error: "busy" }, 409);
      const result = await new Promise<{ ok: boolean; files?: string[]; error?: string }>(
        (resolve) => {
          if (name === "undo") sess.pending.undo = { resolve };
          else sess.pending.redo = { resolve };
          sess.child.send({ type: name });
        },
      );
      if (!result.ok)
        return json(res, { error: result.error }, result.error?.includes("busy") ? 409 : 400);
      return json(res, { ok: true, files: result.files });
    }

    // POST /api/sessions/:id/diff
    if (
      method === "POST" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts[3] === "diff" &&
      parts.length === 4
    ) {
      if (!tokenOk(req)) return forbidden(res);
      const id = parts[2];
      const sess = getSession(id);
      if (!sess) return json(res, { diff: "" });
      if (sess.pending.diff) return json(res, { diff: "" }); // concurrent diff guard
      let body: { all?: boolean } = {};
      try {
        body = JSON.parse(await readBody(req));
      } catch {}
      const diff = await new Promise<string>((resolve) => {
        sess.pending.diff = { resolve };
        sess.child.send({ type: "diff", all: body.all });
      });
      return json(res, { diff });
    }

    // GET /api/models?folder=... — available connections + models for the picker.
    if (method === "GET" && parts[0] === "api" && parts[1] === "models" && parts.length === 2) {
      if (!tokenOkGet(url)) return forbidden(res);
      const folderParam = new URL(req.url ?? "", "http://x").searchParams.get("folder");
      const folderPath = folderParam ? validateFolder(folderParam) : store.root;
      const folderStore = new Store(folderPath);
      const [connections, current] = await Promise.all([
        detectConnections(process.env),
        Promise.resolve(readFolderModel(folderStore)),
      ]);
      // defaultModel is the system fallback when no folder profile is set.
      const defaultModel = keelDefaults().model;
      return json(res, { connections, current, defaultModel });
    }

    // GET and POST /api/personal — your personal instructions, and whether a folder uses them.
    if (parts[0] === "api" && parts[1] === "personal" && parts.length === 2) {
      if (method !== "GET" && method !== "POST") return notFound(res);
      if (method === "GET" ? !tokenOkGet(url) : !tokenOk(req)) return forbidden(res);
      try {
        const body = method === "POST" ? JSON.parse(await readBody(req)) : {};
        const folder = method === "POST" ? body.folder : url.searchParams.get("folder");
        const folderStore = new Store(folder ? validateFolder(String(folder)) : store.root);
        return json(
          res,
          method === "POST" ? savePersonal(folderStore, body) : loadPersonal(folderStore),
        );
      } catch (e) {
        const { message, status = 400, more } = e as Error & { status?: number; more?: object };
        return json(res, { error: message, ...more }, status);
      }
    }

    // GET /api/usage?period=daily|hourly&tz=... — aggregated token usage.
    if (method === "GET" && parts[0] === "api" && parts[1] === "usage" && parts.length === 2) {
      if (!tokenOkGet(url)) return forbidden(res);
      const period = url.searchParams.get("period") === "hourly" ? "hourly" : "daily";
      const tz = url.searchParams.get("tz") ?? "UTC";
      return json(res, { buckets: readUsageBuckets(tz, period) });
    }

    // GET /api/sessions/:id/usage — per-session token stats.
    if (
      method === "GET" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts[3] === "usage" &&
      parts.length === 4
    ) {
      if (!tokenOkGet(url)) return forbidden(res);
      const id = parts[2];
      const stats = readSessionStats(id);
      // Count turns that have no usage record. stats.records is one per message;
      // stats.requests is the sum of model API calls across all records (many
      // per message) and must not be used here.
      const saved = Store.loadRaw(id);
      const untrackedTurns = Math.max(0, (saved?.turns ?? 0) - stats.records);
      return json(res, { ...stats, untrackedTurns });
    }

    // POST /api/sessions/:id/model — switch model for a live session.
    if (
      method === "POST" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts[3] === "model" &&
      parts.length === 4
    ) {
      if (!tokenOk(req)) return forbidden(res);
      const id = parts[2];
      const body = JSON.parse(await readBody(req)) as {
        model: string;
        connection: string;
        baseUrl?: string;
        saveToFolder?: boolean;
      };
      if (!body.model) return json(res, { error: "model is required" }, 400);
      // Look up the live session first — needed for busy check and folder.
      const sess = getSession(id);
      if (sess?.busy) return json(res, { error: "session is busy — wait for it to finish" }, 409);
      if (sess?.pending.setModel) return json(res, { error: "already switching model" }, 409);
      // Save to folder profile if requested; use the session's own folder only.
      if (body.saveToFolder) {
        if (!sess)
          return json(
            res,
            { error: "no live session — open it before saving the model to its folder" },
            409,
          );
        try {
          const folderStore = new Store(sess.folder);
          saveFolderModel(folderStore, {
            model: body.model,
            connection: (body.connection as import("../connections.ts").ConnectionName) ?? "openai",
            baseUrl: body.baseUrl,
          });
        } catch (e) {
          return json(res, { error: "failed to save profile: " + (e as Error).message }, 500);
        }
      }
      // If session is active, tell the worker to switch model.
      if (!sess) return json(res, { ok: true }); // no live session, nothing else to do
      const result = await new Promise<{ ok: boolean; model?: string; error?: string }>(
        (resolve) => {
          sess.pending.setModel = { resolve };
          sess.child.send({
            type: "set_model",
            model: body.model,
            connection: body.connection,
            baseUrl: body.baseUrl,
          });
        },
      );
      if (!result.ok) return json(res, { error: result.error }, 500);
      return json(res, { ok: true, model: result.model });
    }

    // POST /api/sessions/:id/kill-worker — test-only: kill the worker with SIGKILL to simulate a crash.
    if (
      testMode &&
      method === "POST" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts[3] === "kill-worker" &&
      parts.length === 4
    ) {
      if (!tokenOk(req)) return forbidden(res);
      const id = parts[2];
      const sess = getSession(id);
      if (!sess) return json(res, { error: "session not found" }, 404);
      sess.child.kill("SIGKILL");
      return json(res, { ok: true });
    }

    // DELETE /api/sessions — test-only: kill all active workers and clear the session map.
    // Used in afterEach to prevent worker accumulation from slowing down later tests.
    if (
      testMode &&
      method === "DELETE" &&
      parts[0] === "api" &&
      parts[1] === "sessions" &&
      parts.length === 2
    ) {
      if (!tokenOk(req)) return forbidden(res);
      for (const sess of active.values()) {
        try {
          sess.child.kill();
        } catch {}
      }
      active.clear();
      return json(res, { ok: true });
    }

    notFound(res);
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((e) => {
      if (!res.headersSent) json(res, { error: (e as Error).message }, 500);
      else res.end();
    });
  });

  // Bind to port 0 so the OS assigns a free port atomically — no TOCTOU race.
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  const close = () =>
    new Promise<void>((resolve) => {
      process.removeListener("exit", onExit);
      process.removeListener("SIGINT", onExit);
      process.removeListener("SIGTERM", onExit);
      for (const sess of active.values()) {
        try {
          sess.child.kill();
        } catch {}
      }
      server.closeAllConnections?.();
      server.close(() => resolve());
    });

  return { port, url: origin, close };
}
