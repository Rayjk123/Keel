import { session } from "../reliability.ts";
import { ModelError, type Usage } from "../model.ts";

type Loaded = { name?: string; model?: string; context_length?: number };
type OpenRouterEntry = { id?: string; context_length?: number };

async function discoverOpenRouter(
  model: string,
  base: URL,
  cancel?: AbortSignal,
): Promise<number | undefined> {
  const apiKey = process.env.API_KEY;
  if (!apiKey) return undefined;
  try {
    const url = new URL("/api/v1/models", base);
    const timeout = AbortSignal.timeout(3000);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout,
      redirect: "error",
    });
    if (!res.ok) return undefined;
    const { data } = (await res.json()) as { data?: OpenRouterEntry[] };
    if (!Array.isArray(data)) return undefined;
    const entry = data.find((m) => m?.id === model);
    const size = entry?.context_length;
    if (typeof size === "number" && Number.isSafeInteger(size) && size > 0) return size;
  } catch {
    // Network error or unexpected shape — fall back to default.
  }
  return undefined;
}

function isOpenRouter(base: URL) {
  return base.hostname === "openrouter.ai" || base.hostname === "eu.openrouter.ai";
}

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
  if (usage.window_source === "openrouter") return usage.context_window!;
  const base = new URL(process.env.BASE_URL ?? "http://localhost:8000/v1");
  if (isOpenRouter(base)) {
    const failures = usage.openrouter_lookup_failures ?? 0;
    if (usage.window_source === "openrouter-fallback" && failures >= 3)
      return usage.context_window!;
    const cancel = session(usage)?.signal;
    const size = await discoverOpenRouter(model, base, cancel);
    if (size !== undefined) {
      usage.window_source = "openrouter";
      return (usage.context_window = size);
    }
    usage.window_source = "openrouter-fallback";
    usage.openrouter_lookup_failures = failures + 1;
    return (usage.context_window = 128_000);
  }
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
        const { models } = (await res.json()) as { models: (Loaded | null)[] };
        const findSize = (name: string) =>
          models.find((loaded) => {
            const size = loaded?.context_length;
            return (
              (loaded?.name === name || loaded?.model === name) &&
              typeof size === "number" &&
              Number.isSafeInteger(size) &&
              size > 0
            );
          })?.context_length;
        const hasTag = model.slice(model.lastIndexOf("/") + 1).includes(":");
        const size = findSize(model) ?? (hasTag ? undefined : findSize(model + ":latest"));
        if (size !== undefined) {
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
    return (usage.context_window =
      tape.data.windows?.[tape.windowIndex++] ?? tape.data.window ?? 128000);
  }
  const size = await discover(model, usage);
  if (tape) {
    tape.data.window = size;
    tape.data.windows?.push(size);
  }
  return size;
}
