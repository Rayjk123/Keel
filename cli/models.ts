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
  where: string; // "Runs on this Mac" | "Sends to ..."
  available: boolean;
  hint?: string; // set-up hint when not available
  models: ModelInfo[];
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

async function listOllamaModels(): Promise<ModelInfo[]> {
  try {
    const url = "http://127.0.0.1:11434/api/tags";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return [];
    const data = (await res.json()) as { models?: { name: string }[] };
    return (data.models ?? []).map((m) => ({ id: m.name, name: m.name }));
  } catch {
    return [];
  }
}

export async function detectConnections(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ConnectionInfo[]> {
  const [claudeOk, ollamaModels] = await Promise.all([checkClaudeCode(), listOllamaModels()]);

  const hasAnthropicKey = !!env.ANTHROPIC_API_KEY;
  const hasOpenRouterKey = !!env.OPENROUTER_API_KEY;

  return [
    {
      id: "claude-code" as const,
      name: "Claude",
      where: "Runs on this Mac",
      available: claudeOk,
      hint: claudeOk ? undefined : "Sign in with the claude command to use Claude",
      models: claudeOk ? CLAUDE_MODELS : [],
    },
    {
      id: "openai" as const,
      name: "Ollama (local models)",
      where: "Runs on this Mac",
      available: ollamaModels.length > 0,
      hint: ollamaModels.length === 0 ? "Start Ollama to use local models" : undefined,
      models: ollamaModels,
    },
    {
      id: "anthropic" as const,
      name: "Anthropic API",
      where: "Sends your code to Anthropic",
      available: hasAnthropicKey,
      hint: hasAnthropicKey ? undefined : "Set ANTHROPIC_API_KEY to use",
      models: hasAnthropicKey ? ANTHROPIC_MODELS : [],
    },
    {
      id: "openrouter" as const,
      name: "OpenRouter",
      where: "Sends your code to OpenRouter",
      available: hasOpenRouterKey,
      hint: hasOpenRouterKey ? undefined : "Set OPENROUTER_API_KEY to use",
      models: [], // user enters model name manually
    },
  ];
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
