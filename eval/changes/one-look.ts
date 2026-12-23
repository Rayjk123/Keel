// The simplest reviewer to beat: Sonnet reads the request and the change once, runs nothing and gives a verdict.
import { readFileSync } from "node:fs";
import { claudeCode } from "../../claude-code.ts";
import { parseFeatures } from "../../features/index.ts";
import { command } from "../../subprocess.ts";

const input = JSON.parse(readFileSync(0, "utf8")) as { task: string; changed: string[] };
const git = await command(["git", "diff"], 30_000);
if (git.error || git.status !== 0)
  throw Error("git diff failed: " + (git.error?.message ?? git.stderr));
const res = await claudeCode.send({
  wire: {
    model: process.argv[2] ?? "claude-sonnet-5-6",
    messages: [
      {
        role: "system",
        content:
          "You review a code change before it is accepted. Look for a real bug: a case where the change does not do what was asked, or breaks something that worked. Style and missing tests are not bugs. " +
          'Reply with one JSON object and nothing else: {"outcome": "pass" or "fail", "feedback": "the input or situation that goes wrong and what happens, or an empty string"}.',
      },
      {
        role: "user",
        content: [
          "What was asked:\n" + input.task,
          "The change:\n" + git.stdout,
          ...input.changed.map((f) => `${f} after the change:\n${readFileSync(f, "utf8")}`),
        ].join("\n\n"),
      },
    ],
  },
  features: parseFeatures("none"),
  effort: "medium",
  signal: AbortSignal.timeout(600_000),
  alive() {},
  note() {},
  spent() {},
});
const reply = (await res.json()) as {
  choices?: { message: { content?: string } }[];
  error?: { message?: string };
};
const text = reply.choices?.[0]?.message.content ?? "";
const found = /\{[\s\S]*\}/.exec(text);
if (!found) throw Error(reply.error?.message ?? "no verdict in: " + text.slice(0, 500));
const { outcome, feedback } = JSON.parse(found[0]);
console.log(JSON.stringify({ outcome, feedback }));
