# Model control experiments

Keep using the existing JSON configuration. The defaults and the bundled profiles are unchanged. This example is an experimental condition. Save it as `experiment.json` and run `node agent.ts --config experiment.json "Explain README.md"` in a trusted workspace.

```json
{
  "model": "qwen3-coder:30b",
  "baseUrl": "http://127.0.0.1:11434/v1",
  "features": {
    "native_tools": true,
    "context_management": { "control": "model" }
  },
  "tools": { "exposure": "progressive" },
  "resourceFeedback": true,
  "trace": "metrics",
  "maxSteps": 30,
  "limits": { "tools": 40, "requests": 40, "milliseconds": 300000 }
}
```

## Independent settings

- `context_management` accepts the old booleans or an object. `off` and `harness` correspond to false and true. `model` delegates editing to the agent and stops on context exhaustion, including when a request would consume the reserved reply space. `hybrid` also allows Keel's usual trimming and summarization once the configured threshold is reached. For example, use `{"control":"hybrid","fallbackThreshold":0.85}`. This threshold is a fraction in (0, 1], capped by the reply reserve. Provider overflow can still trigger emergency recovery in hybrid mode. Disabling context management via CLI removes editing.
- `tools.exposure` selects `all` or `progressive`. Both expose the same built-in tool names and instructions in native mode. Progressive starts with just bash and the Keel runtime schema. The model can request a schema with `{"action":"load","tool":"read"}`. Loaded schemas appear on the next model request and stay available for that run. A call to an unloaded tool is blocked, including one in the same batch as its load request. Progressive requires native tools. Schema exposure does not sandbox the shell.
- `resourceFeedback` adds a status line to the system prompt on agent requests. It reports the last calibrated prompt size when available, the detected window, cumulative tokens, requests and tool calls, configured limits and remaining time where available. This changes the prompt and may affect caching. Keep it fixed when measuring discovery.
- Omit these options for legacy behavior. The model cannot disable verification, increase hard limits, rewrite system or task messages, or grant itself file access through these actions. Existing environment and CLI overrides still apply.

## Model interface

A native model calls the `keel` function with an action. A text model uses a single fenced bash line such as `keel list` or `keel replace 2 build passed`. Keel intercepts this syntax inside the text adapter. There is no standalone executable. Each operation counts against the tool limit.

| Action    | Meaning                                                                                      |
| --------- | -------------------------------------------------------------------------------------------- |
| `help`    | Show available actions                                                                       |
| `status`  | Inspect resource use                                                                         |
| `load`    | Request an existing tool schema by name when exposure is configured                          |
| `list`    | List observations with stable numeric IDs, source tools, character lengths and archive flags |
| `drop`    | Archive one observation by id and leave a short marker                                       |
| `replace` | Substitute a shorter model-provided summary, retaining the previous output                   |
| `restore` | Restore the archived output by id                                                            |

The last four operations require model or hybrid context control. Only previously completed ordinary tool outputs are editable. The tool call and result stay paired. The runtime ignores declared fields belonging to other actions and rejects unknown fields. A replacement must reduce the output length. Model summaries can be inaccurate. Restoring can exhaust the context window.

The archive lives with the observation and is private to the run. A hybrid compaction can retire an entire exchange, including its archive. Checkpoints include archived originals, loaded schemas and the next ID. Treat them as sensitive. Recordings replay the saved observations and reconstruct edits without executing filesystem or network operations.

## Evaluate before selecting defaults

```sh
TRACE=metrics node agent.ts --replay fixtures/control.json
npm run eval:control -- qwen
npm run eval:control -- devstral reverse
npm run eval:control -- gpt-oss edit
npm run traces -- traces/discovery
```

The first command is offline. The other probes use bundled local Ollama models and guard the synthetic task so only Keel actions and a read of report.txt are allowed. Each trial has eight steps, eight requests, eight tools and two minutes. A failed trial produces a nonzero exit. The paired probe varies schema exposure and requires an actual read plus the identifier and verdict in the final response. `reverse` swaps order. The separate `edit` probe explicitly asks the model to list, archive and restore an observation and checks the actions and final answer. This tests protocol use. It cannot establish whether agents spontaneously edit context effectively.

Open `traces/index.html` to compare runs. The manifest records controls. Look for `capability.advertised`, `capability.invoked`, `capability.blocked`, `capability.unused_fields` and `context.fallback`. Metrics include action names and before/after character counts without observation text. Compare paired trials across repeated tasks in both orders before drawing conclusions. Use fresh runs after changing the runtime or schema.

## First Ollama pilot

These are development probes with a single synthetic file. The six initial runs used stricter validation that rejected optional arguments belonging to another action. Each model saw each condition once.

| Model           | All schemas                               | Progressive schemas                                              |
| --------------- | ----------------------------------------- | ---------------------------------------------------------------- |
| Qwen3-Coder 30B | Passed                                    | Called status twice and missed the read                          |
| Devstral 24B    | Passed                                    | Finished without reading                                         |
| GPT-OSS 20B     | Read the file but failed the answer check | Passed after three invalid runtime calls and one blocked attempt |

An initial GPT-OSS editing probe exhausted eight steps. We then changed validation to ignore declared but inapplicable fields and trace their names. In the follow-up probe GPT-OSS passed extra fields on all three operations. It successfully listed, dropped and restored the observation, but failed the final answer check.

With that change in place, a second GPT-OSS discovery pair ran in reverse order. The progressive trial requested an operation outside the allowlist and stopped before dispatch. The all-schema trial read the file but failed the final answer check. The validator and order changed between pairs. These results cannot isolate either effect or support a default recommendation. A useful follow-up would hold the runtime revision fixed, randomize condition order and compare verified task outcomes across multiple workloads.
