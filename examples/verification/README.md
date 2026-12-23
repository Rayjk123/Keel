# Example verification graphs

Copy the closest one into your project, change the commands, then check it without a model:

```sh
npm --prefix ~/path/to/Keel run graph -- checks.json        # validate it and print a diagram
npm --prefix ~/path/to/Keel run graph -- checks.json --run  # also run it once in the current folder
```

| File                | Kind of project                      | What it shows                                                                              |
| ------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------ |
| `simple.json`       | Anything with one test command       | One check and a repair loop                                                                |
| `typescript.json`   | Node or TypeScript                   | Run every check, then send all failures back together. Retries a slow test run             |
| `python.json`       | Python                               | Format first, treat "no tests collected" as its own result, and keep a private final check |
| `web-app.json`      | A site with an API                   | Pick checks by which files changed, and stop if the model edits the acceptance tests       |
| `model-review.json` | Anything with one test command       | A second model tries to break the change once the tests pass                               |
| `reviewer.json`     | A project with its own review script | A script reports a named result as JSON, and the graph routes on it                        |

[Verification graphs](../../VERIFICATION.md) explains every setting.
