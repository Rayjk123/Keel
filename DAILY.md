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

Keel can follow your own preferences in every project, such as how long its explanations should be. If a project's instructions disagree, the project wins. Your preferences can't grant permissions or override safety rules.

In `keel serve`, open Settings at the bottom of the sidebar (or press ⌘,). You can also edit the file yourself, because both use the same one:

```sh
mkdir -p ~/.keel
echo "Always explain your reasoning before making a change." >> ~/.keel/AGENTS.md
```

- Keel reads the file again for every message, and uses the first 4,000 characters. It ignores a file that is empty, over 256 KB or not UTF-8 text.
- The file can be a link, for example into a dotfiles folder. If you set `KEEL_HOME`, Keel looks for `AGENTS.md` there instead.
- Each project has its own switch, `personal_instructions`, in its `profile.json`. New projects start with it on. For a project you set up before this existed, turn it on in Settings or run `keel setup` again. The switch applies to new sessions.
- Benchmark and eval runs don't use your file, because the switch is off unless something turns it on. `FEATURES=all` does turn it on.
