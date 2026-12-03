# Pane design

Use quiet spacing, semantic colors, and stable alignment. Color reinforces words;
it never carries a state alone, and every color-only mark sits beside the word it
repeats. Avoid decorative gauges. Density is allowed where every figure is one a
source recorded, as on an agent card; it is never filled with figures nobody
measured.

## Structure

Every section is a card: a rounded rule the surface draws, with the section's
name, its fold arrow, and its count on the heading, and its rows held inside.
The headline figures are a row of cards under the title, each a quiet label over
a bold value. Each figure is also a control: a press narrows the pane to the rows
that figure counted, and a line under the controls says which state it shows and
how many rows, and carries the press that widens it again. The figures keep
counting the whole machine while a filter is on, so a narrowed pane never reads
as a small fleet.

A pane opened while something failed opens on it: that is what a person opening
it came for. The sections holding a failure are drawn open on those rows, and
every other section is folded where it stands. No section leaves the pane for
this: the section picker names every section, and a heading the pane drops is a
place the picker promises and the pane does not draw. It is worked out from the
reading being drawn rather than kept, so a failure that cleared while the pane
was shut does not reopen anything on nothing. A fold the person pressed
outranks it and stands on the next paint. A press on a figure narrows the pane
to that state and that choice is the person's from then on: a press on a figure,
or on Show all, stands for the rest of the session, and the pane works out no
open of its own again. An open that names a place is never narrowed: a command
that opens one section, and the band's item, which names a row, draw what they
name. A press on the figure of the state already drawn widens the pane, because
the figure is a toggle of what is drawn, not of the choice stored behind it. A
job whose provider says error is one of the rows it keeps. A row carries a dot in its state's color beside its name, the
state word in its right slot, and a rate bar across the card under any item that
has a total.

The marks are the surface's own: a border the host draws, a theme color, and the
heavy and light line characters a bar is made of. The layout names the element
and the token and lets the surface draw them, so the same tree is a rounded card
in a terminal and a rounded card on the desktop.

```text
llm-fleet                     3 working  1 waiting  1 failed

+----------------------------------------------------------+
| v  Pacer                                      1 of 2 busy |
|   o Settings                          2 slots, 4 per run   |
|     qos utility, nice 10                                   |
|   o Slot 1                                     my-project  |
|     running 2m                                             |
|   . Slot 2                                          free   |
|   o Outside pacer                  12% cpu, pytest, ollama |
|     3 processes                                            |
+----------------------------------------------------------+
| >  Background sessions                           1 waiting |
|   o Review adapter behavior                   Waiting for you|
|     Provider A | session 1234abcd | session age 8m         |
|     Question: Which source should this adapter read?       |
+----------------------------------------------------------+
+----------------------------------------------------------+
| v  Pull requests                                  0 open   |
|   No open pull requests in the configured repositories.    |
+----------------------------------------------------------+
```

The rules above are drawn as ASCII here because a design document is read as
text. What the pane draws is the surface's rounded rule, its theme colors, and
its own bar characters.

A bar is drawn only where a real denominator exists, and never for counts that
cannot both be true: a bar is the one mark that shows progress as a proportion,
and a proportion of an impossible pair means nothing. A row in that state states
both numbers and lets them be read.

The header counts distinct observed entities in each named category. Do not
count the same job twice because it also appears on a session card. Counts remain
scoped: a PR check failure and a failed test are different denominators. If a
source fails, say "observed" or "unknown" and show the warning next to the count.

Each group is a card: a rounded rule, a title, a real summary, and a fold arrow
that is itself the control. Each row has a dot in its state's color, a title, a
meta line, and a right-aligned slot for state, measured counts, or a single
action. The dot repeats the state the slot names, so nothing on a row is carried
by color alone. A row that is not an item of the table, the column names above a
slot table, carries no mark at all: the cell the dot takes is held blank so the
names still line up with the values under them, and no dot marks a row that is in
no state. A summary row that stands for a fact keeps its mark. Long titles wrap before they collide with the slot. At narrow
widths the slot moves to its own line while preserving reading order. Truncation
must not hide a failed state, source error, or the denominator.

A section whose items belong to a project draws them as a tree. The project root
is printed once, in the theme's accent with the count of items under it, and its
items hang one rail deeper under a rail that runs on while another project
follows it. The row then keeps only what tells it from its siblings: the project
is drawn where it changes, not on every line that shares it. An item whose
project nobody could read sits under a root that says so, never attached to
another project and never dropped.

A section whose rows carry figures in two aligned columns names them once, in a
dim line above the rows, in the same widths as the columns. The load section is
that case: a percentage and a byte count side by side say nothing about which is
which until they are named.

The load section states the machine on its heading, in two figures: the share of
the processor and the share of memory, coloured by the same rule a row is green,
amber and red at seventy and ninety percent. They are stated once, on the
heading, and the section's rows are the processes that make them up, each with
its own share and its own bytes under the CPU and MEM names. A platform that
states nothing draws no figure rather than a machine at nought.

Under the last card the pane draws one dim line naming the plugin, its version and
its license. It sits at the bottom, never in the head: the head reports this
machine, and a product line there competes with what the pane exists to say. It
is drawn in every state, including while the first read runs and after a
refusal, so the version a person quotes is always on the pane they are reading.

## The band above the prompt

The band is the pane's switch, and it is always drawn: a command typed while a
turn runs waits for the turn to end, and a press on the band runs at once. The
switch leads and says which way a press goes, Open fleet or Close fleet. After
it come the figures on chips, a figure at zero left out, and what this session
has spent on a chip, stated by the pane's own rule so both surfaces name the
same money. The band names no item: the figures count what is running, each is a
press that opens the pane narrowed to the rows it counted, and the same press
again widens the pane. Beside them one dim count, `N need you`, says how many
things need a person, drawn at every roster state because a failure can sit
outside every figure; with nothing needing a person and every figure at zero
the line reads `Nothing running`. A long line gives the spend
chip up first, then the switch's short word, and never a figure while there is
room for one. This session's own job is left out.

Keys dismissed by an earlier version, when the band still carried one item in a
sentence with a Dismiss button, keep quieting their alerts until `/llm-fleet
unhide` clears them; nothing on this band writes one.

```text
[ Close fleet ]  2 working  2 waiting  1 failed
```

## Agent cards

Each background session is drawn as a card, the way the host's own agents panel
draws one: its title, then one line of what it runs on and what it has spent,
then a bar, then the step in hand. The figures run from cost to elapsed time,
because a line too long for its card is cut from the end. The section heading carries the strip: what
the shown sessions spent together, the tokens they moved, and the longest any of
them has run.

```text
v  Background sessions     1 waiting  2 working  |  ~$7.75  18.9M tokens  3h 4m longest
   . Agent cards                                                         Working
     Claude | opus 5.5 | high | ~$6.63 | 27% context | 17.4M tokens | 12m 40s
     =====------------
     2 / 5 steps
     Now: Writing the card
   . Benchmark review                                                  Waiting for you
     Provider B | model-x | high | cost not priced | 293k in context | at least 149.5M tokens
     Totals are a floor: the transcript is longer than 16777216 bytes.
     Which source should the comparison read?
```

The figures come from the session's own transcript, the subagent transcripts
beside it and the session's task list, and each one is drawn in the words its
source allows:

- A cost the host recorded when the session ended is drawn as it is, except for
  a DeepSeek run, whose host figure is never drawn (S1-13). A live session's cost
  is usage at the configured rates and is drawn with `~`. A model outside the
  priced families has no cost, and the card says it is not priced.
- Every subagent a session runs writes its turns to `<session id>/subagents/`
  beside the session's transcript, and the host counts them in the cost it
  records. They are summed into the card's totals, priced once per response
  across all of them, so a live card is not short by what its subagents spent.
- A transcript longer than the configured bound is read from its tail. Its
  token and cost totals are then floors, drawn with "at least", and the card says
  why. A subagent transcript the read cannot cover whole floors them the same
  way and is named: the figure drawn is what was read, said to be at least,
  never a smaller number drawn as the session's spend.
- The context share is the last turn's input against the window configured for
  the model's family. Without a window the context is drawn in tokens, with no
  share.
- Steps are drawn only from the session's own task list. A session that keeps
  none has no step count, and its bar is the context share, labeled as that.
- The strip is as exact as its least exact card: one estimate makes it an
  estimate, and one floor or one unpriced card makes it a floor.

A card whose figures could not be read keeps its row and says why. A roster read
without the agents source draws the rows as before.

Under its bar each card draws its timeline: one line across the card from the
session's first recorded stretch to now, each cell in the state that covered most
of it. Work is a heavy line in the healthy color, idle a light line, and the
stretch since the last record is the row's own state when the row knows it:
waiting on the person in the warning color, mid-turn as work, between turns as
idle. Time nothing covers is drawn dashed and dim, as unknown. A finished card's
line ends at its last record. The sessions heading draws the roster's spend over
the window as a line of block glyphs, scaled to the busiest bucket and to nothing
else, with its total; a series the reader could not complete says "at least" and
"incomplete", and an empty bucket is the lowest glyph drawn dim.

## What needs you, and what happened

A section holding something that needs the person says so where it sits: a
failing check, a job waiting on input, a pacer run that was refused or failed, a
slot still held while another caller waits, a held slot pacer's watchdog marks
suspect or wedge, or a custom row its command called
failed or waiting. It keeps its place in the configured order, because a section
that moved would take the hotkey someone learned with it; the heading's tone and
count carry the need, and the band above the prompt carries the worst of it. A
folded section stays folded, its heading carrying the count. Failing warnings
lead whenever they hold anything.

A held slot marked suspect or wedged shows the watchdog's word in its label
and in the section summary. The slot label has a fixed width, so the other
columns stay in place across reads. Hover shows the reason and how long the
condition has persisted. Healthy slots and recently finished runs keep their
ordinary labels, as do slots whose watchdog did not answer.

Pacer reports every slot file on disk, and a pool shrunk with `config set
slots` leaves the higher ones behind. A free file above the pool draws no row,
because no new run can be given it; the heading counts every file above the
pool (`+N above the pool`), and none of them is counted in the busy figure. A run that still holds
one is drawn in its own row.

A pull request row draws a small dot per check at its right, in the check's
color, capped to the room the row has: failing checks are kept first, then
pending ones, and every check left out is counted as `+N` beside the dots. The
first failing check is named where the verdict would be.

The pane draws no list of what happened while the person was away. A section
that gathered the day's events was read once and then passed over. The inbox
under the title (U2-01) is not that list: it holds only what needs a person now,
such as a failed run, a job waiting on input or a pull request whose checks
fail, and an item leaves it when the need does.

## Measured progress only

A row without a real denominator shows no bar and no percentage, ever.

A run with a finite positive published total may draw one slim bar across the
card's width, beneath its count line. The bar is drawn with the surface's own
heavy line for the counted part and its light line for the rest. Its count label states completed/total and its
failure count. The bar represents counted outcomes, not task success. A full bar
can still be failed. Elapsed time, session age, queue position, and inferred work
steps are not denominators for task completion.

```text
Measured:  Test suite                              42 / 80
           2m elapsed | 1 failed
           =====================

Unknown:   Test suite                           Starting
           No counts yet

Stopped:   Test suite                             42 / 80
           Stopped early | 38 outcomes not observed
           =====================
```

Keep the original total after interruption. Never turn 42/80 into 42/42, and
never label a run complete because it stopped. Unknown counters, zero totals,
negative values, nonfinite values, or incompatible scopes produce a textual state.
If done exceeds total, flag inconsistent counts instead of presenting success.
ETA is an estimate and needs measured progress; do not invent one for a job.

## Empty, disabled, failed, and stale

```text
Healthy empty:  No background jobs in the configured homes.
Disabled:       Background jobs are disabled in configuration.
Failed:         Could not read Provider A. Job count unknown.
Stale:          2 observed jobs, as of 3m ago. Refresh failed.
```

Only a successful read can produce a healthy empty state. A failure before the
first successful read must leave a visible error and a retry path, not an endless
loading label. Never hide source errors inside a collapsed group alone.

## Who owns a fold

The configuration is the only fold that lasts. `pane.sections.<id>.collapsed`
says whether a section starts folded and `pane.sections.<id>.off` whether it
starts switched off, and every new session opens on exactly those, whatever an
earlier session pressed. Nothing about a fold or a switch is written to the
plugin's store, so two sessions never race over one, and a person who wants a
different start edits the configuration (owner decision, 2026-11-24: the
default is always what the configuration chose).

This session's presses are held in the host's state, presses only, so a hot
reload keeps them and nothing else reads them. A heading press records the one
section it names; Collapse all and Expand all record one press per drawn
section; a press in the section picker records that section's switch. A press
is never written anywhere else, and a press in one session changes nothing in
another. The store keys older builds wrote, `folds` and `folds-written`, are
neither read nor written.

A switched-off section is not drawn. Its name stays in the section picker,
dimmed, and a press on it switches it on for this session; a second press
switches it off again. `visible: false` is different: that section is never
drawn and is not in the picker.

Views are the session's choices about what to look at. A one-section open
(`/worktrees`, `/keys`) names a section; a band figure or Show all names a
filter. A view is held in the load's memory and is never written to the store or
to the host's state. A view changes no fold and no switch, so ending it puts
nothing back: the drawing simply stops reading it. Every change to a view goes
through one function that runs to the end without waiting, and anything that
finishes later checks the view's generation before it acts, so a band open that
lands after Escape changes nothing. The second press of the same one-section
command, a fold press on any heading, Show all, a second press of the same
figure, closing the pane and Escape end a one-section view, because a look at
one section is not a choice and left standing it folds every other section on
the next open with no press behind it. A filter is a choice and survives both
close and Escape, so a narrowing is still there when the pane is opened again. A view on a section the configuration does
not draw is ignored by the paint.

The open on what failed is not a view and is never held. It is worked out on
each paint from the reading being drawn, so a failure that cleared while the
pane was shut opens nothing. It only opens: a section holding a failure is
drawn open, and every other section keeps its press or its configured fold,
so a section the configuration opens stays open.

An explicit ask draws a section even when it is empty and set to hide while
empty: a one-section view, and a switch press that turned the section on in
this session. One press on a dim name in the picker always draws its card. A
standing filter still narrows what is drawn.

The drawing is derived, and nothing derived is stored. Whether a section is
drawn: a one-section view draws its section even when it is switched off; else
this session's switch press; else the configuration's `off`. Whether a drawn
section is open, the strongest of these wins: a one-section view (its section
open, every other folded); this session's fold press; a filter forcing open the
sections holding its rows; the open on what failed; the configuration's
`collapsed`.

These follow from it and are held by tests: no press, view or paint writes the
store; a new load with no session state draws the configuration exactly, even
over a store an older build filled; a reload draws this session's presses;
ending a view draws what was drawn before it without reading anything; a late
band result after Escape changes nothing; a switched-off section is dimmed in
the picker and drawn after one press; and the drawing for every mix of the
inputs is one table the suite enumerates.

The host's own documentation settles the rest. It says a read followed by a
write races across sessions; this design has no cross-session write at all.
Whether one command reaches two live loads at once is not documented; a reload
replaces the module, and a view in one load's memory makes the answer
irrelevant, because each load ends or keeps its own view. Presses are written
to the host's state as the load's whole map, so if two loads of one session
were ever live together, a press in one could replace a press the other made
on another section; that is the one limit this design accepts.

The configuration reaches a session through a reading. A new session draws
the newest reading in the store, which carries the configuration as it stood
when that reading was taken, so an edit to the configuration shows on the
next read rather than at once.

## Session costs, grouped rows, and the inbox

Designed for 0.4.34. Where an earlier section differs from these rows, these
rows hold.

### This session

The heading answers "What would these calls cost at API list price?" Each provider has a subtotal. A model used for two roles has two rows so the reader can see what the main conversation cost and what it delegated. The section number follows the configured order. The figures below illustrate a complete reading.

```text
v 4 This session                               $5.19  API list price
  Claude                                                       $5.15
    Sonnet 5.5     main                      ##########  99%   $5.14
      110 calls     600k new     19.7M cached      197k out
    Haiku 5.5      web fetch x2                      .   <1%   $0.01
      2 calls       100k new         0 cached         0 out
  DeepSeek                                                     $0.04
    Flash          research                          .   <1%   $0.04
      1 call        100k new         0 cached      8.3k out
  Codex   no runs                              Gemini (agy)   no runs
```

#### Shell launch grammar

Codex, agy and DeepSeek share one recognizer over recorded shell text. The table defines the positions it visits and the data it skips. A launch inside a listed body is an observation from the text, even when the transcript gives no evidence the body ran. The recognizer never executes the text or resolves a dynamic program name.

| ID | Construct | Recognition rule | Acceptance test in `tests/test_shell_launch.py` |
| --- | --- | --- | --- |
| SL-01 | Script and list operators | Open command position at script entry and after newline, `;`, `&&`, `&`, or a pipeline operator (`\|`, `\|\|`, `\|&`). Close the current command at a separator or the end of its list. | `test_list_boundaries` |
| SL-02 | Shell control words | At command position, unquoted `!`, `if`, `then`, `else`, `elif`, `while`, `until`, and `do` keep that position open. The ordinary `for` header is data through the next list separator. | `test_reserved_words_open_command_positions` |
| SL-03 | Grouped command lists | A bare `{` at command position opens a list through `}`. Bash uses separate brace words. PowerShell allows adjacent braces. Ordinary `(` opens a subshell or expression through `)`. Ordinary groups share pending here-documents with the surrounding list. | `test_groups_open_command_positions` |
| SL-04 | Case header and arm patterns | In POSIX-style text, bare `case` at command position consumes one subject word and `in`. Each arm's optional opening `(`, patterns, and alternatives through the matching `)` are data. Visit command substitutions in those words. Bare `esac` at the start of a pattern ends the case. | `test_case_header_and_patterns_are_data` |
| SL-05 | Case arm bodies | An arm's closing `)` opens command position. The arm ends at `;;`, `;&`, `;;&`, or bare `esac` at command position. An arm terminator returns to pattern position. A nested case owns its own arms. | `test_case_arms_open_command_positions` |
| SL-06 | Function declarations | At command position, a literal POSIX-style `name()` or a `function name` header consumes the name and optional empty parentheses. Whitespace before the body keeps command position open. PowerShell function headers may include parameters. The recognizer also visits script blocks passed as executable arguments to supported cmdlets. | `test_function_headers_open_command_positions` |
| SL-07 | PowerShell conditional blocks | At command position, case-insensitive `if` or `elseif` followed by a parenthesized condition opens command position in the condition and again in the following brace block. Case-insensitive `else` opens the following brace block with or without intervening whitespace. | `test_powershell_conditions_open_command_positions` |
| SL-08 | Command substitutions | Visit commands inside `$()` and POSIX-style backticks, including inside double quotes. Each substitution starts with its own here-document queue and contributes an opaque operand to the enclosing word. | `test_substitutions_and_subshells_contain_commands`, `test_command_substitution_keeps_outer_heredoc_pending` |
| SL-09 | Assignment prefixes | Unquoted shell identifiers followed by `=` or `+=` keep command position open. Their values are data and may contain command substitutions. | `test_assignments_keep_command_position` |
| SL-10 | Arrays and arithmetic | Parentheses attached to `name=` or `name+=`, and arithmetic `((...))` or `$((...))`, enclose data. Only command substitutions inside them open command position. | `test_array_literals_contain_words`, `test_arithmetic_is_data_except_for_substitutions` |
| SL-11 | PowerShell call operator | At command position, `&` is a call prefix and keeps that position open. Elsewhere it ends the current segment. | `test_powershell_call_prefix` |
| SL-12 | `env` | Consume `-u NAME`, `--unset NAME`, `--unset=NAME`, `-i`, `--ignore-environment`, an optional `--`, and then assignment words before reading the wrapped executable. A literal `-S` or `--split-string` supplies the wrapped arguments after any directory option. A dynamic split string makes the scan incomplete. | `test_env_options`, `test_literal_env_split_command` |
| SL-13 | `timeout` | Consume `-s SIG`, `-k DUR`, `--signal SIG`, `--kill-after DUR`, their long `=VALUE` forms, `--foreground`, `--preserve-status`, `--verbose`, an optional `--`, and the duration before reading the wrapped executable. An unknown option ends the search in this command. | `test_timeout_options` |
| SL-14 | `nohup`, `command`, `exec` | Read the wrapped executable directly or after `--`. An unknown option ends the search in this command. | `test_simple_wrappers` |
| SL-15 | Shell invokers | For `sh`, `bash`, `dash`, `zsh`, and `ksh`, a short-option group containing `c` selects the next script operand after option values. Without `c`, a non-option operand or `--` ends option scanning. Scan the chosen script as POSIX-style text and leave its following arguments as data. | `test_shell_script_operand`, `test_end_of_shell_options_does_not_execute_a_script_argument` |
| SL-16 | Shell option operands | Consume the following word for `--rcfile`, `--init-file`, and a short-option group ending in `o` or `O`, including `-euo`. The operand cannot act as an option. Other dash options without `c` advance one word. | `test_shell_options_consume_values` |
| SL-17 | Quoted words and escapes | Single quotes protect their contents. Double quotes preserve word boundaries and allow substitutions. POSIX backslashes protect the next character where applicable, and a backslash-newline continues the current list. A torn single quote in a Codex scan can recover at the next newline. | `test_arguments_quotes_and_comments_are_data`, `test_comment_after_line_continuation_stays_data`, `test_torn_quotes` |
| SL-18 | Line comments | `#` at a token boundary consumes the rest of the line. Inside a word or quotes it remains data. | `test_line_comments` |
| SL-19 | PowerShell block comments | At a token boundary, `<#` consumes through the first `#>` or end of input. Quotes protect the markers. | `test_powershell_block_comments` |
| SL-20 | Redirections | A redirection operand is data, with substitutions still visited except in here-document delimiters. Resume reading the current command after the operand. A plain `2>` or `2>>` to a simple file leaves stdout eligible for attribution. Other redirections make ownership ambiguous. | `test_redirections_keep_command_position` |
| SL-21 | Here-documents | After `<<` or `<<-`, remove quoting from the delimiter and queue it. Read each body through its exact delimiter or end of input. A shell reading its program from stdin receives a script. Other commands receive data, with command substitutions visited only when the delimiter permits expansion. `<<-` strips leading tabs from delimiter lines. CRLF and LF both delimit lines. | `test_heredoc_bodies_are_data`, `test_several_heredocs_are_consumed_in_order`, `test_ordinary_subshell_newline_drains_pending_heredoc`, `test_crlf_heredoc_resumes_at_next_command`, `test_unterminated_heredoc_consumes_rest` |
| SL-22 | Literal executable and arguments | Compare the basename after `/` or backslash. Codex accepts `codex`, `codex.exe`, and `codex.cmd` case-insensitively. agy accepts `agy`, `agy.exe`, `agy.cmd`, and `agy.bat`, case-insensitively only in PowerShell. DeepSeek accepts the literal launchers `dsk` and `deepseek`. Keep the matched argument words. Other executable names end the search for that simple command. | `test_literal_program_names_and_arguments`, `test_unresolved_launcher_policy` |
| SL-23 | Stdout attribution | A single direct launch may own stdout across plain list separators and a preceding bare `cd`. A second launch, another command, a wrapper, a control word, a group, a substitution, or a pipeline makes ownership ambiguous. | `test_stdout_ownership` |
| SL-24 | Input and nesting limits | A non-string input gives an empty reading. A nesting limit keeps completed matches, marks the scan incomplete, and makes stdout ownership ambiguous. | `test_non_string_input`, `test_deep_arithmetic_does_not_abort_either_reader` |

A literal launcher passed to `xargs` has an unknown invocation count and marks the scan incomplete.

Open owner questions include further wrapper option spellings, uppercase agy in Bash, stdin redirects into agy, launcher scripts, `time`, `sudo`, and agy's `-o json` spelling. The same applies to Codex `operationId`, failed reply or close-thread calls, and whether help and version invocations count.

Module paths starting with `components/`, `readers/` or `hooks/` below are inside `plugins/llm-fleet/`; test paths start at the repository root. The last column names an acceptance case to implement in the indicated suite.

| ID | Condition | Required behavior | Implementing module | Failing test |
| --- | --- | --- | --- | --- |
| S1-01 | Parent selection | Resolve the engine's session ID to one exact `<configured home>/projects/<slug>/<session>.jsonl` and report unavailable with the reason if the ID is missing, unsafe, absent or ambiguous. | `readers/session_usage.py`, `readers/agents.py` | `tests/test_session_usage.py` - same basename in two projects, missing ID and path traversal |
| S1-02 | Claude main and subagents | Read assistant `message.model` and `message.usage` from the parent and its adjacent `<session>/subagents/agent-*.jsonl`, assigning main or the role from the matching `agent-<id>.meta.json`, with `subagent (role not recorded)` when the sidecar gives no role. | `readers/session_usage.py`, `readers/agents.py` | `tests/test_session_usage.py` - model switch, two web-fetch agents and an agent without metadata |
| S1-03 | Repeated messages | Count each distinct Claude `message.id` once across the parent and its subagents, taking the complete usage copy and the originating role when recoverable, and marking conflicting copies or missing identity incomplete. | `readers/agents.py`, `readers/session_usage.py` | `tests/test_session_usage.py` - repeated content blocks, parent echo, late complete copy and conflicting usage |
| S1-04 | Codex root and children | Match a Codex tool result in the parent to the identical thread ID in a rollout under configured `<Codex home>/sessions/YYYY/MM/DD/rollout-*.jsonl`, then include each descendant whose `parent_thread_id` reaches that root exactly once. | `readers/codex_usage.py` | `tests/test_codex_usage.py` - two roots in the same minute, repeated result, grandchild and cyclic metadata |
| S1-05 | Codex model and counters | Associate each `token_usage_record.payload` with its turn's `turn_context.payload.model`, retaining `input`, `cached_input`, `cache_write`, `output`, `reasoning` and `total` with their recorded scope and counting a call only when the records identify a distinct request. | `readers/codex_usage.py` | `tests/test_codex_usage.py` - model switch, repeated checkpoint, inclusive counters and missing turn context |
| S1-06 | Missing Codex link | Use the exact `operation_id` from every `codex.*` call or successful result to join one invocation. A single consistent thread ID across successful results links it. Treat `task-status`, `task-result` and `close-task` as polls. An empty or failed poll adds no invocation and preserves an established link. Show an observed shell launch or unlinked start as `usage not recorded for this session`. Never infer a rollout link from time, directory, model or command text. | `readers/codex_usage.py`, `readers/shell_launch.py` | `tests/test_codex_usage.py`, `tests/test_shell_launch.py` - a close links a running start, a failed close keeps its link, and an unrelated rollout stays excluded |
| S1-07 | Gemini through agy | Observe agy in shell command position. Count its matched tool-use ID once. Read structured usage only when a single agy launch owns stdout and selects `--output-format json`. A wrapper, substitution or mixed command can establish a launch while leaving usage unrecorded. Keep missing model, calls and token fields labeled `not recorded`. | `readers/agy_usage.py`, `readers/shell_launch.py` | `tests/test_agy_usage.py`, `tests/test_shell_launch.py` - duplicate results, wrapped launches, unrelated JSON and missing usage |
| S1-08 | DeepSeek worker attribution | Read a worker only when the launcher record `fleet-parents/<worker session id>.json` in the configured DeepSeek home, `{"type":"fleet_parent","parent_session_id":"<parent host session id>"}`, matches this parent exactly, counting the worker once by its transcript session ID. | L1 launcher `dsk` (producer), `readers/deepseek_usage.py` (consumer) | `tests/test_deepseek_usage.py` - two simultaneous parents and a repeated marker |
| S1-09 | DeepSeek before L1 | When parent attribution is unavailable, show `parent link unavailable` at the provider level, retain any launch observed in this parent as `usage not recorded`, and exclude every unlinked or foreign worker from its model rows and sums. | `readers/deepseek_usage.py` | `tests/test_deepseek_usage.py` - legacy home with no markers, observed launch with no match, conflicting parents and a worker linked to someone else |
| S1-10 | Token accounting | Show new input, cached reads and output in disjoint buckets, expose cache writes separately when recorded, and retain reasoning and total as detail without double-charging a subset or a cumulative counter. | `readers/session_usage.py`, provider readers | `tests/test_session_usage.py` - inclusive input 100 with 40 cached yields 60 new and 40 cached, reasoning within output contributes once |
| S1-11 | Price per response | Apply the published USD-per-million rates for the serving provider, exact model generation, request-length tier and applicable cache-write lifetime to each billable bucket before summing unrounded request costs. | `readers/session_usage.py`, `readers/agents.py`, existing `readers/rates.py` | `tests/test_session_usage.py` - two requests straddling a tier, reads, five-minute and one-hour writes, unknown generation |
| S1-12 | Evidence gaps | Keep a known run or model visible with `not recorded` for each absent measurement, `model not recorded` for missing identity and `unpriced` for missing applicable rates, preserving explicit numeric zero as zero. | `readers/session_usage.py`, `components/session.ts` | `tests/test_session_usage.py` - missing output beside recorded zero output and an unpriced model |
| S1-13 | Conflicting cost sources | A DeepSeek run with or without a matched API rate uses only its own usage-priced amount or an explicit unknown in the session, band, background card and every containing subtotal. | `readers/agents.py`, `components/session.ts`, `hooks/llm-fleet.ts` | `tests/test_reader_agents.py`, `components/llm-fleet.test.ts` - host $2.61 versus worker $0.044, then repeat without the worker rate |
| S1-14 | Session isolation | Read usage independently of the statusline writer, retain it in the current load keyed to its session ID, and discard foreign or superseded results on engine merges, shared refreshes and reopen. | `readers/session.py`, `components/snapshot.ts`, `components/session.ts`, `hooks/llm-fleet.ts` | `components/llm-fleet.test.ts` - A and B share a fleet reading, B has no payload, A finishes late and neither ledger reaches the store |
| S1-15 | Ledger refresh | When another session supplies the fleet reading, issue a session-only read for the current ID and keep its result outside every shared-store write, including the live-count refresh path. | `readers/snapshot.py`, `hooks/llm-fleet.ts` | `components/llm-fleet.test.ts` - two open panes, only one whole-fleet read, each pane receives its own totals |
| S3-01 | Session card | Draw the session total and `API list price` on the heading, then provider subtotals and rows keyed by provider, model and role with aligned share and cost above a line of calls, new, cached and out tokens. | `components/session.ts`, `components/pane.ts`, `components/layout.ts` | `components/session.test.ts`, `components/pane.test.ts` - one model in two roles, same role across two agents and four provider blocks |
| S3-02 | Share | Draw a model-role's unrounded cost divided by the complete positive session total as its share, showing a bar and a whole percent or `<1%` for a positive share below one percent. | `components/session.ts`, `components/layout.ts` | `components/session.test.ts` - $0.01 of $5.19, a provider with one small row, and a zero denominator |
| S3-03 | Partial readings | An observed launch without attributable usage makes the provider subtotal and session total partial, as does a cut file, unreadable child or unsupported rate tier. Show `at least` the known priced spend or `unavailable` if none was measured. Give the reason and omit share bars and percentages. | `readers/session_usage.py`, `components/session.ts` | `tests/test_session_usage.py`, `components/session.test.ts` - a truncated child, only unpriced calls, and one priced sibling |
| S3-04 | Empty and other reader states | Show `no runs` only when a complete successful check finds neither a linked invocation nor a launch in shell command position. A transcript containing only mentions in arguments, comments, array data or here-document bodies can qualify as empty. A shell nesting limit makes the check incomplete. Distinguish disabled, unconfigured, unavailable, failed and stale readings and date stale figures. | `readers/session_usage.py`, `components/pane.ts`, `components/layout.ts` | `components/pane.test.ts` - healthy empty, ready with missing usage, missing target, malformed file and last good reading after failure |

The session reader returns the parent ID, observation time, provider states and reasons, and rows with model, role, distinct run count, nullable calls and token buckets, known USD, completeness and rate source. The `x2` beside a role counts distinct agents. A tool invocation can contain several model calls. Where an adapter reports only a run aggregate, its counters can be displayed together, but its call count and any price requiring an unknown per-request tier remain unavailable. R1 supplies the Claude tiers and R2 the OpenAI and Gemini cards. Existing rate-card detail distinguishes fetched, dated and table rates. A custom override without a verified published rate cannot produce a figure labeled API list price.

The reader resolves all links inside configured roots and bounds each read. A missing field stays absent through normalization. For an inclusive input counter, subtract the included cached buckets once. Claude supplies separate input, cache-read and cache-creation counters. An inconsistent split stays unknown. The cache-savings figure in `transcript.py` and machine-wide `24h routed` amount never feed this total.

### Worktrees and background sessions

```text
v 5 Worktrees      6                            2 live  2 held  2 unknown
  project-alpha                                                        6
    Could not compare with the base branch
      release-verification                    fix/release-verification
      release-report                          fix/release-report
    Live
      notes-merge-exempt
      promo-pc                                      feat/promo-lane-pc
    Held by a running process
      branch-status-verdict                        defect-class-fixing
    > 1 more

v 6 Background sessions           1 needs you, 1 working, 3 done   $7.64+
  Needs you
    session-name-one                                               failed
      Model unavailable (some-model)
  Working
    session-name-two                                3h39m           $7.64
      Merging PR 91 next, 4 running                  context [##------] 18%
  > 3 done
```

| ID | Condition | Required behavior | Implementing module | Failing test |
| --- | --- | --- | --- | --- |
| U1-01 | Worktree order | Group by exact project root with one title and observed count per root, putting projects with an actionable probe error or decision first and their actionable rows before live, held and quiet rows. | `readers/worktrees.py` (facts), `components/pane.ts` (order) | `components/pane.test.ts` - equal project basenames, unknown root, failed recheck and held checkout |
| U1-02 | Shared reason | Within a project or session state group, print each distinct reason once above its affected rows while preserving individual branch names, questions, differing errors and the action belonging to each row. | `components/pane.ts` | `components/pane.test.ts` - two held for one reason, two different probe failures, identical failure wording on two jobs |
| U1-03 | Session order | Assign failed, error and waiting-for-input sessions to Needs you first, then show working and other live states with their own labels, followed by one initially folded `N done` group of the remaining terminal rows. | `components/pane.ts` (`rosterGroups`) | `components/pane.test.ts` - failed and blocked above working, stopped and cancelled visible with their outcomes on expansion |
| U1-04 | Counts and folds | Count distinct rows before folding or applying the row budget, disclose omitted rows through a counted expansion, and keep a subgroup press local to its session without changing the configured section fold. | `components/pane.ts`, `hooks/llm-fleet.ts` | `components/llm-fleet.test.ts` - expand done and more, refresh, reopen, then open a second session |
| U1-05 | Session figures | Keep elapsed time and spend in stable right-aligned columns, place the recorded next step and labeled context or task fraction beneath them, and mark a partial heading spend with `+` and an explanation of which rows lack cost. | `components/pane.ts`, `components/layout.ts` | `components/layout.test.ts`, `components/pane.test.ts` - mixed ages, unavailable cost, absent denominator and a long-name arrival |
| U1-06 | Whole names | Preserve complete printable masked project, worktree, branch and session names from bounded source records to visible rows, wrapping the name and moving its figures below it when they cannot share a line. | `readers/roster.py`, `readers/jobs.py`, `readers/agents.py`, `components/pane.ts`, `components/layout.ts` | `tests/test_reader_jobs.py`, `plugins/llm-fleet/tests/pane.test.ts` - names longer than the question-text bound and two branches differing only in their final character |
| U1-07 | Row actions | Grouping preserves each row's original attach, reply or copy target and the worktree reader's cleanup refusal whenever merge, archive or holder evidence is unknown. | `components/pane.ts`, `readers/worktrees.py` | `components/pane.test.ts` - equal display names resolve to separate row keys and a held or indeterminate checkout offers no cleanup command |
| U1-08 | Finished worktrees | Fold confirmed merged worktrees without an outstanding decision under a counted heading within their project, keeping actionable preserved or stale rows visible and the original state and reason available on expansion. | `components/pane.ts`, `hooks/llm-fleet.ts` | `components/pane.test.ts` - confirmed merge, checkout with no changes yet and archived unmerged branch in one project |

### Needs-you inbox and provider headroom

```text
Needs you   2
  session-name-one                   failed     Model unavailable (some-model)
  release-verification               unknown    Could not compare with base

Rate-limit headroom                         Remaining   Source
  Claude       5h                                 28%   Host session usage
  Codex        5h                                 64%   Codex rollout
  DeepSeek                                unavailable   No limit source
  Gemini (agy)                            unavailable   No limit source
```

| ID | Condition | Required behavior | Implementing module | Failing test |
| --- | --- | --- | --- | --- |
| U2-01 | Opening the pane | Put Needs you immediately under the title before fleet figures and numbered cards, keeping configured section order, hotkeys, visibility and explicit one-section views intact. | `components/pane.ts`, `components/layout.ts` | `components/pane.test.ts` - an inbox item appears and clears while the Worktrees hotkey keeps its target |
| U2-02 | Inbox membership | Derive the inbox and band's need count from the same current actionable items, deduplicated by source and stable entity or refusal key, with failures before requests for input and a press revealing the originating row. | `components/attention.ts`, `components/band.ts`, `components/pane.ts`, `hooks/llm-fleet.ts` | `components/band.test.ts`, `components/llm-fleet.test.ts`, `components/pane.test.ts` - a job present in two readings, a blocked job, repeated pacer refusal, failing PR, actionable worktree, cleared item, a blocked job that ages past the waiting window between the read and the paint counting on both surfaces together, and a press that opens the item's own section and leaves no filter behind when the view ends |
| U2-03 | Incomplete inbox | Show a source failure with its cause or a stale observation with its age beside the inbox count, reserving `Nothing needs you` for a successful empty reading of participating sources. | `components/attention.ts`, `components/pane.ts` | `components/pane.test.ts` - unavailable roster alongside a live failure, then a healthy empty refresh |
| U2-04 | Claude headroom | For each Claude account window, use the identified Claude engine's `rateLimits[].percentUsed`, then the matching statusline payload's `rate_limits.<window>.used_percentage`, then the configured Claude limits file's `five_hour.percent` or `weekly.percent`, printing the selected source beside the figure. | `readers/session.py`, `components/session.ts` | `tests/test_reader_session.py`, `components/session.test.ts` - conflicting sources, one missing window and a host running DeepSeek |
| U2-05 | Codex headroom | For the configured Codex account, show the newest applicable rollout observation's `event_msg` / `token_count` / `rate_limits.primary` and `.secondary` windows using `used_percent`, `window_minutes` and any recorded `resets_at`, labeled `Codex rollout`. | `readers/session.py` | `tests/test_reader_session.py` - another session of the same account supplies limits but contributes no usage to this session |
| U2-06 | Remaining capacity | Show `100 - usedPercent` only for a finite used percentage in [0,100] with an identified provider and window, date a stale reading, and show `unavailable` for missing evidence including DeepSeek and Gemini (agy), whose usage records supply no limit. | `readers/session.py`, `components/session.ts`, `components/pane.ts` | `components/session.test.ts` - used 0, 72, 100, 101, expired reset, credit balance only and missing provider |
| U2-07 | State color | Resolve each named state through the configured palette once for its dot, word and repeated appearances in the inbox, card and band, with a visible state word on both surfaces. | `components/palette.ts`, `components/layout.ts`, `components/band.ts` | `components/palette.test.ts` - override all four tones and compare the same-state marks across surfaces |
| U2-08 | Width acceptance | At 20, 40 and 100 cells and one cell below, at and above the row's stacking threshold, both surfaces must reproduce each expected masked name from the painted lines in order, without clipping, ellipsis, overflow or split graphemes. A name the layout cuts ends in the cut mark; a line the row asks the host to wrap is shown whole. Width is counted in cells, where a wide glyph fills two and a combining mark none. | `components/layout.ts`, `components/mount.ts` | `components/pane.test.ts` - at 19, 20, 39, 40, 59, 60, 99 and 100 cells on both surfaces, with a long unbroken name, a wide glyph, a name cut inside a wide glyph and a combining mark |
| D1-01 | Standalone drawing | Draw the cards, labels, rails and share bars with Box and Text using only plugin-local modules, binding presses through the host's controls even when external readers or launchers are absent. | `components/layout.ts`, `components/mount.ts`, `hooks/llm-fleet.ts` | `tests/test_plugin_standalone.py`, `plugins/llm-fleet/tests/pane.test.ts` - isolated install with optional homes missing renders both surfaces |

Headroom sits below the inbox in the normal view, outside the numbered section list. A source label belongs to each reported window, including any reset time. The account's quota can be visible even when the parent has no Codex calls. A valid 100% used gives 0% remaining. An absent quota, an expired window or an unknown reset never implies a fresh 100%.

The default tones are failure for failed/error, waiting for input or incomplete data, working for live work and idle for historical rows. Worktrees use the existing state-to-tone map. A held checkout on its own requires no action. The inbox respects existing own-job, visibility and dismissal rules and leaves individual reply and cleanup controls on their source rows.

### Band cost chip

| ID | Condition | Required behavior | Implementing module | Failing test |
| --- | --- | --- | --- | --- |
| B1-01 | Priced session | Show the same session total and precision as the card, labeled with the contributing model and `API list price`, adding `+N models` for other contributing models and `at least` for an incomplete total. | `components/session.ts`, `hooks/llm-fleet.ts` (`sessionSpend`), `components/band.ts` | `components/llm-fleet.test.ts` - `Flash $0.04 API list price`, two providers, same model in two roles and partial pricing |
| B1-02 | No room or no price | Omit the entire cost chip when its complete model, amount and basis cannot fit, when no positive spend is known or when the only amount comes from host cost. | `components/band.ts`, `hooks/llm-fleet.ts` | `components/band.test.ts` - one cell short, positive sub-cent amount, measured zero and host-only cost |

For the illustrated reading the chip reads `Sonnet 5.5 +2 models $5.19 API list price`. The named model has the largest priced contribution across its roles, with ties ordered by provider and model ID. The other band controls retain their existing width priority.

### Configuration and schema

| Key or contract | Type and default | Effect |
| --- | --- | --- |
| `sources.sessionUsage.enabled` | boolean, `true` | Gates session attribution independently of `sources.statusline.enabled`; off performs no attribution reads. |
| `providers[].usageProvider` | optional enum `claude` or `deepseek`, default null | Identifies the transcript format and serving provider for the existing resolved `providers[].home`; a null mapping derives from the provider's `adapter` by the schema's map, so a `claude-code` home counts as `claude`, and an adapter the map does not name stays unconfigured for attribution. |
| `sources.statusline.codexSessions` | existing nullable directory | Reuse the explicitly configured sessions directory for Codex usage and account limits; remove implicit home discovery on these paths and document absent configuration distinctly from a missing directory. |
| `limits.sessionUsageFiles` | positive integer, default 256 | Bounds candidate file inspections per session read across homes, including rollout and worker discovery; the parent transcript's project folder is derived from the payload's working directory and its parents first, so the bound applies to the fallback search; exhausting the bound marks the affected search incomplete and keeps what the search found. |
| Existing source and display keys | unchanged types | Reuse `limits.agentTranscriptBytes` for transcript reads, `limits.jobStateBytes` for sidecars, the existing card/rate maps for pricing, configured statusline paths for Claude limits, and existing section, geometry and theme settings for both surfaces. |
| L1 producer field | `parent_session_id`, nonempty validated host session ID | The launcher writes that record, one file per worker session, beside the transcripts and never inside one; the plugin only reads it, and agy needs no home or launcher change. |

| ID | Condition | Required behavior | Implementing module | Failing test |
| --- | --- | --- | --- | --- |
| D1-02 | Configuration resolution | Resolve the new keys from the canonical schema, treating off as disabled, missing mappings as unconfigured and a configured missing target as unavailable, with bounded local reads and no dependency on personal provider IDs, paths or a separate checkout. | `config/schema.json` and `config/loader.py` inside the plugin | `tests/test_config_loader.py`, `tests/test_plugin_standalone.py` - arbitrary provider alias, relocated homes, no homes and an exceeded file bound |

### Implementation slices

Paths use the module and test roots defined above. Each row owns its listed files. After the schema and result shape settle, the provider readers and screen work can proceed in parallel against fixtures.

| Slice | Files owned | Dependency |
| --- | --- | --- |
| Contract and documentation | Plugin `config/schema.json`, `config/loader.py`; repo `docs/configuration.md`, `docs/pane-design.md`, `tests/test_config_loader.py`, `config/fixtures/session-usage/` | First; exercise the shared fixture through the loader. |
| Claude, DeepSeek and published-rate totals | `readers/session_usage.py`, `readers/agents.py`, `readers/deepseek_usage.py`, `tests/test_session_usage.py`, `tests/test_reader_agents.py`, `tests/test_deepseek_usage.py` | Contract and R1; L1 supplies positive worker linkage, and legacy behavior is testable without L1. |
| Codex | `readers/codex_usage.py`, `tests/test_codex_usage.py` | Contract; R2 for published prices. |
| Gemini (agy) | `readers/agy_usage.py`, `tests/test_agy_usage.py` | Contract; R2 for published prices. |
| Reader assembly and provider limits | `readers/session.py`, `readers/snapshot.py`, `tests/test_reader_session.py`, `tests/test_reader_snapshot.py` | Assemble provider results after their interfaces land; account-limit cases can start from fixtures. |
| Source names | `readers/roster.py`, `readers/jobs.py`, `tests/test_reader_jobs.py` | Independent; the Claude slice owns the matching custom-title change in `agents.py`. |
| Session model, totals and labels | `components/state.ts`, `components/snapshot.ts`, `components/session.ts`, `components/snapshot.test.ts`, `components/session.test.ts` | Contract; use fixture readings before reader assembly. |
| Pane groups, shared geometry and surfaces | `components/pane.ts`, `components/layout.ts`, `components/mount.ts`, `components/palette.ts`; repo `components/{pane,layout,palette}.test.ts`; plugin `tests/{pane,surfaces}.test.ts` | Session model and attention item shape; one writer owns the shared group and width code for U1, U2 and S3. |
| Attention and band | `components/attention.ts`, `components/band.ts`, `components/band.test.ts` | Contract; supply stable source-row targets to the pane and accept the complete cost label. |
| Host integration and installation | `hooks/llm-fleet.ts`, plugin `types/index.d.ts`, repo `components/llm-fleet.test.ts`, `tests/test_plugin_standalone.py`, `public-export/allowlist.txt` | Integrate the slices once, verify the shared-store boundary and render through the installed entry point. |

### Owner questions

None for these six rows. L1 is a launcher dependency with a defined reader contract and a testable pre-L1 display.

## Speaking an alert

A configured synthesizer says each line. The helper
(`readers/alerts.py speak`) runs it once per line inside a directory made for
that call, hands the session a clip, and the session plays the clip and calls
`discard`, which removes the directory. The code is rebuilt from the table
below, one implementing module and one failing test per row.

Anyone who can write the configuration can name any program, so the plugin
judges no program by its name and keeps no list
of shells. Such a list cannot be complete (an 8.3 alias, a copy of `cmd.exe`
under another name, `wsl.exe`, `env`, any interpreter's `-c` or `-e`), and a
partial list reads as a guarantee it does not give. What the plugin does
guarantee is narrower: it puts no shell of its own in front of the command,
except `cmd.exe` for a batch file, which Windows runs no other way, and that
route never puts the line on the line the shell parses.

| ID | Condition | Required behavior | Implementing module | Failing test (suite: cases) |
| --- | --- | --- | --- | --- |
| SP-01 | `speech.enabled` is false | `voices` reports state `off` with a reason naming `speech.enabled`; `speak` starts nothing and answers that reason | `readers/alerts.py` | `tests/test_reader_alerts.py`: `VoicesTests.test_speech_switched_off_is_its_own_state_named_by_the_configuration`, `SpeakTests.test_disabled_speech_runs_nothing` |
| SP-02 | A session reads state `off` | No line is synthesized and no toast is raised at start or on the switch poll; a press on Speak or `/speak on` is answered once with the line naming `speech.enabled` and writes no shared switch | `hooks/llm-fleet.ts`, `components/speech.ts` | `components/llm-fleet.test.ts`: "disabled speech reports speech.enabled and keeps the shared switch off", "/speak on reports speech.enabled without writing the shared switch"; `components/speech.test.ts`: "a machine with speech switched off in its configuration is its own state" |
| SP-03 | Enabled, and the command is null, missing, a directory, or not executable where the platform has an execute bit | `voices` reports `unavailable` naming `speech.command`; a session with speech on toasts it once at start, and turning speech on toasts it | `readers/alerts.py`, `hooks/llm-fleet.ts` | `tests/test_reader_alerts.py`: `VoicesTests.test_each_reason_speech_cannot_run_is_named`, `test_a_directory_is_not_a_synthesizer`, `test_a_command_that_is_not_executable_is_unavailable`; `components/llm-fleet.test.ts`: "startup reports a missing synthesizer once when interactive speech is already on", "turning on speech with a missing synthesizer reports speech.command" |
| SP-04 | `speech.command` is read | It is an argv array or null and a string is refused; the loader resolves the executable against the configuration's folder and expands the path variables; a bare name is looked up only in the absolute PATH entries, and on Windows only the PATHEXT, of the environment the child receives | `config/schema.json`, `config/loader.py`, `readers/runtime.py` | `tests/test_config_loader.py`: fixtures `speech-command-argv`, `speech-command-not-argv`; `tests/test_reader_alerts.py`: `VoicesTests.test_an_executable_path_uses_the_config_directory_and_expands_variables`, `test_a_bare_synthesizer_is_found_on_the_child_path`, `test_speech_ignores_child_path_entries_relative_to_the_session` |
| SP-05 | Any command that is not a Windows batch file | Started directly as `<command...> --out <dir>/synth.wav --voice <voice> -- <line>`, the line one argument; no program is refused or rewritten for its name | `readers/alerts.py` | `tests/test_reader_alerts.py`: `SynthesisCommandTests.test_a_plain_command_takes_the_text_after_a_double_dash`, `test_a_program_is_never_judged_by_its_name` (`/bin/sh synth.sh`, `cmd.exe`, `pwsh` built unchanged on linux, darwin and win32) |
| SP-06 | A voice and a line arrive | The voice must be listed in `speech.voices` and match `[A-Za-z0-9_]{1,64}`; the line has whitespace runs collapsed and is cut to 400 characters; a NUL, an empty line or an unlisted voice is refused before anything starts | `readers/alerts.py` | `tests/test_reader_alerts.py`: `SpeakTests.test_a_voice_outside_the_configuration_is_refused_before_anything_runs`, `test_nothing_to_say_runs_nothing`, `test_a_line_that_starts_with_a_dash_stays_text`, `VoicesTests.test_an_embedded_nul_gets_a_normal_json_reply`, `SynthesisCommandTests.test_synthesis_command_rejects_a_voice_with_argument_syntax` |
| SP-07 | On Windows, the executable's name, read without trailing dots, spaces or an NTFS stream suffix, ends in `.cmd` or `.bat` | Ready when it is a file, with no execute check; started as `"<system>\cmd.exe" /d /v:off /s /c ""<each part>" --out "<clip>" --voice <voice>"`, with the line written to its standard input as UTF-8 and never on that command line | `readers/alerts.py` | `tests/test_reader_alerts.py`: `SynthesisCommandTests.test_a_batch_file_is_started_through_the_command_shell_with_the_text_on_stdin`, `test_batch_detection_ignores_trailing_dots_and_spaces`, `test_windows_batch_stream_suffix_still_routes_speech_to_stdin`, `test_a_batch_file_is_ready_by_its_extension_on_windows`; Windows leg: `BatchSynthesisTests.test_the_text_reaches_a_batch_synthesizer_verbatim_with_no_side_effect` with `deploy & echo pwned %PATH% "q" ^x` verbatim |
| SP-08 | A part of that shell line (the shell's path, a command part, the clip path) holds `%`, `!`, `"`, CR or LF | Refused with a reason naming `speech.command`, and nothing starts; nothing is escaped | `readers/alerts.py` | `tests/test_reader_alerts.py`: `SynthesisCommandTests.test_a_path_the_shell_would_read_is_refused_by_name`, `test_batch_rejects_expansion_and_line_breaks_even_in_fixed_arguments` |
| SP-09 | The batch route needs `cmd.exe` | Its path is `GetSystemDirectoryW` joined with `cmd.exe`, read through ctypes; `SystemRoot`, `SYSTEMROOT` and `COMSPEC` are never read, and a failed call refuses with its reason | `readers/alerts.py` | `tests/test_reader_alerts.py`: `SynthesisCommandTests.test_the_batch_shell_comes_from_the_system_directory_not_the_environment` (a hostile `COMSPEC` and `SystemRoot` change nothing); Windows leg: `WindowsContainmentTests.test_the_system_directory_holds_cmd_exe` |
| SP-10 | The synthesizer starts | Its environment is `child_environment` with the credential variables stripped; standard input is the null device, or a pipe carrying the line on the batch route; standard output and error are the null device, so no descendant holds a pipe the helper waits on | `readers/alerts.py`, `readers/runtime.py` | `tests/test_reader_alerts.py`: `SpeakTests.test_the_synthesizer_never_inherits_a_provider_credential`, `VoicesTests.test_synthesis_gives_children_no_output_pipes_to_hold` |
| SP-11 | A call to `speak` passes SP-01 to SP-09 | One directory is made with `tempfile.mkdtemp(prefix="fleet-speak-", dir=speech.tempDirectory)`, mode 0700; the synthesizer is told `<dir>/synth.wav`, and nothing of the call lives outside that directory | `readers/alerts.py` | `tests/test_reader_alerts.py`: `ClipDirectoryTests.test_each_call_has_its_own_owner_only_directory` |
| SP-12 | The synthesizer exits | A clip is accepted only on exit 0 with `synth.wav` a regular file, not a link, of 1 to 16 MiB; its bytes are read once, written to a new `<dir>/clip.wav` (exclusive create, 0600) and measured from those bytes; `clip.wav` is the path handed back | `readers/alerts.py` | `tests/test_reader_alerts.py`: `SpeakTests.test_each_failure_leaves_no_file_and_names_its_reason` (exit 3, empty, oversized, a link, a hang), `VoiceHoldTests.test_a_clip_is_measured_from_its_own_samples`, `ClipDirectoryTests.test_a_writer_left_running_cannot_change_the_clip_handed_back` |
| SP-13 | A call ends without handing back a clip | The directory is removed before the reply, retried 4 times 50 ms apart; a removal that still fails, `PermissionError` included, is named with its path in the reason and never raised, so the JSON reply is always printed | `readers/alerts.py` | `tests/test_reader_alerts.py`: `ClipDirectoryTests.test_every_refusal_leaves_the_temporary_directory_empty`, `test_a_directory_that_cannot_be_removed_is_named_in_the_reply` (a remove seam raising `PermissionError`) |
| SP-14 | `discard <path>` | Removes the call's whole directory only when the path is `<tempDirectory>/fleet-speak-<suffix>/clip.wav` and the directory is a direct child, a real directory rather than a link or junction, and owned by this user where the platform says; anything else exits 2 and removes nothing. The session calls it after every play attempt | `readers/alerts.py`, `hooks/llm-fleet.ts` | `tests/test_reader_alerts.py`: `DiscardTests.test_a_clip_speak_handed_back_is_removed_with_its_directory`, `test_a_path_outside_a_call_directory_is_refused` (a sibling file, a linked directory, a nested path, another prefix, the temporary directory itself) |
| SP-15 | macOS or Linux, synthesis runs past `timeouts.synthesisMs` | Started with `start_new_session=True`; the group is sent SIGKILL while its leader is still unreaped, so the id cannot have been reused, then the leader is waited on for at most 3 seconds; a refused signal (any `OSError`) or a leader still running reads "took longer than Ns. Its process tree could not be stopped"; the caller's own group is never signaled | `readers/alerts.py` | `tests/test_reader_alerts.py`: `PosixContainmentTests.test_synthesis_timeout_stops_a_descendant_before_it_can_recreate_the_clip`, `test_the_callers_process_group_survives_a_synthesis_timeout`, `test_synthesis_reports_could_not_be_stopped_after_signal_or_wait_failure` (a signal seam raising `PermissionError`, and one doing nothing) |
| SP-16 | Windows, any synthesis | The child starts suspended and joins a job object made for the call with kill-on-close and no breakaway, opened by its id while the helper holds its handle, then its one thread is resumed; a step that fails ends the suspended child through its own handle and refuses as "could not be contained". On timeout the job is terminated and waited on until it holds no process, for at most 3 seconds; the job's handle is closed on every path, so a member left after a successful exit, or after the helper itself is killed, is ended. `taskkill` is never run | `readers/alerts.py` | Windows leg, `tests/test_reader_alerts.py`: `WindowsContainmentTests.test_a_timeout_ends_every_descendant`, `test_a_descendant_cannot_break_away`, `test_a_bystander_process_survives_a_timeout`, `test_a_descendant_left_after_success_is_ended`, `test_killing_the_helper_ends_the_synthesizer_tree`, `test_a_job_that_cannot_be_joined_refuses_and_leaves_nothing_running` (a join seam that fails) |
| SP-17 | Any wait inside `speak` | Each is bounded: synthesis by `timeouts.synthesisMs`, a stop by 3 seconds, the voice by 60 seconds with its lock tried without blocking until then, and no `Popen` context manager, whose exit waits without a limit. `voices` reports `speakMs`, the sum of those bounds and the cleanup, and the session waits that long for `speak` rather than ending a helper still inside its bounds | `readers/alerts.py`, `hooks/llm-fleet.ts` | `tests/test_reader_alerts.py`: `VoiceHoldTests.test_a_voice_lock_held_by_a_stopped_process_gives_up_within_the_wait`, `test_a_clip_that_waits_too_long_gives_up_and_takes_nothing`; `components/llm-fleet.test.ts`: "speak waits as long as the helper's stated bound" |
| SP-18 | Two sessions have a clip at once | The voice is held in `voice.json` until the clip's end plus 0.4 seconds; a hold that does not read, or one dated more than 600 seconds ahead, is ignored; a clip that would wait past 60 seconds is dropped and its directory removed | `readers/alerts.py` | `tests/test_reader_alerts.py`: `VoiceHoldTests.test_sessions_speaking_at_once_take_turns_and_never_overlap`, `test_a_hold_that_is_unreadable_or_dated_ahead_does_not_stop_the_voice`, `SpeakTests.test_speak_while_another_session_holds_the_voice_too_long_leaves_no_file` |
| SP-19 | What a person installing the plugin reads | The README's programs table names `cmd.exe` for a Windows batch synthesizer with the line on standard input and names no `taskkill` among the speech rows; the reader-cleanup row names `taskkill.exe` and says it stops a reader command and its descendants, so the table still names every fixed program the plugin runs; its environment paragraph names `PATHEXT` and no `SystemRoot` or `COMSPEC`; `docs/configuration.md` states the same `speech.command` contract | `plugins/llm-fleet/README.md`, `docs/configuration.md` | `tests/test_directory_rules.py`: `test_the_program_table_discloses_windows_batch_speech`, `test_the_readme_names_no_speech_variable_it_does_not_read` |

Not guaranteed on any platform:

- A program that evaluates its arguments (a shell with `-c`, an interpreter
  with `-c` or `-e`, `cmd.exe`, PowerShell, `wsl.exe`) runs the alert line as
  code when configured as `speech.command`. The plugin does not detect one.
- Outside Windows batch files, the line travels as a command argument. Other
  local users who can read process arguments can see it while the synthesizer
  runs.
- A file a descendant writes outside the call's directory is not removed, and a
  directory left by a session that ended between `speak` and `discard` stays
  until the system clears its temporary folder.

Not guaranteed on macOS and Linux: a descendant that leaves the group (`setsid`,
`setpgid`, a daemon, a service manager) is not stopped on timeout; members
still running after a successful exit are not signaled, because the group's id
is no longer held once its leader is reaped; and if the helper itself is
killed, the group runs on. None of them can change the clip handed back.

Not guaranteed on Windows: a process started for the synthesizer by something
outside the job (a service, a COM server, the task scheduler, WMI, or a Linux
process inside WSL) is not stopped; a program whose argument parser differs
from the Microsoft C runtime may split the argv route's line differently; where
the host refuses a nested job, speech refuses rather than runs uncontained; and
on a Python release that does not apply `mkdtemp`'s owner-only mode on Windows,
the call's directory takes the permissions of `speech.tempDirectory`.

Every stub synthesizer in these suites is a Python file started as
`[sys.executable, stub]`, never a shebang script, so the POSIX and Windows legs
run the same cases (TEST-21); a case skips only where its path cannot occur on
that platform, with the reason stated.

## Shared rendering

The same structure must render on terminal and desktop, which is why shared
components are built from Box and Text. Box owns flow, spacing, flex sizing, and the
right slot. Text owns titles, metadata, state labels, and the slim bar's cells.
Do not use Raster or Image: they are terminal-only in the inspected declarations.
A bar, a history strip and a tile also carry a vector drawing of themselves,
built from the same counts and words. The mount draws it as an Svg on a surface
that draws vectors, in the slot the cells take, and the terminal keeps the cells.
The layout never asks for an Svg itself. Interaction adapters may use the common
Button, Input, and Link components around the shared layout without changing its
structure.

A row that holds more than its two lines says so on its figures: a press there
opens the rest of what the row knows, in dim lines under it, and the same press
closes it. The band's figures and the item it leads with are presses too: a
figure opens the pane narrowed to the state it counted, and the item opens the
pane where the row it names is drawn.

A row that offers something is pressed on its title. A background job's title
copies the line that opens it, `CLAUDE_CONFIG_DIR=<home> claude attach <id>`,
quoted for a POSIX shell by the reader that knows the home; a worktree's copies
its cleanup line or says why it has none, and one the reader could offer no
safe line for draws the reader's note to do it by hand on its next-step line,
with no press; the skills section's scan line copies
the report command when one is configured and says so when not. A copy says so
in a toast for `alerts.copyToastMs`. A pull request's title is a Link to its
page, an OSC 8 span on the terminal, on its chip when the row is failing. A
waiting job draws the reply it suggests and, where the surface draws a field
(terminal, desktop, editor), an Input that sends what was typed, exactly as
typed, or the suggestion for a blank field, to the job's own session once the
job is asked again what it asks now. A reply longer than `pane.replyMaxChars` is
refused with a toast that names the limit, never cut. The phone draws no field,
so there the suggestion is the control and a press copies it. The last
`pane.repliedLimit` replies are kept in the store every session reads, each by
its job, its session and the hash of the whole question, so a job answered from
one pane is not offered the field again in any until it asks something new. A
reply the machine recorded as sent reads as replied in every pane; one on its
way reads so, with no field; and one on its way past `pane.replyPendingSeconds`
reads "your reply may not have been sent", with a Send again press that clears
it and offers the field. A reply whose record is there but does not read
reads "this reply's record could not be read" in every pane, with no field and
a press that clears only that record and then offers the field. When the helper refuses replies for the whole machine,
each waiting row reads "replies are paused" with the masked reason: too many held
replies offers Clear answered replies and no field, and a lock it will not use
names its fix and keeps the field for the retry. Every toast is
masked as the pane masks; the clipboard gets the real line.

Use error for failures, warning for input or incomplete data, success for working
or passed states with labels, accent for measured activity, and subtle for idle
or historical metadata. Config owns the palette. Render tests must cover both
surfaces, narrow widths, long names, zero totals, early stops, failed full counts,
source errors, stale data, collapsed groups, and healthy empty results.

## Masking names

Every name, title, question and message a surface draws is masked first: by the
reader in Python (`readers/runtime.py`) and again by the surface in TypeScript
(`components/mask.ts`), because some text reaches a surface without passing a
reader, such as the statusline's project, read from the host's working
directory. The two must print the same text for the same input, so one design
governs both and `config/fixtures/masking.json` pins it for both suites.

Masking finds spans to hide; it never chains rewrites. Every rule reads the same
classified text and reports the spans it would hide, and the union of those spans
is what is hidden. No rule reads another rule's output, so the order of the rule
table cannot change what is shown, and a rule that hides part of a longer
credential cannot leave the rest of it readable. An invisible character can join
two words or separate them, so both readings are searched and a credential found
in either is hidden. The display shows the joined reading.

The order of operations, each step on the result of the one before:

1. Bound the raw input (NM-1).
2. Classify each character (NM-2).
3. Build the joined and the split readings (NM-3).
4. Collect every rule's spans on both readings (NM-4, NM-6, NM-7) and the window-edge span (NM-8).
5. Merge the spans and print one `[masked]` for each merged span (NM-5).
6. Cut to the display limit (NM-9).

A test marked "fails today" was run against the current code with that input and
printed what the row forbids; "new" means the test does not exist yet.

| ID | Condition | Required behavior | Module | Test that proves it |
| --- | --- | --- | --- | --- |
| NM-1 | Any input | Read at most the display limit plus 16384 code points of the raw input, counted before any character is removed. A value that is not a string, or an empty one, prints as the empty string. `mask(value, limit)` takes the same limit as `clean_name(value, limit)`; a caller with no configured limit passes the schema default of `limits.nameCharacters`. | `runtime.py` `clean_name`; `mask.ts` `mask` | Python `test_inspection_ends_at_the_raw_lookahead_boundary` (holds); TypeScript `mask reads no further than the window` (new; `mask` reads the whole input today) |
| NM-2 | Each character inside the bound | Whitespace (general categories Zs, Zl and Zp, and U+0009 to U+000D, U+001C to U+001F and U+0085) becomes one space each, never collapsed, so masked text is one line. Characters in categories Cc, Cf, Cs, Co and Cn, and every Default_Ignorable_Code_Point, are removed. Every other character is kept as it is. | both | Corpus `tab separators read as spaces`: password, two tabs, sample9pass prints `password  [masked]` (fails today in TypeScript, which keeps the tabs); corpus `one case per character class`: U+00A0, U+2028, U+200B, U+200D, U+FEFF, U+00AD, U+202E, U+034F, U+3164, U+FE0F, U+E0041, U+E000 and U+0378 (new) |
| NM-3 | A removed character sat between kept text | Two readings of the classified text: joined, with removed characters deleted, which is the text displayed; and split, where each run of removed characters between two kept non-space characters reads as one space. Every rule runs on both readings. | both | Corpus `zero width between label and value`: password U+200B sample9pass prints `password[masked]` (fails today: Python prints passwordsample9pass, TypeScript prints it with the U+200B kept); `zero width inside a label`: pass U+200B word=sample9pass prints `[masked]` (fails today in TypeScript); `zero width inside a value`: token=abc U+200B def12345 prints `[masked]` (fails today in TypeScript) |
| NM-4 | The rules run | Each rule reports the spans it hides on a reading. No rule reads text another rule produced, and every order of the rule table prints the same result. | both, with the rule table reachable through a parameter so a test can reorder it | Corpus `token: org_1-FAKESECRETTAIL99`, `api_key=loc_x.SAMPLESECRET123`, `secret=MID-12345678zzFAKESECRET` and `access_key=acct-1234567FAKETAIL` each print `[masked]` (all fail today in both; the first prints `token: [masked]-FAKESECRETTAIL99`); Python and TypeScript `rule order changes nothing`, the corpus under the reversed table (new) |
| NM-5 | Spans are collected | Map each span to positions in the joined reading, merge spans that overlap or touch, and print one `[masked]` for each merged span. Each edge of a hidden span counts as a boundary for every rule on both original readings, including when a newly hidden span exposes another match, and a display cut that creates a boundary hides any match in the clipped prefix. Text outside every span prints exactly as classified. | both | Corpus `identifier inside key material`: token=org_123456789 prints `[masked]` (fails today in both, which print `token=[masked]`); corpus `ordinary spacing` (holds) |
| NM-6 | A rule matches | A credentialed URL hides its user and password between `://` and `@`. A vendor key prefix, a GitHub token, an AWS key, an organization identifier and a location identifier hide the whole match. A merchant identifier and an account number hide the label with its digits. A sign-in with a separator hides the label, the separator and the value up to the next space; a sign-in without one hides the value only. Key material hides the label, the separator and the value of NM-7. A PEM private-key block hides from its header to its footer, or to the end of the text when the footer is missing. | both | The existing corpus cases (hold), each naming the rule ids it fires under NM-10 |
| NM-7 | A key-material value is judged | The value starts after the separator and at most one opening quote or bracket, and ends at the first character that is not an ASCII letter, a digit, or one of plus, slash, underscore, equals, dot and hyphen. The material test (eight or more characters, holding a digit, a symbol, or both cases) is applied to that run, so trailing punctuation neither saves the value nor is hidden with it. | both | Corpus `key before a comma`: token=fixture12345, prints `[masked],` (fails today in both); corpus `quoted key`: api_key, an equals sign, then fixture12345 in double quotes prints `[masked]` and the closing quote (fails today in both) |
| NM-8 | The bound cut the input | The last run of non-space characters before the cut is hidden, because a value cut short can fail a value test it would pass whole. Text past the bound is never displayed. | both | Python `test_value_cut_by_the_window_is_hidden` and TypeScript `a value cut by the window is hidden`: a label and value straddling the bound behind removed padding (new) |
| NM-9 | Masked text is displayed | Cut to the limit in code points after masking, never before. A cut may end inside `[masked]`, never inside a hidden value. | both | Python `test_credential_is_masked_before_the_display_cut` (holds); TypeScript `mask cuts by code point after masking`, with an astral character before the cut (new; `mask` does not cut today) |
| NM-10 | The two languages | For every corpus case at its limit (1024 unless the case names one), `clean_name` and `mask` print identical text and fire the same rule ids, listed in table order. Both tables hold the same ids, and each id has a corpus case that fires it and a near miss that leaves the text unchanged. Python reports its rule ids, as TypeScript does. | both, and `config/fixtures/masking.json` with a `fired` field per case | Python and TypeScript `every rule has a firing case and a near miss`, and the `fired` field checked by both (new; the corpus names no rule ids and Python reports none today) |
| NM-11 | Text reaches a surface | Every TypeScript surface that draws session text masks it itself and assumes nothing about a reader: pane rows, statusline slots including the project from the working directory, the band, alerts, toasts and notifications. Masking is idempotent: `mask` of what `clean_name` printed prints it unchanged, and `[masked]` fires no rule. | `mask.ts`; callers `pane.ts`, `statusline.ts`, `band.ts`, `alerts.ts`, `hooks/llm-fleet.ts` | TypeScript corpus check that `mask(expected)` equals `expected` (new); statusline `a project read from the working directory is masked`, a project holding U+200B between a label and its value (new; fails with NM-3 today) |
| NM-12 | Time | Masking is linear in the bounded window. No pattern nests unbounded quantifiers or lets two unbounded parts compete for the same characters, the PEM label is at most 40 characters, and merging sorts at most one span per match. | both | Python and TypeScript `adversarial input at the full window finishes within one second`: repeated PEM headers, repeated labels with no separator, one long material run (new); a check over each table that refuses a nested unbounded quantifier (new) |
| NM-13 | What fired is reported | Rules are named by id, never counted, and the hidden text is never repeated. | both | TypeScript `what fired is named rather than counted` and `a hidden value is replaced, never repeated` (hold); Python counterparts (new) |

Not guaranteed:

- A credential no rule describes: an unlabeled high-entropy string, a web token,
  a vendor key outside the listed prefixes, an email address, a host or an IP.
- Look-alike letters from another script, fullwidth and other compatibility
  forms (NMQ-3), text written in reverse, and a credential spelled across words.
- A credential whose closing context, such as a URL's `@`, lies more than 16384
  code points past the display limit.
- Identical treatment of a character whose general category differs between the
  Unicode tables of the Python and Node runtimes in use.
- Anything that is not drawn: the clipboard gets the real line by design, and
  text a surface stores without drawing is outside this section.
- The secret-shield mod's thresholds, which stay unresolved in
  `docs/configuration.md`.

Owner questions, answered 2026-12-01 for 0.4.34:

- V5 (speech): a spoken line travels as one command argument, so another
  local user on the same machine can read it in the process list. Kept: SP-05
  starts every non-batch synthesizer that way, and moving the line to standard
  input would make every configured synthesizer accept it there. The exposure is
  a same-user-or-host read of a line the pane already draws in clear, and the
  release record names it. Revisit if the machine ever has a second interactive
  user.
- N2 (names): of the eight shapes the 2026-11-26 re-review listed, the
  three widenings it recommended (a JSON key and value pair, an environment
  label with a prefix and an underscore, a bare sign-in value without a digit)
  are deferred to 0.4.35, because each widens what the pane withholds and the
  question is a product choice rather than a defect. The decimal and prefix gaps
  it named against `github_pat_` and `sk_live_` are the same verdict. Answered
  here so the row can close; nothing in 0.4.34 changes what is withheld.
- U3 (pull requests): the section was called bad twice on 2026-11-05 with
  no reason given, and a review on 2026-12-01 found no defect against its design
  rows. Closed without a change; a fresh complaint opens a new row with its
  reason.

Questions still open:

- NMQ-1: Under NM-4 and NM-6 a sign-in label inside a URL's user part hides to
  the next space, so the corpus URL with a `login=` user name at
  `example.invalid` prints `https://[masked]` and loses its host. Accept that, or
  keep the host by ending a value at the URL's `@`? This holds that corpus case.
- NMQ-2: An identifier inside a longer unlabeled token, `deploy-org_1-FAKETAIL99`,
  prints `deploy-[masked]-FAKETAIL99`. Hide the whole token? It is safer, and it
  costs readable branch and worktree names.
- NMQ-3: Add a third reading folded to compatibility forms, for detection only
  with the display unchanged? It costs a third pass and a parity risk between the
  two runtimes' normalization tables.
- NMQ-4: NM-2 removes U+200D, the variation selectors and private-use
  characters, which splits joined emoji and drops icon-font glyphs. Python does
  this today; the TypeScript-only paths start doing it. Keep them in the joined
  reading, between two pictographs or as private-use glyphs, while the split
  reading still treats them as separators?
