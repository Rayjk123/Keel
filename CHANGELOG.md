# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `starting_snapshot` feature: inject a size-capped view of the working folder and available tools at the start of every task, so the model does not have to explore before it starts. Off by default.
- `time_awareness` feature: inject a time note when about half the budget has passed, and a wrap-up note when about 20% remains. Requires `timeBudgetMs` in the profile or on the command line; without it, shows elapsed time after the first minute. Never changes a benchmark timeout. Off by default. Harbor's container timeout is not exposed to the agent.
- `check_before_finishing` feature: once per task, when the model first claims done, ask it to re-read the original requirements, test each one against its result, and fix anything that falls short before submitting. Off by default.
- `change_of_approach` feature: when loop or no-progress detection would stop the run, tell the model what it has been repeating and ask for a completely different approach, up to two times; on the third, stop normally. Off by default.
- `early_draft` feature: at step 2, ask the model to produce a rough first draft of the required output now and improve it in later steps, without submitting the draft. Off by default.
- `npm run improve`: Keel takes a task from `improve/tasks.json`, does it in a separate copy, runs the project's checks and a reviewer, and hands over a branch with proof. It never merges, and it counts how many changes you accept. `scripts/work.ts` does one task on its own, for anything else that hands out work. Keel's own list starts with ten tasks. See [Let Keel work through a list](https://github.com/Rayjk123/Keel/blob/main/improve/README.md).
- A reviewer step for verification graphs: a second model gets a copy of the project and tries to break the change before Keel accepts it. See [Add a reviewer](https://github.com/Rayjk123/Keel/blob/main/VERIFICATION.md#add-a-reviewer).
- `eval/targeted/evals/versions.json` runs the same tasks on two versions of Keel and says better, worse or no clear difference, along with the smallest gain it could have noticed.
- [Self-improvement evals](https://github.com/Rayjk123/Keel/blob/main/eval/changes/README.md#can-keel-improve-keel): `npm run eval:self` gives a worker 28 real Keel tasks and grades its changes with checks it never sees.
- [Reviewer evals](https://github.com/Rayjk123/Keel/blob/main/eval/changes/README.md): 28 Keel changes, each in a good and a bad version, eight of them with a bug that only shows outside the change. `npm run eval:reviewer` counts how many bad ones a reviewer catches and how many good ones it wrongly rejects.
- `eval/targeted/evals/checks.json` compares a project's own checks three ways: recorded only, stopping on a failure, and sending failures back to the model. Every targeted task now has visible checks as well as hidden ones.
- When a model server rejects a tool call it cannot parse, Keel tells the model what was wrong and asks for the call again, up to four times in a row. It used to resend the same request.
- [Targeted evals](https://github.com/Rayjk123/Keel/blob/main/eval/targeted/README.md): small coding tasks that each run in a sandbox, hidden checks, and one verdict across tasks. `npm run eval:targeted` runs them with scripted replies, local models or hosted models with a spending limit. A pairs run tries every allowed pair of settings together, and a test keeps new settings in it.
- Text mode saves each reply it rejects, with the reason, in the log and the full trace.
- `keel`, a command for daily work: conversations you can interrupt, follow up and resume, one-step project setup, permissions with a macOS sandbox, checks after every change, `/diff`, `/undo`, `/redo` and `/commit`, web lookup and MCP servers. See [Daily use](https://github.com/Rayjk123/Keel/blob/main/DAILY.md). `agent.ts` and benchmarks behave as before.
- Coding policies take new optional settings: `files` and `maxChars` for `instructions`, and `afterChanges`, `seconds` and `maxChars` for `test_feedback`.
- Verification graphs: a JSON file says which checks a project runs, what each result leads to and how many repairs the model gets. `--graph checks.json` turns one on, `npm run graph` checks one without a model, and `VERIFICATION.md` explains them.
- `npm run graph:view`: a local page that draws and edits a verification graph, generates one from the checks a project already has, and replays recorded runs step by step.
- Per-model settings in a profile: `systemPrompt` (`default`, `shared` or your own text), `tools.native` (`all` or `bash`) and `textReplies` (`strict`). Experiments can sweep all three, and traces, recordings and checkpoints keep them.
- `connection` in a profile picks how Keel reaches the model: `openai` (the default), `anthropic` for the Claude API, or `claude-code` for your own signed-in Claude Code. `profiles/sonnet.json` and `profiles/sonnet-claude-code.json` are ready to use.
- `PROFILE` runs a full model profile in `bench/baseline.sh`, and `KEEL_PROFILE` does the same for Harbor and SWE-bench Lite. The manifest records its contents and the run is named after it.
- Native tool calling, now the default: Keel sends its tools in the request and reads structured `tool_calls`, with several calls allowed per reply. `FEATURES=-native_tools` keeps the original fenced-block mode.
- Five tools in `tools.ts`: `bash` (with an optional timeout), `read` (numbered lines with paging), `write`, `edit` (exact replace with forgiving whitespace matching) and `patch` (Codex-style multi-file patches that apply all at once).
- `write`, `edit` and `patch` only change files the model has read, and refuse a file that changed since it was read.
- Clear tool errors, including the closest matching line when an edit misses and a note when a change looks already applied.
- Retries when the model server fails, and a clean stop instead of a crash when it keeps failing.
- Tool calling through the Bedrock proxy, with the translation in `bedrock/convert.ts`.
- `KEEL_API_KEY` passes an API key to benchmark runs, so Keel can be benchmarked through OpenRouter and other hosted APIs. Harbor keeps the key out of its logs.
- Harness features that switch on and off one at a time, so each can be benchmarked on its own: native tools, streaming, reasoning replay, cut-off retry and context management. `FEATURES` sets them, for example `FEATURES=-streaming`, as does `--disable-features streaming` on the command line, and `features/index.ts` lists them.
- `KEEL_FEATURES` and `KEEL_MAX_STEPS` for benchmark runs. Runs record every feature in their manifest, and `bench/baseline.sh` names the harness after what is off, such as `native-tools-no-streaming`.
- Tests for both adapters, every tool, the patch format and the Bedrock translation.
- Context management, a feature of its own (`context_management`): at half the context window Keel trims old reasoning and tool output, again at 75%, and past 85% the model summarizes its work and the task continues from the summary. `CONTEXT_WINDOW` sets the window, with automatic detection for loaded Ollama models. Usage records summary token costs, emergency trims and retries separately.

### Changed

- `agent.ts` is now a short entry point. The prompts live in `prompts.ts`, the model request in `model.ts`, text mode in `text-mode.ts`, and each switchable feature in its own file under `features/`, named after its switch.
- In native mode a task ends when the model replies without a tool call and confirms once, instead of running a completion command.
- Long command output keeps its start and its end.
- The docs now live at https://keeljourney.dev.
- Reframed the project as a learning journey with the tagline "Learning by building, one port at a time". The one-file agent is Destination 1.
- Docs are organized by destination: a journey home page, then a section per destination.
- `bench/baseline.sh` needs `MODELS`, and `bench/setup.sh` pulls only the Ollama models it lists.
- The Benchmarks page groups models by family, with charts of each model's best score, what native tools and higher effort change, and why tasks fail.

### Added

- MIT license.
- GitHub Actions workflow that type-checks and tests every push and pull request.
- `npm run typecheck`, powered by TypeScript.
- `.nvmrc` pinning Node 22.18.0.
- Package metadata: description, repository, keywords and license.
- Documentation site built with MkDocs Material and published to GitHub Pages.
- `bench/swebench_lite.py`: runs Keel on SWE-bench Lite and grades the patches, with resumable runs and automatic Node download.
- Benchmark instructions for Terminal-Bench 4.0 and Aider Polyglot through Harbor.
- Logo and banner, and a README header with badges.
- `PROXY_HOST` for the Bedrock proxy, so benchmark containers on Linux can reach it.

### Fixed

- `keel sessions` and `/sessions` show when each session was last used in your computer's time zone instead of UTC.
- Keel says "1 message" instead of "1 messages".
- A profile, verification graph or `settings.json` that is not valid JSON is now named in the error, along with what the parser said.
- Keel no longer fails with `other side closed` when a command outlasts the model server's keep-alive timeout, as with the Bedrock proxy or vLLM.
- `bench/setup.sh` and `bench/baseline.sh` work on Linux, and `bench/swebench_lite.py` uses `KEEL_BASE_URL` like the Harbor runs.

## [0.1.0] - 2026-11-20

### Added

- `agent.ts`: a single-file coding agent that works through a bash tool over any OpenAI-compatible chat API.
- Text adapter that reads one fenced `bash` block per reply, so it works the same on every model and server.
- Canonical `Part` and `Message` types with an `Adapter` interface for supporting new APIs.
- Completion signalled by a command that prints `COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT`.
- Test suite that runs the real loop against a scripted fake model server.
- Harbor adapter (`bench/keel_agent.py`) for Terminal-Bench and SWE-bench.
- Optional AWS Bedrock proxy (`bedrock/`).
