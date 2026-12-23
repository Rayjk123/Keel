// Where Keel keeps what belongs to you and not to the project: settings and saved sessions, outside the repository.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { settle, type Conversation, type Message } from "../messages.ts";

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
};

export type Listed = Omit<Saved, "messages" | "changes" | "coding">;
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
}
