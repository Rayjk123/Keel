#!/usr/bin/env node
// `keel`: work with a model in a conversation, in the folder you are in.
import path from "node:path";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import os from "node:os";
import { profile } from "../config.ts";
import type { Hook } from "../features/lifecycle.ts";
import { textOf, type Message } from "../messages.ts";
import { Chat, type Turn } from "./chat.ts";
import { commit, plan } from "./commit.ts";
import { loadConfig, loadSettings } from "./config.ts";
import { Guard, KEEL_ENV, readable, visible, type Answer, type Question } from "./guard.ts";
import { makeHookRunner } from "./hooks.ts";
import { Input } from "./input.ts";
import { asArgv, findTests, setUp, show, summary } from "./setup.ts";
import { Snapshots } from "./snapshots.ts";
import { Toolbox } from "./toolbox.ts";
import { Store, type Change, type Listed } from "./store.ts";
import { startServer } from "./server.ts";

const USAGE = `usage: keel [options] ["first message"]

  -c, --continue        go on with this project's latest session
  -r, --resume ID       go on with one session (keel sessions lists them)
  -p, --print           answer one message, then exit
      --model NAME      use another model for this run
      --profile FILE    use another Keel profile for this run
  -h, --help

  keel serve            open the web UI in your browser
  keel setup            look at this project again and turn on what daily work needs
      --test "COMMAND"  use this command to check changes
      --graph FILE      use this verification graph instead
      --hooks FILE      use this hooks file (run before/after tool calls)
      --allow-unsandboxed  approve hooks that have unsandboxed: true
  keel sessions         list this project's saved sessions`;

const HELP = `/diff        show what the last message changed (/diff all for the whole session)
/undo        take back the last message's changes (/redo brings them back)
/commit      commit what Keel changed (/commit MESSAGE sets the message)
/new         start a new session
/sessions    list saved sessions
/resume ID   go on with a saved session
/status      model, session and usage
/exit        leave (Ctrl-D works too)
Ctrl-C stops the current work and keeps the conversation. Lines you type while Keel works are sent next.
End a line with \\ to write more than one line.`;

type Args = {
  command?: "sessions" | "setup" | "serve";
  test?: string;
  graph?: string;
  hooks?: string;
  allowUnsandboxed: boolean;
  print: boolean;
  latest: boolean;
  resume?: string;
  model?: string;
  profile?: string;
  message: string;
};
export function parse(argv: string[]): Args | undefined {
  const args: Args = { print: false, latest: false, allowUnsandboxed: false, message: "" };
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v || v.startsWith("-")) throw Error(arg + " needs a value\n" + USAGE);
      return v;
    };
    if (arg === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") return;
    if (arg === "-c" || arg === "--continue") args.latest = true;
    else if (arg === "-p" || arg === "--print") args.print = true;
    else if (arg === "-r" || arg === "--resume") args.resume = value();
    else if (arg === "--model") args.model = value();
    else if (arg === "--profile") args.profile = value();
    else if (arg === "--test") args.test = value();
    else if (arg === "--graph") args.graph = value();
    else if (arg === "--hooks") args.hooks = value();
    else if (arg === "--allow-unsandboxed") args.allowUnsandboxed = true;
    else if (arg.startsWith("-")) throw Error("unknown option " + arg + "\n" + USAGE);
    else words.push(arg);
  }
  if (args.latest && args.resume) throw Error("use --continue or --resume, not both");
  if (
    words.length === 1 &&
    (words[0] === "sessions" || words[0] === "setup" || words[0] === "serve")
  )
    args.command = words[0] as Args["command"];
  else args.message = words.join(" ").trim();
  if ((args.test || args.graph || args.hooks) && args.command !== "setup")
    throw Error("--test, --graph, and --hooks go with keel setup");
  if (args.test && args.graph) throw Error("use --test or --graph, not both");
  if (args.print && !args.message) throw Error("--print needs a message\n" + USAGE);
  return args;
}

const tty = !!process.stderr.isTTY && !process.env.NO_COLOR;
const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
const note = (s: string) => console.error(dim(s));
const count = (n: number) => (n >= 10_000 ? Math.round(n / 1000) + "k" : String(n));

// A clock while the model is thinking, so a slow reply doesn't look like a hang.
function clock(typing: () => boolean): Hook {
  let timer: NodeJS.Timeout | undefined;
  return ({ phase }) => {
    if (!process.stderr.isTTY) return;
    if (phase === "before_model") {
      const from = Date.now();
      clearInterval(timer);
      timer = setInterval(() => {
        if (!typing())
          process.stderr.write(
            `\r\x1b[K${dim(`thinking ${Math.round((Date.now() - from) / 1000)}s, Ctrl-C to stop`)}`,
          );
      }, 1000);
    } else if (phase === "after_model" || phase === "finish") {
      if (timer && !typing()) process.stderr.write("\r\x1b[K");
      clearInterval(timer);
      timer = undefined;
    }
  };
}

// What Keel reads for itself. A project may give these names another meaning.

async function approve(input: Input, q: Question, signal?: AbortSignal): Promise<Answer> {
  console.error(`\n${q.title}\n${q.detail.replace(/^/gm, "  ")}`);
  note(`Asking because ${q.why}.`);
  const said = await input.ask(
    "[y] yes  [a] yes, for this whole session  [n] no, or type what to do instead › ",
    signal,
  );
  const answer = said?.trim() ?? "";
  if (/^y(?:es)?$/i.test(answer)) return { allow: true };
  if (/^a(?:lways)?$/i.test(answer)) return { allow: true, always: true };
  return { allow: false, message: /^(?:no?)?$/i.test(answer) ? undefined : answer };
}

const messages = (n: number) => `${n} message${n === 1 ? "" : "s"}`;

// YYYY-MM-DD HH:MM in this computer's time zone. Saved files keep UTC.
function localTime(saved: string) {
  const at = new Date(saved);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

const listing = (sessions: Listed[]) =>
  sessions.length
    ? sessions
        .slice(0, 20)
        .map((s) => `${s.id}  ${localTime(s.updated)}  ${messages(s.turns)}  ${s.title}`)
        .join("\n")
    : "no saved sessions in this project";

const colour = (diff: string) =>
  tty && process.stdout.isTTY
    ? diff.replace(
        /^(\+|-|@@).*$/gm,
        (line, mark) => `\x1b[${mark === "+" ? 32 : mark === "-" ? 31 : 36}m${line}\x1b[0m`,
      )
    : diff;

async function commitChanges(
  chat: Chat,
  snapshots: Snapshots,
  input: Input,
  env: NodeJS.ProcessEnv,
  message?: string,
) {
  const { files, mixed, hooks } = await plan(snapshots.root, snapshots, chat.changes);
  if (chat.missed)
    note("Keel could not record one of your messages, so changes from it may be left out.");
  if (!files.length) return note("Nothing of Keel's to commit.");
  const text = message || chat.changes.at(-1)!.request.split("\n")[0].slice(0, 72);
  console.error(
    `Commit ${files.length} file${files.length === 1 ? "" : "s"} as ${JSON.stringify(text)}:\n${visible(files.join("\n")).replace(/^/gm, "  ")}`,
  );
  if (mixed.length)
    note(
      `These also hold edits of yours, and they would be committed too: ${visible(mixed.join(", "))}`,
    );
  if (hooks.length)
    note(
      `This runs your commit hooks (${hooks.join(", ")}) without Keel's limits. They may call files Keel changed.`,
    );
  const said = (await input.ask("[y] commit  [n] no, or type another message › "))?.trim() ?? "";
  if (/^(?:no?)?$/i.test(said)) return note("Not committed.");
  note(
    "Committed " +
      visible(
        await commit(
          snapshots.root,
          files,
          /^y(?:es)?$/i.test(said) ? text : said,
          hooks.length ? env : process.env,
        ),
      ),
  );
  chat.tell("The developer committed your changes");
}

const report = (turn: Turn) =>
  turn.termination === "cancelled"
    ? "stopped. Say what to do instead, or ask to go on."
    : turn.termination === "model_finished"
      ? turn.verification === "error"
        ? "Your checks did not run, so nothing is verified."
        : undefined
      : `${turn.output || "stopped: " + turn.termination}\nThe conversation is kept, so you can go on.`;

let cleanUp = () => {};
async function main() {
  const args = parse(process.argv.slice(2));
  if (!args) return console.log(USAGE);
  const store = new Store(process.cwd());
  if (args.command === "sessions") return console.log(listing(store.list()));
  const outside = path.relative(store.root, fs.realpathSync(os.homedir()));
  if (!outside || !outside.startsWith(".."))
    throw Error("open a project folder first. Keel won't work in your whole home folder");
  if (args.command === "setup")
    return console.log(
      summary(
        store,
        setUp(store, {
          test: args.test ? asArgv(args.test) : undefined,
          graph: args.graph,
          hooks: args.hooks,
          allowUnsandboxed: args.allowUnsandboxed,
        }),
      ),
    );
  if (args.command === "serve") {
    const server = await startServer(process.cwd());
    console.error(`Keel UI at ${server.url}`);
    const { spawnSync } = await import("node:child_process");
    const opener =
      process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
    spawnSync(opener, [server.url], { stdio: "ignore" });
    console.error("Press Ctrl-C to stop.");
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    await server.close();
    return;
  }
  const first = !args.profile && !fs.existsSync(store.file("profile.json"));
  // Commands see the environment you started Keel with, without its secrets or Keel's own settings.
  const settings = loadSettings(store);
  const env = { ...process.env };
  for (const name of KEEL_ENV) if (!settings.permissions.passEnv?.includes(name)) delete env[name];
  const config = loadConfig(store, args.profile, args.model);
  const globalHooks = settings.hooks ?? [];
  const projectHooks = config.options.hookDefs ?? [];
  let input: Input | undefined;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "keel-"));
  process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
  const guard = new Guard(
    store.root,
    settings.permissions,
    env,
    scratch,
    args.print ? undefined : (q, signal) => approve(input!, q, signal),
  );
  config.options.guard = guard;
  const toolHooks = makeHookRunner(globalHooks, projectHooks, {
    root: store.root,
    approvalPath: projectHooks.length ? store.file("approved-hooks") : undefined,
    scratch,
    sandboxed: guard.sandboxed,
  });
  if (toolHooks) config.options.toolHooks = toolHooks;
  const toolbox = new Toolbox(guard);
  cleanUp = () => toolbox.close();
  if (settings.web) toolbox.addWeb(config.options.connection === "claude-code");
  await toolbox.connect(settings.mcpServers, env, note, process.env);
  config.options.extra = toolbox;
  const listeners = {
    onMessage: (m: Message) => {
      const text = textOf(m.parts);
      if (text) console.log(readable(text));
    },
    hooks: [clock(() => !!input?.typed)],
  };
  const snapshots = Snapshots.open(store.root, store.file("snapshots"));
  const pick = (id?: string) =>
    new Chat(config, store, listeners, id ? store.load(id) : undefined, snapshots);
  const latest = args.latest ? store.list()[0]?.id : undefined;
  if (args.latest && !latest) throw Error("no saved sessions in this project");
  let chat = pick(args.resume ?? latest);

  if (args.print) {
    const stop = () => chat.interrupt();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const turn = await chat.send(args.message).finally(() => toolbox.close());
    const problem = report(turn);
    if (problem) {
      console.error(problem);
      process.exitCode = turn.termination === "cancelled" ? 130 : 1;
    }
    return;
  }

  let leaving = false;
  const interrupt = () => {
    if (chat.busy) {
      input!.drop();
      return void chat.interrupt();
    }
    if (input!.clear()) return;
    if (leaving) return input!.close();
    leaving = true;
    note("\nPress Ctrl-C again to leave, or type a message.");
    input!.prompt();
  };
  input = new Input(interrupt);
  if (!process.stdin.isTTY) process.on("SIGINT", interrupt);
  let ended = false;
  process.once("SIGTERM", () => {
    ended = true;
    chat.interrupt();
    input!.close();
  });

  note(`Keel in ${path.basename(store.root)} with ${config.model}. /help lists the commands.`);
  const resumed = () => {
    note(`session ${chat.saved.id}: ${chat.saved.title} (${messages(chat.saved.turns)})`);
    const last = chat.saved.messages
      .filter((m) => m.role === "assistant")
      .map((m) => textOf(m.parts))
      .filter(Boolean);
    if (last.length) note(last.at(-1)!.slice(0, 600));
  };
  if (first)
    note(
      "First time here, so I set this project up. Change it with keel setup.\n" +
        summary(store, profile(JSON.parse(fs.readFileSync(store.file("profile.json"), "utf8")))),
    );
  else if (!args.profile && !config.options.testCommand && !config.options.verificationGraph) {
    const tests = findTests(store.root);
    if (tests)
      note(
        `This project now has checks (${show(tests)}). Run keel setup to use them after every change.`,
      );
  }
  if (!guard.sandboxed)
    note("Commands can't be limited on this computer, so Keel asks before each one.");
  if (chat.saved.turns) resumed();

  let undone: Change[] = []; // newest last, cleared by the next message
  let message: string | undefined = args.message || undefined;
  for (;;) {
    message ??= await input.next();
    if (message === undefined || ended) break;
    const text: string = message;
    message = undefined;
    leaving = false;
    try {
      const command = /^\/([a-z]+)(?:\s+(.*))?$/s.exec(text);
      if (!command) {
        const turn = await chat.send(text);
        undone = [];
        const problem = report(turn);
        if (problem) note(problem);
        if (turn.nested?.length)
          note(
            "Changed inside nested repositories, which /diff and /undo don't cover: " +
              visible(turn.nested.join(", ")),
          );
        if (turn.change && snapshots) {
          note(
            "\n" +
              readable(
                (await snapshots.diff(turn.change.before, turn.change.after, true)).trimEnd(),
              ),
          );
          if (snapshots.skipped.length)
            note("Too big to undo: " + visible(snapshots.skipped.join(", ")));
          note("/diff shows this, /undo takes it back, /commit keeps it");
        }
        continue;
      }
      const [, name, rest] = command;
      if (name === "exit" || name === "quit") break;
      else if (name === "help") note(HELP);
      else if (name === "diff" || name === "undo" || name === "redo" || name === "commit") {
        if (!snapshots)
          note("This needs a Git repository. Run git init first, then start Keel again.");
        else if (name === "diff") {
          if (chat.missed)
            note(
              `Keel could not record ${chat.missed === "last" ? "your last message" : "an earlier message"}, so its changes are not shown here.`,
            );
          const [from, to] = [
            rest?.trim() === "all" ? chat.changes[0] : chat.changes.at(-1),
            chat.changes.at(-1),
          ];
          console.log(
            from && to
              ? colour(readable(await snapshots.diff(from.before, to.after)))
              : "Nothing changed yet.",
          );
        } else if (name === "commit")
          await commitChanges(chat, snapshots, input, guard.commandEnv, rest?.trim());
        else if (name === "undo" && chat.missed === "last") {
          chat.missed = "earlier";
          note(
            "Keel could not record your last message, so it can't undo it. /undo again takes back the change before it.",
          );
        } else {
          const list = name === "undo" ? chat.changes : undone;
          const change = list.at(-1);
          if (!change) note("Nothing to " + name + ".");
          else {
            const { files, edited, kept } =
              name === "undo"
                ? await snapshots.restore(change.before, change.after)
                : await snapshots.restore(change.after, change.before);
            if (edited.length)
              note(
                `Nothing was changed, because you have changed these since: ${visible(edited.join(", "))}`,
              );
            else {
              list.pop();
              (name === "undo" ? undone : chat.changes).push(change);
              chat.save();
              const did = name === "undo" ? "undid" : "brought back";
              chat.tell(
                `The developer ${did} the file changes made for: ${JSON.stringify(change.request)}`,
              );
              note(
                `${name === "undo" ? "Undid" : "Brought back"} ${files.length} file${files.length === 1 ? "" : "s"}: ${visible(files.join(", "))}`,
              );
              if (kept.length)
                note(
                  `Left in place, because Git ignored them before and they may be yours: ${visible(kept.join(", "))}`,
                );
            }
          }
        }
      } else if (name === "sessions") note(listing(store.list()));
      else if (name === "new") {
        chat = pick();
        undone = [];
        guard.clearApprovals();
        note("new session");
      } else if (name === "resume") {
        const id = rest?.trim() || store.list().find((s) => s.id !== chat.saved.id)?.id;
        if (!id) note("no other session in this project");
        else {
          chat = pick(id);
          undone = [];
          guard.clearApprovals();
          resumed();
        }
      } else if (name === "status")
        note(
          `extra tools: ${toolbox.definitions.map((t) => t.name).join(", ") || "none"}\n${config.model} through ${config.options.connection ?? "openai"}\nsession ${chat.saved.id}, ${messages(chat.saved.turns)}\n` +
            `this run: ${chat.spent.requests} requests, ${count(chat.spent.input)} tokens in, ${count(chat.spent.output)} out`,
        );
      else note(`unknown command /${name}. /help lists the commands.`);
    } catch (e) {
      note("error: " + (e as Error).message);
    }
  }
  input.close();
  toolbox.close();
  if (chat.saved.turns) note(`Go on later with: keel --resume ${chat.saved.id}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href)
  main().catch((e) => {
    console.error("keel: " + (e as Error).message);
    process.exitCode = 2;
    cleanUp();
  });
