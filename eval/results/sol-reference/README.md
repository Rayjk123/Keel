# Sol paired pilot

Both routes requested gpt-6.2-sol through Codex CLI 0.171.0. Each directory preserves the protocol and JSONL outcomes, including CLI usage. Grades use fixed answer keys. Codex is the reference implementation.

| Run | Direct Codex | Keel via Codex |
|---|---|---|
| [Four short coding questions](lab-reference/results.jsonl) | 4/4 | 4/4 |
| [First range.js edit](lab-edit/results.jsonl) | Pass | Failed after read with proxy_format |
| [Fresh edit with structured actions](lab-edit2/results.jsonl) | Pass | Pass with read and edit |

The first proxy expected free-form JSON and did not retain the rejected response. The replication used a [constrained action schema](lab-edit2/action.json). Keep the first failure in the record. One successful replication cannot establish the failure rate or isolate the effect of the schema.

The edit grader requires DONE and exactly the corrected file bytes with no extra entries. It never executes the candidate. Direct Codex had workspace-write in a temporary directory. Its recorded command types do not prove the read-first instruction was followed. Keel had only range.js read and edit, with each next action supplied by a fresh read-only Codex invocation. The short questions alternated route order. Both edits ran direct first.

The model identifier is matched. System prompts, wrapper, tool surface, confirmation turns, caching and context overhead differ. CLI token totals include that overhead. These are integration checks, with too few independent tasks to rank harnesses or compare model quality.
