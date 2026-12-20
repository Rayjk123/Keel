import { session } from "../reliability.ts";
import { ModelError, type Usage } from "../model.ts";

type Loaded = { name?: string; model?: string; context_length?: number };

// Ollama's model metadata describes its architectural maximum. /api/ps reports
// the window actually allocated to a loaded model. A cold start needs a recheck.
async function discover(model: string, usage: Usage) {
  const override = process.env.CONTEXT_WINDOW;
  if (override) {
    const tokens = Number(override);
    if (!Number.isSafeInteger(tokens) || tokens <= 0)
      throw new ModelError("CONTEXT_WINDOW must be a positive integer");
    usage.window_source = "explicit";
    return (usage.context_window = tokens);
  }
  if (usage.window_source === "ollama") return usage.context_window!;
  const base = new URL(process.env.BASE_URL ?? "http://localhost:8000/v1");
  if (base.port !== "11434") {
    usage.window_source = "default";
    return (usage.context_window = 128_000);
  }
  if (!usage.context_window || usage.steps === 1) {
    try {
      const cancellation = session(usage)?.signal;
      const timeout = AbortSignal.timeout(1500);
      const res = await fetch(new URL("/api/ps", base), {
        signal: cancellation ? AbortSignal.any([timeout, cancellation]) : timeout,
        redirect: "error",
      });
      if (res.ok) {
        const { models } = (await res.json()) as { models: Loaded[] };
        const names = [model, model + ":latest"];
        const size = models.find(
          (m) => names.includes(m.name ?? "") || names.includes(m.model ?? ""),
        )?.context_length;
        if (size && Number.isSafeInteger(size) && size > 0) {
          usage.window_source = "ollama";
          return (usage.context_window = size);
        }
      }
    } catch {
      // Some OpenAI-compatible proxies do not expose the Ollama API.
    }
  }
  usage.window_source = "ollama-fallback";
  return (usage.context_window = 4096);
}

export async function resolveWindow(model: string, usage: Usage) {
  const tape = session(usage)?.tape;
  if (tape?.replay) {
    usage.window_source = "replay";
    return (usage.context_window = tape.data.windows?.[tape.windowIndex++] ?? tape.data.window ?? 128000);
  }
  const size = await discover(model, usage);
  if (tape) {
    tape.data.window = size;
    tape.data.windows?.push(size);
  }
  return size;
}
