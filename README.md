<p align="center">
  <a href="https://keeljourney.dev/">
    <img src="docs/assets/banner.svg" style="height: 10em" alt="Keel: learning by building, one port at a time" />
  </a>
</p>

<p align="center"><strong>[&nbsp;<a href="https://keeljourney.dev/">Read the Docs</a>&nbsp;]</strong></p>

<p align="center">
  <a href="https://github.com/Rayjk123/Keel/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Rayjk123/Keel/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue"></a>
  <a href=".nvmrc"><img alt="Node 22.18+" src="https://img.shields.io/badge/Node-22.18+-339933?logo=nodedotjs&logoColor=white"></a>
  <a href="agent.ts"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white"></a>
</p>

---

**Learning by building, one port at a time.**

Keel is my learning log, written in code. Each destination is something I wanted to understand properly, so I built it myself, measured how well it worked, wrote down what I learned, and then sailed on to the next one.

Every destination has its own code, its own write-up on the [docs site](https://keeljourney.dev/), and a way to run it yourself.

## The journey

| #   | Destination                                                            | What I built                                                                                            | When          |
| --- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------- |
| 1   | [One-file agent](https://keeljourney.dev/destinations/one-file-agent/) | A coding agent in a single TypeScript file, benchmarked on Terminal-Bench, SWE-bench and Aider Polyglot | November 2026 |

The next port isn't chosen yet. When it is, it gets its own row here and its own section on the docs site.

## Destination 1: One-file agent

The first destination was the smallest agent I could build that still does real work. It takes a task in plain English, then works on it the way a developer would: it looks around, runs commands, reads the output, and keeps going until the job is done. It's a handful of small TypeScript files, started from `agent.ts`, with no SDK and no dependencies.

- **Code map.** Start with `agent.ts`, then follow the prompts in `prompts.ts`, the tools in `tools.ts` and the run controls in `reliability.ts`.
- **Real tools.** `bash`, `read`, `write`, `edit` and `patch`, called through native tool calling, with forgiving edits and Codex-style multi-file patches.
- **Zero dependencies.** It uses Node's built-in `fetch` and nothing else.
- **Works with any model.** It speaks the standard OpenAI-style chat API, so it runs on local models through Ollama, on hosted APIs, or on AWS Bedrock.
- **Benchmark-ready.** It runs on Terminal-Bench, Aider Polyglot and SWE-bench, so every change gets a score.
- **Every feature switches off.** Native tools, streaming, reasoning replay and the rest each turn off on their own, so you can measure exactly what each one is worth.

### Try it

You need Node 22.18 or later (an `.nvmrc` is included, so `nvm use` picks the right version) and a model to talk to. The quickest way to get one is [Ollama](https://ollama.com):

```
ollama pull qwen3-coder:30b
BASE_URL=http://localhost:11434/v1 MODEL=qwen3-coder:30b node agent.ts "create a script that prints the first 20 primes"
```

Keel works in the folder you run it from, so try it in a scratch directory first.

| Setting          | Default                    | What it does                                                                                                                                                                                               |
| ---------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BASE_URL`       | `http://localhost:8000/v1` | The chat API to call                                                                                                                                                                                       |
| `MODEL`          | required                   | The model name                                                                                                                                                                                             |
| `API_KEY`        | `none`                     | Bearer token, if your API needs one                                                                                                                                                                        |
| `FEATURES`       | all on                     | Features to switch, in order: `-streaming` turns one off, `none,+native_tools` starts from nothing. `--disable-features streaming` does the same on the command line. See `features/`                      |
| `MAX_STEPS`      | `200`                      | Model replies allowed per task                                                                                                                                                                             |
| `EFFORT`         | unset                      | Reasoning effort, sent as `reasoning_effort`, for example `low`, `high` or `max`                                                                                                                           |
| `CONTEXT_WINDOW` | automatic                  | Override the context window in tokens. On port 11434 Keel looks up the loaded model in Ollama's `/api/ps`, falls back to 4,096 and checks again after the first reply. Other endpoints default to 128,000. |
| `USAGE_FILE`     | unset                      | Save request counts, token totals and context events as JSON.                                                                                                                                              |

### Work with Keel every day

`keel` is a conversation instead of a single task: it sets a project up, asks before risky commands, runs your checks after a change, and can undo or commit what it did. See [Daily use](DAILY.md).

### Let Keel work through a list

`npm run improve` takes the next task from a list, does it in a separate copy, runs your checks and a reviewer, and hands you a branch with proof. You decide what gets merged. See [Let Keel work through a list](improve/README.md).

### Coding features

[Set up project checks with a verification graph](VERIFICATION.md): run your own checks, send failures back for repair and refuse unfinished work.

[Configure and evaluate eight opt-in features](CODING.md) for scoped instructions, planning, repository mapping, search, working memory, Git, test feedback and self-review.

Compare [four completion policies](CODING.md#completion-policy) and inspect [recorded completion results](eval/results/completion-v1/README.md). The external benchmark archives include [Trial 1](trial1/README.md), [Trial 2](trial2/README.md) and [partial Trial 3 results](trial3/README.md#recovered-partial-results).

### Model profiles

[Protocol adapters](protocols/README.md) provide optional format corrections. Select one explicitly in the recovery settings.

Use a starter profile for local Ollama or try the offline fixture without a model.

```sh
node agent.ts --config profiles/qwen.json "List the top-level files"
node agent.ts --config profiles/devstral.json --disable-features streaming "Explain README.md"
node agent.ts --replay fixtures/retry.json
```

See [profiles and reliability](RELIABILITY.md) for GPT-OSS, switch precedence, verification, limits and recovery. Only load trusted profiles. They can select a destination for requests and execute a verifier.

[Model control experiments](MODEL-CONTROL.md) cover opt-in observation editing, resource feedback and paired tool discovery trials. Try the offline example with `node agent.ts --replay fixtures/control.json`.

### Explore an agent run

With a model configured, record a task and open the resulting `traces/index.html` in a browser.

```sh
TRACE=metrics TASK_ID=parser-01 EXPERIMENT_ID=baseline node agent.ts "Run the parser tests"
npm run traces
```

Use **Import traces** to read additional run folders locally. Press `/` to search. Select a context bar to inspect the intervention at that step. The **Features** tab shows which switches were on and which actions occurred. A completed run may still be wrong. See [trace recording and analysis](OBSERVABILITY.md) for capture levels, verification and comparisons.

### What does context management buy us?

Run the same task in fresh directories with the same model and window. Compare `FEATURES=all` with `FEATURES=-context_management`. This switch controls the whole policy. With it off, Keel passes the full history to the provider, which may truncate or reject it. Set the provider's own window separately. A smaller Keel window alone simulates pressure.

With it on, Keel estimates the formatted messages and tool definitions, then adjusts using reported prompt tokens. At 50% and 75% it tries to trim to 40% and 65%, protecting the latest three exchanges. Above 85%, or after a partial second trim, it asks for a tool-free summary. It keeps the original task, the latest exchange and a small sample of paths, identifiers and result lines. This heuristic can miss facts. Check exact answers as well as task completion.

Keel reserves 10% of the window (up to 4,096 tokens) for replies. Under pressure it can clip even recent results, keeping both ends. It retries a context rejection once if it can shrink the request. These estimates cannot prevent silent provider truncation.

Compare `trims`, `emergency_trims`, `compactions`, `failed_compactions` and `overflow_retries`. Missing event counters mean zero. The `summary_requests`, `summary_input_tokens` and `summary_output_tokens` counts are included in the overall totals. Record `context_window` and `window_source` alongside your results. A single comparison measures the combined policy, not the effect of each individual stage.

### Run it on a benchmark

Keel includes an adapter for [Harbor](https://harborframework.com), which runs each task in its own Docker container, runs the agent inside it, and scores the result with the task's official tests.

```
export PYTHONPATH=$PWD/bench

harbor run -d terminal-bench/terminal-bench@4 -a keel_agent:KeelAgent -m ollama/qwen3-coder:30b -n 2 -o runs/terminal-bench-4.0
harbor run -d aider/aider-polyglot -a keel_agent:KeelAgent -m ollama/qwen3-coder:30b -n 2 -o runs/aider-polyglot

DOCKER_DEFAULT_PLATFORM=linux/amd64 \
  harbor run -d swe-bench/swe-bench-verified -a keel_agent:KeelAgent -m ollama/qwen3-coder:30b -n 2 -o runs/swe-bench-verified

harbor view runs/terminal-bench-4.0
```

Supported benchmarks: Terminal-Bench 4.0 and 2.0, Aider Polyglot, SWE-bench Verified and SWE-bench Lite. For the 300-task SWE-bench Lite subset, run `python bench/swebench_lite.py --run-id my-run --limit 30` after `pip install -r bench/requirements.txt`.

Want a quick score for one or more models on a fresh machine? After `export MODELS="ollama/qwen3-coder:30b ollama/gpt-oss:20b"`, `bench/setup.sh` gets it ready and pulls those models, and `bench/baseline.sh` runs 10 hand-picked tasks from each benchmark per model, saving everything under `runs/<trial>/<run>/`.

Use `-l 10` to run just the first 10 tasks for a quick check. The [Running the benchmarks page](https://keeljourney.dev/destinations/one-file-agent/benchmarks/running/) has every option, how the Docker setup fits together, and tips for running at scale.

**TODO: [Agents' Last Exam](https://github.com/rdi-berkeley/agents-last-exam).** ALE scores whole agent systems on long, professional tasks that need both a terminal and a desktop, such as Blender, MuseScore and Ardour. It's left out for now because a score there would mostly measure tools Keel doesn't have, not the harness changes these benchmarks exist to isolate:

- Keel has no desktop tools (screenshots, clicks and typing through ALE's computer-use MCP bridge), so many tasks are unsolvable by construction.
- Only about 78 of its 122 tasks run in local Docker. Each is long and costly, so repeating runs to separate a real change from run-to-run noise isn't affordable yet.
- Its task data is gated and its versions change tasks (v1.1 retired 30 and modified 57), so scores need a pinned version to compare.

Add it when Keel can drive a desktop through MCP, and the best model passes at least 35 of the 40 tasks here, at which point these benchmarks stop telling harness changes apart. Before then, a run is only worth it on ALE's command-line-solvable tasks, reported separately.

### Go deeper

The docs site has the full write-up of this destination:

- [Getting started](https://keeljourney.dev/destinations/one-file-agent/getting-started/): settings and your first run.
- [Models](https://keeljourney.dev/destinations/one-file-agent/getting-started/models/): Ollama, a hosted API or AWS Bedrock.
- [AWS Bedrock](https://keeljourney.dev/destinations/one-file-agent/getting-started/bedrock/): use Claude and other models on Bedrock.
- [How it works](https://keeljourney.dev/destinations/one-file-agent/how-it-works/): the loop, the command format and the limits.
- [Adapters](https://keeljourney.dev/destinations/one-file-agent/how-it-works/adapters/): the message format, and how to support a new API.
- [Benchmarks](https://keeljourney.dev/destinations/one-file-agent/benchmarks/): the scoreboard for every run.
- [Running the benchmarks](https://keeljourney.dev/destinations/one-file-agent/benchmarks/running/): Terminal-Bench, Aider Polyglot, SWE-bench Verified and Lite.

## Evaluate Keel

[Add a one-file eval suite](eval/SUITES.md) for scripted CI, matched local model runs and independent review.

Use the [experiment guide](eval/LAB.md) to compare policies on the same task and model. See the [research queue](RESEARCH.md) for priorities, findings and open questions.

Run `npm run eval` for 10 E0 mechanics checks and 65 scripted E1 trials. The [evaluation guide](eval/README.md) covers the 12 behavioral tasks, opt-in local Ollama trials, saved grades and trace comparisons. CI [compares both tiers against saved baselines](eval/README.md#compare-against-a-baseline) and reports per-task changes in pass counts and resource use. External benchmark scores remain under `bench/` and `runs/`.

## Develop

```
npm install
npm run typecheck
npm test
python3 -m unittest discover -s bench -p "test_*.py"
```

The tests require no model credentials or remote provider. Integration tests use local loopback servers.

## What's inside

```
agent.ts                the entry point: reads the task and switches, picks a mode, runs it
prompts.ts              everything Keel says to the model
connections.ts          how a request reaches the model: OpenAI-style, Claude or Claude Code
model.ts                one request to the model, with retries and token counts
messages.ts             the message and adapter types every file shares
text-mode.ts            the original harness: one fenced bash block per reply
tools.ts                bash, read, write, edit and patch
features/               feature registry, adapters and context management
test/                   tests for the loop, adapters, tools, features and Bedrock proxy
eval/                   scripted mechanics and behavioral probes with independent grading
cli/                    the keel command: conversations, permissions, undo and extra tools
bench/keel_agent.py     plugs the agent into Harbor for benchmarking
bench/swebench_lite.py  runs and grades SWE-bench Lite
bench/setup.sh          readies a new machine for benchmarking
bench/baseline.sh       scores models on a hand-picked subset of each benchmark
bedrock/                optional proxy for AWS Bedrock
docs/                   the documentation site
```

## License

[MIT](LICENSE)
