// Model and connection discovery for the web UI model picker.
// All detection is best-effort: failures return empty lists, never throw.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import type { ConnectionName } from "../connections.ts";
import { profile as parseProfile, readJson } from "../config.ts";
import type { Store } from "./store.ts";

const run = promisify(execFile);

export type ModelInfo = { id: string; name: string };

export type ConnectionInfo = {
  id: ConnectionName | "openrouter";
  name: string;
  where: string;
  available: boolean;
  hint?: string; // set-up hint when not available
  models: ModelInfo[];
  // Base URL for API calls (populated for Ollama, omitted for cloud services).
  baseUrl?: string;
  // Environment variable that holds the API key for this connection (empty for Ollama / claude-code).
  apiKeyVar?: string;
};

// Static list of well-known Claude models available through claude-code.
const CLAUDE_MODELS: ModelInfo[] = [
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
  { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
];

// Static list of well-known Anthropic API models.
const ANTHROPIC_MODELS: ModelInfo[] = [
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
  { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
];

async function checkClaudeCode(): Promise<boolean> {
  try {
    await run("claude", ["--version"], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

function ollamaBase(env: NodeJS.ProcessEnv): string {
  const raw = env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
  const withScheme =
    raw.startsWith("http://") || raw.startsWith("https://") ? raw : `http://${raw}`;
  return withScheme.replace(/\/$/, "");
}

async function listOllamaModels(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ models: ModelInfo[]; base: string }> {
  const base = ollamaBase(env);
  try {
    // OLLAMA_HOST may be set by tests or the user to point at a non-system Ollama instance.
    const url = `${base}/api/tags`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return { models: [], base };
    const data = (await res.json()) as {
      models?: { name: string; details?: { families?: string[]; family?: string } }[];
    };
    // Filter out embedding-only models using the families Ollama reports in /api/tags.
    // Embedding families (nomic-bert, bert, mxbai-bert, etc.) cannot generate chat completions.
    const EMBED_FAMILIES = new Set(["nomic-bert", "bert", "mxbai-bert"]);
    const chatModels = (data.models ?? []).filter((m) => {
      const fams = m.details?.families ?? (m.details?.family ? [m.details.family] : []);
      return fams.length === 0 || fams.some((f) => !EMBED_FAMILIES.has(f));
    });
    return { models: chatModels.map((m) => ({ id: m.name, name: m.name })), base };
  } catch {
    return { models: [], base };
  }
}

export async function detectConnections(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ConnectionInfo[]> {
  const [claudeOk, ollamaResult] = await Promise.all([checkClaudeCode(), listOllamaModels(env)]);
  const { models: ollamaModels, base: ollamaBaseUrl } = ollamaResult;

  // Keys checked by name but NOT exposed to the picker or commands — the server
  // must route them to API_KEY by destination when the worker is set up.
  const hasAnthropicKey = !!env.ANTHROPIC_API_KEY;
  const hasOpenRouterKey = !!env.OPENROUTER_API_KEY;

  return [
    {
      id: "claude-code" as const,
      name: "Claude",
      where: "Sends your code to Anthropic, uses your Claude plan",
      available: claudeOk,
      // "claude --version" does not confirm sign-in; just check if the binary exists.
      hint: claudeOk ? undefined : "Install and sign in to Claude Code to use this connection",
      models: claudeOk ? CLAUDE_MODELS : [],
    },
    {
      id: "openai" as const,
      name: "Ollama (local models)",
      where: "Runs on this Mac",
      available: ollamaModels.length > 0,
      hint: ollamaModels.length === 0 ? "Start Ollama to use local models" : undefined,
      models: ollamaModels,
      baseUrl: `${ollamaBaseUrl}/v1`,
    },
    {
      id: "anthropic" as const,
      name: "Anthropic API",
      where: "Sends your code to Anthropic",
      available: hasAnthropicKey,
      hint: hasAnthropicKey ? undefined : "Set ANTHROPIC_API_KEY to use the Anthropic API directly",
      models: hasAnthropicKey ? ANTHROPIC_MODELS : [],
      apiKeyVar: "ANTHROPIC_API_KEY",
    },
    {
      id: "openrouter" as const,
      name: "OpenRouter",
      where: "Sends your code to OpenRouter",
      available: hasOpenRouterKey,
      hint: hasOpenRouterKey ? undefined : "Set OPENROUTER_API_KEY to use OpenRouter",
      models: [], // user enters model name manually
      apiKeyVar: "OPENROUTER_API_KEY",
    },
  ];
}

// Resolve the API_KEY value for a given connection and env.
// Returns undefined for connections that need no key (Ollama, claude-code).
export function apiKeyForConnection(
  connection: ConnectionName | "openrouter",
  env: NodeJS.ProcessEnv = process.env,
  baseUrl?: string,
): string | undefined {
  if (connection === "anthropic") return env.ANTHROPIC_API_KEY;
  if (connection === "openrouter") return env.OPENROUTER_API_KEY;
  // OpenRouter uses the "openai" wire with its own base URL; route key by address.
  // Compare the parsed hostname exactly to avoid matching attacker-controlled subdomains.
  if (baseUrl) {
    try {
      const u = new URL(baseUrl);
      if (u.protocol === "https:" && u.hostname === "openrouter.ai") return env.OPENROUTER_API_KEY;
    } catch {}
  }
  return undefined; // openai/Ollama uses no key; claude-code is handled by the CLI
}

export type SessionModel = {
  model: string;
  connection: ConnectionName;
  baseUrl?: string;
};

// Read the current model/connection from a folder's profile.json.
export function readFolderModel(store: Store): SessionModel | null {
  const file = store.file("profile.json");
  if (!fs.existsSync(file)) return null;
  try {
    const p = parseProfile(readJson(file));
    if (!p.model) return null;
    return {
      model: p.model,
      connection: p.connection ?? "openai",
      baseUrl: p.baseUrl,
    };
  } catch {
    return null;
  }
}

// Update only model/connection/baseUrl in a folder's profile.json.
export function saveFolderModel(store: Store, m: SessionModel) {
  const file = store.file("profile.json");
  const existing: Record<string, unknown> = fs.existsSync(file)
    ? (readJson(file) as Record<string, unknown>)
    : {};
  const next: Record<string, unknown> = { ...existing, model: m.model, connection: m.connection };
  if (m.baseUrl) next.baseUrl = m.baseUrl;
  else delete next.baseUrl;
  // Write with restricted permissions (same pattern as writePrivate in store.ts).
  const dir = file.slice(0, file.lastIndexOf("/"));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
}
