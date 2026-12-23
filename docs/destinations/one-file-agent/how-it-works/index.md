# How it works

Keel is a loop with four steps.

```mermaid
flowchart LR
    A[Ask the model] --> B[Run its tools]
    B --> C[Show it the results]
    C --> A
```

1. **Ask.** Send the task, the conversation so far and the list of tools to the model.
2. **Act.** The model replies with one or more tool calls: run a command, read a file, edit it. Keel runs each one.
3. **Observe.** Each result goes back to the model, matched to the call that asked for it.
4. **Repeat** until the model replies without calling a tool, which means it is finished.

## The tools

Keel gives the model five tools, the same small set that Pi, Codex and Hermes build on. They live in `tools.ts`.

| Tool    | What it does                                                                                             |
| ------- | -------------------------------------------------------------------------------------------------------- |
| `bash`  | Runs a command and returns its output followed by the exit code. Takes an optional `timeout` in seconds. |
| `read`  | Returns a file's lines with line numbers, 2,000 lines at a time, with `offset` and `limit` for paging.   |
| `write` | Creates a file, or replaces a whole file, making any missing folders.                                    |
| `edit`  | Replaces one exact piece of text with another. The text must appear once, unless `replace_all` is set.   |
| `patch` | Applies a patch that changes, adds, deletes or moves several files at once.                              |

### Forgiving edits

Models often get whitespace slightly wrong when they quote code back. When the exact text isn't found, `edit` tries looser matches in order: ignoring trailing whitespace, then indentation, then runs of spaces. It reports which one it used.

When nothing matches, the error points to the closest line in the file. If the new text is already there, it says the change may already be applied. Both help the model recover on its next turn.

### Read before you change

`write`, `edit` and `patch` only change a file the model has read, and only if it hasn't changed since, for example because a command rewrote it. Otherwise the model gets an error asking it to read the file first, and nothing is touched. That stops a model from overwriting code it never looked at, or editing from an out-of-date picture of a file.

Files the model created or changed itself count as read, so several edits in a row need only one read. Creating new files is always allowed. Claude Code uses the same rule.

### The patch format

`patch` uses the format Codex models are trained on:

```
*** Begin Patch
*** Update File: src/app.py
@@ def total
 def total(a, b):
-    return a - b
+    return a + b
*** Add File: src/util.py
+def helper():
+    return 1
*** Delete File: src/old.py
*** End Patch
```

Lines starting with a space are context, `-` removes a line and `+` adds one. The optional `@@` line names a nearby line, which picks the right spot when the same code appears twice. `*** Move to:` after an `Update File` line renames the file.

A patch applies all at once: if any part fails, no file changes.

## Native tool calling

Keel sends the tools in the request's `tools` field, and the model answers with structured `tool_calls`. This is how Claude Code, Codex and most modern agents talk to models. Models are trained on it, they can call several tools in one reply, and a tool call can't get lost in formatting.

The original text mode is still there. Set `FEATURES=-native_tools` and Keel asks for one fenced `bash` block per reply instead, exactly as in the first version. It's useful for models or servers whose tool calling is unreliable, and for comparing the two on the [scoreboard](../benchmarks/index.md).

## What the model sees

A `bash` result is the command's output, with stdout and stderr together, followed by the exit code:

```
total 8
drwxr-xr-x  2 user  staff  64 Nov 20 09:00 .
[exit code: 0]
```

Output longer than 10,000 characters keeps its first 2,000 and last 8,000 characters, with a note of how much was left out. That way the model sees both how a command started and how it ended.

A tool that fails returns a message starting with `error:`, such as a missing file or an edit that didn't match. The run carries on, so the model can fix its call.

## The model's reasoning

When the server returns a model's reasoning with a reply, Keel keeps it and sends it back unchanged with that reply on every later turn, so the model builds on its earlier thinking instead of starting again. Keel reads the text from `message.reasoning`, the field Ollama and OpenRouter use, and keeps `message.reasoning_details` as an opaque list. It only looks inside to join a streamed entry's pieces, which share an `index`. Both modes do this, and in text mode a `bash` block inside the reasoning is never run. A reply Keel leaves out of the history, because it was cut off or, in text mode, had no command, leaves its reasoning out too.

## Streaming

Keel asks for a streamed reply (`stream: true`, with `stream_options.include_usage`) and joins the pieces into one message: the text, the tool calls by their `index`, the reasoning, the finish reason and the usage. A server that answers with plain JSON instead works too. A reply can take as long as it needs while it keeps arriving, but if the server sends nothing at all for 5 minutes, Keel gives up on that request and retries it. A server can keep a quiet connection open with SSE comments such as `: keepalive`.

An error the server sends inside the stream, as `data: {"error": {"message": ..., "code": ...}}`, fails the request like an HTTP error with that code: a client error such as 400 stops the run, and anything else is retried. So is a stream that ends before its finish reason.

## Usage

Set `USAGE_FILE` to a path, and Keel writes the task's running totals there as JSON after every reply: `steps` (model replies), `input_tokens`, `output_tokens`, `cache_read_tokens` and `cache_write_tokens`. They add up each reply's `usage`: input is `prompt_tokens`, which includes cached tokens, cache reads are `prompt_tokens_details.cached_tokens`, cache writes are `prompt_tokens_details.cache_write_tokens`, and output is `completion_tokens`, reasoning included. Failed attempts don't count. The benchmark scripts set it, so every task records what it used.

## Finishing a task

The model finishes by replying without a tool call. Keel then asks once to confirm: if the task is done, the model replies again with a short summary, and that summary is the final answer. If it isn't, the model just carries on calling tools.

The check catches models that describe their next step in words and forget to call the tool.

A reply cut off at the output limit doesn't count as finishing. Keel runs none of it and tells the model to reply again more briefly. Format tokens that leak into a tool name, such as `bash<|channel|>analysis`, are dropped, so the call still reaches the `bash` tool.

## Switching features off

Every harness feature can be turned off on its own, so a benchmark can measure exactly what one feature is worth. They're all on by default. `FEATURES` lists the changes, applied in order:

| `FEATURES`                     | What runs                       |
| ------------------------------ | ------------------------------- |
| unset                          | Everything on                   |
| `-streaming`                   | Everything except streaming     |
| `-streaming,-reasoning_replay` | Everything except those two     |
| `none,+native_tools`           | Only native tools, nothing else |

| Feature              | What it does                                                                                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `native_tools`       | Calls `bash`, `read`, `write`, `edit` and `patch` as native tools. Off, Keel asks for one fenced `bash` block per reply      |
| `streaming`          | Streams every reply, so a request fails only when the connection goes quiet. Off, it waits for one whole reply               |
| `reasoning_replay`   | Sends the model's reasoning back with its reply on every later turn. Off, reasoning is dropped from the history              |
| `cut_off_retry`      | Tells the model when a reply hits the output limit, instead of acting on it. Off, a cut-off reply is taken as it is          |
| `context_management` | Keeps long tasks inside the context window, as [below](#context-management). Off, the history grows until the server cuts it |

On the command line, `--disable-features` does the same before the task, and applies on top of `FEATURES`:

```
node agent.ts --disable-features streaming,reasoning_replay "fix the failing test"
```

Keel prints which features are off when it starts. Each feature lives in its own file under `features/`, named after its switch, such as `features/streaming.ts`. Adding one means adding a file and a line to `features/index.ts`.

## Context management

A long task can outgrow a model's context window. Some servers reject the request. Others drop early messages, including the task itself. Use `CONTEXT_WINDOW` to set a budget in tokens. Without an override, Keel checks Ollama's running model on port 11434. It uses 4,096 tokens until the model loads and checks again after the first reply. Other endpoints default to 128,000.

Keel estimates the messages the adapter sends, including tool schemas and excluding any reasoning hidden by the replay switch. It starts at one token per three characters, then uses the provider's previous prompt count to estimate changes. All thresholds are estimates.

| When the history passes                 | Keel                                      | Down to |
| --------------------------------------- | ----------------------------------------- | ------- |
| 50% of the window                       | trims old reasoning, then old tool output | 40%     |
| 75%                                     | trims again                               | 65%     |
| 85%, or the second trim can't reach 65% | compacts the history into a summary       |         |

**Trimming** removes old reasoning first. Then it shortens the largest old tool results, keeping the beginning, the end and up to three short lines matching identifiers or outcomes. It protects the latest three results and replies during routine trimming. Each target leaves room to grow. Changing an early message can cost a prompt cache hit.

**Compaction** asks for a summary without offering tools. Keel keeps the original system prompt and task, the latest exchange, and up to twelve short observations such as identifiers, test outcomes and attempted edits. These observations can help when a summary omits a detail. They are incomplete and can become stale. Keel requires a fresh read before editing a file after compaction.

Keel rejects empty, cut-off or non-shrinking summaries and replies that request tools. Two failures stop further summary attempts. A successful compaction resets trimming. Keel waits for four new messages before compacting again and stops summarizing if the task and summary alone occupy half the window.

**Emergency handling** reserves 10% of the window up to 4,096 tokens for a reply. Even recent results can be clipped to fit. Keel can omit whole older exchanges from the summary request. If the provider rejects a normal request for context length, Keel retries once when it can shrink the request. An irreducibly large task stops with an error.

**Experiment** Compare identical fresh tasks with `FEATURES=all` and `FEATURES=-context_management`. Check the exact answer and whether any context actions ran. Compare total tokens with the portion spent on summaries in `USAGE_FILE`. The switch measures the combined policy. A task that never crosses a threshold tells you little about summarization.

## Limits

| Limit                               | Value                                                     |
| ----------------------------------- | --------------------------------------------------------- |
| Model replies per task              | 200, or `MAX_STEPS`                                       |
| Time per command                    | 120 seconds, up to 600 when the model asks                |
| Output kept per command             | 10,000 characters                                         |
| Lines per read                      | 2,000                                                     |
| Retries when the model server fails | 3, with a growing pause                                   |
| Silence before a request is retried | 5 minutes, or `IDLE_TIMEOUT_MS`                           |
| Context window                      | `CONTEXT_WINDOW`, Ollama detection, or the defaults above |

If the server still fails after the retries, Keel stops the run cleanly and reports the error, so a benchmark records a result for the task.
