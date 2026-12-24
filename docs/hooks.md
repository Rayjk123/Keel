# Tool hooks

Keel can run your own scripts before or after every tool call it makes. Use this to enforce project rules — block patterns you don't want, or run a formatter automatically after every file edit — without touching the model's instructions.

## Quick start

Create a JSON file that lists your hooks. Each hook names when to run (`before_tool` or `after_tool`), which tools it applies to, and the command to execute:

```json
[
  {
    "event": "after_tool",
    "tools": ["write_file", "edit"],
    "command": ["npx", "prettier", "--write", "--ignore-unknown"]
  }
]
```

Tell Keel to use it:

```bash
keel setup --hooks hooks.json
```

That's your explicit yes to the commands in the file. If the file changes, Keel will ask you to run `keel setup --hooks` again before it uses the new version.

## How it works

**Before-tool hooks** run before the tool call. If the hook exits non-zero, the call is blocked and the model sees your hook's output as the reason. The model can try a different approach.

**After-tool hooks** run after the tool call succeeds. If the hook exits non-zero, its output is appended to the tool result that the model sees. The call itself is not undone.

Both kinds receive the tool call as JSON on stdin:

```json
{ "name": "write_file", "args": { "path": "src/util.ts", "content": "..." } }
```

After-tool hooks also receive `"output"` and `"isError"` fields in that object.

## Configuration

A hook definition has these fields:

| Field     | Required | What it does                                                                                           |
| --------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `event`   | yes      | `"before_tool"` or `"after_tool"`                                                                      |
| `tools`   | no       | Array of tool names to match, or `["*"]` for all tools. Omit to match all tools.                       |
| `files`   | no       | Glob pattern matched against the file the tool is editing (`*` = any non-`/` chars, `**` = any chars). |
| `command` | yes      | The command as an argv array — no shell, no interpolation.                                             |
| `timeout` | no       | Seconds before the hook is killed. Default is 10. A timeout blocks the call.                           |

**Tool names** you can match: `write_file`, `edit`, `patch`, `bash`, `read_file`, and any MCP tool names active in your session.

## Examples

### Format after every file edit

Run Prettier automatically whenever the model writes or edits a TypeScript file:

```json
[
  {
    "event": "after_tool",
    "tools": ["write_file", "edit", "patch"],
    "files": "**/*.ts",
    "command": ["npx", "prettier", "--write", "--ignore-unknown"],
    "timeout": 30
  }
]
```

The model can keep going — it doesn't see the formatting change as a problem unless Prettier fails.

### Block shell commands that touch production

Refuse any `bash` call that mentions your production cluster name:

```json
[
  {
    "event": "before_tool",
    "tools": ["bash"],
    "command": ["node", "-e", "
      let d = ''; process.stdin.on('data', c => d += c);
      process.stdin.on('end', () => {
        const { args } = JSON.parse(d);
        if (/prod-cluster/.test(args.command)) {
          process.stdout.write('blocked: do not touch prod-cluster directly');
          process.exit(1);
        }
      });
    "]
  }
]
```

The model sees `Hook blocked this call: blocked: do not touch prod-cluster directly` and can try something else.

## Security

Hooks run **inside the macOS sandbox** by default. The sandbox allows reading toolchain caches (`.npm`, `.cargo`, etc.) and writing inside the project root and scratch directory, but blocks writes everywhere else. This prevents a hook that loads project config — such as `npx prettier` loading `prettier.config.js` — from escaping the project even if the model edits that config file.

To opt a specific hook out of the sandbox (for example, a hook that must write to a system-wide cache), set `"unsandboxed": true` in the hook definition:

```json
{ "event": "after_tool", "command": ["my-global-tool"], "unsandboxed": true }
```

**The model cannot approve its own hook changes.** It can edit a hooks file in your project, but those changes take effect only after you run `keel setup --hooks` again, which reads the file and stores your explicit approval. This keeps the model from loosening its own constraints.

**Global hooks** go in `~/.keel/<project>/settings.json` as a `hooks` array. They run without an approval step because they live in the user store, not the project. Use them for personal preferences that apply to every session in a project.

**Project hooks** are a path string in `profile.json` → `hookDefs`. They need approval because the project repository (which the model can edit) holds the file.

## Interaction with Keel's other systems

**Guards (deny/ask) take priority over before hooks.** A before hook fires only after the tool call passes the guard. If the guard blocks or asks the user, the hook never runs. A before hook cannot turn a denied or ask-required call into an allow.

**After-hook file edits appear in diff and undo.** Keel snapshots the working tree with `git add -A` before and after each turn, so any file a formatter after-hook changes on disk is captured in the diff and in undo. The verification graph's file hashes are computed at turn boundaries as well, so formatter changes are reflected there too.

**After-hook formatter edits don't block the model's next write.** When a formatter after-hook changes a file on disk, Keel refreshes its internal read-fingerprint for that file so the model's next write to the same file is not rejected with a "changed since you last read it" error.

**Script contents are part of the approval hash.** The approval hash covers the `command` array, `event`, `tools`, `files`, and `timeout` fields, plus the full contents of any project file referenced in the command (e.g. `["node", "scripts/check.js"]`). Editing that script invalidates the stored approval and triggers a re-approval prompt on the next run.

**Hooks do not run on tape replay.** When Keel replays a session from a tape, all hook calls are skipped. This keeps replays deterministic.

**Approval hash covers command arguments, not transitive imports.** If your hook script does `require('./helpers.js')`, editing `helpers.js` after approval does not trigger re-approval (only `helpers.js` being outside the approval hash). The sandbox mitigates this: even if the model edits a dependency of your hook script, the hook runs inside the sandbox and cannot write outside the project.

## Traces

Every blocked call records a `tool.hook_blocked` event in the trace. Every after-tool problem records `tool.hook_reported`. Both include the tool name. Runs without hooks produce no extra trace events.
