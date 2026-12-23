// Tools from MCP servers you configured, over stdio. Speaks the stateless 2026-07-28 protocol and the earlier handshake.
import { spawn, type ChildProcess } from "node:child_process";
import { clip } from "../tools.ts";

export type ServerSettings = {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  trust?: boolean;
};
export type RemoteTool = {
  server: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};
type Reply = {
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: { supported?: string[] } };
};

const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const CLIENT = { name: "keel", version: "0.1.0" };
const MAX_LINE = 20 * 1024 * 1024;
const MAX_RESULT = 20_000;
const MAX_NODES = 2000;

// Schemas travel inside a larger one, where references to their own root would break.
export function inline(schema: unknown): Record<string, unknown> {
  const root = (schema && typeof schema === "object" ? schema : {}) as Record<string, unknown>;
  // Types that refer to each other grow without end when written out.
  let nodes = 0;
  const walk = (node: unknown, open: string[]): unknown => {
    if (Array.isArray(node)) return node.map((n) => walk(n, open));
    if (!node || typeof node !== "object") return node;
    nodes++;
    const { $ref, ...rest } = node as Record<string, unknown>;
    if (typeof $ref === "string") {
      if (!$ref.startsWith("#/") || open.includes($ref) || open.length > 20 || nodes > MAX_NODES)
        return {};
      let at: unknown = root;
      for (const key of $ref.slice(2).split("/"))
        at = (at as Record<string, unknown> | undefined)?.[
          decodeURIComponent(key).replace(/~1/g, "/").replace(/~0/g, "~")
        ];
      return { ...(walk(at ?? {}, [...open, $ref]) as object), ...(walk(rest, open) as object) };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rest)) {
      if (["$schema", "$id", "$defs", "definitions"].includes(k)) continue;
      // Names under these are the tool's own, whatever they are called.
      const named =
        (k === "properties" || k === "patternProperties") &&
        v &&
        typeof v === "object" &&
        !Array.isArray(v);
      out[k] = named
        ? Object.fromEntries(Object.entries(v).map(([name, s]) => [name, walk(s, open)]))
        : walk(v, open);
    }
    return out;
  };
  const top = walk(root, []) as Record<string, unknown>;
  return { ...top, type: "object", properties: top.properties ?? {} };
}

export class Server {
  readonly name: string;
  private settings: ServerSettings;
  private env: NodeJS.ProcessEnv;
  private child?: ChildProcess;
  private waiting = new Map<number, (r: Reply) => void>();
  private next = 1;
  private modern?: string;
  private gone?: Error;
  private noise = "";

  constructor(name: string, settings: ServerSettings, env: NodeJS.ProcessEnv) {
    this.name = name;
    this.settings = settings;
    this.env = env;
  }
  get trusted() {
    return !!this.settings.trust;
  }
  private write(message: object) {
    if (this.gone) throw this.gone;
    this.child!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }
  private ended(why: string) {
    if (this.gone) return;
    this.gone = Error(
      `MCP server ${this.name} ${why}${this.noise ? ": " + this.noise.trim().slice(-300) : ""}`,
    );
    for (const done of this.waiting.values()) done({ error: { message: this.gone.message } });
    this.waiting.clear();
  }
  private receive(line: string) {
    let m: Reply & { id?: number | string; method?: string };
    try {
      m = JSON.parse(line);
    } catch {
      return; // Some servers print a banner.
    }
    if (!m || typeof m !== "object") return;
    if (m.method && m.id !== undefined) {
      // Earlier versions let servers ask things too. Keel offers none of them.
      const { method, id } = m;
      if (!this.gone)
        this.write(
          method === "ping"
            ? { id, result: {} }
            : { id, error: { code: -32601, message: "not supported" } },
        );
      return;
    }
    if (typeof m.id !== "number") return;
    // A valid JSON-RPC response must carry either result or error; a log/event line may share the id.
    if (!("result" in m) && !("error" in m)) return;
    const done = this.waiting.get(m.id);
    this.waiting.delete(m.id);
    done?.(m);
  }
  private launch() {
    const { command, args = [] } = this.settings;
    const child = (this.child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: this.env,
      detached: process.platform !== "win32",
    }));
    child.on("error", (e) => this.ended("could not start (" + e.message + ")"));
    child.on("exit", (code) => this.ended("stopped (exit " + code + ")"));
    child.stdin!.on("error", () => {});
    child
      .stderr!.setEncoding("utf8")
      .on("data", (s: string) => (this.noise = (this.noise + s).slice(-2000)));
    let rest = "";
    child.stdout!.setEncoding("utf8").on("data", (s: string) => {
      const lines = (rest + s).split("\n");
      rest = lines.pop()!;
      if (rest.length > MAX_LINE) {
        this.ended("sent too much at once");
        return this.stop();
      }
      for (const line of lines) if (line.trim()) this.receive(line);
    });
  }
  private request(
    method: string,
    params: Record<string, unknown>,
    timeout: number,
    signal?: AbortSignal,
    version = this.modern,
  ): Promise<Reply> {
    if (this.gone) return Promise.reject(this.gone);
    signal?.throwIfAborted();
    const id = this.next++;
    const meta = version && {
      "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientInfo": CLIENT,
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    return new Promise((resolve, reject) => {
      const drop = (error: unknown) => {
        finish();
        try {
          this.write({
            method: "notifications/cancelled",
            params: { requestId: id, ...(meta ? { _meta: meta } : {}) },
          });
        } catch {}
        reject(error);
      };
      const timer = setTimeout(
        () =>
          drop(
            Error(`MCP server ${this.name} did not answer ${method} in ${timeout / 1000} seconds`),
          ),
        timeout,
      );
      const abort = () => drop(signal!.reason);
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.waiting.delete(id);
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.waiting.set(id, (r) => {
        finish();
        resolve(r);
      });
      this.write({ id, method, params: { ...params, ...(meta ? { _meta: meta } : {}) } });
    });
  }
  private async handshake(timeout: number) {
    const r = await this.request(
      "initialize",
      { protocolVersion: LEGACY[0], capabilities: {}, clientInfo: CLIENT },
      timeout,
    );
    const version = r.result?.protocolVersion;
    if (r.error || !LEGACY.includes(version as string))
      throw Error(
        `MCP server ${this.name} uses an unknown protocol (${r.error?.message ?? version})`,
      );
    this.write({ method: "notifications/initialized" });
  }
  // A server of either era answers one of two openings. A silent one gets both.
  private async open(timeout: number, patience: number) {
    const probe = this.request("server/discover", {}, timeout, undefined, MODERN).then((r) => {
      const offered = (r.result?.supportedVersions ?? r.error?.data?.supported) as unknown;
      if (!Array.isArray(offered)) return false;
      if (offered.includes(MODERN)) this.modern = MODERN;
      else if (!offered.some((v) => LEGACY.includes(v)))
        throw Error(`MCP server ${this.name} needs a newer protocol (${offered.join(", ")})`);
      return offered.includes(MODERN);
    });
    probe.catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    const quiet = new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), patience)));
    const early = await Promise.race([probe, quiet]);
    clearTimeout(timer);
    if (early) return;
    const hand = this.handshake(timeout);
    if (early === false) return hand;
    hand.catch(() => {});
    await Promise.any([hand, probe.then((ok) => (ok ? undefined : hand))]).catch(
      (e: AggregateError) => {
        throw e.errors[0];
      },
    );
  }
  async start(timeout = 60_000, patience = 5000): Promise<RemoteTool[]> {
    this.launch();
    await this.open(timeout, patience);
    const tools: RemoteTool[] = [];
    let cursor: unknown;
    for (let page = 0; page < 50; page++) {
      const r = await this.request("tools/list", cursor ? { cursor } : {}, timeout);
      if (r.error) throw Error(`MCP server ${this.name}: ${r.error.message}`);
      for (const t of (r.result?.tools ?? []) as {
        name?: unknown;
        description?: unknown;
        inputSchema?: unknown;
      }[])
        if (typeof t?.name === "string")
          tools.push({
            server: this.name,
            name: t.name,
            description: String(t.description ?? "").slice(0, 2000),
            parameters: inline(t.inputSchema),
          });
      cursor = r.result?.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }
  async call(
    tool: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<{ output: string; isError: boolean }> {
    const r = await this.request(
      "tools/call",
      { name: tool, arguments: args ?? {} },
      300_000,
      signal,
    );
    if (r.error) return { output: "error: " + r.error.message, isError: true };
    const { content, structuredContent, isError, resultType } = r.result ?? {};
    if (resultType !== undefined && resultType !== "complete")
      return {
        output: "error: this tool asked for more input, which Keel does not support",
        isError: true,
      };
    const parts = (Array.isArray(content) ? content : []).map((c) =>
      c?.type === "text"
        ? String(c.text)
        : c?.type === "resource" && typeof c.resource?.text === "string"
          ? c.resource.text
          : `[${c?.type ?? "unknown"} left out]`,
    );
    const output =
      parts.join("\n") ||
      (structuredContent === undefined ? "(no output)" : JSON.stringify(structuredContent));
    return { output: clip(output, MAX_RESULT), isError: isError === true };
  }
  stop() {
    const child = this.child;
    if (!child?.pid || child.exitCode !== null) return;
    child.stdin!.end();
    const kill = (signal: NodeJS.Signals) => {
      try {
        process.platform === "win32" ? child.kill(signal) : process.kill(-child.pid!, signal);
      } catch {}
    };
    // A server that ignores a closed input is told directly, then ended, so leaving never hangs.
    const timers = [
      setTimeout(() => kill("SIGTERM"), 500),
      setTimeout(() => kill("SIGKILL"), 1500),
    ];
    const atExit = () => kill("SIGKILL");
    process.once("exit", atExit);
    child.once("exit", () => {
      timers.forEach(clearTimeout);
      process.off("exit", atExit);
    });
  }
}
