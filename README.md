# llm-fleet

![llm-fleet brand header](plugins/llm-fleet/assets/readme-header.svg)

`llm-fleet` is a Claude Code plugin that puts every session and background job on your machine in one live pane.

Think of a departure board for your agents: one place that says what is working, what is waiting on you and what failed, before you go looking for it.

The core idea is simple: an agent session should not have to remember what the rest of the machine is doing.

## Why this exists

A machine running several agent sessions tends to accumulate the same blind spots:

- work spreads across sessions, background jobs, worktrees and pull requests, and each one reports in its own place
- a session that is waiting on you looks the same as one that is working unless you go and read it
- context use and spend are known only after a row is opened, if at all
- a failed job is found when you remember it, not when it fails
- every side project grows its own script to answer "what is running"

`llm-fleet` puts one read-only pane in front of those systems. It does not start, stop or change the work it reports; it reads what is already there, from the commands and files you point it at. The one thing it moves is pacer's own switch, through the command you name for it.

```text
Your prompt
     |
     | the band, one line above the prompt
     v
   /llm-fleet
     |
     | one pane: sessions, background jobs, worktrees, pull requests
     v
   readers (claude, gh, git, ps, lsof, your own commands)
     |
     v
   the machine
```

## What it does

- Keeps every session and background job in one live pane, with each row's model, step, context use and cost.
- Prices each session at the rate the host it ran on charges, model by model: a DeepSeek or Kimi session at that provider's own rate card, read once a day from its public pricing page, and a session that switched models with what each one cost. `sources.rates.enabled: false` keeps it to the starter table and makes no request.
- Marks a row working, waiting or failed, and keeps the figures at the top as controls that narrow the pane to those rows.
- Opens on what failed when anything did: every section stays in the pane, the ones holding a failure open on those rows and the rest folded where they are.
- Draws a band above the prompt carrying what needs you, with each figure opening the pane on its rows.
- Reaches you with an alert when a job fails or starts waiting.
- Folds a section by pressing its heading, and opens the rest of a row by pressing its figures.
- Lets the machine's load, pull requests, worktrees, pacer's run slots, skill scans and your own command-driven sections join the pane when you switch them on.
- Reads one configuration file, refuses a key it does not know by name, and leaves the machine's own details out of the repository.
- Removes Anthropic and provider API key variables from reader commands. Your statusline renderer keeps the environment it gets from the host.

## What the pane shows

![The llm-fleet pane over three readings of one sample machine](plugins/llm-fleet/assets/pane-demo.gif)

The demo is one sample machine read three times, drawn from the readings in `plugins/llm-fleet/assets/demo/readings.json`: two things need you, then one, then none, while the session's spend climbs and the provider headroom falls. Each frame is the pane's own text, printed by the same renderer `make review` uses, so a figure that moves is a figure the sample reading moved.

<details>
<summary>A still frame, drawn from the example pane</summary>

![The llm-fleet pane, drawn from a sample machine](plugins/llm-fleet/assets/pane-example.png)

</details>

The figures at the top are the controls: press one and the pane narrows to those rows, and a line under the controls says how many rows it shows, with **Show all** to widen it again. The pane opens on what failed when anything did, without hiding a section: the sections holding a failure are opened on it and the rest are folded where they are, and any fold you press yourself stands.

| Section | What it shows | On at install |
| --- | --- | --- |
| Background sessions | every live session as a card, with its model, step, context use and spend | yes |
| This session | this session's own spend, context window and rate-limit windows, from the payload the status line records | no |
| Pacer | pacer's switch, its live settings, each slot and the repository holding it, heavy work running outside them, who waits, and the last runs, read from the command you name | no |
| Pull requests | open pull requests with their checks and pages | no |
| Warnings | source errors, interactive session counts and data age | yes |
| Worktrees | each worktree with its cleanup line | no |
| Skill scans | each scan with its report command | no |
| Load | the machine's own CPU and memory on the heading, then the processes using the most of either | no |
| Keys | the pane's own bindings and your key tips | yes |
| Your own sections | whatever one of your commands prints as rows | no |

A source you have not configured is drawn as unconfigured, never as an empty list. A source that failed says so in its own row.

## Commands

| Command | What it does |
| --- | --- |
| `/llm-fleet` | opens the pane, and running it again closes it |
| `/llm-fleet close` | closes the pane without opening it |
| `/llm-fleet setup` | writes a starter configuration holding the homes it finds |
| `/llm-fleet doctor` | names what the pane is missing and the setting that fixes each |
| `/llm-fleet unhide` | clears item dismissals an earlier version recorded |
| `/worktrees` | opens the pane on worktrees, with a fresh probe |
| `/keys` | opens the pane on its keys section |
| `/speak` | picks this session's voice, once you have set a speech command |

## A section of your own

A custom section is a command and a title. The pane draws its rows from what the command prints:

```json
{
  "pane": {
    "custom": {
      "deploys": {
        "title": "Deploys",
        "command": ["deploy-status", "--json"],
        "legend": "Deploys in progress, with the steps each has finished."
      }
    }
  }
}
```

The command answers with a summary line and rows, and the pane draws each row's progress:

```json
{"summary": "1 running", "rows": [
  {"title": "web to staging", "state": "running", "detail": "migrating", "done": 3, "total": 5}
]}
```

## Install

Type this at the prompt of a Claude Code session:

```
/plugin install llm-fleet --marketplace doricstack/llm-fleet
```

Answer `y` to add the marketplace, then pick a scope. The one-step install needs Claude Code 2.1.295 or later, and Python 3.11 or newer for the readers. On Windows the interpreter is `python`, not `python3`: set the plugin's Python option to `python` if the first run says the readers could not start.

Secret Shield can be installed separately from the same marketplace. See the [Secret Shield README](plugins/secret-shield/README.md) for installation, configuration, and masking coverage.

## First run

```
/llm-fleet setup
/llm-fleet doctor
/llm-fleet
```

`/llm-fleet setup` writes a starter configuration holding the Claude Code homes it finds on this machine and nothing else, and never overwrites a file that is already there. `/llm-fleet doctor` says what the pane is missing and the setting that fixes each thing. `/llm-fleet` opens the pane, and running it again closes it.

[The plugin's README](plugins/llm-fleet/README.md) covers every command, the three plugin options and what the pane reads.

## Supported hosts

The plugin is proved on the versions listed in [the host table](docs/supported-hosts.md), one row per machine it was actually loaded on. A surface that is not listed there has not been tried.

## Configure

Everything the plugin reads comes from one configuration file. [The configuration reference](docs/configuration.md) is the contract, and `plugins/llm-fleet/config/schema.json` holds it. A Python loader reads that schema, and a shared fixture corpus fails the build when a resolved value or a refusal drifts from its expectation. With no file in the default place the declared defaults apply, while a file you name that is missing is refused rather than replaced by defaults.

## Repository layout

- `plugins/llm-fleet/` is the plugin as it installs: the manifest, the hooks entry, the components the host draws, the Python readers and the schema.
- `.claude-plugin/marketplace.json` makes this repository the marketplace the install line names.
- `config/` holds the shared fixtures and the custom-section example.
- `components/` holds the suites and tools that run only from a checkout.
- `docs/` holds the architecture, the pane design and the configuration reference.

## Develop

You need Python 3.11 or newer, Make and a POSIX shell (Git Bash or WSL on Windows). The TypeScript suites need Node 22.6 or newer and report themselves unavailable without it rather than passing.

```
make test-full
make test-readers
make test-components
make test-engine
make test-ci
```

`make test-ci` is what CI runs on Linux and Windows: the quality checks, every suite, the build, and an export of this tree into a fresh directory that is built and tested again. `make plugin-validate HOST_CLI=claude` and `make test-pane HOST_CLI=claude` run the host's own validation, with `--strict` so a warning fails as it does in the directory, and its test kit where Claude Code is installed. `make help` lists every target.

To run your working copy instead of the installed plugin, start a session with `claude --plugin-dir plugins/llm-fleet`.

## Versions

The version in `plugins/llm-fleet/.claude-plugin/plugin.json` is the plugin's version, written there once. Neither marketplace entry sets one, because the host reads the manifest and a second number only earns a warning. The pane's footer constant is generated from the manifest by `make version`, and `make quality` refuses a copy that has gone stale. A change people would notice raises it, and a release is tagged `v` followed by that number.

Claude Code installs a version and keeps it rather than following this repository, so after a release run `/plugin update llm-fleet` and restart the session.

## License

MIT, 2026. See [LICENSE](LICENSE).
