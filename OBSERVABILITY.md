# Keel trace explorer

Run `npm run traces` to build a self-contained snapshot at `traces/index.html`. Open it directly in a browser. There is no web server, collector or network request. The page holds all loaded runs in memory, so scope large experiments to a subset. Regenerate the snapshot or import the folder again to see new records.

## Record a run

```sh
export BASE_URL=http://localhost:11434/v1 MODEL=qwen3-coder:30b
TRACE=metrics EXPERIMENT_ID=baseline TASK_ID=build-01 node agent.ts "Run the build and report the result"
npm run traces
```

The CLI defaults to off. Harbor and SWE-bench Lite default to metrics. Set `KEEL_TRACE=off` on the benchmark launcher to disable it. Harbor stores runs under the agent logs. SWE-bench Lite stores them under each trial. Run `npm run traces -- runs/my-trial` to collect nested traces.

| Mode            | What gets recorded                                                                                          |
| --------------- | ----------------------------------------------------------------------------------------------------------- |
| `TRACE=off`     | Existing usage reporting only                                                                               |
| `TRACE=metrics` | Timing, counts, configuration, identifiers, tool names, sizes, errors and feature decisions                 |
| `TRACE=full`    | Metrics plus up to 4,096 characters each of the task, visible responses, tool arguments and returned output |

Keep labels such as `TASK_ID`, `EXPERIMENT_ID`, `MODEL`, `TRACE_PROVIDER` and `KEEL_REVISION` free of secrets. Without a task label, Keel uses a shortened hash. Metrics omit prompt and response contents, commands, paths and raw exception messages. They do keep the names of the steps in your verification graph. Full mode filters common credentials on a best-effort basis. It can still expose private code and secrets. Use it only for safe inputs. Keel excludes structured model reasoning and measures its size. Provider text can still include reasoning. The HTML contains the loaded data. Treat it as sensitive as the recordings. Store traces outside an agent's workspace when it should have no access to them.

## Investigate an outcome

1. Filter to **Compacted** or **Retried**. Search for a tool, event name, span ID or task. Matching text in full traces is searchable too.
2. The timeline pairs start and end events. Select an operation for details. Context bars show estimated tokens by step. Purple indicates space freed by a successful trim or compaction. Click a bar to see the corresponding event.
3. Check **Features** and **Run details**. A summary request is part of its compaction span. Its tokens already contribute to total usage. Avoid adding overlapping durations. First chunk timing measures the first stream bytes, which may be a heartbeat.
4. Compare the same tasks across configurations. The numbers describe events, not causal effects. Missing provider token reports can result in zero usage. Check individual model events before interpreting costs.

## Files and verification

Each run creates a UUID directory in `TRACE_DIR` (default `traces`) containing a manifest, append-only events and a final summary. The manifest fingerprints the TypeScript source set once per worker process. Benchmark manifests also record the Git revision and per-file hashes.

A caller can supply a W3C version 00 `TRACEPARENT` for correlation. Records have schema version 1, a sequence number, step, trace and span IDs, elapsed milliseconds, event name and data. Paired spans share an ID. Events use the run as their default parent. The sink contract is in `observability.ts`. The wire format is local JSONL. No OTLP exporter is required or included.

The recorder batches up to a 256 KiB serialized payload budget including pending writes, flushing at 64 KiB, every second and at normal shutdown. This limit excludes object overhead and transient copies. Slow storage can cause dropped events. A missing summary, malformed line, sequence gap or failed write marks a recording partial. A hard kill can lose buffered events. Keep partial traces for diagnosis and exclude them from comparisons.

An independent verifier can place `verification.json` next to the summary, containing `{"run_id":"<matching UUID>","result":"passed"}` or `"failed"`. Otherwise verification stays unknown. This is a local association, not proof that the verifier was trusted. Use a separate trusted verifier for benchmark scores.

```sh
npm run inspect -- traces
npm run analyze -- traces
npm run compare -- runs/control runs/treatment
npm run bench:traces
```

Inspect accepts a directory and optional run ID prefix. Analyze and compare report descriptive totals for complete recordings. They do not pair tasks. The benchmark uses concurrent calls in a single process with two instant mock replies each. It measures recording and file costs without inference. It does not measure isolated worker memory or the percentage overhead of a real model run.

## Compare two individual runs

Open **Compare runs** in the explorer, or append `#compare` to the snapshot URL. Run A starts with the selected trace. For B, the viewer prefers a complete run of the same task with a different context window or feature configuration. It compares captured task text when available on both sides and falls back to task IDs. Captured text may be redacted or truncated, so check the task and configuration before interpreting differences.

Select either run or use the swap button. Each metric shows A → B and the signed difference B minus A. Partial recordings suppress deltas. The configuration section highlights differences in the model, source fingerprint, capture mode, window, step limit and feature switches.

Rows align by agent step. Retries and summaries stay inside that step. **First action difference** jumps to the first changed sequence of model calls, tool calls, interventions, finishes or errors. It compares tool arguments only when both traces use full capture. Timing, token counts and response text alone do not trigger a highlight. Expand a step and its operations to inspect those details. Search filters both columns together. A missing step may mean early termination or lost events.
