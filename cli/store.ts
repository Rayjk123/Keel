// Where Keel keeps what belongs to you and not to the project: settings and saved sessions, outside the repository.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { settle, type Conversation, type Message } from "../messages.ts";

// One token usage record written after each turn.
// input/output/cacheRead/cacheWrite are null when no token data is available for that field.
// partial is true when the main model ran but did not report counts (reviewer tokens may still
// be recorded, so input/output can be non-null even when partial is true).
export type UsageRecord = {
  at: string; // ISO timestamp of turn end
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  model?: string;
  partial?: boolean; // main model called but did not report counts
  sessionId?: string; // which chat session this turn belongs to
  steps?: number; // number of main-model API requests in this turn
  durationMs?: number; // wall-clock ms from send() start to end
};

// One bucket in the aggregated view.
// input/output/cacheRead/cacheWrite are null only when every record in the bucket lacked data.
// partial counts records where the main model ran but did not report counts.
export type UsageBucket = {
  // Sortable UTC key: "2026-12-27" (daily) or "2026-12-27T14" (hourly ISO hour).
  key: string;
  // Display label formatted in the user's local time zone.
  label: string;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  partial: number; // number of records where the main model did not report counts
};

export function appendUsage(record: UsageRecord) {
  const file = path.join(home(), "usage.jsonl");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, JSON.stringify(record) + "\n", { mode: 0o600 });
  } catch {}
}

// Add two nullable token counts: sum the known values, null only when both are null.
function addKnown(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

export function readUsageBuckets(tz: string, period: "hourly" | "daily"): UsageBucket[] {
  const file = path.join(home(), "usage.jsonl");
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const map = new Map<string, UsageBucket>();
  for (const line of lines) {
    let rec: UsageRecord;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec.at) continue;
    const d = new Date(rec.at);
    if (isNaN(d.getTime())) continue;
    // Use UTC-based sort key to avoid DST ambiguity (e.g. the repeated hour at fall-back).
    // For hourly: key is the ISO hour string "2026-11-01T06" (UTC), which is unique.
    // For daily: key is the local date "2026-12-27" (which is unambiguous — DST
    // changes happen within a day, not across the date boundary).
    let key: string;
    let label: string;
    try {
      if (period === "daily") {
        key = d.toLocaleDateString("sv", { timeZone: tz }); // "2026-12-27"
        label = key; // refined into a friendly string on the client side
      } else {
        // UTC hour as sort key; ensures the fall-back repeated hour stays split.
        key = d.toISOString().slice(0, 13); // "2026-11-01T06"
        label = key; // also refined on the client side
      }
    } catch {
      key = period === "daily" ? d.toISOString().slice(0, 10) : d.toISOString().slice(0, 13);
      label = key;
    }
    const input = typeof rec.input === "number" ? rec.input : null;
    const output = typeof rec.output === "number" ? rec.output : null;
    const cacheRead = typeof rec.cacheRead === "number" ? rec.cacheRead : null;
    const cacheWrite = typeof rec.cacheWrite === "number" ? rec.cacheWrite : null;
    const isPartial = rec.partial === true;
    const existing = map.get(key);
    if (existing) {
      existing.input = addKnown(existing.input, input);
      existing.output = addKnown(existing.output, output);
      existing.cacheRead = addKnown(existing.cacheRead, cacheRead);
      existing.cacheWrite = addKnown(existing.cacheWrite, cacheWrite);
      if (isPartial) existing.partial++;
    } else {
      map.set(key, {
        key,
        label,
        input,
        output,
        cacheRead,
        cacheWrite,
        partial: isPartial ? 1 : 0,
      });
    }
  }
  return [...map.values()].sort((a, b) => b.key.localeCompare(a.key));
}

// Aggregated stats for a single chat session.
// byModel is sorted by first appearance; models seen only in old records (no sessionId) are absent.
export type SessionStats = {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  records: number; // number of JSONL records for this session (one per message)
  requests: number; // total main-model API requests (sum of steps per record)
  durationMs: number; // total working time in ms
  partial: number; // turns where the main model did not report counts
  byModel: Array<{
    model: string;
    input: number | null;
    output: number | null;
    requests: number;
  }>;
};

export function readSessionStats(sessionId: string): SessionStats {
  const file = path.join(home(), "usage.jsonl");
  const empty: SessionStats = {
    input: null,
    output: null,
    cacheRead: null,
    records: 0,
    requests: 0,
    durationMs: 0,
    partial: 0,
    byModel: [],
  };
  if (!fs.existsSync(file)) return empty;
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  let input: number | null = null;
  let output: number | null = null;
  let cacheRead: number | null = null;
  let records = 0;
  let requests = 0;
  let durationMs = 0;
  let partial = 0;
  const modelMap = new Map<
    string,
    { input: number | null; output: number | null; requests: number }
  >();
  for (const line of lines) {
    let rec: UsageRecord;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec.at || rec.sessionId !== sessionId) continue;
    records++;
    input = addKnown(input, typeof rec.input === "number" ? rec.input : null);
    output = addKnown(output, typeof rec.output === "number" ? rec.output : null);
    cacheRead = addKnown(cacheRead, typeof rec.cacheRead === "number" ? rec.cacheRead : null);
    requests += typeof rec.steps === "number" ? rec.steps : 0;
    durationMs += typeof rec.durationMs === "number" ? rec.durationMs : 0;
    if (rec.partial === true) partial++;
    if (rec.model) {
      const existing = modelMap.get(rec.model);
      const recInput = typeof rec.input === "number" ? rec.input : null;
      const recOutput = typeof rec.output === "number" ? rec.output : null;
      const recSteps = typeof rec.steps === "number" ? rec.steps : 0;
      if (existing) {
        existing.input = addKnown(existing.input, recInput);
        existing.output = addKnown(existing.output, recOutput);
        existing.requests += recSteps;
      } else {
        modelMap.set(rec.model, { input: recInput, output: recOutput, requests: recSteps });
      }
    }
  }
  return {
    input,
    output,
    cacheRead,
    records,
    requests,
    durationMs,
    partial,
    byModel: [...modelMap.entries()].map(([model, v]) => ({ model, ...v })),
  };
}

// What one message did to the project, as two snapshots.
export type Change = { before: string; after: string; request: string };
export type Saved = {
  version: 1;
  id: string;
  folder: string;
  title: string;
  created: string;
  updated: string;
  turns: number;
  messages: Message[];
  changes?: Change[];
  coding?: Conversation["coding"];
  // The model, connection and baseUrl the user chose for this session (overrides the folder profile).
  model?: string;
  connection?: string;
  baseUrl?: string;
};

export type Listed = Omit<Saved, "messages" | "changes" | "coding"> & {
  folderMissing?: boolean;
};
export const home = () => path.resolve(process.env.KEEL_HOME || path.join(os.homedir(), ".keel"));

// Replace a file in one step, so a crash never leaves half of it.
export function writePrivate(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(next, text, { mode: 0o600, flag: "wx" });
    fs.renameSync(next, file);
  } catch (e) {
    fs.rmSync(next, { force: true });
    throw e;
  }
}

export class Store {
  readonly root: string;
  readonly folder: string;
  constructor(root: string) {
    this.root = fs.realpathSync(root);
    const name =
      path
        .basename(this.root)
        .replace(/[^\w.-]+/g, "-")
        .slice(0, 40) || "root";
    const digest = createHash("sha256").update(this.root).digest("hex").slice(0, 12);
    this.folder = path.join(home(), "projects", `${name}-${digest}`);
  }
  file(name: string) {
    return path.join(this.folder, name);
  }
  private session(id: string) {
    if (!/^[\w-]{1,64}$/.test(id)) throw Error("invalid session id " + JSON.stringify(id));
    return this.file(path.join("sessions", id + ".json"));
  }
  mtime(id: string): number | undefined {
    try {
      return fs.statSync(this.session(id)).mtimeMs;
    } catch {
      return undefined;
    }
  }
  save(saved: Saved) {
    writePrivate(this.session(saved.id), JSON.stringify(saved));
  }
  load(id: string): Saved {
    const file = this.session(id);
    if (!fs.existsSync(file)) throw Error("no session " + id + " in this project");
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Saved;
    if (
      saved?.version !== 1 ||
      saved.id !== id ||
      ![saved.title, saved.created, saved.updated].every((v) => typeof v === "string") ||
      !Number.isSafeInteger(saved.turns) ||
      !Array.isArray(saved.messages) ||
      !saved.messages.every((m) => m && typeof m.role === "string" && Array.isArray(m.parts))
    )
      throw Error("session " + id + " can't be read");
    settle(saved.messages);
    return saved;
  }
  // Files from before the changes no check accepted yet. Kept apart, because the list can be long.
  saveUnverified(id: string, unverified: Conversation["unverified"]) {
    const file = this.session(id).replace(/json$/, "unverified");
    if (unverified)
      writePrivate(
        file,
        JSON.stringify({
          hash: unverified.hash,
          files: [...unverified.files],
          origin: unverified.origin,
          asked: unverified.asked,
        }),
      );
    else fs.rmSync(file, { force: true });
  }
  loadUnverified(id: string): Conversation["unverified"] {
    try {
      const { hash, files, origin, asked } = JSON.parse(
        fs.readFileSync(this.session(id).replace(/json$/, "unverified"), "utf8"),
      );
      return { hash, files: new Map(files), origin, asked };
    } catch {}
  }
  // Newest first. One damaged file must not hide the others.
  list(): Listed[] {
    const dir = this.file("sessions");
    if (!fs.existsSync(dir)) return [];
    const found: Listed[] = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const { messages, changes, coding, ...rest } = this.load(name.slice(0, -5));
        found.push(rest);
      } catch {}
    }
    return found.sort((a, b) => b.updated.localeCompare(a.updated));
  }

  // All sessions from all project folders in ~/.keel/projects/, newest first.
  // Uses raw JSON reads to avoid constructing a Store for every project.
  static listAll(): Listed[] {
    const projectsDir = path.join(home(), "projects");
    if (!fs.existsSync(projectsDir)) return [];
    const all: Listed[] = [];
    for (const proj of fs.readdirSync(projectsDir)) {
      const sessDir = path.join(projectsDir, proj, "sessions");
      if (!fs.existsSync(sessDir)) continue;
      for (const name of fs.readdirSync(sessDir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(sessDir, name), "utf8"));
          if (
            raw?.version === 1 &&
            typeof raw.id === "string" &&
            typeof raw.folder === "string" &&
            typeof raw.title === "string" &&
            typeof raw.updated === "string" &&
            typeof raw.turns === "number"
          ) {
            const { messages: _m, changes: _c, coding: _co, ...rest } = raw;
            const folderMissing = !fs.existsSync(raw.folder);
            all.push({ ...rest, folderMissing } as Listed);
          }
        } catch {}
      }
    }
    return all.sort((a, b) => b.updated.localeCompare(a.updated));
  }

  // Find which on-disk project folder a session id lives in.
  static mtimeById(id: string): number | undefined {
    if (!/^[\w-]{1,64}$/.test(id)) return undefined;
    const projectsDir = path.join(home(), "projects");
    if (!fs.existsSync(projectsDir)) return undefined;
    for (const proj of fs.readdirSync(projectsDir)) {
      const f = path.join(projectsDir, proj, "sessions", id + ".json");
      try {
        return fs.statSync(f).mtimeMs;
      } catch {}
    }
    return undefined;
  }

  static findFolder(id: string): string | undefined {
    if (!/^[\w-]{1,64}$/.test(id)) return undefined;
    const projectsDir = path.join(home(), "projects");
    if (!fs.existsSync(projectsDir)) return undefined;
    for (const proj of fs.readdirSync(projectsDir)) {
      const f = path.join(projectsDir, proj, "sessions", id + ".json");
      if (fs.existsSync(f)) {
        try {
          const raw = JSON.parse(fs.readFileSync(f, "utf8"));
          if (typeof raw?.folder === "string") return raw.folder;
        } catch {}
      }
    }
    return undefined;
  }

  // Load a session's full data from KEEL_HOME without requiring the original
  // project folder to exist. Used when a folder has been deleted.
  static loadRaw(id: string): Saved | undefined {
    if (!/^[\w-]{1,64}$/.test(id)) return undefined;
    const projectsDir = path.join(home(), "projects");
    if (!fs.existsSync(projectsDir)) return undefined;
    for (const proj of fs.readdirSync(projectsDir)) {
      const f = path.join(projectsDir, proj, "sessions", id + ".json");
      if (!fs.existsSync(f)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(f, "utf8")) as Saved;
        if (
          raw?.version !== 1 ||
          raw.id !== id ||
          ![raw.title, raw.created, raw.updated].every((v) => typeof v === "string") ||
          !Number.isSafeInteger(raw.turns) ||
          !Array.isArray(raw.messages) ||
          !raw.messages.every((m) => m && typeof m.role === "string" && Array.isArray(m.parts))
        )
          continue;
        settle(raw.messages);
        return raw;
      } catch {}
    }
    return undefined;
  }

  // Keyword search across all saved sessions. Results are cached by file mtime
  // to avoid re-parsing unchanged sessions on every keystroke.
  private static _searchCache = new Map<string, { mtime: number; meta: Listed; corpus: string }>();

  static search(query: string): Array<Listed & { snippet: string }> {
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    if (terms.length === 0) return [];

    const projectsDir = path.join(home(), "projects");
    if (!fs.existsSync(projectsDir)) return [];

    const results: Array<Listed & { snippet: string }> = [];

    for (const proj of fs.readdirSync(projectsDir)) {
      const sessDir = path.join(projectsDir, proj, "sessions");
      if (!fs.existsSync(sessDir)) continue;
      for (const name of fs.readdirSync(sessDir)) {
        if (!name.endsWith(".json")) continue;
        const filePath = path.join(sessDir, name);
        try {
          const mtime = fs.statSync(filePath).mtimeMs;
          const cached = Store._searchCache.get(filePath);

          let meta: Listed;
          let corpus: string;

          if (cached && cached.mtime === mtime) {
            meta = cached.meta;
            corpus = cached.corpus;
          } else {
            const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
            if (raw?.version !== 1 || typeof raw.id !== "string") continue;
            const { messages: _m, changes: _c, coding: _co, ...rest } = raw;
            const folderMissing = typeof raw.folder === "string" && !fs.existsSync(raw.folder);
            meta = { ...rest, folderMissing } as Listed;

            // Build a flat corpus: title + user/assistant/tool text only.
            // Skip system messages (harness prompt) and internal messages (harness injections).
            let c = (raw.title ?? "") + " ";
            if (Array.isArray(raw.messages)) {
              for (const msg of raw.messages) {
                if (!Array.isArray(msg?.parts)) continue;
                if (msg.role === "system" || msg.internal) continue;
                for (const p of msg.parts) {
                  if (p?.type === "text" && typeof p.text === "string") c += p.text + " ";
                  else if (p?.type === "tool_result" && typeof p.output === "string")
                    c += p.output + " ";
                  else if (p?.type === "tool_call") {
                    // Include the tool name and all string argument values so
                    // commands and file paths are found by search.
                    if (typeof p.name === "string") c += p.name + " ";
                    if (p.args && typeof p.args === "object") {
                      for (const v of Object.values(p.args)) {
                        if (typeof v === "string") c += v + " ";
                      }
                    }
                  }
                }
              }
            }
            corpus = c;
            Store._searchCache.set(filePath, { mtime, meta, corpus });
          }

          // Recheck folderMissing regardless of cache — the folder can be deleted
          // without changing the session file's mtime.
          const currentlyMissing = typeof meta.folder === "string" && !fs.existsSync(meta.folder);
          if (currentlyMissing !== !!meta.folderMissing)
            meta = { ...meta, folderMissing: currentlyMissing };

          const lower = corpus.toLowerCase();
          if (!terms.every((t) => lower.includes(t))) continue;

          // Build snippet: 80 chars around the first term match.
          const idx = lower.indexOf(terms[0]);
          const start = Math.max(0, idx - 20);
          const end = Math.min(corpus.length, idx + 60);
          const snippet =
            (start > 0 ? "…" : "") +
            corpus.slice(start, end).trim() +
            (end < corpus.length ? "…" : "");

          results.push({ ...meta, snippet });
        } catch {}
      }
    }

    return results.sort((a, b) => b.updated.localeCompare(a.updated));
  }
}
