// The settings screen's view of your personal instructions: the one file, and whether a project uses it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { profile, readJson } from "../config.ts";
import { PERSONAL_BYTES, PERSONAL_CHARS, personalFile } from "../features/workspace.ts";
import { setUp } from "./setup.ts";
import { type Store, writePrivate } from "./store.ts";

const refuse = (message: string, status: number, more: object = {}) =>
  Object.assign(Error(message), { status, more });

function read() {
  const { file, bytes, text, ignored } = personalFile();
  const home = os.homedir() + path.sep;
  return {
    path: file,
    shown: file.startsWith(home) ? "~/" + file.slice(home.length) : file,
    limit: PERSONAL_CHARS,
    text: text ?? "",
    // Set when the text cannot be shown, so saving must not replace it.
    locked: text === undefined && ignored !== "missing" ? ignored : undefined,
    version: bytes ? createHash("sha256").update(bytes).digest("hex") : (ignored ?? ""),
  };
}
// A project without a profile gets one with the switch on when its first session starts.
function usedIn(store: Store) {
  const file = store.file("profile.json");
  return !fs.existsSync(file) || profile(readJson(file)).features?.personal_instructions === true;
}
export function loadPersonal(store: Store) {
  return { ...read(), project: path.basename(store.root), on: usedIn(store) };
}

// Without text, only the switch changes.
export function savePersonal(
  store: Store,
  { text, version, on }: { text?: unknown; version?: unknown; on?: unknown },
) {
  if (typeof on !== "boolean") throw refuse("on must be true or false", 400);
  const wasOn = usedIn(store); // Fails on a broken profile before anything is written.
  if (text !== undefined) {
    if (typeof text !== "string" || typeof version !== "string")
      throw refuse("text and version must be strings", 400);
    if (text.includes("\0")) throw refuse("The text can't contain null characters.", 400);
    if (Buffer.byteLength(text) > PERSONAL_BYTES) throw refuse("Keep the text under 256 KB.", 413);
    const now = read();
    if (now.version !== version)
      throw refuse("The file changed since you opened it.", 409, { current: now });
    if (now.locked) throw refuse(`Keel can't edit this file: ${now.locked}.`, 409);
    write(now.path, text);
  }
  if (on !== wasOn) {
    const file = store.file("profile.json");
    if (!fs.existsSync(file)) setUp(store);
    const saved = readJson(file) as { features?: object };
    saved.features = { ...saved.features, personal_instructions: on };
    writePrivate(file, JSON.stringify(profile(saved), null, 2) + "\n");
  }
  return loadPersonal(store);
}
// Replaces what a link points to, not the link, and keeps the file's permissions.
function write(file: string, text: string) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return writePrivate(file, text);
  if (!fs.existsSync(file)) return fs.writeFileSync(file, text, { mode: 0o600 }); // A link to a file that isn't there yet.
  const target = fs.realpathSync(file);
  const { mode } = fs.statSync(target);
  writePrivate(target, text);
  fs.chmodSync(target, mode & 0o777);
}
