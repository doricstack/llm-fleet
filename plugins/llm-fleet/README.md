# llm-fleet

![llm-fleet](assets/logo-horizontal-color-on-light.svg)

llm-fleet is a Claude Code plugin that keeps every session and background job on your machine in one live pane. You see which jobs are working, which wait for you and which failed, with each agent's model, step, context use and cost. A band above the prompt carries what needs you, and an alert reaches you when a job fails or starts waiting.

The machine's load, pull requests, worktrees, skill scans and your own sections can join the pane when you switch them on. Everything it reads comes from one configuration file, so nothing about your machine is written into the plugin.

## Install

Type this at the prompt of a Claude Code session:

```
/plugin install llm-fleet --marketplace doricstack/llm-fleet
```

Answer `y` to add the marketplace, then pick a scope. The one-step install needs Claude Code 2.1.295 or later. The readers are Python scripts, so you also need Python 3.11 or newer. On Windows the interpreter is `python`, not `python3`: set the plugin's Python option to `python` when the first `/llm-fleet` says the readers could not start.

## Upgrade

Claude Code installs a version and keeps it: it does not follow the plugin's source, and a session that is already open keeps what it loaded when it started. After a new release, update the plugin and restart:

```
/plugin update llm-fleet
```

A session started before the update has no pane until it restarts. From a checkout of this repository, `make host-update` does the same for every Claude home on the machine and reads each one back to prove it took.

## First run

```
/llm-fleet setup
/llm-fleet doctor
/llm-fleet
```

`/llm-fleet setup` writes a starter configuration holding the Claude Code homes it finds on this machine and nothing else. It never overwrites a file that is already there. The default place is `$XDG_CONFIG_HOME/llm-fleet/config.json`, then `%APPDATA%\llm-fleet\config.json` on Windows, then `~/.config/llm-fleet/config.json`.

`/llm-fleet doctor` tells you what the pane is missing and the setting that fixes each thing: the interpreter, where the configuration was read from, each home and source with its state, and the commands the readers start. `/llm-fleet` opens the pane, and running it again closes it.

## Using the pane

- The figures at the top are controls. Press **Working sessions**, **Waiting on you** or **Failed outcomes** to narrow the pane to those rows; a line under the controls says how many rows that is, with **Show all** to widen it again.
- The pane opens on what failed when anything did: the sections holding a failure open on those rows and the rest are folded where they are, so no section leaves the pane. A fold you press yourself stands, and pressing a figure or **Show all** is your choice for the rest of the session.
- A row that holds more than its two lines says so on its figures: press them to open the rest (path, provider, cleanup line, check list), and press again to close it.
- A section heading folds it, and the keys section lists every binding the pane draws: **This pane** over its own controls and the prompt tips, then **tmux** over the terminal bindings, which ship packaged so a machine that runs tmux needs no configuration.
- The **Session Context** section is strictly per-session and shows live token fill plus its canonical attention zone (`SAFE`, `DRIFT`, `DECAY`, `CRIT`) and estimated recall in its heading even while folded, then expands into six categories (System & Instructions, Rules, Skills, Hooks & Autoload, Tools & MCP, Chat & Tool I/O) with an Attention Map across Primacy (0-20%), Valley (20-80%, rot), and Recency (80-100%). Its summary line tracks post-compaction and lifetime turns (`Turn <post>/<total> (c<N>)` after compaction) and adds an adaptive amber/red session-age advisory recommending `/handoff` when compactions, lifetime turns, or transcript size cross aging thresholds. Press any category to expand its items, click a drifted item to copy its refresh prompt, or use the always-visible `[ Refresh drifted ]` / `[ Re-read rules ]` and `[ /compact ]` controls.
- The **Warnings** section surfaces actionable health alerts: context rot or high window fill, findings in your own skills (ignoring built-in, synced, and installed plugin noise), and collector/source errors with one-click `Refresh`, `/compact`, `Ask`, or `Retry` actions.
- The skills section (kept as an opt-in backward-compatible section) counts findings in your own skills apart from plugin installs, synced copies and built-ins.
- On the band above the prompt, the figures open the pane narrowed to their state and the same figure pressed again widens it; what this session has spent sits beside them on a chip. A skill finding reaches the band only when it is in one of your own skills; one under a plugin install or another tool's folder stays in the pane.
- The Pacer section draws every slot as a row of columns: the slot's own name, the project the run works for, its worktree, and how long it has been running. A slot pacer reserves is named rather than numbered. The project is read from the folder the run started in; a slot whose folder cannot be read shows its Worktree and no project rather than a guess. While a slot is held, pacer's own watchdog is asked too: a run the watchdog doubts is marked **suspect**, and one its condition has stood long enough to call stuck is marked **wedge**, each with the watchdog's reason and how long the condition has stood. A machine whose pacer predates the watchdog, or whose watchdog cannot answer, draws the table exactly as before.
- What a row offers is copied or opened from its title: a job's attach line, a worktree's cleanup line, a pull request's page, a skill report command.

## Commands

- `/llm-fleet` opens or closes the pane, and `/llm-fleet close` only closes it.
- `/llm-fleet unhide` clears item dismissals recorded by an earlier version, so their alerts return.
- `/llm-fleet doctor` and `/llm-fleet setup` are the two commands from the first run.
- `/worktrees` opens the pane on its worktrees section with a fresh probe.
- `/keys` opens the pane on its keys section, and `/keys tips off` turns off the key tip under the prompt and both tip parts in the section, leaving the pane's own controls standing.
- `/speak` picks this session's voice or switches speech on or off in every running session, once you have configured a speech command. A session started later joins speech as it stands: on when it is on in any session, off when it is off everywhere. Off stops the line playing and every line waiting.

## Recording the status line's payload

Claude Code hands every statusline command one JSON payload on stdin: the model, the session identifier, the context window, the cost, the rate-limit windows. The pane's Session section reads that payload from a file, so it needs one command in the middle that keeps it. `readers/payload.py` is that command: it records what arrived at `sources.statusline.payload` and prints nothing.

Switch the source on and name the file, then call the writer from the statusline command you already run. The host hands the payload over once, so the command saves it and feeds the same bytes to your renderer:

```sh
#!/bin/sh
exec python3 "<plugin folder>/readers/payload.py" --render your-statusline-command
```

Set the command to that script in your settings under `statusLine.command`, and set these in the configuration file:

```json
{
  "sources": {
    "statusline": { "enabled": true, "payload": "~/.local/state/llm-fleet/statusline.json" }
  }
}
```

For a custom configuration location, put `--config "<your config file>"` before `--render`. Pass any renderer arguments after its command. The writer reads up to the configured limit plus one byte, refuses oversized input before starting the renderer, and returns the renderer's exit status when it runs. On Windows, invoke the writer with `python`.

A path holding `{session}` writes one file per session (`statusline-{session}.json`), which is what several sessions on one machine want; with no identifier in the payload that path records nothing rather than another session's figures. A payload over `limits.hostPayloadBytes` (one megabyte by default) is refused, never cut; an empty stream is recorded as empty; a write is a rename, so two sessions writing at once leave one whole payload. The writer also runs when the source is off, because the switch is about what the pane reads, not about what your status line is allowed to record.

## Settings

Three options live in `/config` under the plugin, because they are needed before the configuration file can be read:

- **Python interpreter**: the interpreter the readers run under, `python3` by default.
- **Configuration file**: a full path to your configuration when it is not in the default place.
- **Desktop notifications**: off by default; turn it on to add a desktop notification to the in-session toast. It is asked for rather than given, because a notification puts itself in front of whatever you are working in.

Everything else is in the configuration file. Each section can be shown or hidden (`pane.sections.<name>.visible`), folded at the start (`collapsed`), switched off at the start (`off`: no card, its name dim in the section picker, one press there draws it for the session), and capped at a row count (`maxRows`), and the order is the one you set. Every new session opens on these folds and switches; a press lasts for that session only. Sessions, background jobs, agent cards and this session's own cost, context and limits are on from the start. Pull requests, worktrees, pacer, skill scans and a recorded statusline payload are sources you switch on, and the doctor names the key each one needs. Speech is off until you set `speech.enabled` and a speech command. A key the schema does not know is refused by name rather than ignored. The full list of settings, with defaults, is in [the configuration reference](https://github.com/doricstack/llm-fleet/blob/main/docs/configuration.md).

## What it reads

A path in the configuration may be written with `~/`, which expands from `HOME`; a relative path resolves beside the configuration file, and an absolute path follows the running platform. A disabled source stays disabled.

`hooks/llm-fleet.ts` reads one local file of its own: the speech clip the voice helper writes when spoken answers are on, read as bytes, played through Claude Code's audio, and discarded. It reads no conversation text and no other file. Everything else it draws comes from the readers it starts, from Claude Code's own event payloads, and from the plugin store. Every other local read in this plugin happens in one of the Python readers, each of which is named below with what it reads and where the reading goes: none of them writes a reading anywhere but this machine, and none sends one anywhere. The one exception is documented under "What it sends": the daily rate-card fetch, which sends nothing of yours.

The plugin reads the session roster through the `claude` command, transcripts and task lists under the homes you configure, and, when you switch it on, pull requests through the `gh` command. `readers/snapshot.py` invokes `readers/context.py` (`read_context` for the active Claude Code session's JSONL transcript under the configured Claude Code homes together with `sources.statusline.payload`, defaulting to `~/.claude/statusline-last-stdin.json`) strictly read-only on those transcripts to compute the Session Context breakdown, lifetime turns ratio, session-age advisory, and actionable warnings; `readers/context.py` also exposes `read_opencode_context` and `read_codex_context` (with `find_codex_rollout`) as shared library entry points for external harnesses (`llm-adapters` / Codex consumers) covering OpenCode SQLite databases, Antigravity transcripts, and Codex rollout JSONL logs. No transcript content leaves this machine. The outside commands the readers start (`claude`, `gh`, `git`, `ps`, `lsof`, the speech command and your own sections' commands) run with your Anthropic variables and the common provider API key variables removed from their environment, and the configuration can add to that list but never shorten it.

The pane draws in the terminal, the Claude desktop app and the VS Code extension, on the same render site each app provides.

## What it sends, and what it runs

Nothing about you or your sessions leaves your machine through the plugin. It holds no key and reads no credential to send anywhere. Every fact in the pane is read on this machine and drawn on it. A desktop notification (`$.ui.notify`) is shown by Claude Code on this machine and goes nowhere else, and the only messages it sends are `$.session.send` notes to the other Claude sessions on the same machine, each holding a job identifier and a short line such as a speech reply. It reads the conversation only through the transcripts and events the host hands it, never sends that text anywhere, and never changes it.

The plugin makes one network request of its own, on by default: once a day it reads each model's public rate card from the page its provider publishes (the Anthropic, OpenAI, Gemini, DeepSeek, Kimi and MiMo pricing pages), so a session's cost is priced at the rate the host it ran on charges. Each is a plain HTTPS GET for a public page, sent with no credential, cookie, session text, model usage or identifier of yours, from a background `readers/rates.py --refresh` that the pane's read starts and never waits on. `sources.rates.enabled: false` turns it off, and the pane then prices from the starter table it ships with; `sources.rates.cards` names the pages, so you can point a model at the host you use or drop one.

Two more things reach the network, and only because you turn them on: the pull-request source asks GitHub through your own `gh` login, and a custom section runs whatever command you give it. The one web address in the pane is a pull request's page on github.com, opened only when you press its row.

### The hooks, and what each decides

Every hook either answers its own command or drawing and returns, or passes the event on unchanged with `next(event)`. It registers no permission event and never decides whether a tool call may run; that stays with you and your settings. Its `command.run` hooks are matched to the four commands it registers, so no other command passes through it.

| Hook | What it does |
| --- | --- |
| `session.start` | Registers `/llm-fleet`, `/speak`, `/worktrees` and `/keys`, and reads this session's identity. |
| `command.run` | Answers those four commands and nothing else. |
| `ui.render` | Draws the pane, the band above the prompt and the key tip under it. |
| `ui.close` | Records that the pane shut, so the next command opens it rather than closing a pane that is already gone. |
| `prompt.submit` | Records this session as the one you are typing in, so alerts reach you here, and lands any write a paint left waiting. It hands the prompt on unchanged and never reads, edits or drops its text. The event carries this name, and `prompt.submit` is also the name of the call that raises it, so this hook sees every such call any code in the session makes. It only reads the session identity from it. |
| `session.end` | Stops the timers this session started. |

### The programs it runs, and why

Every program runs as your user. The plugin starts programs directly except for Windows batch synthesizers, which run through the Windows command shell.

The one place a command is assembled rather than written out in full is `hooks/llm-fleet.ts` around its only `$.process.run` call: it takes the interpreter from the plugin option, joins a reader's script name and that reader's own arguments to it, and starts it. The reader it starts is always one of the fixed names in the table below, so the program is your Python interpreter and the script is one of the plugin's own; nothing from a reading, a session or a configuration can add a program or an argument to it.

| Program | Why |
| --- | --- |
| `taskkill.exe` from the Windows system directory | Stops a reader command and its descendants when the reader has to end the command. |
| Your Python interpreter (the plugin option, `python3` by default) on the plugin's own scripts: `readers/snapshot.py` (which invokes `readers/context.py` and the other readers in-process), `readers/alerts.py`, `readers/tab.py`, `readers/doctor.py`, `readers/setup.py`, `readers/pacer.py`, `readers/rates.py` and `readers/payload.py` | The reading behind the pane (including read-only live Session Context transcript analysis), alerts and speech, the terminal tab's color, the two first-run commands, pacer's switch, the daily rate-card refresh started detached after a read when a card is older than a day, and the statusline payload your own statusline command hands it. The statusline scripts (`readers/host.py`, `readers/session.py`, `readers/transcript.py`) run only when your statusline starts them. |
| `tmux show-options -gqv allow-passthrough` and `tmux display-message -p #{client_tty}` | Inside tmux only: whether the tab can be colored, and which terminal to color. |
| `claude` | The session roster. |
| `ps` | The machine's load, and which terminal a session runs in. |
| `top -l 2 -n 0 -s 1` on macOS, or `wmic` (with PowerShell behind it) on Windows, or a plain read of `/proc/stat`, `/proc/loadavg` and `/proc/meminfo` on Linux | The processor and memory shares the Load section draws as meters. Nothing is run where the platform states nothing. |
| `git` and `lsof` | A worktree's branch and state, and which process holds it, when the worktrees source is on. |
| `gh` | Pull requests, when that source is on. |
| `cmd.exe` | Runs a configured Windows `.cmd` or `.bat` synthesizer. The speech text goes to standard input. |
| Commands your configuration names | The speech command, your custom sections, pacer's status, watchdog and switch commands, the cleanup, skill report and process-list commands, and the existing statusline renderer supplied to `readers/payload.py --render`. None runs until you configure it. |

In a Windows batch wrapper, reading speech with `set /p` and expanding `%LINE%` in a command reintroduces command injection. Let the synthesizer read standard input directly. This wrapper assumes `synth.exe` is beside the batch file and accepts text on standard input.

```bat
@echo off
"%~dp0synth.exe" %*
```

The statusline renderer is your own status line command, run the way the host runs it, so it receives the environment the host gave the statusline unchanged, credential variables included. Every other outside command runs with your Anthropic variables and the common provider API key variables removed from their environment.

### The files it writes

- The starter configuration, once, from `/llm-fleet setup`, and never over a file already there.
- Small records under its state directory (`$XDG_STATE_HOME/llm-fleet`, `%LOCALAPPDATA%\llm-fleet` or `~/.local/state/llm-fleet`): which alert was claimed, which reply was sent, whose turn the voice is, each terminal tab's color, and the rate cards last read with the time each was read (`records/rate-cards.json`).
- A small atomic prefix-scan checkpoint cache (`$XDG_CACHE_HOME/llm-fleet/prefix-cache.json`, `%LOCALAPPDATA%\llm-fleet\prefix-cache.json`, or `~/.cache/llm-fleet/prefix-cache.json`), written only for transcripts larger than the 16 MiB tail window, storing byte offsets and turn/compaction counts (never transcript text) so live polling scans only newly appended bytes.
- Each synthesis call uses its own directory under `speech.tempDirectory`, which defaults to the system temporary folder. The helper removes the directory if it cannot hand back a clip. The session discards the directory after each playback attempt.
- In Claude Code's own plugin store: the last reading, pacer's slot counts, the band items you dismissed, the replies sent, which session reads for the others, your speech and voice choice, and whether key tips are on. Your folds are never written there: a fold or switch you press lives in that session alone.

### The environment it reads

The hooks module reads terminal identity only: `TERM_PROGRAM`, `TMUX`, `ITERM_SESSION_ID` and `LC_TERMINAL`. The Python scripts read `FLEET_CONFIG`, `HOME`, `USERPROFILE`, `CLAUDE_CONFIG_DIR`, `PATH`, `TMPDIR` and the XDG and Windows folder variables to find your configuration, homes and commands. Windows speech reads `PATHEXT` for program lookup. The scripts pass the rest of the environment to child commands with the variable removals listed above; the statusline renderer is the one child that keeps the host's environment. None of it is sent anywhere.

No part of this plugin reads a credential from the environment or from a file: there is no API key, token or password among the names above, the pane and the hooks module read no environment variable at all beyond the four terminal-identity ones, and the plugin ships no credential of its own. Anything that needs a credential uses your own `gh` login through the `gh` command, which keeps and sends it itself; the plugin neither sees it nor forwards it.

### Calls from Claude Code

Every mods API call it makes is part of Claude Code's own surface, and none of them comes from another plugin. The module uses `$.ui.open`, `$.ui.close`, `$.ui.invalidate`, `$.ui.resolve`, `$.ui.panes`, `$.ui.toast`, `$.ui.copy` and `$.ui.notify`; `$.store.get` and `$.store.set`; `$.clock.now` and `$.clock.every`; `$.state.get` and `$.state.set`; `$.env.get("NAME")`; `$.process.run`; `$.fs.read` and `$.audio.play` for the speech clip; `$.command.register` for the pane's own commands; `$.plugin.root` to place its own assets; and `$.session.version`, `$.session.usage`, `$.session.model`, `$.session.id` and `$.session.send`. `$.ui.notify` shows a desktop notification for a session that failed or is waiting on you, on this machine; it is Claude Code's notification, not a message to another service. The only names ever read from the environment are the four terminal-identity variables listed above.

The paint recolors the element tree it was handed by walking that tree's props and rewriting the color values in it (`components/palette.ts`); it reads nothing else and draws nothing new.

## Privacy

The plugin collects nothing about you and sends nothing to Doric Stack: everything it reads stays on your machine, as the sections above set out. Doric Stack's [Privacy Policy](https://doricstack.com/privacy) covers the company's own site and support requests.

## License

MIT.
