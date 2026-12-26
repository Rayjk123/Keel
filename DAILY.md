# Daily use

`keel` lets you work with a model in a conversation, in your own project. It uses the same loop as `node agent.ts`, which stays as it is for single tasks and benchmarks.

## Start

You need Node 22.18 or later, Git, and a signed-in Claude Code (`claude auth login`). From the Keel folder, once:

```sh
npm link
```

Then, in a project:

```sh
keel
```

The first run looks at the project and turns on what daily work needs: instructions from `AGENTS.md` (or `CLAUDE.md`), code search, Git status and history, and your test command after every change. Run `keel setup` to look again, or name your own check:

```sh
keel setup --test "npm run check && npm test"
```

If one command isn't enough, describe your checks as a [verification graph](VERIFICATION.md) and use that instead. Keel shows the commands in it, and asks you to agree again if the file changes:

```sh
keel setup --graph checks.json
```

A question that changes nothing runs no checks. If a message ends before the checks pass, its changes still count as unchecked in the next message that changes something. Checks run with the same limits as the model's commands.

`keel -p "question"` answers once and exits. With nobody there to ask, it refuses anything that needs a yes.

## In a conversation

| Command                           | What it does                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------------- |
| Ctrl-C                            | Stop the current work and keep the conversation. At an empty prompt, press it twice to leave |
| `/diff`, `/diff all`              | Show what the last message, or the whole session, changed                                    |
| `/undo`, `/redo`                  | Take back the last message's changes, or bring them back                                     |
| `/commit MESSAGE`                 | Commit only the files Keel changed, after showing you the list                               |
| `/new`, `/sessions`, `/resume ID` | Switch between saved conversations                                                           |
| `/status`                         | Model, tools, session and tokens used                                                        |

`keel --continue` goes on with the latest conversation. Lines you type while Keel works are sent next.

Undo compares snapshots of the project before and after each message. It covers files Git would track, so ignored files, new files over 20 MB and files inside nested repositories are not restored. If Keel can't take a snapshot for a message, it says so. If you edited one of the files since, undo changes nothing and tells you which. The snapshots are kept outside your repository, and never touch your index, branches or history. A project without Git has no undo.

## Permissions

On macOS, commands run in the system sandbox. They can change files only in the project and a temporary folder. They can't write to `.git`, reach the network beyond this computer, or read your home folder, other disks and shared temporary folders outside the project, except common toolchains and caches, and the rest of the repository when the project is a folder in a larger one. They also can't read files there that look like they hold secrets, such as `.env`, so a check that needs one has to be allowed with `"read": [".env"]`. You are asked before:

- commands that install packages, use the network, change the Git repository, delete whole folders or touch secret files
- commands the model says need more than those limits
- reading or changing files outside the project, or files that look like they hold secrets

An approved command runs without the sandbox. Commands never see environment variables that look like secrets, approved or not. On other systems there is no sandbox yet, so Keel asks before every command and before running your checks.

This limits mistakes and most misuse. It is not a virtual machine: a limited command can still read system files and installed software, change anything in the project, and reach servers on this computer. Checks you run yourself afterwards, such as `npm test`, run code the model may have written.

## Settings

Both files live in `~/.keel/projects/<name>-<id>/`, outside the project, so a cloned repository can't change them. `keel setup` prints the folder. `KEEL_HOME` moves it.

`profile.json` is an ordinary [Keel profile](RELIABILITY.md): model, connection, effort, features, limits and `testCommand`.

`settings.json` is optional:

```json
{
  "permissions": {
    "network": false,
    "read": ["../shared"],
    "write": [],
    "allow": ["npm run *", "git fetch"],
    "passEnv": ["DATABASE_PASSWORD"],
    "trustTests": false,
    "sandbox": true
  },
  "web": true,
  "mcpServers": {
    "docs": {
      "command": "npx",
      "args": ["-y", "some-mcp-server"],
      "env": { "DOCS_KEY": "${DOCS_KEY}" },
      "trust": false
    }
  }
}
```

- `allow` lists commands that run without a question and without limits. A rule ending in ` *` matches one simple command that starts that way.
- `trustTests` runs your test command without limits, for tests that need Docker or the network. The model can edit those tests.
- `web` offers `web_fetch`, which asks before each new site and refuses private addresses, and `web_search`, which asks before each search, uses your Claude plan and needs the `claude-code` connection.
- `mcpServers` starts servers over stdio. They run outside the sandbox. Keel asks before each tool unless `trust` is true.

## Personal instructions

Create `~/.keel/AGENTS.md` to give the model personal preferences that apply to every project. The file is loaded at the start of each session, before project instructions. Project instructions take precedence where the two differ. The personal file may not grant permissions or override safety rules.

```sh
mkdir -p ~/.keel
echo "Always explain your reasoning before making a change." >> ~/.keel/AGENTS.md
```

`keel setup` shows whether the file was found. If it is not at `~/.keel/AGENTS.md`, set `KEEL_HOME` to point to a different folder:

```sh
KEEL_HOME=/path/to/mykeel keel
```

The `personal_instructions` switch is **off by default** in Keel's baselines. When you run `keel setup`, it turns the switch on in your project's `profile.json`. Benchmark and eval runs keep it off because they start from `DEFAULTS`, not from a saved profile.

If you have an existing project that was set up before this feature was added, run `keel setup` again to add the switch to your `profile.json`. Projects set up for the first time now will have it on automatically.
