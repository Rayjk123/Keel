import { begin, stop } from "./observability.ts";
// Keel's entry point: read the task and the feature switches, then run the adapter they pick until the model is done.
import { pathToFileURL } from "node:url";
import { ALL, describeFeatures, parseFeatures, type Features } from "./features/index.ts";
import { adapterFor } from "./features/native-tools.ts";
import type { Adapter } from "./messages.ts";
import { ModelError, newUsage } from "./model.ts";

export async function agent(adapter: Adapter, task: string, maxSteps = 200, features: Features = ALL): Promise<string> {
  const usage = newUsage();
  const close = await begin(usage, task, process.env.MODEL ?? "custom", features, maxSteps);
  try {
    return await adapter.loop(adapter, task, maxSteps, usage, features);
  } catch (e) {
    if (e instanceof ModelError) return stop(usage, "model_error", `stopped: the model request failed: ${e.message}`);
    stop(usage, "exception", "");
    throw e;
  } finally {
    await close?.();
  }
}

const USAGE = 'usage: node agent.ts [--disable-features a,b] "<task>"';

export function parseArgs(argv: string[], env = process.env.FEATURES ?? ""): { task: string; features: Features } {
  const disabled: string[] = [];
  let i = 0;
  for (; i < argv.length && argv[i].startsWith("--"); i++) {
    const arg = argv[i];
    if (arg === "--") {
      i++;
      break;
    }
    if (arg === "--disable-features" || arg.startsWith("--disable-features=")) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
      if (!value) throw new Error(`--disable-features needs a list of features\n${USAGE}`);
      disabled.push(...value.split(",").map((n) => n.trim()).filter(Boolean));
      continue;
    }
    throw new Error(`unknown option ${arg}\n${USAGE}`);
  }
  for (const name of disabled) if (/^[+-]/.test(name)) throw new Error(`--disable-features takes plain names, not "${name}"`);
  const features = parseFeatures([env, ...disabled.map((n) => `-${n}`)].join(","));
  return { task: argv.slice(i).join(" "), features };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const model = process.env.MODEL;
  if (!model) {
    console.error("set MODEL to the model name your server serves");
    process.exit(1);
  }
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  console.error(describeFeatures(args.features));
  agent(adapterFor(args.features, model), args.task, Number(process.env.MAX_STEPS ?? 200), args.features).then(console.log);
}
