// Local HTTP server for the Keel web UI.
// Listens only on 127.0.0.1 to prevent other devices from connecting.
// CSRF protection: random token required on all state-changing requests,
// and the Origin header must match the server's own origin.
// DNS rebinding protection: Host header must be 127.0.0.1:<port>.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type net from "node:net";
import { fileURLToPath } from "node:url";
import { Chat } from "./chat.ts";
import { loadConfig, loadSettings } from "./config.ts";
import { Guard, KEEL_ENV, readable, type Answer, type Question } from "./guard.ts";
import { Snapshots } from "./snapshots.ts";
import { Toolbox } from "./toolbox.ts";
import { Store } from "./store.ts";
import type { Message } from "../messages.ts";
import type { Signal } from "../features/lifecycle.ts";

export type ServerSession = {
  chat: Chat;
  snapshots: Snapshots | undefined;
  guard: Guard;
  toolbox: Toolbox;
  scratch: string;
  clients: Set<ServerResponse>;
  // Stores both the question and the resolver so pending prompts can be
  // re-sent to a client that reconnects after the browser was refreshed.
  pendingPermissions: Map<string, { question: Question; resolve: (answer: Answer) => void }>;
  undone: import("./store.ts").Change[];
  // True when the session's folder is different from the server's root.
  // These sessions are opened in read-only mode: the history can be read
  // but no messages can be sent, because tools.ts resolves paths from
  // process.cwd() (the server's folder), not the session's own folder.
  readOnly?: boolean;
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
): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  const store = new Store(cwd);
  const settings = loadSettings(store);
  const env = { ...process.env };
  for (const name of KEEL_ENV) if (!settings.permissions.passEnv?.includes(name)) delete env[name];

  // Load config once at startup — validates the profile and resolves the model name.
  const config = loadConfig(store);

  const token = randomBytes(16).toString("hex");
  const active = new Map<string, ServerSession>();

  // Clean up all scratch directories on exit (one handler per server instance).
  const onExit = () => {
    for (const sess of active.values()) {
      try {
        fs.rmSync(sess.scratch, { recursive: true, force: true });
      } catch {}
    }
  };
  process.on("exit", onExit);
  // Serve the bundled UI HTML.
  const uiPath = path.resolve(fileURLToPath(import.meta.url), "../../ui/index.html");
  const markdownPath = path.resolve(fileURLToPath(import.meta.url), "../../ui/markdown.ts");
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
  // share one result instead of creating duplicate Chat/Guard/Toolbox instances.
  const opening = new Map<string, Promise<ServerSession>>();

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

    // For sessions from other project folders, load their own Store/config/settings.
    let sessStore = store;
    let sessSettings = settings;
    const sessEnv = env;
    let sessConfig = config;

    // Whether this session will be opened in read-only mode.
    let readOnly = false;

    if (sessionId) {
      const folder = Store.findFolder(sessionId);
      if (!folder) throw new Error("session not found: " + sessionId);
      const realFolder = validateFolder(folder);
      if (realFolder !== store.root) {
        // Session belongs to a different project folder. Open read-only: tools.ts
        // resolves paths from process.cwd() (the server's root), so running agents
        // for another folder would silently touch the wrong files.
        readOnly = true;
        sessStore = new Store(realFolder);
        sessSettings = settings; // use server's settings for read-only display
        sessConfig = config;
      }
    } else if (newFolder) {
      // New session in a caller-specified folder.
      const realFolder = validateFolder(newFolder);
      if (realFolder !== store.root) {
        throw new Error(
          "Cannot start a session in a different folder from the server. " +
            "Run `keel serve` from " +
            realFolder +
            " to work in that folder.",
        );
      }
    }

    const work = (async () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "keel-ui-"));

      const clients = new Set<ServerResponse>();
      const pendingPermissions = new Map<
        string,
        { question: Question; resolve: (answer: Answer) => void }
      >();

      const ask = (q: Question, signal?: AbortSignal): Promise<Answer> => {
        const id = randomBytes(4).toString("hex");
        broadcast(clients, { type: "permission", id, question: q });
        return new Promise<Answer>((resolve, reject) => {
          pendingPermissions.set(id, { question: q, resolve });
          signal?.addEventListener("abort", () => {
            pendingPermissions.delete(id);
            reject(signal.reason);
          });
        });
      };

      const guard = new Guard(sessStore.root, sessSettings.permissions, sessEnv, scratch, ask);
      const toolbox = new Toolbox(guard);
      if (sessSettings.web) toolbox.addWeb(sessConfig.options.connection === "claude-code");
      await toolbox.connect(
        sessSettings.mcpServers,
        sessEnv,
        (msg) => console.error("[mcp]", msg),
        process.env,
      );

      // Build per-session options so concurrent sessions don't share the mutable guard/toolbox.
      const sessionOptions = { ...sessConfig.options, guard, extra: toolbox };
      const sessionConfig = { ...sessConfig, options: sessionOptions };

      const snapshots = Snapshots.open(sessStore.root, sessStore.file("snapshots"));
      const saved = sessionId ? sessStore.load(sessionId) : undefined;

      const listeners = {
        onMessage: (m: Message) => {
          broadcast(clients, {
            type: "message",
            role: m.role,
            parts: m.parts.filter((p) => p.type !== "reasoning"),
          });
        },
        hooks: [
          (sig: Signal) => {
            if (sig.phase === "before_model") broadcast(clients, { type: "thinking", value: true });
            else if (sig.phase === "after_model" || sig.phase === "finish")
              broadcast(clients, { type: "thinking", value: false });
          },
        ],
      };

      const chat = new Chat(sessionConfig, sessStore, listeners, saved, snapshots);
      const sess: ServerSession = {
        chat,
        snapshots,
        guard,
        toolbox,
        scratch,
        clients,
        pendingPermissions,
        undone: [],
        readOnly,
      };
      active.set(chat.saved.id, sess);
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

    // Serve the markdown renderer as a plain browser script (types stripped).
    if (method === "GET" && url.pathname === "/markdown.js") {
      const src = fs.readFileSync(markdownPath, "utf8");
      // Strip TypeScript syntax so the file runs as a plain browser script.
      // This handles the specific annotations in markdown.ts; keep in sync if types change.
      const js = src
        .replace(/^export function /gm, "function ")
        .replace(/\(s: unknown\)/g, "(s)")
        .replace(/\(raw: string\)/g, "(raw)")
        .replace(/: string(\s*)\{/g, "$1{")
        .replace(/const (codes|links|out): string\[\]/g, "const $1")
        .replace(/const blocks: \{ lang: string; code: string \}\[\]/g, "const blocks");
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(js);
      return;
    }

    // All /api/* requests require matching Origin.
    if (!originOk(req)) return forbidden(res);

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
      // Check the active map first (a new session may not be on disk yet).
      const live = active.get(id);
      if (live) {
        return json(res, {
          title: live.chat.saved.title,
          readOnly: live.readOnly,
          folder: live.readOnly ? live.chat.saved.folder : undefined,
          messages: live.chat.saved.messages.map((m) => ({
            role: m.role,
            parts: m.parts.filter((p) => p.type !== "reasoning"),
          })),
        });
      }
      try {
        const folder = Store.findFolder(id);
        const isOtherFolder = folder && folder !== store.root;
        const sessStore = isOtherFolder ? new Store(validateFolder(folder!)) : store;
        const saved = sessStore.load(id);
        return json(res, {
          title: saved.title,
          readOnly: isOtherFolder ? true : undefined,
          folder: isOtherFolder ? saved.folder : undefined,
          messages: saved.messages.map((m) => ({
            role: m.role,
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
        // Open the existing session.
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
      sse(res, { type: "connected", busy: sess.chat.busy });
      // Re-send any permission prompts the agent is waiting on, so a reconnecting
      // client does not leave the agent stuck with no one to ask.
      for (const [permId, { question }] of sess.pendingPermissions) {
        sse(res, { type: "permission", id: permId, question });
      }
      // Idle session: check if it was modified externally (e.g. by terminal).
      // Do this after adding the client so the new client gets the notification too.
      if (!sess.chat.busy) {
        const currentMtime = sess.chat.store.mtime(sess.chat.saved.id);
        if (currentMtime !== undefined && currentMtime !== sess.chat.knownMtime) {
          try {
            const newSaved = sess.chat.store.load(sess.chat.saved.id);
            sess.chat.reloadFrom(newSaved);
            sess.undone = []; // stale redo snapshots are no longer meaningful
            broadcast(sess.clients, { type: "session_updated" });
          } catch {}
        }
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
        // Persist immediately so the session is discoverable by listAll.
        sess.chat.save();
        return json(res, { id: sess.chat.saved.id });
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
        return json(res, { id: sess.chat.saved.id });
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
      if (sess.readOnly) {
        return json(
          res,
          {
            error:
              "This session is in a different folder from the server and is read-only. " +
              "Run `keel serve` from " +
              sess.chat.saved.folder +
              " to send messages.",
          },
          403,
        );
      }
      if (sess.chat.busy) return json(res, { error: "busy" }, 409);
      // Refuse to overwrite if another instance saved this session since we loaded it.
      const currentMtime = sess.chat.store.mtime(sess.chat.saved.id);
      if (
        sess.chat.knownMtime !== undefined &&
        currentMtime !== undefined &&
        currentMtime !== sess.chat.knownMtime
      ) {
        return json(
          res,
          {
            error: "Session was modified by another instance of Keel. Reload the page to continue.",
          },
          409,
        );
      }
      let body: { text?: string } = {};
      try {
        body = JSON.parse(await readBody(req));
      } catch {}
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) return json(res, { error: "empty message" }, 400);

      // Echo the user message over SSE immediately so the UI shows it at once.
      broadcast(sess.clients, { type: "message", role: "user", parts: [{ type: "text", text }] });

      // Run asynchronously; the client follows via SSE.
      json(res, { ok: true });
      (async () => {
        try {
          sess.undone = [];
          const turn = await sess.chat.send(text);
          const diff =
            turn.change && sess.snapshots
              ? await sess.snapshots
                  .diff(turn.change.before, turn.change.after, true)
                  .catch(() => "")
              : "";
          broadcast(sess.clients, {
            type: "turn_end",
            termination: turn.termination,
            verification: turn.verification,
            diff: diff ? readable(diff.trimEnd()) : undefined,
            skipped: sess.snapshots?.skipped ?? [],
            nested: turn.nested ?? [],
            sessions: Store.listAll(),
          });
        } catch (e) {
          broadcast(sess.clients, { type: "error", message: (e as Error).message });
          // Broadcast turn_end so the UI exits busy state even when save failed.
          broadcast(sess.clients, {
            type: "turn_end",
            termination: "error",
            sessions: Store.listAll(),
          });
        }
      })();
      return;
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
      sess.chat.interrupt();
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
      const entry = body.promptId ? sess.pendingPermissions.get(body.promptId) : undefined;
      if (!entry) return json(res, { error: "unknown prompt" }, 404);
      sess.pendingPermissions.delete(body.promptId!);
      const answer: Answer = body.allow
        ? { allow: true, always: body.always }
        : { allow: false, message: body.message };
      entry.resolve(answer);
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
      if (sess.chat.busy) return json(res, { error: "session is busy" }, 409);
      const name = parts[3] as "undo" | "redo";
      if (!sess.snapshots) return json(res, { error: "no git repository" }, 400);
      const list = name === "undo" ? sess.chat.changes : sess.undone;
      const change = list.at(-1);
      if (!change) return json(res, { error: "nothing to " + name }, 400);
      try {
        const { files, edited } =
          name === "undo"
            ? await sess.snapshots.restore(change.before, change.after)
            : await sess.snapshots.restore(change.after, change.before);
        if (edited.length)
          return json(res, { error: "files changed since: " + edited.join(", ") }, 409);
        list.pop();
        (name === "undo" ? sess.undone : sess.chat.changes).push(change);
        sess.chat.save();
        sess.chat.tell(
          `The developer ${name === "undo" ? "undid" : "brought back"} the file changes made for: ${JSON.stringify(change.request)}`,
        );
        return json(res, { ok: true, files });
      } catch (e) {
        return json(res, { error: (e as Error).message }, 500);
      }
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
      if (!sess || !sess.snapshots) return json(res, { diff: "" });
      let body: { all?: boolean } = {};
      try {
        body = JSON.parse(await readBody(req));
      } catch {}
      const change = body.all ? sess.chat.changes[0] : sess.chat.changes.at(-1);
      const last = sess.chat.changes.at(-1);
      if (!change || !last) return json(res, { diff: "" });
      const diff = await sess.snapshots.diff(change.before, last.after).catch(() => "");
      return json(res, { diff: readable(diff) });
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
      for (const sess of active.values()) sess.toolbox.close();
      server.closeAllConnections?.();
      server.close(() => resolve());
    });

  return { port, url: origin, close };
}
