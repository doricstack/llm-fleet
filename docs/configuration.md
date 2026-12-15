# Configuration

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-1 | Configuration | `plugins/llm-fleet/config/schema.json` is the versioned contract; `plugins/llm-fleet/config/loader.py` is the loader that reads it. The schema and the loader sit in the plugin folder because an install copies that folder alone. |
| DOC6-2 | Configuration | The loader validates, resolves, and derives source state. It reads no provider data and starts no process. |
| DOC6-3 | Configuration | The existing implementation mixed environment overrides, plugin-store preferences, plugin options, and source constants. |
| DOC6-4 | Configuration | The loader replaces that mixing for the loading contract and the sources-and-paths group below. The later groups remain an inventory. |

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-38 | Implemented in this pass | The loading contract, `schemaVersion`, `stateDir`, `providers`, every `sources` group, and `commands` resolve today. |
| DOC6-39 | Implemented in this pass | So do the pane, band, key, theme, alert, speech, refresh, cache, timeout, limit, history, and mod groups. |
| DOC6-40 | Implemented in this pass | A field outside the schema is refused as an unknown key rather than ignored, so a typed key cannot silently do nothing. |
| DOC6-65 | Implemented in this pass | Every key in the tables below is in the schema, so this document and that file now describe the same configuration. |
| DOC6-75 | Implemented in this pass | A setting nothing read is retired from the schema rather than kept as a promise: `commands.python`, the `controller` and `labels` groups, two band reserves, two theme maps and `theme.running`, the speech sample folder, three timeouts, the worktree worker count, a progress staleness, and the `statusline` group. A document that still sets one is refused by name as an unknown key. |

## Getting started

| Step | What it does |
| --- | --- |
| `/llm-fleet setup` (or `make configure`) | Writes a starter configuration where the loader reads it: the file `$FLEET_CONFIG` names, otherwise the default place. It holds the provider homes found on this machine (the one `CLAUDE_CONFIG_DIR` names and `~/.claude`) and nothing else, with paths under the home written as `$HOME/...`. It never overwrites: a file or link already there is left as it is, and the command says so. |
| `/llm-fleet doctor` (or `make doctor`) | Says what the pane is missing: the interpreter and its version, where the configuration was read from and whether the loader took it, each provider and source with its state, and the commands the readers start. Every fix it names is a key from this document, taken from the schema's own rule for that source. |

## Plugin options

| Option | Default | What it sets |
| --- | --- | --- |
| Python interpreter (`python`) | `python3` | The interpreter every reader runs under: a name on the PATH or a full path, Python 3.11 or newer. A value the session cannot start is named by `/llm-fleet doctor` with this option. |
| Configuration file (`configPath`) | empty | A full path to the configuration, passed to every reader as `$FLEET_CONFIG`. Empty reads the default place. A relative path is refused by name. |
| Desktop notifications (`notify`) | `false` | Raises a desktop notification when a job fails or waits. Off unless asked for: a notification covers whatever the person is working in. |

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-76 | Plugin options | The options are the host's, set in `/config` for the plugin, and hold only what must be known before the configuration file is read: the interpreter that reads it and where it is. Everything else is in the file. |

## Resolution output

| Key | Holds |
| --- | --- |
| `schemaVersion` | The version the document declared, otherwise the default |
| `stateDir` | The resolved fleet state directory |
| `providers` | Each declared route as `id`, `label`, `home`, `enabled`, `adapter`, `usageProvider`, and `state` |
| `sources.<id>` | `enabled`, `state`, and that group's declared fields |
| `commands` | The resolved remaining keys |

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-41 | Resolution output | Resolution is pure apart from one injected path probe, so a result can be asserted without a machine that has provider homes. |
| DOC6-42 | Resolution output | `sources.jobs.providers` and `sources.interactive.providers` list ready provider IDs. `sources.sessionUsage.providers` lists ready IDs with a usage mapping when attribution is enabled. |
| DOC6-43 | Resolution output | A refusal carries every error as a code and a field path, sorted by path then code. Message text is not part of the contract. |

## Source and provider states

| State | Meaning |
| --- | --- |
| `disabled` | The configuration switched the source off. No work is attempted, and no path is probed. |
| `unconfigured` | The source lacks an eligible provider or a required provider mapping. |
| `unavailable` | The source is enabled and configured, but its target is missing or is the wrong kind. |
| `ready` | The source is enabled, configured, and present. |

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-44 | Source and provider states | Empty and failed are reader states: a reader reaching a ready source with zero rows reports empty, and a reader whose read fails reports failed. |
| DOC6-45 | Source and provider states | An unavailable source is never rendered as an empty one, and a missing provider home is unavailable rather than a failure. |
| DOC6-46 | Source and provider states | Providers use `disabled`, `unavailable`, and `ready`; `unconfigured` belongs to a source, not to a provider. |
| DOC6-71 | Source and provider states | A mod uses `disabled`, `unavailable`, and `ready`: an enabled mod whose platform binding cannot run here reads unavailable. |
| DOC6-72 | Source and provider states | An enabled group missing a required field is refused. Jobs, interactive sessions and agents read `unconfigured` when no provider home is ready. Session attribution reads `unconfigured` when no enabled provider has a usage mapping, `unavailable` when every mapped home is missing or is the wrong kind, and `ready` when at least one enabled mapped home is a directory. |

## Recorded decisions

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-47 | Recorded decisions | An absent file at the default location uses the declared defaults. |
| DOC6-48 | Recorded decisions | A file named by the selector that is absent, unreadable, or not a regular file is an error, never a silent fall back to defaults. |
| DOC6-49 | Recorded decisions | Legacy environment overrides are recorded in the schema and never read: their precedence is undecided, so setting one changes nothing. |
| DOC6-50 | Recorded decisions | A value may reference `HOME` and the declared XDG variables. Tilde expansion applies only to a field the schema marks `expandHome`, and no field declares it, so a path that begins with `~` is refused. Shell expressions, undeclared names, and unset variables are refused. |
| DOC6-51 | Recorded decisions | Paths resolve lexically against the config file's directory. Nothing is required to exist, and no symlink is followed. |
| DOC6-52 | Recorded decisions | `commands.cleanup` and `commands.skillReport` entries are literal argv; no variable expansion is applied to them. |
| DOC6-53 | Recorded decisions | An enabled source missing a required field is refused at load time, before any reader runs. |
| DOC6-54 | Recorded decisions | A provider enabled without a home is refused; a provider whose declared home is absent reads unavailable. |
| DOC6-61 | Recorded decisions | The default location is the XDG variable when it is set, otherwise the user directory the platform defines, otherwise the home-based location: `$LOCALAPPDATA/llm-fleet` for state and `$APPDATA/llm-fleet/config.json` on Windows. |
| DOC6-62 | Recorded decisions | Paths use the running platform's separator and drive rules, so a document written on one platform resolves on the other only when it names paths that exist there. |
| DOC6-63 | Recorded decisions | A value may reference a variable as `$NAME` or `${NAME}`. The percent form used on Windows is refused rather than taken as a literal directory name, so a name that looks like an expansion can never become a folder. |
| DOC6-73 | Recorded decisions | A cross-field check is declared in the schema as a rule and implemented once in the loader, so policy lives in the contract rather than a language layer. |
| DOC6-74 | Recorded decisions | `mods.secretShield.minimumLengths` defaults to 6. It applies to collected values. Recognized database URLs are masked regardless of password length. |
| DOC6-78 | Recorded decisions | `cache.rosterSeconds` defaults to 0, which keeps nothing: the roster is one command per provider home and there is no cheaper way to ask, so the window is the only lever on what a steady read costs, and how late a waiting job may reach a person is theirs to set rather than a number this repository picks. An answer kept within the window stands in for the read; only a ready or empty answer is kept, because a failure kept for a minute tells a session its machine is broken long after it stopped being, and an answer dated after the read that finds it is not fresh, so a clock that stepped back reads again. |
| DOC6-80 | Recorded decisions | A JSON number both parsers cannot carry exactly is refused with `E_CONFIG_VALUE` at its field, never rounded: a value beyond the double range, and an integer-valued number outside the safe range the schema declares as `numberLimits.safeInteger` (`2**53 - 1`). An integer literal longer than the interpreter's conversion limit is read as the infinity it overflows to, so it is refused the same way rather than raising out of the parse. |
| DOC6-81 | Recorded decisions | A key binding is one keystroke: a character in the schema's `keyForbiddenRanges` is refused with `E_CONFIG_VALUE`, and the loader reads those ranges, so a binding the contract declares is never dropped. The ranges are the union of Unicode whitespace and U+FEFF. |
| DOC6-82 | Recorded decisions | The loader states one path rule: a path that begins with a separator, or a drive with its root, is absolute, and a drive-relative path such as `D:state` is not; normalization follows Python's own path module on the platform, folding dot segments and dropping a trailing separator unless the path is a root; a component carrying its own drive replaces the base it would be joined to, and on POSIX a rooted component replaces it outright. Python 3.13 changed `ntpath.isabs`, so the loader states the rule rather than inherit it. |
| DOC6-83 | Recorded decisions | A selector that names a regular file may end with a separator, which names no directory; the file is read, as pathlib reads it. |
| DOC6-84 | Recorded decisions | A default the loader computes from the machine (`systemTemp`, `underStateDir`) is already resolved and is never expanded again, so a `$` inside a profile path is data rather than a variable. |
| DOC6-85 | Recorded decisions | The platform temporary directory is found the way Python's `gettempdir` finds it: `TMPDIR`, `TEMP`, `TMP`, then the platform's own fallbacks, and the first candidate a file can be made in wins, proven by opening one under a unique name and removing it; a name that points at nothing, or at a folder that refuses a new file though it accepts a directory, is passed over rather than returned. |
| DOC6-86 | Recorded decisions | A section order is checked at the position the document wrote, so an invalid entry before an undeclared custom section names the index a person has to repair. |
| DOC6-87 | Recorded decisions | The Windows fallback for the temporary directory resolves each candidate the way `ntpath.abspath` does: a rooted name with no drive takes the current drive, a bare share root keeps no separator it was not written with while a written trailing separator or a dot segment above the share root leaves one, a `..` that ends a name without a separator is dropped to the root it leaves, unless a drive is what the name climbs from, where each parent stands and the join below climbs them, a name made only of parents judged after it is folded so a dot segment beside them cannot hide it from that rule, repeated separators inside a UNC name are folded, a run of separators behind a drive naming that drive's root rather than a share, a drive-relative name is resolved from its own drive, the drive prefix is taken off before the name is folded so `D:..` stays the parent directory above `D:`'s current one, and a component's trailing dots and spaces are dropped. Three behaviors of the Windows call itself are outside a model written in either language and are not reproduced: a reserved device name mapped under `\\.\`, the 8.3 short-name expansion of a component, and a drive's own current directory read from the OS directly. The temporary-directory search takes each drive's current directory from the environment entries Windows keeps for them (`=C:` and its siblings, which Node marks non-enumerable and this loader asks for by name), resolves a drive-relative candidate from the directory Python would use, and answers a drive no entry names from that drive's root, the directory the system itself resolves the name from. |

## Loading contract

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-5 | Loading contract | Proposed location: `$XDG_CONFIG_HOME/llm-fleet/config.json`, falling back to `$HOME/.config/llm-fleet/config.json`. |
| DOC6-6 | Loading contract | `FLEET_CONFIG` will select another file. |
| DOC6-7 | Loading contract | An absent file uses the defaults below. |
| DOC6-8 | Loading contract | A malformed file or invalid field must produce a configuration error; never silently substitute a personal setup. |
| DOC6-9 | Loading contract | Resolve relative paths against the config file's directory. |
| DOC6-10 | Loading contract | Expand `$HOME` and the declared variables only; never evaluate a shell expression. |
| DOC6-11 | Loading contract | Unless a row says otherwise, an absent field takes its proposed default. |
| DOC6-12 | Loading contract | An empty list means none, not discover everything. |
| DOC6-13 | Loading contract | Unknown fields are errors. |
| DOC6-14 | Loading contract | Source settings and UI preferences are separate: explicit config provides fresh defaults; validated plugin-store preferences can override collapse, tips, hide, and voice choices. |
| DOC6-15 | Loading contract | No secret values belong in this JSON. |
| DOC6-64 | Loading contract | The declared variables are `HOME`, the four XDG variables, `LOCALAPPDATA`, and `APPDATA`. |
| DOC6-79 | Loading contract | A declared variable absent from the environment is read from its alias, which the schema declares: `HOME` is read from `USERPROFILE`, so `$HOME` means the same directory in PowerShell, a Git Bash shell, and a host-spawned process. A variable that is present and non-empty wins over its alias; an empty value is treated as absent. |

## Sources and paths

| Proposed key | Type | Existing value or behavior | Proposed default / absence |
| --- | --- | --- | --- |
| `schemaVersion` | integer | No unified schema | `1`; unsupported version is an error |
| `stateDir` | path | llm-fleet cache under the user's local state directory; `FLEET_STATE_DIR` override | `$XDG_STATE_HOME/llm-fleet`, else `$HOME/.local/state/llm-fleet` |
| `providers` | array of objects | Three hardcoded routes, with `FLEET_HOMES` override | `[]`; show setup-needed, not zero jobs |
| `providers[].id` | nonempty string | Route key duplicated between helper and UI | Required; duplicate IDs rejected |
| `providers[].label` | string | Claude, DeepSeek, Kimi | ID if absent |
| `providers[].home` | path | Route-specific directories under the user's home | Required for enabled provider; no personal fallback |
| `providers[].enabled` | boolean | Existing directories are read | `true`; missing enabled home is unavailable |
| `providers[].adapter` | enum | Claude Code roster command | `claude-code`; other adapters remain future work |
| `providers[].usageProvider` | `claude`, `deepseek` or null | None | A null (or omitted) value derives from `adapter` by the schema's own map: `claude-code` derives `claude`. An adapter the map does not name keeps null and is unconfigured for attribution. Set the serving provider to select the transcript format for its resolved `home`. |
| `sources.jobs.enabled` | boolean | Always attempts roster | `true`; no configured providers means unconfigured |
| `sources.interactive.enabled` | boolean | Interactive counts from same roster | `true`; shares roster read |
| `sources.prs.enabled` | boolean | Always attempts configured repository list | `false`; disabled until enabled |
| `sources.prs.repositories` | string array | Two personal repository defaults; `FLEET_REPOS` override | `[]`; enabled with no repositories is a config error. `@me` adds every repository holding an open pull request the signed-in account authored, found by search and read for that author's pull requests only |
| `sources.prs.limit` | positive integer | 30 open pull requests per repository | 30; the cap on rows one repository may contribute |
| `sources.prs.checkRunLimit` | integer, 0 to 100 | Not present | 12; the checks a pull request row lists one by one in `check_runs`. Past it the failing checks are kept first, then the pending ones, and `check_runs_more` counts the rest |
| `sources.worktrees.enabled` | boolean | Cached rows, fresh probe on section opening | `false` |
| `sources.worktrees.roots` | path array | One personal worktree root; `FLEET_WORKTREES_DIR` override | `[]`; required when enabled |
| `sources.worktrees.baseRef` | non-empty string | A personal branch name, hardcoded in the preserved-branch helper | `origin/main`; the reference a worktree branch is compared with |
| `sources.context.enabled` | boolean | Live session context breakdown | `true`; reads the active session transcript and statusline payload read-only to compute attention zones, Valley drift, and rot score |
| `sources.skills.enabled` | boolean | Reads scan files if present | `false` |
| `sources.skills.directory` | path or null | Local scan state; `FLEET_SKILL_SCAN_DIR` override | `null`; required when skills enabled |
| `sources.load.enabled` | boolean | None | `false`; reads the process table and the working directory of each drawn process |
| `sources.load.top` | integer, 1 to 50 | None | `6`; how many processes are drawn from the top of the CPU list and how many from the top of the memory list, once each |
| `sources.load.command` | argv array or null | The platform's own listing (`ps` on macOS and Linux) | `null`; a command printing pid, CPU percent, resident kilobytes, elapsed time and command per line, in place of the platform's own |
| `sources.agents.enabled` | boolean | None; a background session row carried no figures of its own | `true`; each roster session's transcript and task list are read for its card, and no ready provider means unconfigured |
| `sources.pacer.enabled` | boolean | Not present | `false`; read the machine's run slots through pacer. Switched on, it needs `sources.pacer.command`, and is refused by name without one |
| `sources.pacer.command` | argv array or null | Not present | `null`; pacer's own command. The read runs it with `status --json` and draws what it prints: the switch and its source, the machine's settings (slots, workers per run, qos, nice), each slot and the repository holding it with the time it started, the callers waiting for a slot (`waiting`), the runs that finished (`recent`), and the processes running outside the slots (`outside`). While any slot is held it also runs the same command with `watch --json` and marks that slot suspect or wedge with the watchdog's reason; a pacer without the command, one that fails, overruns or prints something else leaves the status drawing exactly as it was, and the watchdog's exit 1 is its answer rather than a failed read. A run pacer refused is raised on the band; one that failed inside a slot is the pane's row alone. A field pacer did not send is drawn as not reported, never as nobody. The band's gear runs it with `on` or `off` and reads the status again. A command that is not on the PATH is unavailable; one that exits nonzero, overruns `timeouts.commandSeconds`, prints more than `limits.jobStateBytes` or prints anything but that object is failed and names why, and a refusal it states is drawn as that refusal |
| `sources.sessionUsage.enabled` | boolean | None | `true` enables session attribution independently of the statusline. `false` resolves to `disabled` with an empty attribution provider list. The parent transcript's project folder is derived from the payload's working directory and from that path's parents, and a bounded search is the fallback for a path that derives nothing. |
| `sources.statusline.enabled` | boolean | Separate renderer installed through host settings | `false`. Enable to read the statusline sources, which the pane reads from the payload the plugin's writer last recorded and from the priced session files beside it. At least one of `payload`, `sessionCosts`, `codexSessions` or `claudeLimits` must be set. |
| `sources.statusline.payload` | path or null | Renderer records the host payload | `null`. A path containing `{session}` selects the payload for that session ID. Without the ID, the payload is unavailable. The file is recorded and read under the [statusline payload contract](#statusline-payload). |
| `sources.statusline.sessionCosts` | path or null | None | `null`: the folder where the status line keeps one priced-spend file per routed session (`<provider>-session-<identifier>.json`). Read for a session whose model is not Claude, whose cost the host's own table does not describe; the file's `usage.cost` is drawn and marked as priced from the transcript |
| `sources.statusline.spendSeconds` | integer, at least 60 | None | `86400`: how far back, in seconds, the priced session files are summed for the machine-wide spend drawn beside the session's own cost. A file written before the window is not counted, and a file that cannot be read or priced is counted as skipped rather than drawn as spend. A folder that does not exist reads unavailable, never `$0.00` |
| `sources.statusline.codexSessions` | directory path or null | Absent. No folder under the user's home is read in its place | `null` leaves the rollout directory unconfigured. This path is the sole configuration for Codex usage and account limits, and session usage reads linked Codex threads and their descendants from it; the newest rollout's last `token_count` event supplies the statusline's five-hour and weekly account windows, including usage and reset times. An enabled statusline resolves to `unavailable` if the configured directory is missing or points to a file, and a rollout without parseable limits leaves those windows unavailable. |
| `sources.statusline.claudeLimits` | path or null | `claude-rate-limits.json` inside the `sessionCosts` folder | `null`: the file the status line writes the account's Claude five-hour and weekly windows to. Read only for a session whose model is Claude's and whose payload carried no windows of its own, so a payload that did carry them is never second-guessed. A file that is not there, cannot be read, or holds no window is unavailable, never zero, and with no place configured nothing is reported rather than a state |
| `commands.claude` | argv array | `claude` on PATH, with the roster arguments appended by the reader | `["claude"]`; a wrapper command carries its own fixed leading arguments |
| `commands.github` | argv array | `gh` on PATH, with the pull-request arguments appended by the reader | `["gh"]`; a wrapper command carries its own fixed leading arguments |
| `commands.cleanup`, `commands.skillReport` | argv array or null | Commands inside personal tooling checkout | `null`; hide copy action and explain unavailable integration |
| `commands.cleanupArgs` | argv array or null | Not present | `null`, which offers `cleanup --worktree {path} --branch {branch}` after the cleanup command. Otherwise the words that follow it, where a word that is exactly `{path}` or `{branch}` is the worktree's folder or its branch, so a closer that takes the folder alone is `["{path}"]`. A template that never names `{path}` offers no line, and one that names `{branch}` offers none for a worktree with no branch |
| `runtime.childEnvironment.stripPrefixes` | string array | `ANTHROPIC_`: no child inherits an Anthropic variable, except the statusline renderer, which receives the environment the host gave the status line, credential variables included, because it is the person's own status line started as the host starts it | `["ANTHROPIC_"]`; the baseline entries must remain present |
| `runtime.childEnvironment.stripNames` | string array | Named DeepSeek, Kimi, and OpenAI key variables | The three baseline names; must remain present |

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-16 | Sources and paths | Provider homes must drive both roster reads and attach commands. |
| DOC6-17 | Sources and paths | No separate hardcoded UI map. |
| DOC6-18 | Sources and paths | The legacy colon-separated `FLEET_HOMES` format cannot safely represent every platform path; the JSON array replaces it. |
| DOC6-19 | Sources and paths | Migration must define precedence for the existing environment overrides before enabling compatibility. |

### Statusline payload

| ID | Requirement | Test |
| --- | --- | --- |
| PAY-1 | At a fixed path, record the exact bytes, including empty or non-JSON input. Create missing parent folders and replace the final entry, including a symlink, by atomic rename. Concurrent readers see one whole recording. | `test_reader_payload.py`: exact bytes, empty stream, missing folder, non-JSON, fixed symlink, and concurrent writes |
| PAY-2 | For a path containing `{session}`, fill it from the payload's session ID when writing and the current session ID when reading. Use the same identifier and path checks on both sides. Missing or invalid IDs and paths resolving outside the configured folder are refused. | `test_reader_payload.py` and `test_reader_session.py`: session expansion, invalid IDs, and escaping links |
| PAY-3 | The payload and custom-command output each have a hard ceiling of 1 MiB. Their configured limits can lower it. The reader takes one additional byte to detect overflow. Oversized stdin leaves the previous recording intact and prevents the renderer from starting. | `test_reader_payload.py`, `test_reader_custom.py`: exact limit, overflow, renderer launch, and configuration above the ceiling |
| PAY-4 | Apply the same bound to a recording even when its metadata reports zero bytes. Empty input is empty. Missing files are unavailable. Oversized and malformed recordings fail. Fixed-path recordings must identify the requested session. A recording older than `cache.snapshotSeconds` is stale. With no input configured, the loader marks the source unconfigured and keeps the other sources available. | `test_reader_session.py`, `test_reader_doctor.py`: record identity, age, size, missing fields, and source state |
| PAY-5 | `--render` starts the existing renderer with its original argument list, including any literal `--`, and the environment inherited from the host. It sends the exact bounded stdin bytes and returns the renderer's exit status. | `test_reader_payload.py`: original bytes, literal separator, inherited environment, and exit status |
| PAY-6 | A refused configuration, including JSON nested beyond the parser's limit, supplies no recording target and uses the schema's default byte limit in render mode. A refused or failed recording is diagnosed on stderr and bounded input still reaches the renderer. Recording alone writes nothing to stdout. | `test_reader_payload.py`: refused configuration, excessive nesting, fallback byte limit, and regular-file parent write refusal |

## Sections, layout, and keys

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-55 | Sections, layout, and keys | Every group from here down is in the schema, with the defaults this document proposes. |
| DOC6-56 | Sections, layout, and keys | `pane.sections` is a record per section, so a document can set one section without restating the other eight. |
| DOC6-66 | Sections, layout, and keys | `pane.sectionOrder` accepts any subset of the nine section identifiers, rejects one that is not declared, and rejects a repeat. |
| DOC6-67 | Sections, layout, and keys | `keys.close`, `keys.collapse`, and `keys.expand` must differ from one another and may not be a digit, because the pane folds its sections with the digits. |
| DOC6-68 | Sections, layout, and keys | A color is a declared token, and an alert tint is three bytes from 0 to 255. |
| DOC6-70 | Sections, layout, and keys | The pane draws the order and the folds `pane.sectionOrder` and `pane.sections` resolve to, which the read command prints as a `pane` document with the reading: a plugin has no file of its own to read, so this is how an edited file reaches it. An empty `sectionOrder` is a pane with no sections rather than all nine. A document that is not a resolved configuration, or that names a section whose choice is not two booleans, is refused whole and the packaged default stands. A press outranks the configuration for the rest of that session and is kept on the host's session state so a hot reload survives it; it is never written to the plugin's store, so every new session opens on the folds and switches the configuration names. A section with `off` set is not drawn: its name stays dimmed in the section picker, and a press there switches it on for that session. `/worktrees` and `/keys` open the pane on that one section with every other folded, drawn even when it is switched off, and a second run closes it and leaves every fold as it was; closing the pane or Escape ends a one-section open, while a narrowing by figure stays for the next open; `/worktrees` also has the next look probe every worktree now (`--refresh-worktrees`). The keys section is one section in two parts: `This pane` over the pane's own controls and the `keys.tips` lines, and `tmux` over `keys.tmuxTips`, each label drawn over the first row of its part. The key tip after the hint line rotates through `keys.tips` every `refresh.keyTipMs` while a draft is typed, and `/keys tips off` or `on` keeps the person's own word in the store; either that word or `keys.tipsEnabled` off is off, and off leaves the pane's own controls standing while both tip parts go. |

| Proposed key | Type | Existing value | Proposed default / absence |
| --- | --- | --- | --- |
| `pane.sectionOrder` | section ID array | `load,pacer,disk,session,prs,worktrees,sessions,context,warnings,keys` | `load,pacer,disk,session,prs,worktrees,sessions,context,warnings,keys`: machine load, pacer slots, disk, this session, pull requests, worktrees, background sessions, session context, actionable warnings, and keys (`skills` remains accepted for backward compatibility); reject duplicates and unknown IDs |
| `pane.sections.<id>.title` | non-empty string | Section names as the pane draws them | Packaged names; a section the document renames carries the new name on its heading |
| `pane.sections.<id>.visible` | boolean | All nine rendered | `true`; hidden source failures still reach header |
| `pane.sections.<id>.collapsed` | boolean | Worktrees, skills, warnings and keys collapsed | Same per-section defaults; the fold every new session opens on |
| `pane.sections.<id>.off` | boolean | Not present | `false`: a switched-off section is not drawn, and its name stays dimmed in the section picker until a press switches it on for that session |
| `pane.sections.<id>.legend` | string | Fixed explanations of state and automatic behavior | Packaged neutral legends; no claims about unconfigured cleanup |
| `pane.sections.<id>.hideWhenEmpty` | boolean | Not present | `false`, and `true` for warnings: the section is left out while it has no rows and its source is not failed, unavailable or stale; a one-section view or a picker press that switched it on this session draws it anyway |
| `pane.sections.<id>.maxRows` | positive integer | Not present | `8`: a section draws at most this many rows and counts the rest beside its heading, so one long section cannot push the others off the pane |
| `pane.custom` | map of section records | Not present | `{}`: a person's own sections, none shipped. Each key names a section as `custom:<key>`, lowercase letters, digits and hyphens, up to 32 characters |
| `pane.custom.<key>.command` | argv array | Not present | Required. Run with no extra arguments; its standard output is the section, in the shape under Custom sections |
| `pane.custom.<key>.off` | boolean | Not present | `false`, as for a packaged section |
| `pane.custom.<key>.title` | non-empty string | Not present | `Custom section` |
| `pane.custom.<key>.legend` | non-empty string | Not present | `No legend configured.` |
| `pane.custom.<key>.timeoutSeconds` | integer, at least 1 | Not present | `8`; a command that overruns reads as failed |
| `pane.custom.<key>.visible`, `.collapsed`, `.hideWhenEmpty` | boolean | Not present | `true`, `false`, `false`, as for the built-in sections |
| `pane.custom.<key>.maxRows` | positive integer | Not present | `8`, as for the built-in sections |
| `pane.minimumColumns` | positive integer | 20 | `20` |
| `pane.horizontalReserve` | nonnegative integer | 0 columns | `0`; the host already counts the pane body inside its frame, so any reserve narrows the cards short of the edge |
| `pane.progressCells` | positive integer | Fixed 16-cell text bar | `16`; the cell count of a row meter that states its counts beside it, capped by the width of the card it is drawn in. Agent cards and this session's bars run the card's full width with their figures on the line above, as the host's Agents panel draws them |
| `pane.skillRows` | positive integer | At most 5 shown | `5`; the rows beyond it are counted beside the heading rather than dropped in silence |
| `band.hiddenLimit` | positive integer | 200 retained dismissal keys | `200`; keeps the newest keys an earlier version recorded when a band item was dismissed |
| `pane.repliedLimit` | positive integer | Last 50 reply keys retained | `50`; a reply is remembered by its job and the hash of the whole question, so a new question offers the field again |
| `pane.replyMaxChars` | positive integer | Not present | `4000`; a longer reply is refused with a toast naming the limit, never cut |
| `pane.replyPendingSeconds` | positive integer | Not present | `120`; how long a reply recorded as on its way but never confirmed sent waits before its row says it may not have been sent and offers Send again; the alerts helper refuses to clear one younger than this |
| `pane.fanLines` | nonnegative integer | Not present | `2`; a working job's open subagent tasks listed under it, the rest counted; `0` counts them all |
| `keys.tipsEnabled` | boolean | `true`, persisted | `true` |
| `keys.tips` | string array | Five editing and diff tips | Same actions in portable wording; empty disables rotation |
| `keys.tmuxTips` | string array | Six tmux bindings, drawn under their own label in the keys section | Same bindings in portable wording; empty leaves the pane's own rows only |
| `keys.close`, `keys.collapse`, `keys.expand` | key strings | `x`, `c`, `e`; Escape closes | Same keys; reject conflicting bindings and digits, and reject any character the schema's `keyForbiddenRanges` lists |

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-20 | Sections, layout, and keys | The five tips cover Ctrl+U, Ctrl+K, Option+Delete / Ctrl+W, Escape twice / Ctrl+_ / Ctrl+Y, and `/diff`. |
| DOC6-21 | Sections, layout, and keys | Host-dependent key labels need a platform mapping. |
| DOC6-22 | Sections, layout, and keys | Visibility is not source enablement: disabling a reader prevents its work; hiding a section changes presentation only. |

## Custom sections

A custom section is a command the read runs once per reading. It prints one JSON object, and the pane draws it like any built-in section: a heading with its summary, one row per entry, and a bar wherever a row gives both `done` and `total`. `pane.sectionOrder` places it as `custom:<key>`; a visible custom section the order does not name is drawn after the sections it does.

| Output field | Type | Meaning |
| --- | --- | --- |
| `summary` | string, optional | Drawn beside the heading, such as `3 running` |
| `rows` | array, at most 50 drawn | One entry per row |
| `rows[].title` | string | The row's name; a row without one is skipped |
| `rows[].state` | string, optional | `working`, `running`, `active`, `waiting`, `blocked`, `failed`, `error`, `passed` or `done` color the row; anything else draws it plain |
| `rows[].detail` | string, optional | The line under the title |
| `rows[].slot` | string, optional | The text at the right edge |
| `rows[].done`, `rows[].total` | non-negative integers, optional | Drawn as a bar only when both are present and `total` is above zero; never invented |
| `rows[].failed` | non-negative integer, optional | Drawn in the bar as failures |

A command that is not on the PATH reads as unavailable; one that exits nonzero, overruns its timeout, or prints anything but such an object reads as failed and names why; one that prints no rows reads as empty. The reader masks text before cutting it to the configured display length. A private checkout keeps its owner's configuration in `personal/config.json`, linked from the default path; the export refuses that folder, so the published repository carries only the defaults and the example. `config/examples/` holds one to copy: `custom-section.json` declares a Disk section, and `disk_section.py` is the command it names, which draws each disk the session writes to with a bar of the space used. The command runs without the provider credentials the reader strips from every child. Its first item is a name looked up on that child's PATH, or a path when it holds a separator; no variable in it is expanded. Sections run in parallel, each bounded by its own timeout, and their output is read up to `limits.jobStateBytes`.

```json
{
  "pane": {
    "sectionOrder": ["prs", "custom:deploys", "sessions", "session", "pacer",
                     "worktrees", "skills", "warnings", "keys"],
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

```json
{"summary": "1 running", "rows": [
  {"title": "web to staging", "state": "running", "detail": "migrating", "done": 3, "total": 5}
]}
```

## Colors, tones, and speech

| Proposed key | Type | Existing value | Proposed default / absence |
| --- | --- | --- | --- |
| `theme.failure`, `theme.waiting`, `theme.working`, `theme.idle` | host color tokens: `text`, `subtle`, `inactive`, `success`, `error`, `warning`, `merged`, `claude`, `suggestion`, `planMode` | `error`, `warning`, `success`, `subtle` | Same; each is what the pane and the band draw that tone as, everywhere the tone appears, desktop drawings included. The tones are levels, not single states: `failure` is anything alarming (a failed run, a context nearly full), `waiting` anything that wants attention (a job waiting on you, a stale source, context running low), `working` anything healthy and live, and `idle` everything quiet, from an idle job to a card's resting border and a low-effort label. Swapping `failure` and `working` for a red-green palette is one edit. Running work draws as `working` |
| `theme.worktrees` | state-to-tone map: `failure`, `waiting`, `working`, `idle` | Active success; held/unknown warning; merged/preserved subtle | Active `working`; held and unknown `waiting`; merged and preserved `idle`. The tone colors the words under a worktree's title, and the four tone settings decide how that tone looks |
| `alerts.notify` | boolean | Plugin option defaults false | `false`; a desktop notification puts itself over whatever the person is working in, so it is asked for rather than given. `true` raises one per machine for what the band has not been dismissed from |
| `alerts.toast` | boolean | Focused-session toasts | `true` |
| `alerts.tones` | event-to-asset map or null | No tone asset list implemented | `null`; silence, no fabricated asset path |
| `alerts.tabTint.enabled` | boolean | iTerm only, tmux passthrough required | `true` on supported terminal; otherwise no tint |
| `alerts.tabTint.failureRgb` | three byte integers | `[220,50,47]` | Same; read by the tab helper from the configuration, not carried in the reading |
| `alerts.tabTint.waitingRgb` | three byte integers | `[255,176,0]` | Same; read by the tab helper from the configuration, not carried in the reading |
| `alerts.tabTint.staleSeconds` | integer, at least 30 | None; each session kept its own tint | `120`; read by the tab helper: a session sharing a tab whose entry in the tab's locked record is older than this no longer counts toward the tab's color, and each session says its level again every third of it, none included while tinting is on, so a failure whose session died is let go |
| `speech.enabled` | boolean | On | `false` until user opts in and supplies synthesis |
| `speech.command` | argv array or null | First argument is the executable. Relative paths resolve beside the config file. Bare names use only absolute entries on the child's `PATH` and, on Windows, the child's `PATHEXT`. | Defaults to `null`. The executable expands the documented path variables, and fixed arguments are passed as configured. The runner appends `--out <dir>/synth.wav --voice <voice> -- <line>` to the direct argv. Windows `.cmd` and `.bat` files run through `cmd.exe` from `GetSystemDirectoryW` with `/d /v:off /s /c`. They receive `--out` and `--voice` on the command line and the speech text as UTF-8 on standard input. The batch route refuses percent signs, exclamation points, double quotes, CR and LF in the shell path, command parts or output path. |
| `speech.group` | enum | Female | `female` |
| `speech.voice` | string or null | Stored pick, otherwise first usable voice | `null`; use group order |
| `speech.voices.female` | string array | `af_sky,af_kore,af_nicole` | Same initial list; validate selected voice membership |
| `speech.voices.male` | string array | `am_michael,am_onyx,am_adam,am_echo,am_eric,bm_george,jm_kumo` | Same initial list |
| `speech.tempDirectory` | path | `TMPDIR`, else `/tmp` | Operating-system temporary directory |

The plugin plays the clip its runner wrote. On Linux, Claude Code's audio playback plays nothing and answers success, so a synthesizer there has to play the clip itself, detached, for the line to be heard.

In a Windows batch wrapper, reading speech with `set /p` and expanding `%LINE%` in a command reintroduces command injection. Let the synthesizer read standard input directly. This wrapper assumes `synth.exe` is beside the batch file and accepts text on standard input.

```bat
@echo off
"%~dp0synth.exe" %*
```

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-23 | Colors, tones, and speech | Voice samples do not drive discovery in the inspected implementation: the voice array is static. |
| DOC6-24 | Colors, tones, and speech | A comment suggesting removal of a sample changes the list is not an implemented file watcher. |
| DOC6-25 | Colors, tones, and speech | The new loader must keep that distinction clear. |

## Time, bounds, and retention

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-26 | Time, bounds, and retention | All durations below are positive integers in the unit named. |
| DOC6-27 | Time, bounds, and retention | Missing fields use the proposed default, which matches the inspected value unless stated otherwise. |

| Proposed key | Type | Existing value / proposed default |
| --- | --- | --- |
| `refresh.snapshotMs` | milliseconds | 3000: how often each session looks at the reading every session shares; the machine is read only when that reading is older than `cache.snapshotSeconds` |
| `refresh.liveMs` | milliseconds | 1000: how old pacer's slots may get while an open pane shows one busy, a caller waiting, or heavy work running outside them; the look then reads that one source (`--only pacer`) on its own and keeps it under its own key |
| `refresh.clockMs` | milliseconds | 1000: how often an open pane is drawn with nothing new, so its ages and run times count up between readings |
| `refresh.streamStepMs` | milliseconds | 150: how far apart the sections a new reading changed land on the pane; the first lands at once and the rest follow it down |
| `refresh.keyTipMs` | milliseconds | 30000, only with prompt text |
| `cache.snapshotSeconds`, `cache.prSeconds`, `cache.worktreeSeconds`, `cache.rosterSeconds` | seconds | 20, 120, 300, 0 |
| `timeouts.helperMs`, `timeouts.worktreeHelperMs` | milliseconds | 25000, 60000: how long a session waits for one read of the machine, and for one that also probes every worktree; both travel in the reading's `alerts` part, so a session that has not loaded the configuration waits as long as the one that read it. A session that has held no reading asks the read command for its settings alone first (`--settings`, no reader run, 10 seconds), so its first read already waits the configured time |
| `timeouts.commandSeconds` | seconds | 8 |
| `timeouts.worktreeProbeSeconds`, `timeouts.liveHoldersSeconds` | seconds | 8, 5 |
| `timeouts.gitSeconds` | seconds | 2 |
| `timeouts.synthesisMs`, `timeouts.tabCommandMs` | milliseconds | 30000, 5000 |
| `history.finishedJobSeconds`, `history.finishedJobLimit` | seconds, integer | 86400, 8 |
| `history.spendWindowHours`, `history.spendBucketMinutes` | hours 1 to 168, minutes 1 to 1440 | 24, 60; the stretch the roster's `spend_series` and each agent's `timeline` cover, and the minutes one spend bucket holds. The series is the window rounded up to whole buckets |
| `history.timelineIdleMinutes`, `history.timelineSegmentLimit` | positive integers | 5, 48; a gap between two transcript records longer than the first ends a working segment, and past the second the oldest segments are merged into one working segment |
| `band.waitingJobSeconds` | seconds | 86400 since blocking, not session start; past it a blocked job no longer colors this session's tab |
| `alerts.claimRetentionSeconds`, `alerts.focusSeconds` | seconds | 172800, 1800 |
| `alerts.toastMs`, `alerts.copyToastMs` | milliseconds | 8000, 6000 |
| `limits.jobStateBytes`, `limits.questionCharacters`, `limits.nameCharacters` | integers, at least 1024, 1 and 1 | 65536, 200, 1024; the byte bound holds at least an empty job-state record. The second cuts question and summary text to what a row shows; the third bounds project, worktree, branch and session display names after removing control and invisible characters and masking sensitive text |
| `limits.jobStateClockSkewSeconds` | seconds, at least 0 | 300; how far ahead of a read a kept job time may be after the clock steps back, refused beyond it |
| `limits.commandOutputBytes` | positive integer | 8388608; each provider roster or GitHub command fails if stdout exceeds this many bytes |
| `limits.hostPayloadBytes` | positive integer | 1048576; both statusline payload read limits are defined in the [statusline payload contract](#statusline-payload), and the payload is refused, never truncated, above this |
| `limits.storedReadingBytes` | integer, at least 65536 | 8388608; the largest reading the plugin draws from its own store. The store outlives the process and is written by whatever build ran last, so the value is untrusted input: a newer shared reading over the bound is refused rather than validated and rendered, and this session reads the machine instead |
| `limits.sessionUsageFiles` | positive integer | `256` candidate file inspections per session read, shared across provider homes, Codex rollouts and worker discovery. It caps the project entries searched for the parent transcript and the Codex rollouts inspected per read; the parent transcript's project folder is derived from the payload's working directory and its parents, so a home holding more project folders than this still finds it, and only a path that derives nothing falls back to the bounded search. Rollout discovery retains up to 16 names per allowed file across the folders and checks for one extra name to detect overflow, and the newest rollout behind the Codex windows is found through the same bound. The reader must mark the affected search incomplete when it exhausts the bound: an incomplete search reports which limit it reached and keeps what it found, and the transcript's own not-found reason stands beside it. |
| `limits.agentTranscriptBytes` | positive integer | 16777216; a longer transcript is read from its tail, and its token and cost totals are drawn as lower bounds. It bounds each of a session's subagent transcripts as well; a subagent transcript the bound cuts, one that cannot be read, or more of them than one read opens is named on the card and leaves its totals a floor |
| `sources.agents.inputPricePerMTok`, `sources.agents.outputPricePerMTok`, `sources.agents.cacheReadPricePerMTok` | open maps of rate key to a number | `fable-5-2` 8, 40, 0.20; `fable-5-1` 10, 50, 0.25; `opus-5-5` 4, 20, 0.2; `opus-5` 5, 25, 0.5; `opus-4-8` 5, 25, 0.5; `opus-4-7` 5, 25, 0.5; `sonnet-5-5` 2, 10, 0.1; `sonnet-5` 2, 10, 0.2; `haiku-5-5` 0.1, 0.5, 0.01; `haiku-5-5-over-100000` 0.5, 2.5, 0.05; `haiku-4-5` 1, 5, 0.1; `deepseek-flash` 0.3, 1.2, 0.006; `deepseek-v4-pro` 1.32, 3.96, 0.044; `kimi-k2.7-code` 0.95, 4, 0.19; `mimo-v2.6-flash` 0.14, 0.28, 0.0028; OpenAI and Gemini starter rates appear in the table below. There is no `other` entry, so a model no key names shows no cost rather than another generation's. To match a model identifier, the reader looks for a whole generation: what follows the key must be the end of the identifier, or the eight-digit release date the host stamps on with nothing after it, and the context marker the host appends is not part of the generation. The longest of the keys that name one identifier wins, whatever order the map holds them in. So a generation nobody checked never borrows the rates of the one beside it. Starter rates in dollars per million tokens, used to estimate a session's cost turn by turn at the rate of the model that ran each turn; a live rate card fetched for a generation replaces its row (`sources.rates`). A finished session's own recorded cost outranks them, except where the host says it could not price a model and a model the session ran is not Claude: the host's figure is then its own table applied to another vendor's tokens, and the estimate stands. The session section prices its cache saving from the same rates and multipliers; the statusline group has no prices of its own |
| `sources.agents.pricePeriods` | map of generation to published price periods | Each period has inclusive `from` and `through` dates in YYYY-MM-DD form. A null bound leaves that end open. Its `rates` object gives `input`, `output` and `cacheRead` in USD per million tokens. Periods for a generation cannot overlap. The Gemini Flash periods below apply even with refresh disabled. |
| `sources.agents.longPromptThresholdTokens` | open map of generation to an integer | `haiku-5-5` defaults to 100000. Each request counts uncached input, cache writes of both lifetimes and cache reads. A prompt at the threshold uses the base rates. Above it, the whole request, including its output, uses the `<generation>-over-<threshold>` rate key. The reader sums the priced requests for the session. Request boundaries and refusals are specified under Long-prompt price tiers below. |
| `sources.agents.contextWindowTokens` | open map of model generation to an integer | 1000000 for Fable 5.2 and 5.1, Opus 5.5, 5, 4.8 and 4.7, Sonnet 5.5 and 5, and Haiku 5.5 and 4.5. Other generations have no default window; no `other` entry, so a model no key names draws its context in tokens with no share. These keys name generations as the rate maps do, because a model's window is read by the same rule that reads its rates |
| `sources.agents.cacheWrite5mMultiplier`, `sources.agents.cacheWrite1hMultiplier` | non-negative numbers | 1.25 and 2 times the selected input rate. Claude cards supply a five-minute and a one-hour write price directly. Only Anthropic publishes these multipliers. Its starter rates and cached rows without an explicit write price use the multiplier for that lifetime. The default five-minute and one-hour prices per million cache-write tokens are $10 and $16 for Fable 5.2, $0.125 and $0.20 for base-tier Haiku 5.5, and $0.625 and $1 for its long-prompt tier. |
| `sources.agents.cacheWrite30mPricePerMTok`, `sources.agents.cacheWrite12hPricePerMTok` | open maps of rate key to a number | For OpenAI, the transcript's short (5m) and long (1h) write buckets use the published 30-minute and 12-hour prices in the selected context tier. An OpenAI write with a missing or inconsistent lifetime split leaves the request unpriced. A write without a published price names the missing rate. |
| `sources.rates.enabled` | boolean | `true`; each generation's rate card is fetched from the page its provider publishes and laid over the starter rates. `false` makes no network request and prices from the table alone. A fetch never runs inside a read: the pane's read starts one detached `rates.py --refresh` after it prints, which fetches only the cards older than `maxAgeSeconds`, holds a lock so two sessions never fetch at once, and sends nothing but a plain GET for a public page, with no credentials, cookies or session data |
| `sources.rates.cards` | open map of model generation to a string | Each built-in Claude card reads `anthropic https://platform.claude.com/docs/en/about-claude/pricing.md`. The `haiku-5-5` and `haiku-5-5-over-100000` entries read the two named prompt-length rows on that page; `deepseek-flash` and `deepseek-v4-pro` read `deepseek https://api-docs.deepseek.com/quick_start/pricing/`; `mimo-v2.6-flash` reads `mimo https://mimo.mi.com/static/docs/price/pay-as-you-go.md`. OpenAI cards read `openai https://developers.openai.com/api/docs/pricing.md`. The generation key selects the context tier. An explicit `model=` names the base model on the page and cannot carry a tier suffix. Gemini cards read `gemini https://aistudio.google.com/docs/pricing.md`. Kimi stopped serving its price tables as text on November 26, 2026. The default for `kimi-k2.7-code` uses its unchanged starter rates. The `kimi` parser remains available for text cards. Grammar: `<parser> <https url> [model=<name on the page>] [host=<provider>]`. Parsers: `anthropic`, `deepseek`, `gemini`, `kimi`, `mimo`, `openai`, `openrouter`. A card prices the host the model runs on, so the same model served by two hosts takes two cards; an `openrouter` card must name its `host=`, since each OpenRouter provider charges its own rate. A page that moved, a model the page no longer lists or a host that does not serve it is a failed card: the last fetched rate stays, dated, and with none the starter row prices it, and the card says `table rates` |
| `sources.rates.maxAgeSeconds`, `sources.rates.retrySeconds` | seconds, at least 3600 and 60 | 86400, 3600; how long a fetched rate is used before its page is read again, and how long a page that failed waits before it is asked again |
| `timeouts.rateCardSeconds`, `limits.rateCardBytes` | seconds 1 to 30, bytes at least 65536 | 4, 4000000; one deadline covers every card of a refresh, and a page larger than the bound is refused rather than cut |
| Rate record | `<stateDir>/records/rate-cards.json` | Each generation's fetched rates with the time they were read, and each failed try with its reason. Written by the refresh alone; a read only opens it |
| `runtime.childEnvironment.stripPrefixes`, `runtime.childEnvironment.stripNames` | non-empty string arrays | Credential baseline; configuration may add entries, never remove one |
| `limits.skillItems`, `history.skillNoticeDays` | positive integers | 100, 7; the findings a reading keeps, high enough that showing all rows reaches the number the heading counts |
| `limits.skillScanBytes` | positive integer | 16777216; a scan summary larger than this, or one that is not JSON, is named in the warnings rather than drawn as a scan that found nothing |
| `refresh.skillStaleSeconds` | seconds | 900 |

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-28 | Time, bounds, and retention | Provider child credential stripping is a security invariant, not an off switch. |
| DOC6-29 | Time, bounds, and retention | The present helper strips the Anthropic prefix and named DeepSeek, Kimi, and OpenAI key variables. |
| DOC6-30 | Time, bounds, and retention | Extraction must use an explicit child-environment policy covering every configured adapter. |
| DOC6-31 | Time, bounds, and retention | Job ID validation, bounded reads, truthful outcomes, and rejecting missing denominators are also invariants, not preferences. |
| DOC6-77 | Time, bounds, and retention | A rate map is open and names a model's generation: it ships an entry per generation whose rates were checked against the host, takes any other key, and still seeds the shipped entries into a partial map. A key prices a model only where it is the whole generation that identifier holds: what follows the key must be the end of the identifier, or the eight-digit release date the host stamps on with nothing after it, and the context marker the host appends is not part of the generation. Two keys can name one identifier whole, and the longest wins whatever order the map holds them in, so a more particular key is never shadowed by a broader one. A prefix is not a fit: `claude-opus-5-1` holds `opus-5`, and a key naming one generation must never answer for the next one, which nobody priced. So a key naming only a vendor, with no generation, prices no model of that vendor rather than all of them, and a model whose generation no key names reads unpriced, never at another generation's rate and never as a cost of zero. The window map is open the same way and names generations too, because a model's window is read by the rule that reads its rates. A person adds another vendor's model or another generation by naming it with its rates, and it reaches both readers. |

### Long-prompt price tiers

| ID | Condition | Required action |
| --- | --- | --- |
| DOC6-88 | The base card or its published long-tier card uses the `openai` parser | Require 272000 tokens under the base generation's configuration key in `sources.agents.longPromptThresholdTokens`, including when `model=` names a different model on the page. The seven starter generations supply this default. |
| DOC6-89 | The generation has no card with a fixed threshold | Accept an optional integer threshold. Haiku 5.5 defaults to 100000 tokens. A generation without a threshold uses its base row. |
| DOC6-90 | The loader resolves cards and thresholds, with refresh enabled or disabled | Apply the rule after merging defaults. A missing or unequal required threshold refuses the load with one `E_CONFIG_RULE` at `sources.agents.longPromptThresholdTokens.<generation>`. |
| DOC6-91 | Prices reach the reader with a missing or unequal required threshold | Raise `RateError` naming the threshold field path and required value. A session estimate that needs that request is unavailable. |
| DOC6-92 | Measuring one request's prompt length | Add uncached input, cache writes and cache reads. Exclude output tokens. |
| DOC6-93 | Selecting the rate row for a request | At or below the threshold use the base row. Above it use `<generation>-over-<threshold>` for the whole request, including output. |
| DOC6-94 | Estimating the session total | Sum the costs of the individually priced requests. |
| DOC6-95 | Reading an OpenAI card during refresh | Take the tier from the configuration key. An unpublished numeric tier suffix or a tier suffix on the explicit `model=` raises `RateError` naming the offending key or model. |

### OpenAI and Gemini published rates

OpenAI Standard prices are in USD per million tokens. Each pair gives the price for a request up to 272000 input tokens followed by the price above 272000. Batch, Flex, Fast and Ultrafast prices fall outside this card.

| Generation | Input | Output | Cached input | 30-minute write | 12-hour write |
| --- | --- | --- | --- | --- | --- |
| `gpt-6.2-astra` | 8 / 16 | 40 / 60 | 0.40 / 0.80 | 10 / 20 | 20 / 40 |
| `gpt-6.2-sol` | 2 / 4 | 10 / 15 | 0.10 / 0.20 | 2.50 / 5 | 5 / 10 |
| `gpt-6-astra` | 10 / 20 | 50 / 75 | 1 / 2 | 12.50 / 25 | 25 / 50 |
| `gpt-6-sol` | 2 / 4 | 10 / 15 | 0.20 / 0.40 | 2.50 / 5 | 5 / 10 |
| `gpt-6-luna` | 0.10 / 0.20 | 0.50 / 0.75 | 0.01 / 0.02 | 0.125 / 0.25 | 0.25 / 0.50 |
| `gpt-6.1-sol` | 2 / 4 | 10 / 15 | 0.10 / 0.20 | 2.50 / 5 | 5 / 10 |
| `gpt-6.1-terra` | 1 / 2 | 5 / 7.50 | 0.05 / 0.10 | 1.25 / 2.50 | 2.50 / 5 |

Gemini uses the Standard tab's paid prices in USD per million tokens. Output includes thinking tokens. The cache column covers reads. Storage is billed by the hour and excluded from these rates. The starter table and fetched cards preserve both published periods. The agent and statusline readers select a period using the UTC date of each request. A dated model with a missing request timestamp or no matching period reports the reason and leaves the cost unavailable.

| Generation | Applies | Input | Output | Cache |
| --- | --- | --- | --- | --- |
| `gemini-3.8-flash` | Through December 31, 2026 | 0.75 | 3.75 | 0.075 |
| `gemini-3.8-flash` | Starting January 1, 2027 | 1.50 | 7.50 | 0.15 |
| `gemini-3.5-flash-lite` | Undated | 0.30 | 2.50 | 0.03 |

## Sibling mod settings to extract

## Secret Shield

The independently installed shield reads the same config file, including selection by `FLEET_CONFIG`. Its package bundles the relevant schema rows and validates only its own settings. Restart the session to apply configuration changes.

| Key | Type | Default | Runtime behavior |
| --- | --- | --- | --- |
| `mods.secretShield.enabled` | boolean | `false` | Opt in to masking and collection. |
| `mods.secretShield.storePaths` | path array | `[]` | Read the named files using their credential format (dotenv, INI, netrc, npmrc, Git credentials, pgpass, JSON or shell assignments). Relative paths resolve from the config directory. A leading tilde is refused. |
| `mods.secretShield.projectRoots` | path array | `[]` | Find local and production-local dotenv files below the configured roots. |
| `mods.secretShield.refreshMs` | positive integer | `600000` | Refresh on the next hook call after this interval. A tool that touches a credential file refreshes before its output is released. |
| `mods.secretShield.retryMs` | positive integer | `30000` | Wait this long before retrying a failed collection on a later hook call. |
| `mods.secretShield.collectTimeoutMs` | positive integer | `20000` | Stop a credential collection after this many milliseconds. |
| `mods.secretShield.projectDepth` | nonnegative integer | `6` | Maximum directory depth beneath each project root. The root is depth zero. |
| `mods.secretShield.continuationLimit` | positive integer | `20` | Maximum lines in a multiline shell assignment. |
| `mods.secretShield.minimumLengths` | positive integer | `6` | Minimum character count for collected values. Recognized database URLs are masked regardless of password length. Change old per-surface objects to a single integer. Recognized token formats retain their own shape rules. |

A collection error, including an unreadable configured source, withholds text until a complete collection succeeds.

With masking enabled, Write, Edit, MultiEdit and NotebookEdit refuse new text containing a placeholder when the destination is a credential store. Bash and PowerShell refuse any command containing a literal placeholder, including read-only commands and commands with a variable target. See the [placeholder rules](../plugins/secret-shield/README.md#placeholder-rules).

## Sibling mod settings to extract

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-32 | Sibling mod settings to extract | These modules remain separate. |
| DOC6-33 | Sibling mod settings to extract | The proposed `mods` namespace selects their defaults; implementation must preserve each mod's independent install path. |

| Proposed key or group | Type | Existing value | Proposed default / absence |
| --- | --- | --- | --- |
| `mods.typing.enabled`, `mods.contextKeeper.enabled`, `mods.replyFold.enabled` | boolean | Host plugin registration | `false`; opt in per mod |
| `mods.typing.stateDir` | path | Separate local typing state | `$STATE_DIR/typing` |
| `mods.typing.speller` | adapter | macOS Swift/AppKit process and Unix socket | `macos`; unavailable platforms pass typing through |
| `mods.typing.spellTimeoutMs` | integer | 150 | Same |
| `mods.typing.compileTimeoutMs`, `mods.typing.vocabBuildTimeoutMs`, `mods.typing.daemonIdleSeconds` | integers | 300000, 600000, 7200 | Same |
| `mods.typing.typeaheadMin`, `mods.typing.typeaheadRows`, `mods.typing.extraCheckLimit` | integers | 4, 2, 12 | Same |
| `mods.typing.transcriptRoots` | path array | Personal provider project directories | `[]`; no prompt mining without explicit roots |
| `mods.typing.vocab` | object | Bigram limit 20000, minimum count 2, unknown-word minimum 15 | Same; move existing config into canonical schema |
| `mods.typing.wordMin`, `mods.typing.wordMax`, `mods.typing.maxScanBytes` | integers | 3, 30, 2000000000 | Same, bounded by explicit scan scope |
| `mods.typing.typoRatio`, `mods.typing.rareBelow`, `mods.typing.frequentRatio` | integers | 20, 10, 200 | Same |
| `mods.typing.secretCollector` | argv array or null | Calls original shield collector | `null`; no vocabulary export until privacy dependency resolved |
| `mods.contextKeeper.scorer` | enum | Hook defaults to `haiku`, with `jev` alternative | `haiku` once explicitly enabled and scoped |
| `mods.contextKeeper.allowedRoots` | path array | Separate compaction policy | `[]`; no compaction interception outside configured roots |
| `mods.contextKeeper.keepThreshold`, `mods.contextKeeper.minReductionRatio` | numbers | 0.5, 0.25 | Same |
| `mods.contextKeeper.preserveRecentMessages`, `mods.contextKeeper.truncateHeadChars` | integers | 6, 300 | Same |
| `mods.contextKeeper.maxStateTokens`, `mods.contextKeeper.maxRequestTokens` | integers | 25000, 30000 | Same |
| `mods.contextKeeper.model`, `mods.contextKeeper.goal`, `mods.contextKeeper.scorerTimeoutMs` | string, string, integer | `jev-latest`, empty goal, Haiku timeout 60000 | Same where applicable to selected scorer |
| `mods.replyFold.enabled`, `mods.replyFold.words`, `mods.replyFold.previewLines` | boolean, integers | true, 220, 6 inside installed mod | Outer mod opt-in false; once enabled, same folding defaults |

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-34 | Sibling mod settings to extract | The broader statusline loads separate pricing, provider, routing, and compaction policies. |
| DOC6-35 | Sibling mod settings to extract | Their values are not established by the fleet constants and must not be guessed. |
| DOC6-36 | Sibling mod settings to extract | Complete that inventory, archive-retention policy, platform executable mapping, and scorer-specific settings before moving those modules. |
| DOC6-37 | Sibling mod settings to extract | The queue records these remaining boundaries; the schema above is a design inventory, not a claim that every transitive personal integration has been extracted. |

## Fixture corpus and contract tests

| ID | Context | Statement or required action |
| --- | --- | --- |
| DOC6-57 | Fixture corpus and contract tests | `config/fixtures` holds one directory per case: the environment, the document, and the statement of what changes. |
| DOC6-58 | Fixture corpus and contract tests | The loader runs the corpus and its output must agree with the expected result; `config/fixtures/README.md` gives the format. |
| DOC6-59 | Fixture corpus and contract tests | The contract is tested as a contract: field paths, defaults, bounds, states, error codes, and documentation coverage are asserted against the schema itself. |
| DOC6-60 | Fixture corpus and contract tests | A test supplies an extended schema to the loader, which proves the keys come from the contract rather than from code. |
| DOC6-69 | Fixture corpus and contract tests | A success case states only what it changes; the harness supplies the rest from the defaults the schema declares, so a schema addition does not rewrite every expectation. |
| DOC6-70 | Fixture corpus and contract tests | A default that depends on another value is stated by the case rather than guessed by the harness, and a default that depends on a value that already failed is skipped so the cause is reported once. |
