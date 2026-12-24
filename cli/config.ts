// The settings a conversation runs with. A profile here is the same file agent.ts takes with --config.
import fs from "node:fs";
import path from "node:path";
import { configure, parseHookDefs, readJson, type HookDef } from "../config.ts";
import { parseFeatures } from "../features/index.ts";
import type { Config } from "./chat.ts";
import type { Permissions } from "./guard.ts";
import { approvedHooks } from "./hooks.ts";
import type { ServerSettings } from "./mcp.ts";
import { chatPrompt } from "./prompt.ts";
import { approved, setUp } from "./setup.ts";
import type { Store } from "./store.ts";

const list = (v: unknown) =>
  v === undefined || (Array.isArray(v) && v.every((s) => typeof s === "string" && s.trim()));
const flag = (v: unknown) => v === undefined || typeof v === "boolean";
export type Settings = {
  permissions: Permissions;
  mcpServers: Record<string, ServerSettings>;
  web: boolean;
  hooks?: HookDef[]; // global hooks from settings.json; run without approval since the user set them
};

// Kept outside the project, so neither a cloned repository nor the model can loosen them.
export function loadSettings(store: Store): Settings {
  const file = store.file("settings.json");
  if (!fs.existsSync(file)) return { permissions: {}, mcpServers: {}, web: true };
  const {
    permissions = {},
    mcpServers = {},
    web = true,
    hooks,
    ...other
  } = readJson(file) as Settings;
  const { sandbox, network, trustTests, read, write, allow, passEnv, ...unknown } = permissions;
  const extra = [...Object.keys(other), ...Object.keys(unknown)];
  if (extra.length) throw Error(`unknown setting ${extra[0]} in ${file}`);
  if (![sandbox, network, trustTests].every(flag) || ![read, write, allow, passEnv].every(list))
    throw Error("invalid permissions in " + file);
  if (!flag(web)) throw Error("web must be true or false in " + file);
  for (const [name, s] of Object.entries(mcpServers)) {
    const { command, args, env, trust, ...rest } = s ?? {};
    const texts =
      env === undefined ||
      (env && typeof env === "object" && Object.values(env).every((v) => typeof v === "string"));
    if (
      !/^[\w-]{1,32}$/.test(name) ||
      typeof command !== "string" ||
      !command ||
      !texts ||
      !flag(trust) ||
      Object.keys(rest).length ||
      !(args === undefined || (Array.isArray(args) && args.every((a) => typeof a === "string")))
    )
      throw Error(
        `invalid MCP server ${JSON.stringify(name)} in ${file}. It takes command, args, env and trust`,
      );
  }
  const parsedHooks = hooks !== undefined ? parseHookDefs(hooks) : undefined;
  return { permissions, mcpServers, web, hooks: parsedHooks };
}

export function loadConfig(store: Store, file?: string, model?: string): Config {
  const own = store.file("profile.json");
  if (!file && !fs.existsSync(own)) setUp(store);
  if (model) process.env.MODEL = model;
  let configured: ReturnType<typeof configure>;
  try {
    configured = configure(["--config", file ?? own]);
  } catch (e) {
    const { message } = e as Error;
    throw Error(
      message.startsWith("verification graph: cannot read")
        ? message + ". Put it back, or run keel setup to use the project's tests instead"
        : message,
    );
  }
  const { features, steps, options } = configured;
  if (!file && options.verificationGraph) {
    const from = JSON.parse(fs.readFileSync(own, "utf8")).verificationGraph;
    if (typeof from === "string" && !approved(store, options.verificationGraph)) {
      const name = path.relative(store.root, from);
      throw Error(
        `${name} changed since you agreed to it. Read it, then run: keel setup --graph ${name}`,
      );
    }
  }
  if (!file && options.hookDefs) {
    const from = JSON.parse(fs.readFileSync(own, "utf8")).hookDefs;
    if (typeof from === "string" && !approvedHooks(store, options.hookDefs, store.root)) {
      const name = path.relative(store.root, from);
      throw Error(
        `${name} changed since you agreed to it. Read it, then run: keel setup --hooks ${name}`,
      );
    }
  }
  const name = process.env.MODEL;
  if (!name) throw Error("the profile needs a model");
  const on = parseFeatures(features);
  if (!on.native_tools) throw Error("a conversation needs native_tools switched on");
  on.cancellation = true; // Ctrl-C always works here.
  return {
    model: name,
    features: on,
    steps,
    options: { ...options, systemPrompt: options.systemPrompt ?? { text: chatPrompt(store.root) } },
  };
}
