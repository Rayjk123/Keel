# Models

Keel talks to any server that speaks the OpenAI-style `/chat/completions` API. Pick where your model runs, then point Keel at it with `BASE_URL`, `MODEL` and, if the API needs one, `API_KEY`.

## Ollama

[Ollama](https://ollama.com) runs models on your own machine:

```bash
ollama pull qwen3-coder:30b
BASE_URL=http://localhost:11434/v1 MODEL=qwen3-coder:30b node agent.ts "your task"
```

## A hosted API

Point `BASE_URL` at any OpenAI-compatible endpoint and set `MODEL` and `API_KEY`:

```bash
BASE_URL=https://api.example.com/v1 MODEL=my-model API_KEY=sk-... \
  node agent.ts "your task"
```

## OpenRouter

[OpenRouter](https://openrouter.ai) puts hundreds of models behind one OpenAI-style API, including big open models like DeepSeek that won't fit on a laptop. Create a key, then use the model names from its site:

```bash
BASE_URL=https://openrouter.ai/api/v1 MODEL=deepseek/deepseek-v4.1-flash API_KEY=sk-or-... \
  node agent.ts "your task"
```

To benchmark through OpenRouter, give Harbor the model with an `openrouter/` prefix and pass the address and key with the `KEEL_` settings. Keel hands the key to each task's container without writing it to the run logs:

```bash
export KEEL_BASE_URL=https://openrouter.ai/api/v1
export KEEL_API_KEY=sk-or-...
MODELS=openrouter/deepseek/deepseek-v4.1-flash bench/baseline.sh
```

Open models are served by several hosts on OpenRouter, and some handle tool calls better than others. If a run shows malformed tool calls, try pinning a host in your OpenRouter settings.

Set `KEEL_PROVIDER` (or `provider` in a profile) to prefer a specific OpenRouter provider — for example, `KEEL_PROVIDER=Ionstream`. This sets a preference, not a lock: if the named provider is unavailable, OpenRouter falls back to others. The serving provider is recorded in traces as `serving_provider` for each request.

## Claude

The `anthropic` connection speaks Claude's own Messages API, so prompt caching, effort levels and Claude's reasoning all carry through a long task. Create a key in the [Claude Console](https://platform.claude.com), then use the Sonnet profile:

```bash
API_KEY=sk-ant-... node agent.ts --config profiles/sonnet.json "your task"
```

`maxOutputTokens` in the profile sets the longest reply (32,000 tokens by default).

## Claude Code

Already signed in to [Claude Code](https://code.claude.com)? The `claude-code` connection asks it for each reply, while Keel runs the loop with its own prompt, tools and checks:

```bash
claude auth login
node agent.ts --config profiles/sonnet-claude-code.json "your task"
```

This is for your own work on your own machine, and it counts toward your Claude plan's limits. Keel starts the `claude` command with its built-in tools, settings, hooks and memory turned off, and never reads your sign-in. It checks before every reply that Claude Code is signed in with a plan, and stops if it isn't.

Claude Code adds a line about its identity and a note about your environment. The conversation travels as one JSON message, and tool calls come back through a structured reply. Each trace names the connection and lists these additions, so you can keep its results apart from `anthropic` runs. Use `anthropic` to measure prompts and tool formats, and for benchmarks.

## Settings for each model

A profile can also choose what the model sees:

| Setting        | Choices                                                                                       |
| -------------- | --------------------------------------------------------------------------------------------- |
| `systemPrompt` | `default`, `shared` (the same core instructions in text and native mode) or `{"text": "..."}` |
| `tools.native` | `all`, or `bash` to offer only `bash`                                                         |
| `textReplies`  | `strict`: exactly one fenced `bash` block per reply in text mode                              |

```json
{
  "systemPrompt": "shared",
  "tools": { "native": "bash" }
}
```

## AWS Bedrock

Bedrock has its own API, so Keel reaches it through a small local proxy in `bedrock/` that signs each request with your AWS credentials. [AWS Bedrock](bedrock.md) covers setting it up and using it in benchmarks.
