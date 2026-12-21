# Tool protocol corrections

An adapter recognizes a specific malformed response and returns a fixed hint or undefined. The core owns retry budgets, permission checks, trace events and replay. It never executes printed requests. Model names do not select an adapter.

To opt in, add the following to an existing native model configuration.

```json
{
  "recovery": {
    "trigger": "invalid_tool_call",
    "protocol": "function-tags",
    "strategy": "retry",
    "attempts": 1
  }
}
```

The function-tags adapter targets a missing opening wrapper observed with Qwen3-Coder on Ollama. Avoid it on tasks that deliberately produce literal incomplete markup. No bundled profile enables it. Early experimental configs and replay tapes with invalid_tool_call but no protocol now fail validation. Add a protocol to a config and record a new tape before comparing.

New protocols belong here. Register the pure correction function in index.ts, include positive and negative samples in test/protocol.test.ts, then compare against recovery disabled with the [eval framework](../eval/SUITES.md). Never return executable calls or interpolate generated text into the correction. The adapter is selected from the registry, never loaded from a config path.
