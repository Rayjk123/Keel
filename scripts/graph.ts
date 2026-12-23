// Check a verification graph without a model: validate it, draw it, and optionally run it once here.
import { readJson } from "../config.ts";
import { newUsage } from "../model.ts";
import { parseFeatures } from "../features/index.ts";
import { parseGraph, type Graph } from "../features/verification-graph.ts";
import { Session } from "../reliability.ts";
import { Halt } from "../trajectory.ts";

export function mermaid(g: Graph) {
  const ids = Object.keys(g.nodes);
  const id = (name: string) => "n" + ids.indexOf(name);
  const lines = ["flowchart TD", "  start([start]) --> " + id(g.entry)];
  for (const [name, n] of Object.entries(g.nodes)) {
    const [open, close] =
      n.type === "branch" ? ["{", "}"] : n.type === "command" ? ["[", "]"] : ["([", "])"];
    const kind =
      n.type === "command"
        ? n.review
          ? "reviewer"
          : n.private
            ? "private check"
            : n.advisory
              ? "advisory check"
              : "check"
        : n.type;
    lines.push(`  ${id(name)}${open}"${name}<br/>${kind}"${close}`);
    if ("on" in n)
      for (const [outcome, to] of Object.entries(n.on))
        lines.push(`  ${id(name)} -->|${outcome}| ${id(to)}`);
  }
  return lines.join("\n");
}
async function main() {
  // npm starts scripts in Keel's folder. The checks belong to the folder the person is in.
  if (process.env.npm_lifecycle_event === "graph" && process.env.INIT_CWD)
    process.chdir(process.env.INIT_CWD);
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  if (!file || args.some((a) => a.startsWith("--") && a !== "--run"))
    throw Error("usage: npm run graph -- checks.json [--run]");
  const graph = parseGraph(readJson(file));
  console.log(mermaid(graph));
  if (!args.includes("--run")) return;
  if (Object.values(graph.nodes).some((n) => n.type === "command" && n.review))
    throw Error(
      "--run can't be used on a graph with a reviewer, because there is no task or change to review here. Use it for a task with --graph instead",
    );
  const controller = new AbortController();
  for (const s of ["SIGINT", "SIGTERM"])
    process.once(s, () => controller.abort(new Halt("cancelled")));
  console.error("Running checks in " + process.cwd());
  const run = new Session(
    newUsage(),
    parseFeatures("none,+cancellation,+verification_graph"),
    {
      verificationGraph: graph,
      coding: { verification_graph: { control: "observe" } },
      signal: controller.signal,
    },
    "",
    "none",
  );
  await run.coding.start();
  await run.coding.finish([]);
  const { first, reason, path } = run.coding.graph!.summary;
  console.log(
    `\n${path.join("\n")}\n\n${first === "passed" ? "PASS" : "FAIL"}${reason ? ": " + reason : ""}`,
  );
  if (first !== "passed") process.exitCode = 1;
}
if (import.meta.main ?? process.argv[1]?.endsWith("graph.ts"))
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 2;
  });
