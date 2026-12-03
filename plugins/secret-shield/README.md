# Secret Shield

Secret Shield masks stored values and recognized credential formats in Claude Code prompts, tool results, attachments, and appended text. A placeholder such as `[secret:stored-value]` identifies the kind of match without revealing the credential or its source.

## Install

```
/plugin install secret-shield --marketplace doricstack/llm-fleet
```

In your Fleet configuration file, set `mods.secretShield.enabled` to `true`. The default is off. Restart the session after changing settings. The shield uses `FLEET_CONFIG` when set. Otherwise it uses the first resolvable default under `XDG_CONFIG_HOME`, `APPDATA`, or `HOME`, as defined in the [configuration reference](../../docs/configuration.md#secret-shield). You can install the shield on its own.

```json
{
  "mods": {
    "secretShield": {
      "enabled": true,
      "storePaths": ["local-settings.json"],
      "minimumLengths": 6
    }
  }
}
```

The minimum length for collected values defaults to six characters. For recognized database URLs, the shield masks the password through the character before `@`, including single and double quotes and one-character passwords. A candidate ending in a closing quote with no following `@` stays unchanged. Recognized token formats retain their format-specific rules. If the shield withholds text, check the interpreter, config file, and configured sources. Collection retries on a later hook call after the retry interval. If you saw a masked value in a display, leave the original credential in its store.

## Hooks

| Hook | What it does |
| --- | --- |
| `tool.call` | Checks results and context. Refuses file edits and shell commands that meet the placeholder rules below. |
| `prompt.submit` | Masks credentials before forwarding a prompt. Drops the prompt when collection fails. |
| `prompt.mention` | Checks a mentioned file before attaching it and refuses it when it contains a credential or cannot be checked. |
| `prompt.attachment` | Masks attachment text before and after forwarding it. Withholds text when collection fails. |
| `session.append` | Masks appended text and text in tool-result blocks. Replaces unchecked text with a fixed status message. |

The shield handles text at these hooks. Images, arbitrary re-encodings, host-pinned tool input blocks, and storage outside these hooks are outside its coverage. Files outside the configured sources are checked against known values and recognized credential formats.

For a Read or shell command that names a credential store, the shield compares the returned content with the complete file contents used to collect values. For a native text Read it uses the file content before the host adds line numbers. It withholds a changed file, a partial read or shell output that differs from the collected text. A verified result contains only the checked text.

## Placeholder rules

Write, Edit, MultiEdit and NotebookEdit are blocked before execution when their new text contains a placeholder and either the supplied path or its resolved destination names a credential file. The shield uses host `fs.stat` with `resolve: true`. For a new file, it checks the name under the resolved parent directory. It blocks the write if it cannot resolve the destination. The host exposes no file identity for detecting an unrelated hard-link name. Bash and PowerShell are blocked whenever the command text contains a placeholder, even in a read-only search, a print statement or a commit message. Use the Grep tool to search for a literal placeholder. A label inside `[secret:...]` must contain 1 to 64 ASCII letters, digits, dots, underscores or hyphens.

The check sees the text supplied to the tool. It cannot see a placeholder assembled or decoded during execution, one inside a file a command copies or runs, writes through other tools (including MCP), a process that was already running, or input the host pins.

## Programs it runs

| Program | Arguments | Purpose |
| --- | --- | --- |
| `/usr/bin/python3` or `FLEET_SHIELD_PYTHON` | `-I -B <plugin root>/bin/secret_values.py --settings` | Reads the Fleet config and returns shield settings. |
| `/usr/bin/python3` or `FLEET_SHIELD_PYTHON` | `-I -B <plugin root>/bin/secret_values.py --collect [--also FILE ...]` | Collects credential values into the local hook process. |

The collector requires Python 3.9 or newer. On macOS and Linux, check
`/usr/bin/python3 --version`. If that interpreter is missing or older than
3.9, set `FLEET_SHIELD_PYTHON` to the absolute path of a suitable interpreter.
On Windows this setting is required and must give a
drive-rooted path to a Python executable, such as `C:\Program Files\Python313\python.exe`.
An invalid path or a failed launch causes the shield to withhold text. The
shield does not search PATH or the session directory.

## Files and environment

Relative entries in `storePaths` resolve from the configuration file's directory. A leading tilde in a configured path causes the shield to withhold text. Use an absolute path, a path relative to the config, or a supported variable such as `$HOME`.

The shield reads the bundled projection of the Fleet schema, your Fleet config file, and the files selected by `storePaths` and `projectRoots`. The project walk looks for dotenv files with local or production-local suffixes. The shield also collects credential files named by file tools, prompt mentions, and literal Bash or PowerShell arguments. It expands home-relative paths using `HOME`, with `USERPROFILE` as the Windows fallback. The shield checks literal shell arguments after quote removal. It withholds the result when a relative path, a glob that can match a store name, or shell syntax such as a Bash escape leaves the store location uncertain. Source globs, quoted search patterns and ordinary build cleanup still run. It follows linked project directories within the configured depth limit and skips inaccessible discovered children. A malformed discovered dotenv file or an unreadable configured store causes the shield to withhold text. Named stores can use dotenv, AWS or PyPI INI, netrc, npmrc, Git credential URL, pgpass, or JSON formats. The shield withholds a nonempty named store when it cannot identify credentials. This includes YAML kubeconfigs. The collector checks credential-like environment names and extracts credentials from URL passwords and query parameters.

## Where the data goes

The collector sends values through the local process pipe to the hook. The shield keeps values in session memory for masking, including values removed from a store after an earlier read. It makes no network calls, writes no files, and uses fixed error and toast text. On a failed collection, the shield withholds text until a complete collection succeeds.
