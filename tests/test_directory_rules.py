#!/usr/bin/env python3
"""The plugin passes the directory's source reading, which `claude plugin validate` does not run.

The directory reads the hooks module as written. Once the module names the
first parameter of `register` (`on`) and a hook's parameters (`$`, the event and
`next`), it reads those names as the same thing everywhere in the file, so a
local variable or a parameter elsewhere that reuses one is a blocking finding:
the directory cannot tell that use from a registration or a capability call. A
reused event or `next` name also keeps a `command.run` hook from reading as one
that passes its event on, which holds the version for review.

The README is the listing's description and the place every policy hold is
answered, so it names each script the plugin starts and each fixed program the
readers run; a script added to the entry table without a line there fails here.
"""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

from test_plugin_contract import code_positions


ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "plugins" / "llm-fleet"
SHIELD = ROOT / "plugins" / "secret-shield"
HOOKS = PLUGIN / "hooks" / "llm-fleet.ts"
README = PLUGIN / "README.md"
ENTRIES = PLUGIN / "components" / "entries.ts"
REGISTER = re.compile(r"export const register: Register = \((?P<on>\w+)\s*[,)]")
HOOK = re.compile(r"\bon\(\s*\"[\w.]+\"\s*,(?:\s*\{[^}]*\}\s*,)?\s*async\s*\((?P<params>[^)]*)\)\s*=>")
GUARD = re.compile(r"\}\)\.catch\(\((?P<params>[^()]*)\)\s*=>")
DECLARED = re.compile(r"\b(?:const|let|var)\s+(?P<name>[\w$]+)\b")
DESTRUCTURED = re.compile(r"\b(?:const|let|var)\s*[\[{](?P<names>[^\]}=]*)[\]}]")
SIGNATURE = re.compile(r"\bfunction\s*[\w$]*\s*\((?P<params>[^)]*)\)")
ARROW = re.compile(r"\((?P<params>[^()]*)\)\s*(?::[ \t]*[^=\r\n]+)?=>")
ENTRY = re.compile(r"^\s+\w+:\s*\"(?P<path>(?:readers|bin)/\w+\.py)\",$", re.MULTILINE)
FIXED_PROGRAMS = ("claude", "ps", "git", "lsof", "gh", "tmux", "cmd.exe")
PRIVACY_URL = "https://doricstack.com/privacy"
# The README states the module's call list as the listing's answer to what the
# mod touches, so a member added to the module without a line there is a claim
# the directory reads as untrue. Everything the engine hands over counts, call
# or property; a bracket lookup or a name taken off the engine would read past
# this, so the module is refused those forms.
NAME = re.compile(r"\$\.(?P<group>[A-Za-z0-9_]+)\.(?P<method>[A-Za-z0-9_]+)")
CALL_SECTION = re.compile(r"^### Calls from Claude Code$(?P<body>.*?)(?=^### |\Z)",
                          re.MULTILINE | re.DOTALL)
TS_IMPORT = re.compile(r"""(?:\bfrom\s*|^\s*import\s*)['"](?P<spec>\.{1,2}/[^'"\n]+\.ts)['"]""",
                       re.MULTILINE)
BRACKET = re.compile(r"\$\s*\[|\$\.\s*$|(?:const|let|var)\s*\{[^}]*\}\s*=\s*\$")


def calls_in(text: str, pattern: re.Pattern[str] = NAME) -> set[str]:
    return {"$." + found.group("group") + "." + found.group("method")
            for found in pattern.finditer(text)}


def code_only(text: str) -> str:
    """The source with comments, strings and template text blanked to spaces."""
    code, _ = code_positions(text)
    return "".join(char if code[index] or char == "\n" else " " for index, char in enumerate(text))


def names_in(params: str) -> list[str]:
    """The plain parameter names in a parameter list, types and defaults dropped."""
    names = []
    for part in params.split(","):
        name = part.split(":")[0].split("=")[0].strip().rstrip("?")
        if name:
            names.append(name)
    return names


def reserved_names(source: str) -> set[str]:
    """The names the directory reads as `on`, `$`, an event or `next` in this module."""
    found = REGISTER.search(source)
    names = {found.group("on")} if found else set()
    for hook in HOOK.finditer(source):
        names.update(names_in(hook.group("params")))
    return names


def reuses(source: str) -> list[str]:
    """Each place the module gives a reserved name to something other than a hook's own parameter."""
    # Blanking keeps every position, so a hook found in the source sits at the
    # same place in the code; the hooks are read from the source because their
    # event names are strings.
    code = code_only(source)
    reserved = reserved_names(source)
    hook_lists = {match.start("params") for match in HOOK.finditer(source)}
    hook_lists.update(match.start("params") for match in GUARD.finditer(source))
    register = REGISTER.search(source)
    found = []
    for match in DECLARED.finditer(code):
        if match.group("name") in reserved:
            found.append("{0}: declares {1}".format(code.count("\n", 0, match.start()) + 1, match.group("name")))
    for match in DESTRUCTURED.finditer(code):
        for name in names_in(match.group("names")):
            if name in reserved:
                found.append("{0}: destructures {1}".format(code.count("\n", 0, match.start()) + 1, name))
    for pattern in (SIGNATURE, ARROW):
        for match in pattern.finditer(code):
            if match.start("params") in hook_lists:
                continue
            if register is not None and match.start() <= register.end() <= match.end():
                continue
            for name in names_in(match.group("params")):
                # A top-level helper takes the engine whole as `$`, which the directory allows.
                if name in reserved and name != "$":
                    found.append("{0}: takes {1} as a parameter".format(
                        code.count("\n", 0, match.start()) + 1, name))
    return found


class ReservedNameReading(unittest.TestCase):
    """The reading itself, on small modules with a known answer."""

    MODULE = (
        'export const register: Register = (on, options) => {\n'
        '  on("session.start", async ($, event, next) => {\n'
        '    return next(event);\n'
        '  });\n'
        '};\n'
    )

    def test_a_clean_module_reuses_nothing(self):
        self.assertEqual(reuses(self.MODULE), [])

    def test_a_local_named_on_is_found(self):
        source = "function flip(state) {\n  const on = state.on;\n  return !on;\n}\n" + self.MODULE
        self.assertEqual(reuses(source), ["2: declares on"])

    def test_a_parameter_named_next_is_found(self):
        source = "function step(next: number) {\n  return next;\n}\n" + self.MODULE
        self.assertEqual(reuses(source), ["1: takes next as a parameter"])

    def test_a_loop_variable_named_event_is_found(self):
        source = "function all(list) {\n  for (const event of list) {}\n}\n" + self.MODULE
        self.assertEqual(reuses(source), ["2: declares event"])

    def test_a_destructured_name_is_found(self):
        source = "function pick(pair) {\n  const { on, off } = pair;\n}\n" + self.MODULE
        self.assertEqual(reuses(source), ["2: destructures on"])

    def test_names_in_comments_and_strings_are_not_code(self):
        source = '// const on = 1\nconst said = "const next = 2";\n' + self.MODULE
        self.assertEqual(reuses(source), [])

    def test_one_argument_registration_reserves_on_and_allows_its_guard(self):
        source = self.MODULE.replace("(on, options)", "(on)").replace(
            "  });", '  }).catch(($, event, next) => next(event));')
        self.assertEqual(reserved_names(source), {"on", "$", "event", "next"})
        self.assertEqual(reuses(source), [])
        self.assertEqual(reuses("const on = 1;\n" + source), ["1: declares on"])

    def test_a_helper_taking_the_engine_as_dollar_is_allowed(self):
        source = "async function look($: Engine, state: State) {\n  return state;\n}\n" + self.MODULE
        self.assertEqual(reuses(source), [])


class FleetDirectoryRules(unittest.TestCase):
    """The plugin as it ships."""

    def test_the_hooks_module_reuses_no_reserved_name(self):
        self.assertEqual(reuses(HOOKS.read_text(encoding="utf-8")), [])

    def test_the_reserved_names_were_read(self):
        # A reading that found no names would pass every module, so it must find these.
        self.assertTrue({"on", "$", "event", "next"} <= reserved_names(HOOKS.read_text(encoding="utf-8")))

    def test_the_readme_names_every_script_the_plugin_starts(self):
        readme = README.read_text(encoding="utf-8")
        scripts = ENTRY.findall(ENTRIES.read_text(encoding="utf-8"))
        self.assertTrue(scripts)
        missing = [script for script in scripts if "`" + script + "`" not in readme]
        self.assertEqual(missing, [])

    def test_the_readme_names_every_fixed_program(self):
        readme = README.read_text(encoding="utf-8")
        missing = [program for program in FIXED_PROGRAMS if "`" + program not in readme]
        self.assertEqual(missing, [])

    def test_the_program_table_discloses_windows_batch_speech(self):
        readme = README.read_text(encoding="utf-8")
        self.assertRegex(readme, r"(?m)^\| `cmd\.exe` \|.*Windows.*standard input")
        speech_row = next(line for line in readme.splitlines() if line.startswith("| `cmd.exe` "))
        self.assertNotIn("taskkill", speech_row.lower())
        stopping = [line for line in readme.splitlines()
                    if line.startswith("| ") and "taskkill" in line.lower()]
        self.assertEqual(len(stopping), 1, "the table names the one program that stops a reader")
        self.assertIn("reader", stopping[0].lower())

    def test_the_readme_names_no_speech_variable_it_does_not_read(self):
        readme = README.read_text(encoding="utf-8")
        environment = next(line for line in readme.splitlines()
                           if line.startswith("The hooks module reads terminal identity only"))
        self.assertIn("`PATHEXT`", environment)
        for variable in ("SystemRoot", "COMSPEC"):
            with self.subTest(variable=variable):
                self.assertNotIn(variable.casefold(), environment.casefold())

    def test_batch_speech_docs_keep_untrusted_text_out_of_command_expansion(self):
        for path in (README, ROOT / "docs" / "configuration.md"):
            with self.subTest(path=path):
                document = path.read_text(encoding="utf-8")
                self.assertIn("`set /p`", document)
                self.assertIn("`%LINE%`", document)
                self.assertIn("command injection", document)
                self.assertIn('"%~dp0synth.exe" %*', document)

    def test_the_readme_says_nothing_leaves_the_machine(self):
        self.assertIn("Nothing about you or your sessions leaves your machine through the plugin.",
                      README.read_text(encoding="utf-8"))

    def test_the_readme_discloses_the_rate_card_fetch_and_its_switch(self):
        # The one request the plugin makes of its own is named, with what it
        # sends and the setting that stops it, so nobody learns of it from a
        # firewall prompt.
        readme = README.read_text(encoding="utf-8")
        self.assertIn("one network request of its own", readme)
        self.assertIn("`sources.rates.enabled: false` turns it off", readme)
        self.assertIn("`records/rate-cards.json`", readme)

    def test_the_listing_links_are_https_pages(self):
        # The submit form warns without a privacy policy, and the listing reads
        # these three from the manifest alone.
        manifest = json.loads((PLUGIN / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))
        for key in ("privacyPolicyUrl", "documentationUrl", "supportUrl"):
            self.assertRegex(manifest.get(key, ""), r"^https://[^\s]+$", key)
        self.assertEqual(manifest["privacyPolicyUrl"], PRIVACY_URL)

    def test_the_readme_links_the_privacy_policy(self):
        readme = README.read_text(encoding="utf-8")
        self.assertRegex(readme, r"\[[^\]]*Privacy[^\]]*\]\(" + re.escape(PRIVACY_URL) + r"\)")

    def test_the_readme_names_every_call_the_module_makes(self):
        # The README's call list is what the listing answers with, and it had
        # drifted: five calls were missing, one of them a file read that its own
        # prose said did not happen. Both directions are checked, so a name left
        # in the list after the call went is a wrong answer too.
        code = code_only(HOOKS.read_text(encoding="utf-8"))
        made = calls_in(code)
        self.assertTrue(made)
        section = CALL_SECTION.search(README.read_text(encoding="utf-8"))
        self.assertIsNotNone(section)
        named = calls_in(section.group("body") if section else "", NAME)
        self.assertEqual(sorted(made ^ named), [])

    def test_no_call_is_written_in_a_form_the_call_list_cannot_read(self):
        """A bracket lookup or a name taken off the engine would hide a call from the list."""
        found = BRACKET.findall(code_only(HOOKS.read_text(encoding="utf-8")))
        self.assertEqual(found, [])

    def test_no_module_reads_an_object_kind_by_reflection(self):
        found = []
        for folder in (PLUGIN, SHIELD):
            for path in sorted(folder.rglob("*.ts")):
                if ".claude-plugin" in path.parts:
                    continue
                code = code_only(path.read_text(encoding="utf-8"))
                for word in ("getPrototypeOf", "Reflect.", "new Proxy", "eval(", "new Function"):
                    if word in code:
                        found.append("{0}: {1}".format(path.relative_to(folder.parent), word))
        self.assertEqual(found, [])

    def test_no_module_imports_a_file_by_its_ts_name(self):
        # `claude plugin validate --strict` type-checks every module with the
        # host's own settings, which refuse an import ending in `.ts` (TS5097),
        # and the directory runs that check: one such import fails the listing.
        found = []
        scanned = 0
        for folder in (PLUGIN, SHIELD):
            for path in sorted(folder.rglob("*.ts")):
                if ".claude-plugin" in path.parts or path.name.endswith(".d.ts"):
                    continue
                scanned += 1
                text = path.read_text(encoding="utf-8")
                for match in TS_IMPORT.finditer(text):
                    found.append("{0}: {1}".format(path.relative_to(folder.parent), match.group("spec")))
        self.assertGreater(scanned, 10)
        self.assertEqual(found, [])

    def test_the_ts_import_reading_finds_each_form(self):
        for line in ('import { a } from "./a.ts";', "import type { B } from '../b.d.ts';",
                     'export { c } from "./c.ts";', 'import "./d.ts";',
                     'import {\n  e,\n  f,\n} from "./e.ts";'):
            self.assertIsNotNone(TS_IMPORT.search(line), line)
        for line in ('import { a } from "./a.js";', 'import type { R } from "claude-code";',
                     'const name = "./a.ts";'):
            self.assertIsNone(TS_IMPORT.search(line), line)


def posix_bash() -> str | None:
    """The bash that runs this repository's scripts here, or None when none does.

    Windows keeps a `bash` on the PATH that is the WSL launcher, which starts no
    distribution and exits 1 without running the script. The shell these scripts
    run under there is the Git Bash installed beside git, so it is found that
    way, and a candidate is believed only when it can see this checkout's own
    script through its own path rules.
    """
    script = (ROOT / ".cits" / "test-impact.sh").as_posix()
    candidates: list[Path] = []
    if os.name == "nt":
        git = shutil.which("git")
        if git:
            root = Path(git).resolve().parent.parent
            candidates += [root / "bin" / "bash.exe", root / "usr" / "bin" / "bash.exe",
                           root / "mingw64" / "bin" / "bash.exe"]
        program_files = os.environ.get("ProgramFiles", r"C:\Program Files")
        candidates.append(Path(program_files) / "Git" / "bin" / "bash.exe")
    found = shutil.which("bash")
    if found:
        candidates.append(Path(found))
    for candidate in candidates:
        try:
            probe = subprocess.run([str(candidate), "-c", 'test -f "$1" && printf ok', "-",
                                    script],
                                   capture_output=True, text=True)
        except OSError:
            continue
        if probe.returncode == 0 and probe.stdout == "ok":
            return str(candidate)
    return None


class ShieldDirectoryRules(unittest.TestCase):
    def test_impact_plan_discloses_unrun_host_suites(self):
        script = ROOT / ".cits" / "test-impact.sh"
        self.assertTrue(script.is_file(), "the impact script is missing")
        shell = posix_bash()
        if shell is None:
            self.skipTest("no bash here can run this checkout's script")
        with tempfile.TemporaryDirectory() as folder:
            command = [shell, script.as_posix(), "--repo",
                       Path(folder).as_posix(), "--tier", "commit", "--dry-run"]

            def plan(host):
                done = subprocess.run(command, env={**os.environ, "HOST_CLI": host},
                                      capture_output=True, text=True)
                self.assertEqual(done.returncode, 0, done.stderr)
                return done.stdout
            unavailable = plan("")
            configured = plan("echo")
        for name in ("llm-fleet", "secret-shield"):
            self.assertIn(f"plugins/{name} runs through the host's test kit; not run", unavailable)
        self.assertNotIn("CI covers it", unavailable)
        self.assertIn("  $ make test-pane", configured.splitlines())
        self.assertNotIn("not run", configured)

    def test_host_targets_cover_both_marketplace_plugins(self):
        marketplace = json.loads((ROOT / ".claude-plugin" / "marketplace.json").read_bytes())
        plugins = [entry["source"].removeprefix("./") for entry in marketplace["plugins"]]
        self.assertIn("plugins/secret-shield", plugins)
        for target, args in (("test-pane", "test"), ("plugin-validate", "validate --strict")):
            with self.subTest(target=target):
                result = subprocess.run(
                    ["make", "--no-print-directory", "-s", target, "HOST_CLI=echo"],
                    cwd=ROOT, capture_output=True, text=True, check=True,
                )
                self.assertCountEqual(result.stdout.splitlines(),
                                      [f"plugin {args} {path}" for path in plugins])

    def test_shield_hooks_reserve_host_names_without_reusing_them(self):
        source = (SHIELD / "hooks" / "shield.ts").read_text(encoding="utf-8")
        self.assertEqual(reserved_names(source), {"on", "$", "e", "next"})
        self.assertEqual(reuses(source), [])
        self.assertEqual(BRACKET.findall(code_only(source)), [])

    def test_shield_program_table_names_every_entry_and_interpreter(self):
        readme = (SHIELD / "README.md").read_text(encoding="utf-8")
        section = re.search(r"^## Programs it runs\n(?P<body>.*?)(?=^## |\Z)", readme, re.M | re.S)
        self.assertIsNotNone(section)
        table = section.group("body") if section else ""
        self.assertIn("| Program | Arguments | Purpose |", table)
        entries = (SHIELD / "components" / "entries.ts").read_text(encoding="utf-8")
        scripts = ENTRY.findall(entries)
        self.assertTrue(scripts, "the shield must declare its Python entry")
        for script in scripts:
            self.assertIn("<plugin root>/" + script, table)
        self.assertIn("/usr/bin/python3", table)
        self.assertIn("FLEET_SHIELD_PYTHON", table)


if __name__ == "__main__":
    unittest.main()
