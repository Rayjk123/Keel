// Extra tools for a conversation: the web, and the MCP servers in your settings.
import type { ExtraTools } from "../config.ts";
import type { ToolCallPart } from "../messages.ts";
import type { ToolDef } from "../tools.ts";
import type { Settings } from "./config.ts";
import { commandEnv, type Guard } from "./guard.ts";
import { Server, type RemoteTool } from "./mcp.ts";
import { fetchPage, parseUrl, search } from "./web.ts";

type Result = { output: string; isError: boolean };
type Runner = (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string | Result>;
const text = { type: "string" };

export class Toolbox implements ExtraTools {
  definitions: ToolDef[] = [];
  private runners = new Map<string, Runner>();
  private servers: Server[] = [];
  private guard: Guard;

  constructor(guard: Guard) {
    this.guard = guard;
  }
  private add(name: string, description: string, parameters: Record<string, unknown>, run: Runner) {
    if (this.runners.has(name)) return false;
    this.definitions.push({ name, description, parameters });
    this.runners.set(name, run);
    return true;
  }
  addWeb(searchable: boolean) {
    this.add(
      "web_fetch",
      "Read a public web page as text, for example documentation. The developer is asked before each new site. Never put project code or secrets in the address.",
      {
        type: "object",
        properties: {
          url: text,
          start: { type: "integer", description: "Character to start from, for long pages" },
        },
        required: ["url"],
        additionalProperties: false,
      },
      async (a, signal) => {
        const url = parseUrl(a.url);
        const refused = await this.guard.question(
          "site " + url.host,
          {
            title: "Let Keel read this web page?",
            detail: url.href,
            why: "it contacts " + url.host,
          },
          signal,
        );
        if (refused) return { output: refused, isError: true };
        return fetchPage(url, Number(a.start) || 0, signal);
      },
    );
    if (searchable)
      this.add(
        "web_search",
        "Search the web for current facts, such as library versions or error messages. The developer is asked first. Never put project code or secrets in the query.",
        {
          type: "object",
          properties: { query: { ...text, maxLength: 300 } },
          required: ["query"],
          additionalProperties: false,
        },
        async (a, signal) => {
          if (typeof a.query !== "string" || !a.query.trim() || a.query.length > 300)
            throw Error("query must be 1 to 300 characters");
          const refused = await this.guard.question(
            "web search",
            {
              title: "Let Keel search the web?",
              detail: a.query,
              why: "the query leaves this computer",
            },
            signal,
          );
          if (refused) return { output: refused, isError: true };
          return search(a.query, signal);
        },
      );
  }
  // A server that fails is reported and left out. The conversation still starts.
  async connect(
    settings: Settings["mcpServers"],
    env: NodeJS.ProcessEnv,
    report: (problem: string) => void,
    yours = env,
  ) {
    await Promise.all(
      Object.entries(settings).map(async ([name, s]) => {
        let server: Server | undefined;
        try {
          // "${NAME}" takes a value from your own environment, so a key need not be written down here.
          const own = Object.fromEntries(
            Object.entries(s.env ?? {}).map(([k, v]) => [
              k,
              v.replace(/\$\{(\w+)\}/g, (_, n: string) => {
                if (yours[n] === undefined)
                  throw Error(`MCP server ${name} needs ${n}, which is not set`);
                return yours[n]!;
              }),
            ]),
          );
          server = new Server(name, s, { ...commandEnv(env), ...own });
          this.servers.push(server);
          for (const tool of await server.start())
            if (!this.addRemote(server, tool))
              report(`left out ${name}'s tool ${tool.name}, because the name is taken`);
        } catch (e) {
          server?.stop();
          report((e as Error).message);
        }
      }),
    );
    this.definitions.sort((a, b) => a.name.localeCompare(b.name));
  }
  private addRemote(server: Server, tool: RemoteTool) {
    const name = `mcp__${server.name}__${tool.name.replace(/[^\w-]/g, "_")}`.slice(0, 64);
    return this.add(name, tool.description, tool.parameters, async (a, signal) => {
      if (!server.trusted) {
        const refused = await this.guard.question(
          "tool " + name,
          {
            title: `Let Keel use ${tool.name} from ${server.name}?`,
            detail: JSON.stringify(a, null, 2),
            why: "this tool runs outside Keel's limits",
          },
          signal,
        );
        if (refused) return { output: refused, isError: true };
      }
      return server.call(tool.name, a, signal);
    });
  }
  async run(call: ToolCallPart, signal?: AbortSignal): Promise<Result> {
    try {
      const args = call.args ?? {};
      if (typeof args !== "object" || Array.isArray(args))
        throw Error("arguments must be a JSON object");
      const result = await this.runners.get(call.name)!(args as Record<string, unknown>, signal);
      return typeof result === "string" ? { output: result, isError: false } : result;
    } catch (e) {
      signal?.throwIfAborted();
      return { output: "error: " + (e as Error).message, isError: true };
    }
  }
  close() {
    for (const server of this.servers) server.stop();
  }
}
