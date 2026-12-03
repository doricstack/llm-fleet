#!/usr/bin/env python3
"""Host install check behavior, driven by homes the test writes itself.

The script exists because a version the tree raises is not a version the host
installs: a home keeps loading the one it recorded until someone asks it to
update. So the behavior worth proving is the drift it finds and the repair it
verifies, not the reading of a JSON file.

Every case runs the real script against a home on disk. The host is a stub
executable written here, which records how it was called and does what the case
needs: the repair, or nothing at all so the check after it fails.
"""

import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "host-update.py"
MANIFEST = ROOT / "plugins" / "llm-fleet" / ".claude-plugin" / "plugin.json"

# The stub stands in for the host's own `claude plugin update`. It writes what
# it was asked for beside the argv it was called with, then does what the case
# says: in "repair" it records the version the tree holds, in "ignore" it writes
# nothing, so the script's read-back is the thing that fails.
#
# It is a Python module rather than a shell script, and the cases start it with
# the interpreter running them: a `/bin/sh` file is not executable on Windows, so
# a shell stub passes here and fails on the runner.
STUB = """\
import json
import os
import sys

here = os.path.dirname(os.path.abspath(__file__))
home = os.environ["CLAUDE_CONFIG_DIR"]
with open(os.path.join(here, "home"), "w", encoding="utf-8") as written:
    written.write(home)
with open(os.path.join(here, "argv"), "a", encoding="utf-8") as written:
    written.write(" ".join(sys.argv[1:]) + "\\n")
with open(os.path.join(here, "cwd"), "a", encoding="utf-8") as written:
    written.write(home + "\\t" + os.getcwd() + "\\n")
if os.environ.get("STUB_MODE") == "refuse-market" and sys.argv[1:3] == ["plugin", "marketplace"]:
    sys.exit(1)
if os.environ.get("STUB_MODE") == "repair":
    record = {"plugins": {"NAME@MARKET": [
        {"scope": "user", "version": os.environ["STUB_VERSION"]}]}}
    with open(os.path.join(home, "plugins", "installed_plugins.json"), "w",
              encoding="utf-8") as written:
        json.dump(record, written)
if os.environ.get("STUB_MODE") == "repair-scopes":
    path = os.path.join(home, "plugins", "installed_plugins.json")
    with open(path, encoding="utf-8") as read:
        record = json.load(read)
    standing = os.path.realpath(os.getcwd())
    args = sys.argv[1:]
    scope = args[args.index("--scope") + 1] if "--scope" in args else "user"
    for entry in record["plugins"][args[2]]:
        if scope != entry["scope"]:
            continue
        if scope in ("project", "local") and os.path.realpath(entry["projectPath"]) != standing:
            continue
        entry["version"] = os.environ["STUB_VERSION"]
        break
    with open(path, "w", encoding="utf-8") as written:
        json.dump(record, written)
"""


def manifest() -> tuple[str, str]:
    document = json.loads(MANIFEST.read_text(encoding="utf-8"))
    return str(document["name"]), str(document["version"])


class HostUpdateCase(unittest.TestCase):
    def setUp(self) -> None:
        self.home_of = tempfile.TemporaryDirectory()
        self.addCleanup(self.home_of.cleanup)
        self.temporary = self.home_of.name
        self.home = Path(self.temporary) / "home"
        (self.home / "plugins").mkdir(parents=True)
        self.stub_dir = Path(self.temporary) / "stub"
        self.stub_dir.mkdir()
        self.stub = self.stub_dir / "claude.py"
        name = manifest()[0]
        self.stub.write_bytes(STUB.replace("NAME", name).replace("MARKET", "local")
                              .encode("utf-8"))

    def install(self, version: str, marketplace: str = "local") -> None:
        name = manifest()[0]
        record = {"plugins": {name + "@" + marketplace: [
            {"scope": "user", "version": version}]}}
        (self.home / "plugins" / "installed_plugins.json").write_text(
            json.dumps(record), encoding="utf-8")

    def project_install(self, project_path: Path, user_version: str,
                        project_version: str) -> None:
        """A home holding the plugin twice: once for the user, once for a project."""
        name = manifest()[0]
        record = {"plugins": {name + "@local": [
            {"scope": "user", "version": user_version},
            {"scope": "project", "projectPath": str(project_path),
             "version": project_version}]}}
        (self.home / "plugins" / "installed_plugins.json").write_bytes(
            json.dumps(record).encode("utf-8"))

    def invocation_folders(self) -> list[Path]:
        """The folder each host call was made from, in order."""
        path = self.stub_dir / "cwd"
        if not path.exists():
            return []
        return [Path(line.split("\t", 1)[1]).resolve()
                for line in path.read_text(encoding="utf-8").splitlines()
                if "\t" in line]

    def run_script(self, *arguments: str, mode: str = "repair",
                   relative_home: bool = False, caller: Path | None = None,
                   host_args: list[str] | None = None) -> subprocess.CompletedProcess:
        environment = dict(os.environ)
        environment["STUB_DIR"] = str(self.stub_dir)
        environment["STUB_MODE"] = mode
        environment["STUB_VERSION"] = manifest()[1]
        if host_args is None:
            host_args = ["--claude", sys.executable, "--claude-arg", str(self.stub)]
        return subprocess.run([sys.executable, "-I", str(SCRIPT),
                               "--config-dir", self.home.name if relative_home else str(self.home),
                               *host_args,
                               *arguments],
                              capture_output=True, text=True, env=environment, check=False,
                              cwd=self.home.parent if relative_home else caller)

    def test_a_current_home_passes(self) -> None:
        version = manifest()[1]
        self.install(version)
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("current", result.stdout)

    def test_a_stale_home_is_refused_and_names_both_versions(self) -> None:
        version = manifest()[1]
        self.install("0.0.1-old")
        result = self.run_script()
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("0.0.1-old", result.stderr)
        self.assertIn(version, result.stderr)
        self.assertIn("host-update", result.stderr)

    def test_a_home_that_never_installed_is_not_a_failure(self) -> None:
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("not installed", result.stdout)

    def enable(self, identifier: str, source: str = "owner/repo") -> None:
        """Turn the plugin on in this home's settings, the way a person does."""
        marketplace = identifier.split("@", 1)[1]
        (self.home / "settings.json").write_text(
            json.dumps({"enabledPlugins": {identifier: True},
                        "extraKnownMarketplaces": {marketplace: {
                            "source": {"source": "github", "repo": source},
                            "autoUpdate": True}}}),
            encoding="utf-8")

    def test_enabled_with_no_install_is_refused_and_names_the_home(self) -> None:
        name = manifest()[0]
        self.enable(name + "@local")
        result = self.run_script()
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("enabled and not installed", result.stderr)
        self.assertIn(name + "@local", result.stderr)

    def calls(self) -> list[str]:
        """Every host command the run asked for, one per line, in order."""
        path = self.stub_dir / "argv"
        if not path.exists():
            return []
        return path.read_text(encoding="utf-8").splitlines()

    def test_write_installs_where_it_is_enabled_and_absent(self) -> None:
        name = manifest()[0]
        version = manifest()[1]
        self.enable(name + "@local")
        result = self.run_script("--write")
        self.assertEqual(result.returncode, 0, result.stderr)
        # The whole line, not a fragment: `marketplace add` is not a command the
        # host has, and a substring check cannot tell it from the one that is.
        self.assertEqual(self.calls(), ["plugin marketplace add owner/repo",
                                        "plugin install " + name + "@local"])
        record = json.loads((self.home / "plugins" / "installed_plugins.json")
                            .read_text(encoding="utf-8"))
        held = list(record["plugins"].values())[0][0]["version"]
        self.assertEqual(held, version)

    def test_a_marketplace_that_will_not_add_stops_before_the_install(self) -> None:
        name = manifest()[0]
        self.enable(name + "@local")
        result = self.run_script("--write", mode="refuse-market")
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("marketplace add exited unsatisfied", result.stderr)
        self.assertEqual(self.calls(), ["plugin marketplace add owner/repo"],
                         "the install was asked for over a marketplace that is not there")

    def test_a_disabled_plugin_is_not_asked_for(self) -> None:
        name = manifest()[0]
        self.enable(name + "@local")
        (self.home / "settings.json").write_text(
            json.dumps({"enabledPlugins": {name + "@local": False}}), encoding="utf-8")
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("enabled and not installed", result.stderr)

    def test_a_damaged_record_is_absent_rather_than_a_crash(self) -> None:
        (self.home / "plugins" / "installed_plugins.json").write_text("{not json",
                                                                      encoding="utf-8")
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("not installed", result.stdout)

    def test_write_repairs_a_stale_home_and_proves_it(self) -> None:
        version = manifest()[1]
        self.install("0.0.1-old")
        result = self.run_script("--write")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.stub_dir / "home").read_text(encoding="utf-8").strip(),
                         str(self.home.resolve()))
        self.assertIn("plugin update", (self.stub_dir / "argv").read_text(encoding="utf-8"))
        record = json.loads((self.home / "plugins" / "installed_plugins.json")
                            .read_text(encoding="utf-8"))
        held = list(record["plugins"].values())[0][0]["version"]
        self.assertEqual(held, version)

    def test_an_update_that_changes_nothing_is_a_failure(self) -> None:
        self.install("0.0.1-old")
        result = self.run_script("--write", mode="ignore")
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("did not reach", result.stderr)

    def test_write_asks_nothing_of_a_current_home(self) -> None:
        version = manifest()[1]
        self.install(version)
        result = self.run_script("--write")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.stub_dir / "argv").exists(),
                         "the host was asked to update a home that was already current")

    def test_a_second_scope_on_an_older_version_is_still_a_drift(self) -> None:
        version = manifest()[1]
        folder = Path(self.temporary) / "project"
        folder.mkdir()
        self.project_install(folder, user_version=version, project_version="0.0.1-old")
        result = self.run_script()
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("0.0.1-old", result.stderr)

    def test_write_repairs_a_project_scope_from_its_own_folder(self) -> None:
        version = manifest()[1]
        folder = Path(self.temporary) / "project"
        folder.mkdir()
        self.project_install(folder, user_version=version, project_version="0.0.1-old")
        result = self.run_script("--write", mode="repair-scopes")
        self.assertEqual(result.returncode, 0, result.stderr)
        records = json.loads((self.home / "plugins" / "installed_plugins.json")
                             .read_text(encoding="utf-8"))["plugins"]
        self.assertEqual([record["version"] for record in next(iter(records.values()))],
                         [version, version])
        self.assertIn(folder.resolve(), self.invocation_folders(),
                      "no host call was made from the project scope's own folder")

    def test_write_targets_each_scope_and_each_local_record_folder(self) -> None:
        name, version = manifest()
        project = Path(self.temporary) / "project"
        local_a = Path(self.temporary) / "local A"
        local_b = Path(self.temporary) / "local B"
        for folder in (project, local_a, local_b):
            folder.mkdir()
        records = [{"scope": "user", "version": "old"}]
        for scope, folder in (("project", project), ("local", local_a), ("local", local_b)):
            records.append({"scope": scope, "projectPath": str(folder), "version": "old"})
        identifier = name + "@local"
        installed = self.home / "plugins" / "installed_plugins.json"
        installed.write_bytes(json.dumps({"plugins": {identifier: records}}).encode("utf-8"))

        result = self.run_script("--write", mode="repair-scopes")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), [
            f"plugin update {identifier} --scope {scope}"
            for scope in ("user", "project", "local", "local")])
        self.assertEqual(self.invocation_folders()[1:],
                         [folder.resolve() for folder in (project, local_a, local_b)])
        updated = json.loads(installed.read_bytes())["plugins"][identifier]
        self.assertEqual([entry["version"] for entry in updated], [version] * 4)

    def test_repair_readback_cannot_use_a_different_scope_or_folder(self) -> None:
        name, version = manifest()
        stale_folder = Path(self.temporary) / "stale"
        other_folder = Path(self.temporary) / "other"
        stale_folder.mkdir()
        other_folder.mkdir()
        installed = self.home / "plugins" / "installed_plugins.json"
        identifier = name + "@local"
        for scope, folder in (("project", stale_folder), ("local", other_folder)):
            with self.subTest(scope=scope, folder=folder):
                records = [
                    {"scope": scope, "projectPath": str(folder), "version": version},
                    {"scope": "local", "projectPath": str(stale_folder), "version": "old"},
                ]
                installed.write_bytes(json.dumps({"plugins": {identifier: records}}).encode("utf-8"))
                result = self.run_script("--write", mode="ignore")
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn("the record still holds old", result.stderr)
                self.assertIn(str(stale_folder), result.stderr)

    def test_write_names_a_recorded_project_folder_that_is_gone(self) -> None:
        version = manifest()[1]
        gone = Path(self.temporary) / "project-that-is-gone"
        self.project_install(gone, user_version=version, project_version="0.0.1-old")
        result = self.run_script("--write", mode="repair-scopes")
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("project-that-is-gone", result.stderr,
                      "a stale project scope whose folder is gone was skipped without a name")

    def test_relative_home_keeps_its_identity_when_update_changes_folder(self) -> None:
        version = manifest()[1]
        folder = Path(self.temporary) / "project"
        folder.mkdir()
        self.project_install(folder, user_version=version, project_version="old")
        original = self.home / "plugins" / "installed_plugins.json"
        decoy = folder / self.home.name / "plugins" / original.name
        decoy.parent.mkdir(parents=True)
        decoy.write_bytes(original.read_bytes())

        result = self.run_script("--write", mode="repair-scopes", relative_home=True)

        self.assertEqual(result.returncode, 0, result.stderr)
        used_home = (self.stub_dir / "home").read_text(encoding="utf-8")
        self.assertTrue(Path(used_home).is_absolute())
        self.assertEqual(Path(used_home).resolve(), self.home.resolve())
        records = next(iter(json.loads(decoy.read_bytes())["plugins"].values()))
        self.assertEqual(records[1]["version"], "old")

    def test_a_current_record_for_a_missing_project_is_refused(self) -> None:
        version = manifest()[1]
        gone = Path(self.temporary) / "missing-current-project"
        self.project_install(gone, user_version=version, project_version=version)
        for mode in ("--check", "--write"):
            with self.subTest(mode=mode):
                result = self.run_script(mode)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(str(gone), result.stderr)
                self.assertIn("folder no longer exists", result.stderr)
                self.assertNotIn("Run `make host-update`", result.stderr)
                self.assertEqual(self.calls(), [])

    def test_a_local_record_without_a_project_folder_is_refused(self) -> None:
        name, version = manifest()
        path = self.home / "plugins" / "installed_plugins.json"
        path.write_bytes(json.dumps({"plugins": {name + "@local": [
            {"scope": "local", "version": version}]}}).encode("utf-8"))
        result = self.run_script("--write")
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("no folder recorded", result.stderr)
        self.assertNotIn("plugin uninstall", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_a_missing_folder_names_the_scoped_uninstall_command(self) -> None:
        name, version = manifest()
        identifier = name + "@local"
        gone = Path(self.temporary) / "missing project"
        path = self.home / "plugins" / "installed_plugins.json"
        for scope in ("project", "local"):
            with self.subTest(scope=scope):
                path.write_bytes(json.dumps({"plugins": {identifier: [
                    {"scope": scope, "version": version, "projectPath": str(gone)},
                ]}}).encode("utf-8"))
                for mode in ("--check", "--write"):
                    with self.subTest(mode=mode):
                        result = self.run_script(mode)
                        self.assertEqual(result.returncode, 1, result.stdout)
                        line = result.stderr.strip()
                        self.assertIn(str(gone), line)
                        self.assertIn("from that folder", line)
                        self.assertIn("claude plugin uninstall", line)
                        self.assertEqual(shlex.split(line.split("`")[1]), [
                            f"CLAUDE_CONFIG_DIR={self.home.resolve()}",
                            "claude", "plugin", "uninstall",
                            identifier, "--scope", scope, "--keep-data",
                        ])
                self.assertEqual(self.calls(), [])

    def test_project_update_keeps_the_caller_relative_host_executable(self) -> None:
        version = manifest()[1]
        folder = Path(self.temporary) / "project"
        folder.mkdir()
        self.project_install(folder, user_version=version, project_version="old")
        executable = Path(sys.executable)
        result = self.run_script(
            "--write", mode="repair-scopes", caller=executable.parent,
            host_args=["--claude", "." + os.sep + executable.name,
                       "--claude-arg", str(self.stub)],
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.invocation_folders(), [folder.resolve()])
        self.assertIn("Every home is on " + version, result.stdout)

    def test_project_update_keeps_the_caller_relative_host_script(self) -> None:
        version = manifest()[1]
        folder = Path(self.temporary) / "project"
        folder.mkdir()
        self.project_install(folder, user_version=version, project_version="old")
        result = self.run_script(
            "--write", mode="repair-scopes", caller=self.home.parent,
            host_args=["--claude", sys.executable, "--claude-arg=-B",
                       "--claude-arg", str(self.stub.relative_to(self.home.parent))],
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.invocation_folders(), [folder.resolve()])
        self.assertIn("Every home is on " + version, result.stdout)

    def test_write_reports_a_host_missing_from_the_callers_environment(self) -> None:
        self.install("old")
        result = self.run_script("--write", host_args=["--claude", "missing-host-fixture"])
        self.assertEqual(result.returncode, 1)
        self.assertIn("host executable was not found in the caller's environment", result.stdout)
        self.assertEqual(self.calls(), [])

    def test_write_uses_the_hosts_managed_scope(self) -> None:
        name, version = manifest()
        identifier = name + "@local"
        path = self.home / "plugins" / "installed_plugins.json"
        path.write_bytes(json.dumps({"plugins": {identifier: [
            {"scope": "managed", "version": "old"},
        ]}}).encode("utf-8"))
        result = self.run_script("--write", mode="repair-scopes", caller=self.home.parent)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), [f"plugin update {identifier} --scope managed"])
        self.assertEqual(self.invocation_folders(), [self.home.parent.resolve()])
        self.assertEqual(json.loads(path.read_bytes())["plugins"][identifier][0]["version"],
                         version)

    def test_write_refuses_an_unknown_scope_without_calling_host(self) -> None:
        name, _ = manifest()
        path = self.home / "plugins" / "installed_plugins.json"
        path.write_bytes(json.dumps({"plugins": {name + "@local": [
            {"scope": "other", "version": "old"}]}}).encode("utf-8"))
        result = self.run_script("--write")
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("the recorded scope cannot be updated: other", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_auto_update_off_is_named_so_next_release_is_no_surprise(self) -> None:
        self.install(manifest()[1])
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("auto-update is off", result.stdout)

    def test_auto_update_declared_in_settings_keeps_the_note_quiet(self) -> None:
        self.install(manifest()[1])
        (self.home / "settings.json").write_text(
            json.dumps({"extraKnownMarketplaces": {"local": {"autoUpdate": True}}}),
            encoding="utf-8")
        result = self.run_script()
        self.assertNotIn("auto-update is off", result.stdout)

    def test_auto_update_declared_in_the_marketplace_record_is_read_too(self) -> None:
        self.install(manifest()[1])
        (self.home / "plugins" / "known_marketplaces.json").write_text(
            json.dumps({"local": {"autoUpdate": True}}), encoding="utf-8")
        result = self.run_script()
        self.assertNotIn("auto-update is off", result.stdout)


if __name__ == "__main__":
    unittest.main()
