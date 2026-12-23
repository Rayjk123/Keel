// Runs inside the container: one Keel run on one task, with every model request passed out over stdout.
import { createInterface } from "node:readline";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { execute } from "../../agent.ts";
import { configure } from "../../config.ts";
import { adapterFor } from "../../features/native-tools.ts";
import { parseFeatures } from "../../features/index.ts";

type Answer = {
  type: "response";
  id: number;
  status: number;
  contentType: string;
  retryAfter?: string;
  body: string;
  error?: string;
};
const WORK = "/work";
const TRACE = "/tmp/trace";
const send = (message: object) => process.stdout.write(JSON.stringify(message) + "\n");
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const job = JSON.parse((await lines.next()).value);
const waiting = new Map<number, (answer: Answer) => void>();
void (async () => {
  for await (const line of { [Symbol.asyncIterator]: () => lines }) {
    const answer = JSON.parse(line) as Answer;
    waiting.get(answer.id)?.(answer);
    waiting.delete(answer.id);
  }
})();

let count = 0;
globalThis.fetch = (url, init) =>
  new Promise((resolve, reject) => {
    const id = ++count;
    const signal = init?.signal;
    const cancel = () => {
      waiting.delete(id);
      send({ type: "cancel", id });
      reject(signal!.reason);
    };
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", cancel, { once: true });
    waiting.set(id, (answer) => {
      signal?.removeEventListener("abort", cancel);
      if (answer.error) reject(Error(answer.error));
      else
        resolve(
          new Response(answer.body, {
            status: answer.status,
            headers: {
              "content-type": answer.contentType,
              ...(answer.retryAfter ? { "retry-after": answer.retryAfter } : {}),
            },
          }),
        );
    });
    send({ type: "request", id, path: new URL(String(url)).pathname, body: String(init?.body) });
  });

function collect(root: string, limit: number, first: string[] = []) {
  const files: Record<string, string> = {};
  const skipped: string[] = [];
  const lost: string[] = [];
  let bytes = 0;
  const keep = (path: string, name: string, needed = false) => {
    try {
      chmodSync(path, 0o600);
      const size = statSync(path).size;
      if (needed ? size > limit : bytes + size > limit) return (needed ? lost : skipped).push(name);
      files[name] = readFileSync(path).toString("base64");
      if (!needed) bytes += size;
    } catch {
      (needed ? lost : skipped).push(name);
    }
  };
  for (const name of first) {
    const found = lstatSync(join(root, name), { throwIfNoEntry: false });
    if (found?.isFile()) keep(join(root, name), name, true);
  }
  const walk = (dir: string) => {
    let entries;
    try {
      chmodSync(dir, 0o700);
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return skipped.push(dir.slice(root.length + 1));
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      const name = path.slice(root.length + 1);
      if (name in files || lost.includes(name)) continue;
      if (["__pycache__", "node_modules", ".git"].includes(entry.name)) continue;
      if (entry.isDirectory()) walk(path);
      else if (!entry.isFile()) skipped.push(name);
      else keep(path, name);
    }
  };
  walk(root);
  return { files, skipped, lost };
}

for (const [name, body] of Object.entries(job.files as Record<string, string>)) {
  mkdirSync(dirname(join(WORK, name)), { recursive: true });
  writeFileSync(join(WORK, name), Buffer.from(body, "base64"));
}
process.chdir(WORK);
Object.assign(process.env, {
  MODEL: job.model,
  BASE_URL: "http://host.invalid/v1",
  CONTEXT_WINDOW: String(job.contextWindow),
  IDLE_TIMEOUT_MS: String(job.limits.milliseconds + 60_000),
  TRACE: "metrics",
  TRACE_DIR: TRACE,
  TASK_ID: job.task,
  EXPERIMENT_ID: job.experiment,
  TRACE_PROVIDER: job.provider,
});
mkdirSync(TRACE, { recursive: true });
const settings = configure([], {}, job.profile);
const features = parseFeatures(settings.features);
const adapter = adapterFor(features, job.model, settings.options.textReplies);
const result = await execute(adapter, job.prompt, job.limits.requests, features, {
  ...settings.options,
  limits: job.limits,
});
const work = collect(WORK, 4_000_000, [
  ...new Set<string>([...Object.keys(job.files), ...job.mayChange]),
]);
await new Promise<void>((done) =>
  process.stdout.write(
    JSON.stringify({ type: "result", ...result, ...work, trace: collect(TRACE, 8_000_000).files }) +
      "\n",
    () => done(),
  ),
);
process.exit(0);
