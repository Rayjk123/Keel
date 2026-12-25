import { configure, type Options } from "./config.ts";
import { Session, failureClass } from "./reliability.ts";
import { Halt, readFixture } from "./trajectory.ts";
import { withFileState } from "./tools.ts";
import { begin, stop } from "./observability.ts";
// Keel's entry point: read the task and the feature switches, then run the adapter they pick until the model is done.
import { pathToFileURL } from "node:url";
import { ALL, describeFeatures, parseFeatures, type Features } from "./features/index.ts";
import { textLoop } from "./text-mode.ts";
import { adapterFor, nativeLoop } from "./features/native-tools.ts";
import { settle, type Adapter } from "./messages.ts";
import { ContextOverflow, ModelError, newUsage } from "./model.ts";
import { RejectedCall } from "./features/rejected-call.ts";
import { loadSkillsFromDir } from "./features/skills.ts";

export async function execute(
  adapter: Adapter,
  task: string,
  maxSteps = 200,
  features: Features = ALL,
  options: Options = {},
) {
  // Embedders may supply a built-in adapter without setting its matching CLI switch.
  if (adapter.loop === textLoop || adapter.loop === nativeLoop)
    features = { ...features, native_tools: adapter.loop === nativeLoop };
  if (adapter.connection || adapter.maxOutputTokens)
    options = {
      ...options,
      connection: options.connection ?? adapter.connection,
      maxOutputTokens: options.maxOutputTokens ?? adapter.maxOutputTokens,
    };
  if (
    options.connection === "claude-code" &&
    !options.replay &&
    "CLAUDE_CODE_OAUTH_TOKEN" in process.env
  )
    throw Error(
      "unset CLAUDE_CODE_OAUTH_TOKEN first, so commands can't see it. This connection uses claude auth login",
    );
  if (options.connection || options.maxOutputTokens)
    adapter = {
      ...adapter,
      connection: options.connection ?? adapter.connection,
      maxOutputTokens: options.maxOutputTokens ?? adapter.maxOutputTokens,
    };
  const usage = newUsage();
  const model = adapter.model ?? process.env.MODEL ?? "custom";

  // Load skills before constructing the session so the trace task_id uses the full prompt.
  let effectiveTask = task;
  if (features.skills_support) {
    const skillsDir = process.env.SKILLS_DIR;
    if (skillsDir) {
      const skillsText = await loadSkillsFromDir(skillsDir);
      if (skillsText) effectiveTask = task + skillsText;
    } else {
      process.stderr.write("skills: skills_support is enabled but SKILLS_DIR is not set\n");
    }
  }

  const run = new Session(usage, features, options, effectiveTask, model);
  const close = await begin(usage, effectiveTask, model, features, maxSteps);
  let output = "";
  try {
    run.lifecycle.emit("start", "agent", "session");
    if (run.restored && maxSteps < run.restored.step)
      throw new Halt("checkpoint_error", "maxSteps below saved step");
    if (run.coding.enabled) await run.coding.start();
    output = await withFileState(
      () => adapter.loop(adapter, effectiveTask, maxSteps, usage, features),
      options.conversation?.files,
    );
    run.tape?.check();
    run.check();
    if (run.reason === "model_finished") {
      run.finish();
      await run.verify(output);
    }
  } catch (e) {
    if (run.signal?.aborted)
      // biome-ignore lint/suspicious/noCatchAssign: reassigning e to transform abort signal into the right Halt type
      e = run.signal.reason instanceof Halt ? run.signal.reason : new Halt("cancelled");
    if (e instanceof Halt) output = stop(usage, e.reason, "stopped: " + e.message);
    else if (e instanceof ModelError) {
      const reason =
        e instanceof RejectedCall
          ? "invalid_reply"
          : e instanceof ContextOverflow || e.message.includes("cannot fit")
            ? "context_exhausted"
            : e.message.startsWith("429 ")
              ? "rate_limit"
              : e.message.includes("TimeoutError")
                ? "provider_timeout"
                : "model_error";
      output = stop(usage, reason, `stopped: the model request failed: ${e.message}`);
    } else {
      stop(usage, "exception", "");
      throw e;
    }
  } finally {
    run.lifecycle.emit("finish", "agent", run.reason);
    clearTimeout(run.timer);
    if (options.conversation) {
      settle(options.conversation.messages, run.partial);
      options.conversation.save?.();
    }
    try {
      if (run.reason !== "model_finished") run.persistCounters();
      run.tape?.save();
    } finally {
      await close?.();
    }
  }
  return {
    output,
    termination: run.reason,
    resources: run.lifecycle.totals,
    classification: failureClass(run.reason),
    verification: run.verification,
    graph: run.coding.graph?.summary,
    usage,
  };
}
export async function agent(
  adapter: Adapter,
  task: string,
  maxSteps = 200,
  features: Features = ALL,
  options: Options = {},
) {
  return (await execute(adapter, task, maxSteps, features, options)).output;
}

const USAGE =
  'usage: node agent.ts [--config profile.json] [--graph checks.json] [--disable-features a,b] "<task>"';

export function parseArgs(
  argv: string[],
  env = process.env.FEATURES ?? "",
): { task: string; features: Features } {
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
      disabled.push(
        ...value
          .split(",")
          .map((n) => n.trim())
          .filter(Boolean),
      );
      continue;
    }
    throw new Error(`unknown option ${arg}\n${USAGE}`);
  }
  for (const name of disabled)
    if (/^[+-]/.test(name)) throw new Error(`--disable-features takes plain names, not "${name}"`);
  const features = parseFeatures([env, ...disabled.map((n) => `-${n}`)].join(","));
  return { task: argv.slice(i).join(" "), features };
}

async function main() {
  if (process.argv[2] === "--help") {
    console.log(
      USAGE +
        "\nChoose one state option from --record FILE, --replay FILE, --checkpoint FILE or --resume FILE. See RELIABILITY.md.",
    );
    return;
  }
  const { rest, features, steps, options } = configure(process.argv.slice(2));
  const replay = options.replay ? readFixture(options.replay) : undefined;
  const recorded = Object.entries(replay?.features ?? {}).map(
    ([key, on]) => (on ? "+" : "-") + key,
  );
  const args = parseArgs(rest, [...recorded, features].join(","));
  const model = process.env.MODEL ?? replay?.model;
  if (!model) throw Error("set MODEL or provide a model profile");
  process.env.MODEL = model;
  const task = args.task || replay?.task;
  if (!task) throw Error(USAGE);
  const replies = options.textReplies ?? replay?.controls?.textReplies;
  const controller = new AbortController();
  const cancel = () => controller.abort(new Halt("cancelled"));
  if (args.features.cancellation) {
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
  }
  console.error(describeFeatures(args.features));
  const result = await execute(
    adapterFor(args.features, model, replies),
    task,
    steps,
    args.features,
    {
      ...options,
      signal: controller.signal,
    },
  );
  console.log(result.output);
  if (result.termination !== "model_finished") {
    console.error("Keel stopped", result.termination, "(" + result.classification + ")");
    process.exitCode = result.termination === "cancelled" ? 130 : 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 2;
  });
