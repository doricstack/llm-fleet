# Architecture

## Current implementation and extraction boundary

The original system is a Claude Code function-hook plugin, a Python snapshot
helper, and a separate statusline renderer. This scaffold contains their design
and publication boundary, not their runtime code. The future module locations
are listed in AGENTS.md. No component in this checkout loads an agent plugin.

```text
Provider homes -- runtime roster and job state --+
Pacer status -- run slots and who holds each ---+
GitHub CLI -- open PR checks -------------------+-- Snapshot reader
Worktrees -- preservation and live holders -----+        |
Skill scan files -- counts and findings --------+        +-- attention band
Process table -- the busiest CPU and memory ----+        +-- detail pane
Session payload + session transcript -----------+        +-- alert decisions
Session payload + transcript + branch ---------------------- statusline
```

## Scaffold command layout

The root Makefile contains shared setup, a fragment index, generated help, and
includes. Help is its only executable target. AGENTS.md names the same layout.

| Fragment | Holds |
| --- | --- |
| `make/config.mk` | Runtime root, state directory, provider homes file, Python/Node entry points, export destination, tool overrides |
| `make/dev.mk` | Setup, Python build, install/link availability, generated-cache cleanup |
| `make/test.mk` | Unit/checker suite, export suite, engine availability, full CI verification |
| `make/quality.mk` | Indentation lint, configured typechecker, publication violations, doc-format |
| `make/export.mk` | Dry run, real export, leak check |
| `make/scripts.mk` | One target per runnable script |

`scripts/check-doc-format.py` checks instruction paragraph length, banned
punctuation, and root Makefile targets. It scans source files, including hidden
files; Git metadata and generated dependency/cache directories are excluded.
`tests/test_doc_format.py` exercises its CLI with disposable trees.

CI invokes `make test-ci`. It checks quality, runs the scaffold tests, compiles
Python, then exports to a disposable tree. That tree runs the same quality,
tests, and build before a second export dry run proves independence.

Runtime installation, Claude-home linking, and engine tests remain unavailable.
Their targets fail with an explanation. Typechecking requires an explicit
`TYPECHECK` command; it is not claimed by the scaffold quality gate.

## The host payload

`plugins/llm-fleet/readers/host.py` reads what the session host hands the statusline on
stdin: session, model, cost, context window, rate limits, prompt cache, effort,
thinking, pull request and worktree. The host is a separate program, so the payload
is untrusted input rather than a contract it keeps.

Every field the host did not send, or sent with a type this layer cannot read, is
named in `absent` instead of becoming a zero. A statusline that reports 0% of a
window nobody measured is worse than one that reports nothing, and the renderer
cannot choose what to do about a missing field if this layer quietly fills it in.

The read is bounded in bytes and taken from the configuration, and a payload one
byte over the limit is refused rather than truncated. That boundary is deliberate:
a truncated payload parses, and the fields missing from it would look exactly like
fields the host chose not to send. An empty stream is empty, not failed, because a
host that ran the command with no session behind it is a state and not an error.

The token fill is the payload's own `total_input_tokens`. Deriving it from
`remaining_percentage` rounds it, and the original statusline carried that
rounding bug for months: it showed 900,000 where the payload said 902,437, and a
second line reading the same payload disagreed with it.

### Session economics

`plugins/llm-fleet/readers/transcript.py` sums this session's own transcript, because
the statusline only runs when someone interacts with it: an accumulator folded at
render time misses every API call between two renders and undercounts badly. The
saving is what the cached tokens would have cost at the input rate, less what was
paid for them: `cache_read * (input - cache_read_rate)`, less each cache write's
premium over the input rate at its own lifetime's multiplier. Every rate is the
model family's from `sources.agents`, the group the agent cards price a session
from, so the two never disagree on a price. A write the host did not split by
lifetime is taken at the five-minute premium, which never overstates the saving,
and a model outside the configured families has no saving rather than another
family's.

A transcript is written while it is read, so a damaged record is counted and the
scan continues rather than treating it as the end of the file. A read cut short by
the byte limit drops the partial final line, reports `truncated`, and says why: a
half-written record is damage the transcript does not have, and a silent cut would
report a smaller session than the one that ran.

A cold session can show a negative saving, and this layer states it. The renderer
suppresses a negative saving from the line; it cannot do that if the number never
arrives. A price applied to zero records is not a saving of zero either, so the
money figure is absent rather than zero when no assistant record was read.

### Recording the payload

The host hands its statusline payload to one command on stdin, and that command
is the only process that sees it. The pane reads a file, so
`plugins/llm-fleet/readers/payload.py` is the command a person's statusline
script calls to record the payload at `sources.statusline.payload` before
drawing its own lines. It treats what arrives as untrusted: the stream is
bounded by `limits.hostPayloadBytes` and one byte over is refused rather than
truncated, an empty stream is recorded as an empty file rather than a failure,
and a configured path holding `{session}` is filled from the payload's own
`session_id` with the same identifier rule the reader applies, so the writer
and the reader can never name two different files. The recording is written to
a file of its own beside the target and renamed over it, so a reader sees the
old payload or the new one. Recording alone is silent on stdout and reports
refusals on stderr. With `--render`, the writer pipes the bounded payload to
the existing renderer and returns its exit status. The wrapper keeps the
input in memory.

### The lines

`plugins/llm-fleet/components/statusline.ts` composes three lines from those two readings, and it is
pure: the lines are slots a host draws, so every rule is tested without a terminal.
The identity line carries the clock, the session, the model with its effort, the
version, and the project with its branch. The context line carries the fill and
what the cache saved. The cost line carries the session's spend, its rate against
API time rather than wall clock, and each rate limit as a percentage.

The rules are the pane's, applied to a line. A figure the host did not send is
never drawn as a zero: no window means no bar and the line says the window is
unknown, and a fill the host did not send is named while the window it does know
stays beside it. A saving of nothing is not drawn, and neither is a negative one,
because a cold session drawn as a saving is a lie. A failed read says it failed
and names what failed. A width too narrow to hold a line cuts it and marks the
cut, and a narrow host halves the bar rather than dropping the reading.

`make statusline-demo` draws the lines from a payload, so a change to them can be
looked at without living with it in a session. The preview says whether the
payload was recorded from a real session or built from the sample shape.

## The engine entry

`plugins/llm-fleet/hooks/llm-fleet.ts` is the module the engine loads. It is deliberately
thin, because everything the pane draws is decided in `plugins/llm-fleet/components/`: it registers
the `fleet` command, opens one pane, and on every render runs the read command and
hands the answer to `plugins/llm-fleet/components/surface.ts`.

The plugin is a plugin because `plugins/llm-fleet/.claude-plugin/plugin.json` names it
and `plugins/llm-fleet/hooks/hooks.json` names the module. The engine requires its
manifest directory to be called `.claude-plugin`, which is the prefix the denylist
refuses as a personal provider home, so that one reserved name is exempted in the
rule and a case proves a real home is still refused.

The engine loads the plugin as a folder. It refuses an import that resolves
outside the folder, and it evaluates what it loads without node, so a module
that reads a process or writes to standard input throws while it is being
loaded. Both rules shape the tree. Everything the entry needs lives in
`plugins/llm-fleet/components/`, never in a directory beside the plugin, because a
layout one level up compiles here and is refused there with the pane simply
never appearing. Work that belongs to a command line, the review tool that
prints the pane and the statusline command line, lives in `components/` at the
repository root, where node runs it. `make plugin-boundary` states both rules
where they can be checked without the engine: it resolves every relative import
under each plugin folder and refuses one that escapes, and it refuses a module
reaching for a node global, naming the file, the line and the specifier.
The readers are held to the same folder from the Python side: an install
copies the plugin folder and nothing beside it, so the loader and the schema
live in `plugins/llm-fleet/config/`, a reader imports `config.loader` and
`readers.<name>` from the plugin root, and a reader started by path reaches that
root through `readers/plugin_root.py`, the one module allowed to set the import
path. The plugin names the scripts it starts in one table,
`components/entries.ts`, which also builds the command, and the check refuses a
script name or an interpreter anywhere else. It reads each Python module's
syntax tree and refuses an import from outside the standard library and the
plugin, a change to the import path outside the helper, and a climb of more
than one level from `__file__`. `tests/test_plugin_standalone.py` holds the
table, the modules that run, and its own run cases to one set, and runs every
entry from a lone copy of the folder with every source on.

The engine publishes a generated declaration of its whole API. Importing it, or
copying it here, is what the host binding rule refuses, so
`plugins/llm-fleet/hooks/engine.ts` declares the narrow subset the entry calls: the
command registration, the pane open, close and list calls, the element table a
render hook resolves, the clock, the process runner, and the plugin's own root.
Adding a call means adding it to that file first, which keeps the surface this
repository depends on small enough to read.

The entry writes no JSX. The layout builds the tree as data and `mount` binds it
to the host's constructors, so the code a terminal draws is the code the review
renderer measures and the code the tests assert. It is a `.ts` module for the same
reason the sibling plugins are: the engine loads those, and plain `.ts` is what
`node --test` can drive.

Two failures are surfaced rather than swallowed. A read that exits non-zero and a
read that prints something other than JSON each draw a pane naming what happened,
because drawing an empty fleet in either case would report a quiet machine and
hide a broken reader. A read still in flight says it is reading, for the same
reason.

The band above the prompt, the alerts and toasts, and the voice are built on the
same reading; the parity ledger in TODO.md names what the older plugin did that
this one does not do yet. The switch advice was a separate plugin and stays out
of this one.

The tab color is kept and written by a helper (`readers/tab.py`), because a
plugin's own output is not the terminal, and because sessions in one tab (tmux
panes in one iTerm tab) share it. The plugin tells the helper only this session's
level, and only where iTerm draws a tab color, inside tmux only when
`allow-passthrough` is on: when the level moves, and on a heartbeat of its own
timer every third of `alerts.tabTint.staleSeconds` (at least 30) whatever it
holds, so with tinting on a session at none still speaks and the helper can let go
of a failure whose session died. A
paint the helper says failed is asked once more; after that the session only
keeps its entry alive until the level moves, and its end is told once whatever it
gave up on.

The helper keeps one record per tab in a private `tabs` directory under the state
directory, named by a hash of the tab's identity (the tmux client's terminal, else
iTerm's session identifier): each session's level with when it said it, and what
the tab was last painted. It reads, merges, paints and writes that record while
holding one exclusive lock shared by every tab (`tabs/.lock`), so two sessions take
turns rather than deciding from a copy the other changed. Under the same lock it
sweeps up to 16 other records, picked at random so a run that must stay cannot hide
the rest, and removes one whose entries are all past the staleness and whose tab is
its own color; one painted a color, or unknown, stays until its own tab speaks and
is given its color back. Before a paint the
record is written saying the color is unknown, and the color only after the paint
lands, so a helper that dies or cannot write in between leaves the next session to
paint again. The tab shows the highest level still within the staleness; an entry
past it is dropped, and a record left with nobody at the tab's own color is
removed. A record that is a link, cannot be read, or does not parse field by field
is never taken as an empty tab: nothing is painted and nothing replaced, and the
helper exits 3 saying why. Every lock sits in a folder the plugin makes (`tabs/`,
`claims/`, `locks/`), refused when it is a link or another user's, and closed to
others (0o700 for a folder, 0o600 for a lock) when this user's own is left open.
A folder's mode is changed through a handle opened without following a link, so
one swapped for a link after the check is refused and its target left alone. On
Windows, which has neither that handle nor mode bits to close, the link refusal
stands and the mode is left as it is.
The configured state directory itself is the owner's own setting: it is resolved
to its real path once and never checked, so one given as a link, or owned
otherwise, keeps tinting and claiming.

The escape goes to the helper's controlling terminal, else to the terminal of the
nearest parent that has one, walking up only through this user's processes, since
the host may start the helper in a session of its own with no terminal. A parent's
terminal is written only when the device opened by its name is a character device
this user owns with the same device number as the parent's terminal, opened to
write only, without becoming the helper's terminal, without waiting on a reader,
and without following a link; anything else writes nothing and says why.

A `-p` run or an SDK host has nobody at the prompt, so it starts no timer, reads
nothing on its own, and a prompt it submits runs no helper and writes no key.

## Sources

The helper's default roster targets three Claude Code homes: Claude, DeepSeek,
and Kimi. Each runs `claude agents --json --all` with its own `CLAUDE_CONFIG_DIR`.
The provider is the route into Claude Code, not a separate pane host. Environment
overrides can supply more homes. The roster reader builds each job's attach
command from the same provider home it read the job from, so the line a press
copies cannot name a different home. No native Codex roster adapter is
implemented by this helper.

The runtime roster distinguishes interactive sessions from background jobs.
Interactive rows contribute counts; background rows retain job identity, session
identity, state, activity, and timestamps. The helper augments those rows from
`$PROVIDER_HOME/jobs/$JOB_ID/state.json`: questions, suggested replies, detail,
and unfinished fan entries. State reads are bounded regular-file reads; job IDs
are validated before constructing paths. A failed roster call enters the errors
list, rather than proving there are zero sessions.

### Pacer readings

| ID | Requirement | Test |
| --- | --- | --- |
| PAC-1 | Read pacer's own `status --json` under the command deadline and job-state byte limit. Validate the switch, slot count, and each slot's busy flag. Keep absent fields absent and drop finished runs without a time or exit code. Report status failure as a source failure. | `test_reader_pacer.py`: status fields, absent fields, invalid slots, incomplete runs, and command failures |
| PAC-2 | Ask for `watch --json` only when a slot is held. Exit 1 can carry a valid watchdog answer. Attach a classification only when the slot, holder PID, and holder start time match. Include the watchdog's reason and how long the condition has persisted when supplied. | `test_reader_pacer.py`: idle slots, exit 1, holder identity, suspect reason, and wedge duration |
| PAC-3 | Enforce the job-state byte limit during output capture. A missing command, refusal, timeout, oversized output, or invalid JSON, including excessive nesting, leaves valid status intact when watch fails. | `test_reader_custom.py`: oversized stream before exit. `test_reader_pacer.py`: watch refusal, timeout, overflow, and excessive nesting |
| PAC-4 | Use one deadline for the switch command when requested, status, watchdog, and fallback process-directory lookups. Run the watchdog before optional directory lookups. Each subprocess receives the filtered child environment. Keep the status if a lookup cannot finish within the remaining time. | `test_reader_pacer.py`: shared switch budget, watchdog before a slow lookup, lookup deadline, and filtered lookup environment |
| PAC-5 | Draw the suspect or wedged label as text at narrow widths. Reserve its space at a given width so the other slot columns stay in place across reads. Keep the explanation on hover. | `pane.test.ts`: narrow severity text, stable column offsets, and hover reason |

The switch runs pacer's own `on` or `off` command. Pacer's watchdog updates its
own state file to track how long a condition has persisted.

PRs come from `gh pr list` for explicitly selected repositories. Worktree probes
use Git and bounded live-holder checks. Skill findings come from a scan summary
and its notices. Load comes from one bounded sample of the process table. Each
reads what its owner already wrote and changes none of it.

## Readers as built

The roster and job readers are extracted, and they are the shape every later
reader copies. Three things are structural rather than stylistic.

A reader does not touch the machine itself; it calls the surface in
`plugins/llm-fleet/readers/runtime.py`. That module owns command resolution, the
bounded run, the bounded file read, text sanitizing, and job-identifier
validation, and it holds the three invariants a configuration file may not
weaken: reader subprocesses have provider credentials stripped, job identifiers
are validated before they name paths, and reads are bounded in time and bytes.
The user's statusline renderer receives the environment inherited from the host. The credential sets themselves are configuration, declared as
`runtime.childEnvironment.stripPrefixes` and `runtime.childEnvironment.stripNames`.
Both carry a `mustInclude` baseline in the schema, so a document may add a name
to strip and may not remove one; removing a baseline entry is `E_CONFIG_RULE`.

The read command is run by path, from a working directory that belongs to
whoever called it, so it puts the tree root on its own path before its imports:
that root is where `config` and `plugins` live, and a command that leaned on the
caller's directory would die with an import error while the pane reported a
machine it could not read. The suite drives the command from a directory outside
the tree for that reason, since running it from the repository root hides the
fault. A reader installed away from its tree, with no `config` beside it, is a
deployment this does not cover yet; the publication step owns it.

A reader reports what happened rather than what it hoped. `read_providers`
returns a state of ready, empty, failed, unavailable, or disabled, plus an entry
per configured provider, so a home that failed to answer is visible next to a
home that did. An empty read is empty only when every enabled home answered; a
failed read is failed even when it found no rows. A source switched off in
configuration is never probed at all.

A job row carries no invented progress. The registry supplies identity, state,
working directory, and activity; the job's own state file supplies the question,
the suggested reply, the detail, and its fan entries. A read that fails leaves
those fields absent. Finished jobs stay for the configured window and are capped
and newest-first; a state that held since the previous snapshot keeps the time it
had, which is what lets the pane say how long a job has been blocked.

The roster command is configuration, not a literal: `commands.claude` is an argv
array holding an executable and any fixed leading arguments, and the reader
appends its own arguments. A bare name resolves on the PATH the child actually
receives, so a resolution that succeeds cannot fail inside the child.

The other readers follow the same pattern, one module each.

The pull-request reader runs one command per configured repository and each
repository answers for itself: the rows from the ones that answered are kept, the
ones that failed are named, and only the answers are cached, so a failed read is
retried rather than served as a result for the rest of the window. A check state
the reader does not recognize leaves the row pending rather than calling it a
pass. The skill reader reads a scan folder another tool writes and treats every document in
it as untrusted: the notice file is read bounded and from its newest bytes like any other
file, a malformed line is skipped, a malformed row is refused, a notice is matched against
the target the scan wrote rather than the shortened path a row displays, a progress figure
needs both halves of its count while its file is fresh, and a folder that is missing is
unavailable rather than an error.

An inspection lock records when it was taken, so a reader that died holding one does not
stop every later inspection, and a probe that has spent its declared budget ends with a
refusal rather than running long. The worktree reader asks each folder a question a probe
can answer: the branch
checked out there, whether that branch is contained in the declared base ref,
whether an archive ref preserves it, and whether a live process holds it. A
detached checkout has no cleanup branch, a base ref that is not present is
reported rather than assumed, and a platform that cannot list live holders says
the folder is unknown instead of calling it free. The change store answers only
when the worktree path matches, so a change belonging to another checkout of the
same branch is never reported as this one's. A failed probe does not erase the
row this reader last published: the row is kept with its own timestamp and a note
saying it was not rechecked. Cleanup is an action the row carries, built from the
configured command, and a row whose cleanup command is unset offers none.

Read the commands as configuration in the same way. `commands.claude`,
`commands.github` and `commands.cleanup` are argv arrays holding an executable
and any fixed leading arguments; a reader appends its own arguments to them.

## Shared layout

The rendering layers share one layout, built from two primitives and nothing
else. `plugins/llm-fleet/components/host.ts` declares the subset this repository uses, `layout.ts`
turns a description of the pane into a tree of Box and Text nodes, and
`mount.ts` is the single boundary where those nodes become the host's own
elements. Nothing draws a raster, which is the terminal's alone. A bar, a strip
and a tile carry a vector drawing of themselves beside their cells, built in
`vector.ts` from the same counts; the mount draws that as an Svg on the desktop,
the editor and the phone, and the cells on the terminal. It picks by the
surface's name, because the engine completes every surface's table with every
element name and the terminal's Svg draws nothing.

The host ships a generated declaration of its whole surface. That file is not
published here. A generated declaration is not reviewable through an allowlist,
it is another project's file, and a frozen copy would become the contract while
drifting silently. What is published instead is the declared subset, and
`make test-components-drift` fails by name when the engine stops declaring a
prop this repository writes.

The declaration that check reads is the engine's own. The host scaffolds it into
the plugin folder when it loads the plugin, so it is written into the tree after
the checkout and no commit carries it. A declaration this repository did commit
is refused, because a branch can edit such a file in the same commit that edits
the subset, and a check that reads it can only agree with whatever the branch
wrote. The test is what git lists rather than what the checkout ignores, which
matters for a tree delivered without a repository at all: an exported tree or a
downloaded archive holds nothing a branch committed, so a declaration inside one
is read rather than refused for living inside a checkout. Naming another engine
with `HOST_DECLARATION=<path>` is how a caller checks against a build other than
the one installed here.

Where no engine has written a declaration, there is nothing to check against and
the run says so: the subset was not checked against an engine. CI is that case,
since the runner has no engine, so `make test-ci` runs the check with that report
allowed and carries the line in its log.

`tests/test_host_drift.py` measures the subset against that same declaration and
pins the number it is at today, 31 props and 12 colors. The two failures are
separate and both are wanted: a subset that grows past what the engine carries is
refused by name, and one that grows within it moves the number, so the change is
visible in the open rather than absorbed.

Two rules are structural rather than cosmetic, and the layout suite holds them:
a bar is drawn only against a real denominator, and a count that contradicts
itself is reported instead of drawn; and a failure stays visible even inside a
collapsed group. The suite asserts structure, which is what a test can honestly
prove without a host. It does not claim to prove how either surface paints.

## Reading, and looking at what was read

`plugins/llm-fleet/readers/snapshot.py` is the command a view layer calls: it resolves
the configuration, runs the eight readers once, and prints one object. A reader
that raises does not remove its document; the slot is filled with a failed source
that names the reason, because a missing key reads downstream as a source nobody
asked about, and a source that failed is not the same thing.

Nothing draws the pane on a surface yet, so `components/review.ts` renders the
layout's own tree as text and `make review` puts it on a page: read the machine,
render the tree, write a file a person can open. The renderer decides nothing the
layout has not already decided. The pane masks every field a person wrote, and
the renderer checks that it did: a shape that identifies an account or a
credential still present in the rendered text means the masker missed a field, so
the run stops, names the shape and writes nothing. Hiding it in the renderer
would erase the evidence that the pane let it through.

## The pane view model

`plugins/llm-fleet/components/pane.ts` turns reader output into the descriptions the layout draws.
It is a pure function, so every rule the design cares about is tested without a
terminal.

A group that was never read is not an empty group. A source that failed reports
its count as unknown and says which source it was; a failure that still holds rows
from an earlier read is stale, and those rows carry the age of the read they came
from rather than the time of the failed one. A healthy empty source is the only
thing allowed to produce the sentence that says there is nothing there.

A count is never invented and never double-counted. The header counts jobs, while
failed test outcomes get their own number and pull-request check failures stay in
their own group, because a failing check and a failing test are different
denominators. A group's primary count is stated even at zero, since zero observed
is a reading; the legend entries after it omit the states nothing is in.

The reader documents arrive as parsed JSON from another process, so
`plugins/llm-fleet/components/snapshot.ts` checks every field before it is used. An absent document
is a source nothing was claimed for, which reads as empty; a document that is
present and unreadable, or that names a state this layer does not know, reads as
failed, because reading it as empty would claim nothing is running when nothing
could be read.

A bar is drawn only for a run with a published total, and a run with no total
says so instead. A waiting job carries what it is asking and the reply it
suggests; a worktree carries whether cleanup is available and, when a probe did
not answer, that it was not rechecked.

## Masking

`plugins/llm-fleet/components/mask.ts` runs over every field the pane prints that a person wrote:
session names, questions, branch names, worktree names, pull-request titles,
skill findings and failure reasons. The pane is a display surface, so it masks
before it renders rather than trusting the text it was handed.

The rules are the shapes that identify an account or a credential: an
organization or location identifier, a merchant identifier carrying digits, an
account or card number, a sign-in, key material, a key carrying its vendor
prefix, a private key block, and a credential inside a URL. A value is replaced,
never echoed, and the rule that fired is named so a caller can say what was
hidden without repeating it.

Every rule is narrow on purpose, and each one has a case proving it leaves
ordinary text alone. A word followed by a colon is not proof of a credential, so
`high secret: looks like a key` keeps its sentence while `secret: abc123def456`
does not. The masker hides only what it can defend hiding, because a masker that
eats ordinary words makes the pane lie about what it is showing.

The pane masks fields for display. The independent `plugins/secret-shield/` mod
checks Claude Code's prompt, tool, attachment, and appended text. It combines
credential shapes with values from the process environment and explicitly
configured stores. Its collector keeps values in memory and returns a generic
failure when any configured source cannot be checked. The hooks withhold text
until collection succeeds.

Both plugins use the Fleet configuration contract. The shield package carries a
projection of its field declarations and file-selection rules so it can read
the same configuration when installed on its own. A test compares that
projection with the canonical schema.

## Secret Shield collection and masking

Test files: `py` is `tests/test_secret_shield.py`, `ts` is
`components/secret-shield.test.ts`, and `host` is
`plugins/secret-shield/tests/shield.test.ts`, run through the host test kit.

### Releasing a store read

Classify the source before releasing any output. For a named Read or shell
read, release only text accounted for by the same file contents that supplied
its credential values. An unresolved source or a failed comparison withholds
the whole answer. Ordinary results use the session catalog and format masks.

| ID | Requirement | Test |
| --- | --- | --- |
| SS-R1 | After the tool returns, compare its text with the complete decoded snapshots that produced the fresh catalog, in operand order. For a native text Read, compare the returned file content before host formatting, after removing a byte order mark the collector already removed. Mask only the verified content. Withhold partial, truncated or mismatched results and discard unchecked fields and context. | ts `SS-R1 binds output to the parsed snapshots`; host `masks a verified native read, including one that keeps a byte order mark` |
| SS-R2 | Visit every JSON object member, including earlier occurrences of a repeated key at any depth. Apply the credential rules to each occurrence and retain both the written and decoded spelling of a numeric credential. | py `test_repeated_json_members_all_contribute_values` |
| SS-R3 | Consume a POSIX character class inside a bracket expression as part of one filename atom. Withhold a glob that can overlap a store and preserve disjoint globs. | ts `SS-R3 consumes a POSIX class inside its bracket` |
| SS-R4 | For explicit sh, bash, dash, ash and PowerShell command invocations, classify a literal body in the child's syntax after outer quote removal. A literal shell name followed by its own body flag is inspected wherever it stands in the command, so a wrapper the rule does not name does not hide it. Withhold a store reference, dynamic body or unsupported evaluation. Inspect up to eight nested bodies. Ordinary quoted arguments stay data. | ts `SS-R4 inspects child shell code after quote removal`, `SS-R4 inspects a child shell behind an unnamed wrapper or a substitution` |
| SS-R5 | Classify ordinary Windows path components using their case, separator and trailing period or space aliases. Open the corresponding spelling with the same store parser. Withhold named device paths. Preserve POSIX trailing characters. | ts `SS-R5 uses Windows component spelling for reads` |
| SS-R6 | Compare NFC forms of requested and configured names, including shell words and glob operands, when deciding whether to force a refresh. Open the requested Unicode spelling so distinct files on a normalization-sensitive volume stay distinct. | ts `SS-R6 refreshes canonically equivalent store names` |
| SS-R7 | Before a prompt mention of a store is forwarded, compare the file the hook reads with the snapshots from the named collection it just made. Withhold a failed collection, an unreadable file or a read that no longer matches, so a rotated store cannot reach the prompt unmasked. Mask the verified text and withhold a mention that needed masking. | host `withholds a mention whose own read no longer matches the snapshots` |

### What the shield promises

| ID | Requirement | Test |
| --- | --- | --- |
| SS-P1 | With `mods.secretShield.enabled` false or absent, every hook passes text through unchanged and no store is read. | py `test_off_by_default_and_does_not_read_stores`; ts `disabled collection does not start the collector`; host `opt-out passes through without collecting credentials` |
| SS-P2 | The covered surfaces are `prompt.submit`, `prompt.mention`, `prompt.attachment`, the result and context of `tool.call`, and the text and tool-result blocks of `session.append`. | host `redacts a prompt, tool result, attachment, and stored row` |
| SS-P3 | A masked span becomes a placeholder of the form `[secret:<label>]`, where the label is a format name or `stored-value` and never the name of the source or any part of the value. | ts `masks overlapping values and URL and JSON variants without exposing a label` |
| SS-P4 | The collector hands values to the hook only on its standard output, opens no file for writing and makes no network connection; the hook keeps them in process memory. | py `test_collector_opens_nothing_for_writing_and_no_socket`, run under an audit hook that records every write-mode open and socket connect |
| SS-P5 | A value collected once stays masked for the rest of the session, even after it leaves its store. | ts `a value removed from its store stays masked after the next refresh` |
| SS-P6 | Settings are read once per session; a collection whose revision differs from the settings revision is discarded. | host `a changed config revision invalidates the collector result` |
| SS-P7 | The stated Python floor is the floor the collector needs, and the default interpreter on each supported platform meets it or the README says it does not. | py `test_collector_runs_on_the_stated_floor`, on a CI leg pinned to that version |

### What counts as a collected value

| ID | Requirement | Test |
| --- | --- | --- |
| SS-C1 | Every variable in the hook environment with a credential-like name gives its whole value; every variable, whatever its name, gives the passwords of URLs and the values of credential query parameters inside it. | py `test_one_threshold_for_environment_store_and_urls` |
| SS-C2 | A name is credential-like when it holds one of the secret words (key, token, secret, password, pass, pwd, dsn, auth, credential, salt, cookie, private) and does not end in a descriptor suffix (name, path, file, dir, url, uri, host, port, type, region, version and the rest of the list in the collector); `PWD` and `OLDPWD` are not. | py `test_sensitive_name_table`, one row per word, per suffix, and per case in SS-Q5 once answered |
| SS-C3 | A value shorter than `minimumLengths` (default 6) is not collected, and a bare variable reference is never a value. | py `test_one_threshold_for_environment_store_and_urls`, `test_below_floor_url_encoding_and_shell_hash` |
| SS-C4 | Configured stores are the files in `storePaths`; discovered stores are local and production-local dotenv files below each of `projectRoots` to `projectDepth`, skipping tool and build folders and reading each real directory once. | py `test_bounded_project_walk_and_multiline_shell`, `test_project_walk_follows_linked_directories_and_ignores_cycles`, `test_project_walk_yields_each_real_directory_once_across_roots` |
| SS-C5 | Force a refresh for a store named by a file tool, prompt mention or resolvable shell word before releasing its result. An unresolved location follows SS-F7. | ts `Read adds named credential files to the forced collection`; ts `SS-S1`; host `refreshes before attaching a configured store and blocks placeholder writes`; py `test_named_credential_file_is_collected_without_configured_sources`, `test_named_netrc_under_a_path_with_spaces` |
| SS-C6 | The format of a store is chosen by its file name: dotenv, INI for PyPI and AWS credentials, netrc, npmrc, Git credential URLs, pgpass, JSON (a `.json` suffix or a kube config), and shell assignments for anything else. | py `test_named_credential_formats`, `test_more_named_store_formats_collect_or_withhold` |
| SS-C7 | Inside a store, an entry with a credential-like name gives its whole value, any entry gives URL passwords and credential query parameters, the password field of netrc, pgpass and Git credential lines is collected, and a JSON value is collected under a credential-like key or anywhere in a file whose stem is credential-like. | py `test_named_credential_formats`, `test_json_ancestors_and_url_encoding` |
| SS-C8 | Each value is also matched in its CRLF form, its JSON-escaped form, its percent-encoded and form-encoded forms with either case of escape, and inside JSON-escaped text. | ts `masks form-encoded spaces and preserves neighboring characters` and its four siblings |
| SS-C9 | A value holding a lone surrogate is dropped by itself and every other value stays. | ts `a lone surrogate drops only that stored value`; py `test_lone_surrogate_does_not_hide_other_catalog_entries` |

### How masking and refusal behave

| ID | Requirement | Test |
| --- | --- | --- |
| SS-M1 | Recognized formats are the labels emitted by `hooks/logic.ts` (anthropic-key, openai-key, github-token, slack-token, sendgrid-key, google-api-key, aws-access-key, stripe-key, bearer-token, database-password, private-key), each masked whether or not it was collected. | ts `each recognized format masks and its near miss does not`, one row per label |
| SS-M2 | For every recognized database scheme, mask the entire nonempty password up to the following @, including single and double quotes, with or without a username. Consume each candidate once. Preserve an unterminated candidate, including a closing quote, when no @ follows within that field. A separator followed by another quoted URL ends the candidate. | ts `quoted database passwords keep their boundaries`; py `test_quoted_url_passwords`; ts `the stored-value floor does not apply to database passwords`, `database schemes mask one-character passwords with or without a username` |
| SS-M3 | A private key block is masked from its opening armor line to the matching closing line; a mismatched or nested closing line does not end it. | ts `masks complete private keys and bearer tokens while preserving their surroundings`, `masks a PGP private key block and preserves its surroundings`, `a mismatched or nested end cannot expose a truncated private key` |
| SS-M4 | Overlapping spans merge into one placeholder, and text outside every span is kept byte for byte. | ts `masks overlapping values and URL and JSON variants without exposing a label` |
| SS-M5 | Masking runs in linear time: a 4 MiB hostile input finishes within five seconds. | ts `masks a 4 MiB hostile <label> input within five seconds`, four rows |
| SS-M6 | `prompt.submit` forwards the masked prompt and context with a toast, and drops a host-pinned prompt (a command, or a meta prompt with no turn) that needed masking, because the host would discard the rewrite. | host `redacts a prompt, tool result, attachment, and stored row`; ts `drops a pinned prompt that needed masking` |
| SS-M7 | `tool.call` replaces an answer whose body, context or serialized form needed masking with a refusal carrying the masked text. | host `redacts a prompt, tool result, attachment, and stored row` |
| SS-M8 | `prompt.mention` refuses to attach a file whose text needs masking, rather than attaching it masked. | host `refreshes before attaching a configured store and blocks placeholder writes` |
| SS-M9 | `prompt.attachment` masks the text before forwarding it and masks the answer again with the latest reading. | host `redacts a prompt, tool result, attachment, and stored row` |
| SS-M10 | `session.append` masks text blocks and tool-result content at any depth, and passes other block kinds unchanged. | ts `masks nested tool results and leaves other blocks unchanged` |

### Shell words and write destinations

Classify a shell word as ordinary text, a resolvable store path, or an
expression that could name a store. Only the resolvable path goes to the
collector. Withhold an expression's result without resolving it in the shell.
Placeholder writes use the same store names and check the actual destination
before forwarding the call.

| ID | Requirement | Test |
| --- | --- | --- |
| SS-S1 | Join adjacent unquoted, single-quoted, and double-quoted fragments after quote removal. A simple absolute Bash or PowerShell store path forces collection. Quoted Bash wildcard characters are literal. | ts `SS-S1` |
| SS-S2 | Treat Bash `$'...'` and its decoded escapes as one literal fragment. A store visible through Bash backslashes, including line continuations, is withheld. | ts `SS-S2` |
| SS-S3 | Treat an unquoted Bash `$"..."` opener as locale quoting. Check the joined source spelling and withhold when it names a store, since the runtime locale can change the fragment. | ts `SS-S3` |
| SS-S4 | For a Bash brace list, check each alternative joined to the surrounding word, including empty options, nested groups, and slashes. Withhold if an alternative names a store literally or by glob. | ts `SS-S4`; host `withholds brace-expanded store output and passes ordinary globs` |
| SS-S5 | Apply the same check to inclusive Bash letter or integer brace ranges, including descending ranges, padding, and explicit steps. Withhold when bounded inspection exceeds 256 alternatives or nesting levels for a word. | ts `SS-S5` |
| SS-S6 | Braces and commas protected by quotes or escapes are literal. Ignore braces in Bash parameter expansions and unexpandable brace pairs. PowerShell has no Bash brace expansion. | ts `SS-S6` |
| SS-S7 | For configured stores, compare the glob leaf to the configured basename, including names with source extensions. For built-in hidden stores, require an explicit leading dot in the leaf and a match to a known hidden name or dotenv prefix. For Docker and kube stores, require an explicit leading dot in the parent pattern plus a match to both components. Bash and PowerShell use this same store policy. | ts `SS-S7` |
| SS-S8 | For the remaining built-in glob patterns, require a consecutive span of literal or bracket atoms spelling `.env`, `auth`, `secret`, or `credential`, with at least one literal letter in the cue, and an overlap with the corresponding store name template. Apply the existing source-extension exclusion to the leaf first. A generic name or extension glob with no configured match or built-in cue passes, including cleanup and brace-expanded extensions. Preserve the Bash `rm -rf` or `rm -fr` exception for one literal directory followed by `/*` with no visible store name. | ts `SS-S8`; host `withholds brace-expanded store output and passes ordinary globs` |
| SS-S9 | Inspect executable command substitutions and compound commands, including pipelines, redirections and directory changes. Withhold when a store is visible and its location depends on evaluation. Preserve single-quoted search text whose wildcard is literal. | ts `SS-S9` |
| SS-S10 | A simple read command may resolve unquoted `~` or Bash `$HOME` and `${HOME}` through the host's absolute home path. Withhold a quoted literal tilde or home variable, an override, another unresolved variable paired with a visible store, or a relative store with no known base. | ts `SS-S10` |
| SS-S11 | Withhold a Grep glob with a visible store name. Preserve the existing behavior for names assembled from substitutions or variables without a visible store name, read-side links, extglob and zsh alternation, 8.3 aliases, and name-only commands. | ts `SS-S11`; py `test_named_credential_file_is_collected_without_configured_sources` |
| SS-S12 | Read an arithmetic expression as arithmetic or withhold it. A command-position ((...)) closer ends its word and a $((...)) closer joins the word around it, however much space the expression holds. A parenthesis behind < or > opens a process substitution, never arithmetic, and a continuation between an operator and its parenthesis is removed before it is read. Parentheses nest. A parameter expansion is read whole or withheld: a quote, a substitution, a backtick, a parenthesis, an ANSI-C or locale quoted string, or a nested expansion inside a double-quoted one withholds, and a dollar split from its brace by a continuation still expands. In arithmetic a hash is a base-N literal only right after a digit; any other hash is a comment wherever a shell bails out to nested subshells, so it withholds. Text arithmetic cannot hold (a dot, a brace, a quote, or any character outside operators, names, numbers, separators and subscripts), a double less-than, and a closer that leaves one parenthesis open without its partner all withhold, because the shells read them as a nested subshell. A command-position ((...)) that does not follow the `for` keyword holds only numbers and operators: dash reads a name there as the program of a nested subshell, while bash reads a variable, so neither reading is certified, and a `$`-parameter expansion in one withholds for the same reason. A `for` places the expression only when it stood at command position in the same command: a separator ends the word before it. | ts `SS-R4 reports an unplaceable shape as null, not an empty store list`, `SS-R4 reads an arithmetic open split by a continuation` |
| SS-S13 | A substitution, process substitution, array assignment or subshell frame carries the heredoc operators it opened and the word and command position outside it. A frame that closes with an operator still waiting for its body withholds. A frame that stood where a redirection's operand goes leaves the next word as the command; one opened inside a command word leaves the next word in that word's position. | ts `SS-R4 reports an unplaceable shape as null, not an empty store list` |
| SS-S14 | Inspect a body behind a wrapper word (`builtin`, `noglob`, `nocorrect` and `repeat` counted), a list keyword or a group opener, a function body's brace, and an assignment carrying `+=` or a subscript, wherever that word stands. | ts `SS-R4 reports an unplaceable shape as null, not an empty store list` |
| SS-S15 | A wildcard or a class in a word can spell a built-in store cue, so a word that expands to a cue names the store: `a?th.json`, `*ecret*`, `cre?entials.yaml`, `s*ret.yaml` and `[a][u][t][h].json` are store mentions with no literal cue in the text. A star may stand for a run of the cue's letters, so a cue the pattern spells only partly counts; a run of pure wildcards spells nothing. | ts `SS-R4 reports an unplaceable shape as null, not an empty store list` |
| SS-S16 | Inspect a trap's first operand as a command, because the shell runs it when the event fires. A bare trap lists handlers, and a trap naming only a signal resets one. Option words before the operand are skipped only up to `--`. | ts `SS-R4 reports an unplaceable shape as null, not an empty store list` |
| SS-S17 | Withhold a `source` or `.` read whose body can arrive on stdin (a heredoc, a here-string, a pipe, a process substitution or a device path) or whose operand's value is not in the text, since the body is a script rather than data. The word is checked wherever a program can stand, since a keyword, a brace, a wrapper or an assignment before it still leaves it the program that runs, while a dot that is only an operand (a search root) is not one: a wrapper's options and arguments stand between it and the program it runs, so the command segment's first word decides, and a `--` before the operand is an option terminator rather than the script name. | ts `SS-R4 reports an unplaceable shape as null, not an empty store list` |
| SS-S18 | A redirection operator stands anywhere in a simple command, however it is glued to the words around it: digits glued before it are its file descriptor, `>&`, `<&`, `>|`, `>>` and `<<<` are single operators, and the word after it is its target, which is an operand and never a program or another command's operand slot. The operator leaves the command position where it found it, so a word after a target is still the program when the redirection came before it and still an argument when it came after. Every command substitution, process substitution and backtick list holds a command of its own, whether it stands as a redirection's target, among a wrapper's own arguments, or inside an arithmetic expansion: its words form a region, which the segment around it looks past when it locates a program, a handler, an option or an operand, and which is inspected as a command in its own right, since the shell runs it when the word is expanded. A region nested inside a backtick list keeps an id of its own rather than joining the list's. A target word continues across substitution boundaries, closing quotes and suffixes, and a substitution inside the target's arithmetic expansion neither ends it nor takes the arithmetic's place, so the words after the target keep the position the operator found. A redirection's target is never the program a later word claims to be, so a target that spells source names no script. A heredoc operator glued after a file-descriptor duplication takes no target from that duplication's descriptor. A leading assignment and `coproc` likewise leave the next word's position intact, so a body behind that word is still inspected. The part of a word that follows a substitution in it is that word's tail: the tail of a word that stood where a program goes names that program and leaves the word after it an operand, while every part of a word that began as an assignment is still the assignment, through more than one substitution and a subscript with nested brackets, and neither opens a command of its own or moves the command position twice. A tail that adds no text to its word is no word of its own. A process substitution glued to a word continues it, so an assignment the word began with is still the assignment: x=<(...) assigns the file it names and the suffix after it is still the assignment. A substitution that ends a command word with no tail after it leaves the next word an operand, while one that stood in a redirection's target moves no command position, and a word made only of parts that can expand to nothing may vanish before the next word is read, so that word stands where a program goes. An unquoted parameter expansion can be empty. A double-quoted word yields no field at all when a quoted list form stands in it, unless text or a count stands there too: $@, ${@...}, an array's [@] subscript with any operator after it, ${!name[@]} and ${!prefix@} are lists, and such a list zeroes the empty fields ordinary quoted expansions and quoted substitutions would otherwise keep, while an unquoted list leaves them alone; the region's accounting belongs to the region, so a substitution inside it neither clears nor lends it, and a quoted region is weighed on what it held around the substitution. The status, process id and option flags always spell text, the argument count and the shell's own name do only as ${#} and a lone $0 or as a name's length, an operator after the # acting on the count itself, which can be empty, and zsh reading a positional parameter numbered from zero as that parameter, which vanishes when unset. An indirect expansion may name @ or an array's [@] subscript at run time, so it is weighed as a list; only ${!} and the joined ${!prefix*} are not. An ANSI-C quotation that holds a character is text, and an empty one is only a field, as an empty single quotation is. A line continuation the shell removes is read past between a dollar and its parameter and inside the name. A word's text belongs to that word, so a substitution's words lend it nothing and take nothing from it, and a heredoc body's words, the fragment a substitution in it leaves included, end with the body. An ANSI-C quotation is text. A parenthesis is read by where it stands. One at the start of a word opens a subshell where the command position is open, where the command segment's own word is one that takes a compound command (time, coproc, repeat, !, {, then, do, else, elif, if, while, until, for and select), and where it stands where a case statement's arm begins, after the `in` of its `case` or after the `;;`, `;&` or `;|` that ended the arm before it, however many lines or separators stand between them, while a word spelling `in` inside an arm's body is data, which opens a case pattern whose closer ends the pattern, in parentheses or bare, and leaves the arm's body where a program goes, whether the body is glued to the closer or not; a parenthesis after a completed command word is that word's pattern text, so only what the opener itself takes stands between it and its subshell: time's option and the loop or conditional keyword that follows it, repeat's count in any arithmetic spelling, a zsh short loop's word list, whose names stand between for or select and the body after the list at any number, and a coproc's optional name before the compound command it runs, which bash reads as a named coprocess while zsh takes coproc's command as a simple command and globs the parenthesis beside it, so the parenthesis opens there for bash and the word zsh globs there is weighed as a store mention of its own, built with the shell's quotation removal, the parameters, groups and brace expansions it holds, and the same behind time or repeat, each brace expansion alternative weighed on its own under the qualifier list that follows it, a qualifier set the word carries or a brace alternative builds read for its code and its flags, a brace group inside the parenthesis or a parenthesis holding the group read as the qualifier it can build under any delimiter the marker takes, a parenthesis a backslash escapes or a quotation swallows standing for itself so the list is not closed early, a backslash inside single quotes keeping its literal character rather than hiding the closing quote, and a body holding an ANSI-C quotation weighed under every state since that quotation can spell the marker and its code, a word whose brace alternatives can build one weighed under every state so the code cannot stand unread, a set behind pattern text whose text holds a parameter or a substitution refused rather than read as a group since the shell expands the set before the qualifier grammar reads it, a dollar inside a single quotation or behind a backslash literal and no expansion, a parenthesis that opens its word read as a pattern or a case subject rather than a qualifier list, a brace expansion too wide to enumerate refused rather than skipped, and its ANSI-C strings read with every escape the shell spells, \\u and \\U among them. One whose next character is its closer, with whitespace allowed between the two parentheses, closes a function header wherever a word stands beside it, with or without a space between the name and the parenthesis: zsh takes every word before the set in the segment as a name of the functions it defines, a name it may build by an expansion or a quotation, bash and dash take one name where a program goes or after `function` or `time`, and zsh takes `repeat` with its count before it; an assignment in the segment makes the header a parse error in zsh. One behind an equals sign that begins an assignment word at command position closes an array assignment; each ends its word, so what follows starts a new one where a program goes, and none is a tail. Any other parenthesis is pattern text in the same word, whether it is glued to the text before it or stands inside another group: its content stays in the word, so a bar inside it is an alternative rather than a pipe, a name inside it is no command, and the text before it, each alternative and the text after it together name what the word can match, which the scan weighs as a store mention, each alternative weighed on its own; a group that repeats is also weighed as sequences of its alternatives, one that can be absent or negated as the wildcard or empty text it admits, EXTENDED_GLOB's hash and double hash repeating the element before them where the command sets it and a hash standing as its own text where it does not, a leading group that can match nothing leaves a following dot at the start of the word, a leading wildcard that must consume a character settles the first one, the shells matching no dotfile through it, and a leading negated group settles it too, while a leading set behind ?, *, + or @ leaves the dot first only where the command enables kshglob in zsh or extglob in bash, those option statements are read positionally in a command with no control flow, group, subshell, function header, pipe, background job, here-document or statement the scan cannot place, and a command holding any of them is weighed under every state its words could establish, so a word naming a store under any state is withheld, while a statement inside a substitution or a process substitution is read where it stands and a word there is weighed under the statements its region runs before it; every spelling the shells accept counts (case and underscores ignored, a no prefix flipping them, a quoted or escaped builtin, a wrapper before it such as builtin, noglob, nocorrect, command, time, ! or repeat with its count, a glued redirection, a continuation inside the builtin or the name, set -o, a glued -oNAME, a flag cluster carrying the name after its o, set -4o, set +o, unsetopt +o and +4, setopt --, setopt -m with a pattern, emulate zsh with -o glued or split and emulate ksh -c, an options[name]=on leading assignment, shopt -s extglob beside setopt), a name built at run time, an array assignment, an option set through options[] from a word that is no leading assignment, and any spelling the scan cannot place widen the command; a dot-globbing option named the same ways (globdots, -4 and set -4 in zsh, shopt -s dotglob and -O dotglob in bash) lets a leading wildcard reach a dotfile, a benign glob option (nullglob, failglob, globstar, noglob, markdirs, cshnullglob) changes nothing, and BRACE_CCL turns every brace group holding no unescaped comma into the character set it spells, a comma a backslash escapes or a quotation swallows leaving the set, a single character, a range, several ranges and characters together, with a quotation or escape inside the set naming the character itself and decoded before its members and ranges are read, enumerated one member at a time so a member that is a dot spells a . segment and one that is a slash separates segments, while an unescaped comma keeps a brace expansion, a set holding ^, !, [ or ] is a character class this scan does not read and is refused, and a set too wide to enumerate is refused, a candidate BRACE_CCL expands holding EXTENDED_GLOB's #, ##, ^ or ~ weighed as the pattern text it is rather than read as a literal name; code the shell runs in the current shell is parsed as a command of its own, an eval's words, a trap handler, a bash alias body and a glob qualifier's e: or o: code among them, so one whose words the shell builds or that the scan cannot read withholds the command, one that runs an option builtin changes the options live for the words after it, and a qualifier found inside one is read too, its code setting the option that widens the command; an alias is read where it is defined and again where its name stands as a program, with the words after the name, so an option builtin the alias completes at its call site and an alias naming another are read, and an alias defined with -g stands wherever its name does, so a name an option builtin takes in argument position resolves through it, a flag or option value it spells and a read or print target it names resolve too, a chain of one alias naming another is followed to the name or flag at its end, however many links it holds, every body substituted through the aliases its words name, a body is read with every matching quotation and backslash escape removed, an ANSI-C quotation in it decoded when the alias is used, the way the shell removes them and an option name it carries in setopt, set, unsetopt or emulate resolved through it glued or split, a body of several words spliced as the words it names where an option builtin takes it, a body ending in whitespace widening the command since the shell expands the word after it, an emulate alias whose body packs flags and a code body read with its body in the alias's place, a chain of packed bodies followed to the body that runs and substituted with its quotation intact so a code word stays one word, a write to the alias table through aliases[name], galiases[name] or saliases[name] however it is spelled, a whole-array assignment to it, a read -A value and a name the shell builds among them, a glued print -v target and a parameter assignment widening the command wherever they stand, an ordinary alias in argument position is the name it is whatever its body, and a body holding a command separator widens the command; a declaration builtin (typeset, declare, export, local or readonly) assigning options[name] writes the option as an assignment does, a literal options[...] name given a built value records or widens, a declaration whose whole argument or whose name part the shell builds widens the command while one assigning a literal name other than an options[...] subscript a constructed value does not, a word whose quotation-split pieces spell options[...] read as that subscript, a declaration word's fragment before its equals sign widening it since that part may build the name, while a fragment after the equals sign is the built value, a declaration fragment spelling no whole assignment widening it, a subscript the shell builds widening the command, and a read, print -v or printf -v naming options[...] widens it however its -v is glued, with a target the shell builds or one a chain of global aliases resolves, a bare options array read by -A, and a parameter assignment to options[...] such as ${options[name]::=on} in a word widening it too, as set's array assignment does in either sign; a wrapper's own option words and their -- terminator stand between the wrapper and the builtin it runs, an option word the shell builds there is read as possibly an option or a terminator so the builtin behind it is still found, and an emulate -c body begins with the emulated shell's options and leaves them behind, with a flag word the shell builds weighed as a possible -c or -o so every literal word after it is read as a possible body under every state, a built word no literal -o or -o value claims read as possibly the -c flag or the body behind it so the command is withheld, a built word standing as a literal -o's value read as an option name rather than a body, and an emulation this scan does not model weighing its body under every state; EXTENDED_GLOB's hash flag is read past a continuation inside it, a word holding unquoted ^ negation or ~ exclusion is refused wherever it stands under EXTENDED_GLOB while a quotation holding either is literal, a parent named through a globstar, zsh's symlink-following ***, a . segment however quoted or escaped, or an empty segment is recognized, and a store path is matched with its . and empty segments collapsed, so .docker/./config.json, .docker/'.'/config.json and .docker//config.json name the store a segment shorter, and a brace candidate that begins with a group is weighed as the pattern it builds, so a later unset does not clear an earlier read, and a child shell started with -O extglob begins with it on, a BASHOPTS the command passes it begins it with the options that names, one a region or an eval body exports as well as one the command assigns, a BASHOPTS mention this scan cannot read, a quoted one-word export among them, weighing every state, the parsed word deciding rather than the raw text so a spelling split by quotation, escaped, or built by a substitution is the mention, an assignment whose name or value the shell builds counting too, and a command that both mentions BASHOPTS and runs bash weighed under every state as well, the mention read from the parsed words so one split by quotation counts, the taint carried out of a body the scan executes or emulates, or a qualifier's code, into a command beside it, and a program word the shell builds weighing every state while an assignment word does not, only a built assignment name counting since a literal name or a flag's value cannot spell the variable, since a split across statements, an append, a trap handler, an emulated body, a qualifier's code or an alias body can carry it where the scan cannot read it, a ? or * before a group that is pattern text kept with every alternative it can stand before, single or multiple, because a default zsh reads the operator as a wildcard and the group beside it while the set the qualifier grammar claims at the end of a word is no group, and bash with extglob reads a set behind ?, *, +, @ or ! as a group beside the qualifier reading, so a store reached by only one of the two readings is found, and a negated group is weighed as the run of any text it admits; each reading is walked as an automaton beside the store name, so a group of any width or depth spells what it can match without enumerating the strings, and no pattern, however deep or wide, makes the weigh raise. A double parenthesis is arithmetic only at command position or behind a dollar; inside a word or a group it is pattern text, and one in a segment that opens with time or repeat, following the `for` keyword glued to it or not, is the arithmetic expression of the loop. A parenthesized set that ends a glob word and holds no bar and no parenthesis outside a quotation or a backslash escape, which the glob parser never reads as a separator, an ANSI-C quotation among them read by its own escape rules, where an escaped quote does not end it, or that stands before a suffix which expands to nothing, but never one followed by another parenthesis in the same word, whose set continues the word as pattern text (a parameter expansion, including zsh's $= and $~ forms and a subscript on a parameter, a multi-digit positional parameter, which zsh reads whole, a command substitution, a backtick list, an empty alternative of a brace expansion at any nesting, whose branches are scanned as words of their own so a qualifier list or group inside one is read, an empty quotation, a double-quoted region every part of which can expand to nothing, or a line continuation, and a substitution's parentheses balance past an ANSI-C quotation, a comment or a here-document body, every here-document its line opens read in the order its operators stand, a tab stripped only for <<- and a quoted delimiter's escapes read), is a glob qualifier list, as is EXTENDED_GLOB's #q form even beside another set, which zsh reads after the pattern: it names no part of the match, so it is removed before the match is weighed, and the word is weighed only on the text that remains, with (D) turning GLOB_DOTS on for the pattern so its word is weighed as matching a leading dot and a negated D leaving it off, for every alternative a brace expansion of the word builds; a flag set other than #q names no part of the match either but changes what it matches, an approximate edit distance among them, wherever in the word it stands, an outer group included, so that word is refused rather than cleared, never also on the set read as a group, since that reading would let the word's own pattern text stand as a wildcard before an alternative and name a store where the shell matches none; a quotation holding any text is literal, so it leaves the set pattern text. A parameter expansion names no literal part of the match either: the word's pattern keeps a wildcard where it stands, since the expansion may yield any text or none, so a store's spelling split by an expansion is weighed whole. A qualifier that runs code makes the command one the scan cannot certify: an e followed by a separator and its matching closer, where [ { < and ( pair with their closers and any other character pairs with itself, evaluates the text between them, with the shell's quote and backslash removal and an ANSI-C string's escapes decoded in one pass before the code is read, its octal escape taking three digits at most and keeping only the low eight bits, a control escape of ? read as DEL, the text after a NUL kept because it ends a bash string and not a zsh one, so code a zsh command reads after one is scanned too, and a code point beyond Unicode's range left as text rather than raising, and a bracket pair nesting inside the code; a numeric or letter separator is a separator as any other; an ANSI-C or locale quoted string after e is its own code text; the same delimited string after an o or an O sort qualifier is code too; and a + followed by a name calls the function it names, a numeric name at the start of the list and a letter, digit or underscore after any qualifier, with o+ read the same way. The list is read qualifier by qualifier in zsh's own grammar, with u, g, d and P taking a delimited string, P's delimiter any character including a digit, f a chmod-style mode in either of its forms (an octal with an optional =, + or -, a ugoa prefix with an operator and rights, or a delimited list of comma-separated sub-specs) and followed by a comma or another qualifier at once, a, m, c and l taking a signed number with an optional unit, L a signed size with its unit on either side of the sign, Y a count, o and O a sort key or code, % alone or with b or c, and ^, -, M, T, N, D, n, and a bracketed subscript taking none, with a comma separating OR-ed sublists; a character that is no qualifier and no qualifier's argument leaves the list an error, which runs nothing and is not scanned, and a separator with no closer is that same error. A code or function a valid list names is scanned as a command of its own, and the whole command is withheld when that scan is, when the code cannot be placed, or when the list calls a function this scan cannot read. A qualifier list behind a word that ends a substitution, a group or an equals sign is read the same way. A lone dash ends a zsh builtin's options as -- does in bash. A wrapper may stand before another, each with its own options and operands such as a duration, a jail, a lock file, a priority or a repeat count, and a terminator one wrapper consumed does not end another's options; a dot after a program that already stood is no source; a split word's tail names the wrapper its word builds when it spells one, and a word the shell builds may vanish, split or become a wrapper or the program itself, so the chain past one cannot be placed and the word after it stands where a program may go. An option's value or a `--` terminator the shell builds, including a value that brace expansion turns into more than one argument, is not one this scan can read past, so a body behind one is not placed. A list keyword is a command word only where it stands at command position, and leaves the word after it where a program stands, so a for that opens a loop after then, do or else still places its arithmetic while an operand that merely spells a keyword does not. A shell asked only for its version draws no body, however its redirections stand among its words. | ts `SS-R4 reports an unplaceable shape as null, not an empty store list`; ts `SS-R4 reads every option spelling and every blocker class the confirm found`; ts `SS-R4 reads option changes in regions, wrappers, arrays and executed code`; ts `SS-R4 reads executed code, declarations, wrapper flags and BRACE_CCL`; ts `SS-R4 reads brace character lists, alias calls, built flags and path segments`; ts `SS-R4 reads class metacharacters, brace-built qualifiers and every writer`; ts `SS-R4 reads quoted set members, alias flags, BASHOPTS and dynamic declaration values`; ts `SS-R4 reads escaped set commas, built alias and option names, and a quoted BASHOPTS`; ts `SS-R4 reads brace repetition, quoted qualifier delimiters and alias carriers`; ts `SS-R4 reads a qualifier's coded delimiter, unpacked aliases and built names`; ts `SS-R4 reads a set the shell builds before it reads the qualifier list` |

| ID | Requirement | Test |
| --- | --- | --- |
| SS-W1 | For Write, Edit, MultiEdit, and NotebookEdit, check new text only. Refuse a placeholder write with no path or with a supplied store name. Proceed to destination resolution for other paths. | ts `SS-W1`; host `refreshes before attaching a configured store and blocks placeholder writes` |
| SS-W2 | Refuse a Bash or PowerShell call before it runs when its command contains a placeholder anywhere. | ts `refuses a placeholder in any shell command` |
| SS-W3 | A placeholder is the shape `[secret:` with a label of 1 to 64 letters, digits, dots, underscores or hyphens, then `]`. | ts `refuses a placeholder in any shell command` |
| SS-W4 | For an existing entry, use the host's resolved path through file or directory links. Refuse a resolved store or an entry without a resolved path, including a dangling link. An ordinary resolved path is eligible to proceed. | ts `SS-W4` |
| SS-W5 | A stat rejection counts as missing for error code `ENOENT`. With no explicit code, accept a message beginning with the `ENOENT` token or a host message ending in ` failed: ENOENT`. Every other stat rejection refuses. | ts `SS-W5`; host `uses the host missing-file error to resolve the parent` |
| SS-W6 | For a missing entry, resolve its parent and require a resolved directory. Refuse an empty, dot, dot-dot, or tilde-based destination, or a Windows leaf with a colon. Compare the resulting path with store names. Allow a new ordinary file under a resolved parent. | ts `SS-W6`; host `uses the host missing-file error to resolve the parent` |
| SS-W7 | For Windows write checks, remove trailing periods and ASCII spaces from the last segment before judging the supplied or resolved name, including a missing leaf. Refuse a missing leaf that becomes empty. Keep POSIX spellings unchanged. | ts `SS-W7` |
| SS-W8 | Resolve each configured store too. Refuse if its target cannot be resolved or equals the destination. Compare Windows resolved identities without case or separator differences. | ts `SS-W8` |

| Field | Decision record for SS-W2 |
| --- | --- |
| Pros | No list of programs to keep current; a path built from variables, concatenation or a file list read at run time is covered because the target is never read. |
| Cons, the false-block cost | Every shell command that quotes masked text is refused, read-only ones included: a grep for a placeholder, a print, an echo, a commit message that mentions one. The assistant uses the Grep tool, or Write and Edit on a file that is not a store. A command can only hold a placeholder after masked output was copied into it, which is the case the promise is about. |
| Alternatives | The interpreter list in use today, which misses every unlisted program; a placeholder plus a store name in the command, which misses a target the command assembles at run time. |
| Cannot see | A placeholder assembled from pieces or encoded (concatenated, base64, hex, character codes); a placeholder inside a file the command copies or runs, such as a script staged with Write and then run; writes by MCP tools or by any tool other than the four writers and two shells; a process started before the call; tool input the host pins. |

### Fail-closed cases

Each case withholds: `tool.call` refuses, `prompt.submit` drops, `prompt.mention`
refuses, and `prompt.attachment` and `session.append` put the fixed status text
in place of the text. A failed collection retries on a later call after `retryMs`.

| ID | Requirement | Test |
| --- | --- | --- |
| SS-F1 | The collector cannot start or finish: an interpreter that is not absolute on Unix or not a drive-rooted executable on Windows, a failed launch, a nonzero exit, truncated output, or a timeout. | ts `collector uses the fixed Unix interpreter by default`, `collector accepts a drive-rooted Windows interpreter and rejects unresolved paths`, `the hook withholds instead of accepting a disabled reply from an unresolved interpreter`; host `withholds all text boundaries when collection fails` |
| SS-F2 | Require values, minimum length and revision. A named collection must also return one text snapshot per operand in order. Reject missing or extra fields, values below the floor and malformed revisions. | ts `a malformed collection is rejected as a whole`; host `a partial collector response with a successful exit still blocks` |
| SS-F3 | The config file is invalid JSON, holds an unknown shield key, a wrong type, an out-of-range integer or an unsupported schema version, or `FLEET_CONFIG` or a configured path is relative to nothing, starts with a tilde, holds a Windows variable, or names an unset variable. | py `test_invalid_explicit_config_fails_without_echoing_input`; py `test_each_config_refusal_class_withholds`, one row per class |
| SS-F4 | A configured store is missing, unreadable, not a regular file, over 4 MiB or malformed, or a configured project root is not a directory. | py `test_missing_source_refuses_even_when_another_source_succeeds`, `test_partial_failure_does_not_emit_any_values_or_paths` |
| SS-F5 | A discovered dotenv file is malformed. An inaccessible discovered child or a discovered file that vanished is skipped instead, and its siblings are read. | py `test_discovered_dotenv_parse_error_withholds_collection`, `test_an_unreadable_subdirectory_does_not_hide_readable_siblings`, `test_walk_can_read_a_symlinked_dotenv_beside_an_unusable_dotenv` |
| SS-F6 | A named store is missing, not absolute, in a format the collector does not read, holds no credential when it is not an empty document, or holds a credential below the floor. | py `test_missing_named_file_refuses_collection`, `test_named_path_requires_absolute_location`, `test_unrecognized_named_store_withholds_even_after_another_source`, `test_named_password_below_floor_withholds_mixed_git_store`, `test_named_json_rejects_comment_disguised_as_empty` |
| SS-F7 | When the shell-word checks identify a store expression with no resolved location, withhold the result. | ts `SS-S2` through `SS-S18` |
| SS-F8 | A forced refresh after a tool ran fails: the answer is withheld and older values do not make the reading ready. | ts `the tool hook withholds its answer after a failed forced refresh`, `a failed forced refresh invalidates stale values and retries after the configured time`; host `withholds tool output when refreshing a store fails after a tool runs` |
| SS-F9 | A hook body throws: each hook withholds as above rather than passing the text through. | ts `every hook withholds when its body throws` |

### Not covered

| ID | The shield does not cover |
| --- | --- |
| SS-N1 | Images, documents and any content that is not text. |
| SS-N2 | A value in a form other than SS-C8: base64, hex, reversed, split across lines or blocks, case-changed, or percent-encoded twice. |
| SS-N3 | A value shorter than the floor, unless it is a database URL password. |
| SS-N4 | Formats outside SS-M1, such as signed web tokens, cloud keys other than an AWS access key ID, and high-entropy strings in general. |
| SS-N5 | Text outside the five hooks: host storage, the terminal, MCP traffic the hooks do not see, and other plugins. |
| SS-N6 | Tool input the host pins, and a pinned prompt beyond dropping it. |
| SS-N7 | The write paths listed under Cannot see in the SS-W2 record. |
| SS-N8 | Store formats outside SS-C6, YAML kube configs included: a named one is withheld, never parsed. |
| SS-N9 | Credentials in a file that is neither configured, discovered nor named, beyond recognized formats and values already collected. |
| SS-N10 | The environment of any process other than the one the hook runs in. |
| SS-N11 | A hard link with an unrelated name to a credential store. Host stat exposes the resolved path but no device and inode or equivalent file identity. |
| SS-N12 | Shell aliases, functions and dynamically constructed executable names, and a wrapper that starts a child shell without a command string. |

### Owner questions

| ID | Question | Today | Recommended answer |
| --- | --- | --- | --- |
| SS-Q1 | An unquoted private key in a shell store | The shell split yields the first armor word with its dashes as a stored value, so every ordinary key header is masked | Never collect a value made only of armor words and dashes; key blocks are already masked by SS-M3 |
| SS-Q2 | A key header with no body after it | Masks from the header to the end of the text | Mask to the end only when a body line follows the header; a lone header masks itself alone |
| SS-Q3 | Login and user name fields (netrc, Git credential URLs) | Collected as values | Stop collecting them: they are identifiers that recur in paths and commits; keep password and account |
| SS-Q4 | Plain fields in a credential JSON file (type, region, project id) | Collected, because the file stem makes the whole tree sensitive | Inherit sensitivity only into keys that are not descriptors, and add the bare descriptor names (type, region, project id, client id, email) |
| SS-Q5 | Names such as `SSH_AUTH_SOCK`, `GIT_AUTHOR_EMAIL`, `KEYBOARD_LAYOUT` | Collected, because the secret words match inside other words | Match the secret words only as whole underscore-separated words, and add socket and email to the descriptor suffixes |
| SS-Q6 | Which URL schemes and credential files count as recognized (amqps, mssql with a driver suffix, the Windows netrc name, MySQL option files, Vault token files, Maven settings, Gradle properties) | None of these is recognized | Mask the password of any URL with a user and password part, whatever the scheme; recognize the netrc, MySQL and Vault files with their own readers, and treat Maven and Gradle files as named stores that withhold until a reader exists |
| SS-Q7 | `continuationLimit` defaults to 20, fewer lines than a 2048-bit key | A quoted key longer than the limit fails collection, so all text is withheld for the session | Raise the default to 100 in the schema first, under CFG-8 |
| SS-Q8 | An npmrc whose only credential entry references an environment variable | Withheld every time, because the store yields no value | Treat a store whose credential entries are all references as checked and empty; the environment read already collects the variable |
| SS-Q9 | Installed, not opted in, and no usable Python | Every surface is withheld, because the opt-in is read through Python | Off: read `enabled` from the config file in the hook itself, and fail closed only once the person opted in |
| SS-Q10 | A placeholder written into a file that is not a store, then copied or run | Allowed, and outside SS-W2 | Leave it uncovered and listed in SS-N7: refusing placeholder text in every written file blocks the shield tests and documentation |

### Files to change

| File | Change |
| --- | --- |
| `plugins/secret-shield/hooks/logic.ts` | Classify shell words under SS-S1 through SS-S18, release a store read under SS-R1 through SS-R6, and recognize placeholder writes under SS-W1 through SS-W3 |
| `plugins/secret-shield/hooks/shield.ts`, `plugins/secret-shield/hooks/session.ts` | Release each text boundary under SS-R1 and SS-R7, resolve write destinations under SS-W4 through SS-W8; SS-F9, and SS-Q9 once answered |
| `plugins/secret-shield/bin/secret_values.py` | SS-C2 as a table, then SS-Q1, SS-Q3, SS-Q4, SS-Q5, SS-Q6 and SS-Q8 as answered |
| `plugins/llm-fleet/config/schema.json`, `plugins/secret-shield/bin/contract.json`, `docs/configuration.md` | SS-Q7, schema first |
| `plugins/secret-shield/README.md` | The write promise restated as SS-W1 and SS-W2 with the not-covered paths; the Python floor per SS-P7; a tilde in `storePaths` named as a refusal |
| `tests/test_secret_shield.py`, `components/secret-shield.test.ts`, `plugins/secret-shield/tests/shield.test.ts` | Every test named above |
| `mutation/mutants.json` | A mutant for SS-W2, SS-C2 and each fail-closed branch, each with the suite that must notice it |

## The export gate

`scripts/public-export.py` writes the public tree from an allowlist, and refuses
the whole export when the denylist reads in any selected file. A rule that reads
only the text as written is a rule anyone can walk past, so every rule is also
checked against the text normalized to its compatibility form, with invisible and
text-reordering characters removed, and against its percent and base64 decodings.
Decoding goes one level deep on purpose: a file cannot turn one rule check into
an unbounded search, and a decoded form is read but never decoded again.

Ordinary content survives. A commit hash, a long word and a paragraph with
punctuation decode into binary or into text no rule describes, so they are left
alone; the suite carries that case beside every one it refuses.

An owner-specific identity is a literal rather than a shape, so it lives in
`public-export/owner-identity.txt`: ignored by Git, refused as an exportable path
even when a pattern selects it, and checked in the same cited forms. The refusal
names nothing, because a refusal that echoes the term publishes it.

The plan is written for a person to read, and a Windows console cannot encode
every character a source file may hold. The stream is opened with a replacing
error handler, so a preview that cannot draw a character does not refuse an
export that is safe. The format checker rejects invisible characters in source
outright, which is where the character should never have been.

A real write holds the destination from before the first removal to after the
manifest, so two exports cannot interleave into one tree. The lock is a file
naming its holder, and one left behind by a run that died is taken over after
fifteen minutes: the bound is time, because asking a process whether it is alive
is safe on POSIX and not on Windows. A dry run takes no lock.

## Polling and state



Every session draws one reading, kept in the plugin store. Each session looks
at it every 3 seconds and draws it when it is newer than what it holds; a look
that finds nothing new draws nothing. When the reading is older than 20 seconds,
the first session to find it so claims the read in the store, reads the machine,
writes the reading back and lets the claim go; the others draw what it wrote.
A claim older than a read could take belongs to a session that died mid-read
and is taken over; a session lets go only a claim that is still its own. A
reading or claim dated up to 2 seconds ahead of a session's clock is current,
since another session may write it during a look. While an open pane shows
pacer holding a slot, a caller waiting for one, or heavy work running outside
its slots, pacer's own status is read on its own every `refresh.liveMs` (one
second by default) the same way, as a read of that one source (`--only pacer`),
dated when the look decided to read it. It is kept under its own key and drawn
over the whole reading's pacer document when newer, so a live read never writes
the whole reading and cannot put an older fleet over a newer one. The two reads
do not wait for each other: pacer's slots keep moving while the machine is read,
and a whole read that lands keeps slots read since it began. Neither kind of
read is written over a newer one of its kind. A live read that failed leaves the
slots it would replace standing: they are older, not wrong. A paint while this
session reads the whole machine does not look at the store again; the read's
landing redraws the pane. A reading from a build before the shared reading
carries a 30-second look interval, which is ignored.
PR data has a separate 120-second cache. Worktree inspection has its own
300-second cache; opening that section requests a fresh probe.

The helper stores snapshots, PRs, worktrees, focus, locks, and event claims under
the fleet state directory. UI preferences such as collapsed sections, hidden
attention items, key tips, and voice choice live in the engine plugin store.
These are distinct stores; neither belongs in the exported source tree.

## Band, pane, and statusline

The attention band ranks failures ahead of requests for input. It suppresses
the current session's own job and dismissed attention keys. The pane opens on
request and groups background sessions, this session's own spend and parameters,
pacer's run slots, PRs, warnings, worktrees, skills, load, and key help. Section
expansion choices persist. A job row can copy an
attach command; a waiting job can receive a message after a fresh question check.
Message delivery does not establish that an approval was granted.

A reply is checked against the job as it stands, not as the reading drew it,
and a question gets at most one send unless the person asks to send again. The
pane refuses a second submit of its own while one is out. The helper then reads
the job's own file, checks the session it names and a SHA-256 of the whole
question against what the reading carried, and records a reply to that question
as pending: a marker file in the state directory holding the pane's token, its
session, the job, the job's session, the hash and the time. The whole body is
written and flushed to a file of its own first, then published under the
marker's name with a hard link, which fails on any name already there and never
replaces it, so a marker is there whole or not at all: a helper killed before the
link leaves the question answerable and a stray file that the next reply sweeps
once it is older than `pane.replyPendingSeconds`, and one killed after it leaves
a whole pending marker. Reading, checking and publishing happen under one lock.
Only the pane whose link landed is told it holds the reply. A marker already
there is a reply sent or on its way, so a second pane, a pane a reading behind,
and the same pane asking again are all refused. A new question
has a new hash and is free, and so is a job restarted into another session that
asks the same words again, since the marker names the job's session. The store
is not used for this because it has no compare-and-set, so two panes could both
find a key free and both send.

Once the host takes the message, the pane asks the helper to record the reply
as sent, which only its holder may do. A send the host refused, one the pane's
own check stopped, and a question the helper never answered each have the pane
give the marker back as failed, again only for its holder, so the person can
try again. A sent marker is never given back. When a give-back or a record
fails, a toast names it, and the row shows what stands: the roster carries each
waiting job's marker, so a pending reply reads as on its way, and one pending
past `pane.replyPendingSeconds` reads as maybe not sent, with a Send again press
that has the helper clear it (refused while younger than that, and always for a
sent one) and reopens the field. A marker that is there but does not read, cut
short by a disk, left by a helper from before markers were published whole, or a
link, holds the question like any other: the roster carries it as unreadable,
the row says the reply's record could not be read and draws no field, and its
press has the helper remove that marker, which it does only when the marker is
there and does not read. Nothing else takes a marker back, so a pane that died
mid-send leaves the question held until a person presses.

Markers of jobs no longer in their provider's home are removed when the next
reply is recorded. No other marker is: past 256 live ones a new reply is refused
rather than a live one forgotten, and every waiting row then reads "replies are
paused" with how many are held and a press that clears answered replies: sent
markers of jobs that left their home or moved to another question or session,
never a pending one. A lock the helper will not use pauses replies the same way,
naming the lock beneath the state directory and its fix, with no press; the
next reply that goes ends the pause. The configured state directory
is the owner's own setting and is trusted as given, a link included: it is
resolved to its real path once, and the checks apply to what the helper makes
beneath it. Every folder it makes there is made for this user alone; one already
there may not be a link, and is opened from the state directory's own descriptor
without following one, checked through that descriptor to be this user's folder,
and tightened through it to this user alone when it is open to others. The
descriptor is then held: the lock, the listing, every marker, claim, focus,
voice and tab record and the job-state record are opened, published, replaced,
removed and listed through it by bare name, so no path is walked again once the
folder was checked, and a folder swapped for a link afterwards changes nothing
the helper touches. Every lock is opened without following a link, must be a
regular file this user owns, and is tightened through the same descriptor; every
marker, cache and record the readers write there is made for this user alone and
replaced rather than written through a link. Focus and the voice's hold live in
their own folder, and the roster's job-state record in its own, so each has a
folder to check. Windows has no open relative to a folder, no link-refusing open,
file owner or mode here: there the folder and each file are refused by name when
they are a link or a reparse point just before each use, ownership is not
checked, and a folder swapped for a junction between its check and a later use
is followed. That window is the platform's.

The provider home is opened by its real
path, and the jobs folder, the job's folder and the state file are each opened
through the one before without following a link, the file read through the
descriptor that opened it, so a folder swapped for a link mid-read changes
nothing. Windows cannot open a folder relative to another, so there each part
is checked by name, the real path is checked to lie inside the home, and the
file is opened by name: a folder swapped for a link after those checks is
followed on that platform. The pane sends only when the helper says it holds
the reply, only to that session and that hash, with nothing awaited between the
answer and the send. The residual race is the job itself: it can move on to another
question between the helper's read and the message landing, and no check from
outside the job can close that window. The message then waits in the job's
queue and is read as an answer to whatever it asks next.

The statusline remains separate: branch, context, cost, rate limits and provider
balances belong there. The personal renderer also has
weather, network, disk, routing, and model-policy integrations. Their standalone
scope needs a separate inventory. The pane must not duplicate these fields.

## Surfaces

The inspected engine declarations define terminal Box, Text, Button, Input,
Select, Link, Code, Markdown, Client, Raster, and Image. Desktop provides the
same list except Raster and Image, and adds Svg. A tree built from Box, Text,
Button, Link, Code, and Markdown can render unchanged on both surfaces.

The current fleet pane resolves Box, Text, Button, Link, and optional Input;
it does not use Raster. The redesigned shared visual layer will use only Box
and Text. Actions can wrap that layer using components shared by both hosts.
The same layout must not depend on a terminal raster. The desktop's Svg is
drawn only through a node's vector, beside cells the terminal draws instead.
Engine test fixtures already cover terminal and desktop; those tests must move
with the runtime. This is declaration and test-source evidence, not a claim that
a live desktop session was exercised during scaffolding.

## Alerts and speech

The first snapshot establishes a baseline without replaying old events. New job
completion or blocking, failing PR checks, and skill findings can raise alerts.
A skill finding raises one only when it is in the owner's own skills: a row
under a plugin install or another tool's folder is drawn in the pane and never
interrupts, since nobody there can act on it.
A run pacer refused is drawn on the band and raises no alert of its own: the
band is where a run nobody can start is readable, and a refusal is not a
question waiting for an answer. Toasts go to the session with the last submitted
prompt for 30 minutes. A machine-wide event claim deduplicates native
notifications.
Native notifications are off until the person turns them on, in the plugin's
option or in `alerts.notify`: a notification covers whatever they are working
in, so it is asked for rather than given. Only a terminal session claims native
notifications in the current implementation.
Waiting-job alerts can also speak if speech is enabled.

Speech now invokes a local Kokoro synthesizer, reads its WAV, and plays the bytes
through the engine. Failed synthesis tries the next configured voice, and output
files are removed afterward. `/speak list` exposes a pick list. This replaced
system-voice selection whose silent fallback could misidentify the voice that
spoke.

Speech has one switch for the whole machine, kept in the plugin store under
`speech.on` and off until someone turns it on. The band's Speak button, or
`/speak on` and `/speak off`, in any session flips it for every session; each
session reads it every 1.5 seconds and before each clip, and a session that
finds it off stops the clip it is playing. The voice is each session's own,
kept under `voice:<session>`, so `/speak male` in one session leaves the others
as they were and turning speech back on speaks in the voice that session picked.
One clip plays at a time: a session queues its own lines, and the helper holds
the machine's voice for the length of each clip, so a clip from another session
waits for it to end and is dropped after 60 seconds rather than said late. iTerm tab tint is a separate terminal behavior;
tmux requires passthrough, and tint is restored when attention clears or the
session ends. There is no configurable notification-tone asset system yet.

## External work and truthful states

llm-fleet observes; it is not the runner. Worktree rows copy a cleanup command,
not execute cleanup. A heavy run is started by whatever started it, and pacer
only grants it a slot: fleet draws the slots and the runs and never schedules,
refuses or stops one itself. The one control it offers is pacer's switch, and
that press runs pacer's own command.

Keep stale rows with their age and source failure when a refresh fails. Incomplete
reads must not become "nothing running". Process disappearance alone cannot mean
success. Preserve a stopped run's measured count and final outcome; never replace
its denominator with completed work to manufacture 100%.

The pane handles incomplete source reads, and its jobs have no invented
progress. A bar is drawn only where a real denominator exists: a custom section's
row draws one when both halves of its count are present, the total is above
zero, and the done count does not exceed it; a run the pane cannot measure draws
its state in words instead. A
pacer read that fails names the failure and leaves the slots it held standing
rather than drawing an empty machine.
