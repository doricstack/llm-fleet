"""Exporter journeys use disposable trees and real subprocesses."""

from pathlib import Path
import ast
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "public-export.py"


def symlinks_allowed():
    """Whether this account can create a symlink at all.

    Windows grants the privilege to administrators, and to everyone else only
    where Developer Mode is on; an ordinary account without it answers every
    attempt with OSError. The probe is a real symlink in a throwaway folder,
    because that is the only answer worth trusting.
    """
    with tempfile.TemporaryDirectory() as folder:
        target = Path(folder) / "target"
        target.write_text("", encoding="utf-8")
        try:
            (Path(folder) / "link").symlink_to(target)
        except (OSError, NotImplementedError):
            return False
    return True


def posix_shell():
    """The shell the make recipes run under, or None where the machine has none."""
    return shutil.which("sh")


class ExportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.source = self.base / "source"
        self.destination = self.base / "public"
        self.source.mkdir()
        self.write("public-export/allowlist.txt", "README.md\ndocs/*.md\n")
        self.write("public-export/denylist.txt", "FORBIDDEN_VALUE\n")
        self.write("README.md", "Public project\n")
        self.write("docs/intro.md", "Introduction\n")

    def write(self, name, content):
        path = self.source / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content.encode("utf-8"))
        return path

    def run_export(self, *args, source=None, destination=None, env=None):
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--source", str(source or self.source),
             "--destination", str(destination or self.destination), *args],
            capture_output=True, text=True, check=False, env=env,
        )

    def test_dry_run_lists_files_and_diff_without_creating_destination(self):
        result = self.run_export("--dry-run")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("README.md", result.stdout)
        self.assertIn("+Public project", result.stdout)
        self.assertFalse(self.destination.exists())

    def linked_source(self):
        self.git("init", folder=self.source)
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "-c", "commit.gpgSign=false", "-c", f"core.hooksPath={self.base / 'hooks'}",
                 "commit", "--allow-empty", "-m", "Fixture", folder=self.source)
        linked = self.base / "linked source"
        self.git("worktree", "add", "--detach", str(linked), folder=self.source)
        shutil.copytree(self.source, linked, ignore=shutil.ignore_patterns(".git"),
                        dirs_exist_ok=True)
        return linked

    def test_linked_source_refuses_an_encoded_term_from_the_main_checkout(self):
        linked = self.linked_source()
        term = b"INVENTORY" + b"MARKER48"
        (self.source / "public-export/owner-identity.txt").write_bytes(term + b"\n")
        (linked / "README.md").write_bytes(base64.b64encode(term) + b"\n")

        result = self.run_export("--dry-run", source=linked, env={
            **os.environ, "GIT_DIR": str(self.base / "absent.git"),
        })

        self.assertEqual(result.returncode, 1)
        self.assertIn("private identity term matched", result.stderr)
        self.assertIn("Identity terms checked: 1", result.stdout)
        output = (result.stdout + result.stderr).encode()
        self.assertFalse(term in output or base64.b64encode(term) in output)
        self.assertFalse(self.destination.exists())

    def test_linked_source_reports_a_count_without_echoing_the_main_inventory(self):
        linked = self.linked_source()
        terms = (b"INVENTORY" + b"MARKER41", b"INVENTORY" + b"MARKER42")
        (self.source / "public-export/owner-identity.txt").write_bytes(
            b"\n".join((b"# comment", terms[0], b"", terms[1])) + b"\n")

        result = self.run_export("--dry-run", source=linked)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Identity terms checked: 2", result.stdout)
        self.assertFalse(any(term in result.stdout.encode() for term in terms))
        self.assertFalse(self.destination.exists())

    def test_source_without_git_exports_and_reports_zero_identity_terms(self):
        result = self.run_export(env={**os.environ, "PATH": ""})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Identity terms checked: 0 (none)", result.stdout)
        self.assertEqual((self.destination / "README.md").read_bytes(), b"Public project\n")

    def test_a_broken_git_pointer_does_not_report_an_empty_identity_inventory(self):
        (self.source / ".git").write_bytes(b"gitdir: missing-repository\n")
        result = self.run_export("--dry-run")
        self.assertEqual(result.returncode, 1)
        self.assertIn("could not locate the main Git worktree for the identity inventory",
                      result.stderr)
        self.assertFalse(self.destination.exists())

    def test_export_copies_only_allowed_files_and_preserves_git(self):
        self.write("private-notes.txt", "Private notes\n")
        self.destination.mkdir()
        self.git("init")
        metadata = self.destination / ".git"
        (metadata / "sentinel").write_text("unchanged")
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.destination / "README.md").read_text(), "Public project\n")
        self.assertFalse((self.destination / "private-notes.txt").exists())
        self.assertEqual((metadata / "sentinel").read_text(), "unchanged")

    def test_an_executable_script_is_written_executable(self):
        # The exported tree runs its own suites, and one of them executes a
        # script from the tree. A copy that drops the bit fails a check the
        # source tree passes, over a property of the copy rather than of the
        # source, and the failure reads as a machine that cannot run a script
        # instead of one that was never given permission to.
        if os.name == "nt":
            self.skipTest("this platform carries no executable bit to carry over")
        script = self.write("scripts/run.sh", "#!/usr/bin/env bash\nexit 0\n")
        script.chmod(0o755)
        self.write("public-export/allowlist.txt", "README.md\ndocs/*.md\nscripts/*.sh\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        exported = self.destination / "scripts" / "run.sh"
        self.assertEqual(exported.read_bytes(), script.read_bytes())
        self.assertTrue(exported.stat().st_mode & 0o111,
                        "the exported script lost its executable bit")

    def test_a_file_that_is_not_a_program_is_written_without_the_bit(self):
        # The other direction, so the rule is about the file rather than about
        # everything sitting beside a script.
        if os.name == "nt":
            self.skipTest("this platform carries no executable bit to carry over")
        self.write("docs/notes.md", "Notes\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.destination / "docs" / "notes.md").stat().st_mode & 0o111, 0)

    def test_leak_refuses_before_writes_without_echoing_value(self):
        self.write("README.md", "FORBIDDEN_VALUE\n")
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("denylist", result.stderr)
        self.assertNotIn("FORBIDDEN_VALUE", result.stdout + result.stderr)
        self.assertFalse(self.destination.exists())

    def test_filename_leak_is_blocked(self):
        self.write("docs/FORBIDDEN_VALUE.md", "safe")
        result = self.run_export("--dry-run")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("denylist", result.stderr)
        self.assertFalse(self.destination.exists())

    def test_update_diff_and_removal_of_previous_export_only(self):
        self.write("docs/old.md", "old page\n")
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)
        self.write("README.md", "Revised project\n")
        (self.source / "docs/old.md").unlink()
        self.write("docs/new.md", "new page\n")
        before = (self.destination / "README.md").read_bytes()
        preview = self.run_export("--dry-run")
        self.assertEqual(preview.returncode, 0, preview.stderr)
        self.assertIn("-old page", preview.stdout)
        self.assertIn("+Revised project", preview.stdout)
        self.assertEqual((self.destination / "README.md").read_bytes(), before)
        applied = self.run_export()
        self.assertEqual(applied.returncode, 0, applied.stderr)
        self.assertFalse((self.destination / "docs/old.md").exists())
        self.assertEqual((self.destination / "docs/new.md").read_text(), "new page\n")

    def test_unmanaged_destination_is_untouched(self):
        self.destination.mkdir()
        note = self.destination / "notes.txt"
        note.write_text("keep")
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(note.read_text(), "keep")
        self.assertFalse((self.destination / "README.md").exists())

    def test_a_code_indexer_file_in_the_destination_is_left_alone(self):
        self.select_gitignore()
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)
        indexer = self.destination / ".cbmignore"
        indexer.write_bytes(b"indexer-local-pattern/\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(indexer.read_bytes(), b"indexer-local-pattern/\n")
        self.assertNotIn("indexer-local-pattern", result.stdout + result.stderr)

    def test_an_indexer_file_is_scanned_without_echoing_denied_content(self):
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)
        managed = self.destination / "README.md"
        original = managed.read_bytes()
        self.write("README.md", "New public text\n")
        indexer = self.destination / ".CbMiGnOrE"
        denied = base64.b64encode(b"FORBIDDEN_VALUE")
        indexer.write_bytes(denied + b"\n")
        for args in (("--dry-run",), ()):
            with self.subTest(args=args):
                result = self.run_export(*args)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn("denylist", result.stderr)
                self.assertNotIn(denied.decode("ascii"), result.stdout + result.stderr)
                self.assertEqual(managed.read_bytes(), original)
                self.assertEqual(indexer.read_bytes(), denied + b"\n")

    def git(self, *args, folder=None):
        environment = {key: value for key, value in os.environ.items()
                       if not key.upper().startswith("GIT_")}
        result = subprocess.run(["git", *args], cwd=folder or self.destination,
                                env=environment, capture_output=True,
                                text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def select_gitignore(self):
        self.write("public-export/allowlist.txt", "README.md\ndocs/*.md\n.gitignore\n")
        (self.source / ".gitignore").write_bytes((ROOT / ".gitignore").read_bytes())

    def export_into_git_checkout(self):
        self.destination.mkdir()
        self.git("init")
        self.select_gitignore()
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)

    def test_whole_tree_staging_excludes_the_indexer_file(self):
        self.export_into_git_checkout()
        indexer = self.destination / ".CBMIGNORE"
        indexer.write_bytes(b"build/\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.git("add", "-A")
        staged = self.git("ls-files").splitlines()
        self.assertIn("README.md", staged)
        self.assertNotIn(indexer.name, staged)
        self.assertEqual(indexer.read_bytes(), b"build/\n")

    def test_an_already_staged_indexer_file_refuses_export(self):
        self.export_into_git_checkout()
        indexer = self.destination / ".CBMIGNORE"
        indexer.write_bytes(b"build/\n")
        self.git("add", "-f", "--", indexer.name)
        self.assertEqual(self.git("ls-files").splitlines(), [indexer.name])
        for present in (True, False):
            with self.subTest(present=present):
                if not present:
                    indexer.unlink()
                result = self.run_export()
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn("destination Git index contains the code indexer file",
                              result.stderr)

    def test_destination_index_refuses_a_staged_file_with_git_overrides(self):
        self.export_into_git_checkout()
        indexer = self.destination / ".cbmignore"
        indexer.write_bytes(b"build/\n")
        self.git("add", "-f", "--", indexer.name)
        indexer.unlink()

        decoy = self.base / "decoy"
        decoy.mkdir()
        self.git("init", folder=decoy)
        for variable, path in (("GIT_DIR", decoy / ".git"),
                               ("GIT_INDEX_FILE", decoy / ".git/index")):
            with self.subTest(variable=variable):
                result = self.run_export("--dry-run", env={**os.environ, variable: str(path)})
                self.assertEqual(result.returncode, 1)
                self.assertIn("destination Git index contains the code indexer file",
                              result.stderr)
        self.assertEqual(self.git("ls-files").splitlines(), [indexer.name])

    def test_destination_index_does_not_run_the_configured_fsmonitor(self):
        self.export_into_git_checkout()
        self.git("add", "--", "README.md")
        marker = self.destination / "fsmonitor-ran"
        self.git("config", "core.fsmonitor", "printf invoked > fsmonitor-ran #")

        result = self.run_export("--dry-run")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(marker.exists())
        self.git("ls-files")  # Control: Git invokes this probe without the override.
        self.assertEqual(marker.read_bytes(), b"invoked")

    def test_publication_requires_an_exported_ignore_for_the_indexer_file(self):
        self.export_into_git_checkout()
        self.write(".gitignore", "# No protection for the local indexer file\n")
        indexer = self.destination / ".cbmignore"
        indexer.write_bytes(b"build/\n")
        original_ignore = (self.destination / ".gitignore").read_bytes()
        result = self.run_export()
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(".gitignore must exclude", result.stderr)
        self.assertEqual((self.destination / ".gitignore").read_bytes(), original_ignore)

    def test_a_plain_export_requires_the_ignore_before_git_initialization(self):
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)
        indexer = self.destination / ".cbmignore"
        indexer.write_bytes(b"build/\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(".gitignore must exclude", result.stderr)
        self.assertEqual(indexer.read_bytes(), b"build/\n")

    def assert_nonregular_indexer_refused(self, indexer):
        result = self.run_export()
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("indexer file is not a regular file", result.stderr)
        self.assertTrue(os.path.lexists(indexer))

    def test_an_indexer_symlink_or_dangling_link_is_refused(self):
        if not symlinks_allowed():
            self.skipTest("this account cannot create symbolic links")
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)
        indexer = self.destination / ".cbmignore"
        for target in ("README.md", "missing-target"):
            with self.subTest(target=target):
                indexer.symlink_to(target, target_is_directory=False)
                self.assert_nonregular_indexer_refused(indexer)
            indexer.unlink()

    @unittest.skipUnless(hasattr(os, "mkfifo"), "this platform cannot create a FIFO")
    def test_an_indexer_fifo_is_refused(self):
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)
        indexer = self.destination / ".cbmignore"
        os.mkfifo(indexer)
        self.assert_nonregular_indexer_refused(indexer)

    def test_an_indexer_directory_is_refused(self):
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)
        indexer = self.destination / ".CBMIGNORE"
        indexer.mkdir()
        self.assert_nonregular_indexer_refused(indexer)

    def test_an_indexer_hard_link_cannot_be_overwritten_through_a_managed_file(self):
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)
        managed = self.destination / "README.md"
        original = managed.read_bytes()
        indexer = self.destination / ".cbmignore"
        os.link(managed, indexer)
        self.write("README.md", "Changed content\n")

        result = self.run_export()

        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("indexer file has multiple hard links", result.stderr)
        self.assertEqual(managed.read_bytes(), original)
        self.assertEqual(indexer.read_bytes(), original)

    def test_an_indexer_file_alone_does_not_make_a_destination_owned(self):
        self.destination.mkdir()
        indexer = self.destination / ".cbmignore"
        indexer.write_bytes(b"build/\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("destination is not empty or exporter-owned", result.stderr)
        self.assertEqual(list(self.destination.iterdir()), [indexer])
        self.assertEqual(indexer.read_bytes(), b"build/\n")

    def test_an_ignored_indexer_file_is_allowed_with_git_metadata_on_first_export(self):
        self.destination.mkdir()
        self.git("init")
        self.select_gitignore()
        indexer = self.destination / ".cbmignore"
        indexer.write_bytes(b"build/\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(indexer.read_bytes(), b"build/\n")
        self.assertTrue((self.destination / "README.md").is_file())

    def test_an_unknown_destination_file_still_refuses_after_an_export(self):
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)
        note = self.destination / "notes.txt"
        note.write_text("keep")
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unmanaged", result.stderr)
        self.assertEqual(note.read_text(), "keep")

    def test_the_indexer_file_is_never_taken_from_the_source(self):
        for name in (".cbmignore", ".CBMIGNORE"):
            with self.subTest(name=name):
                path = self.source / name
                path.write_bytes(b"build/\n")
                self.write("public-export/allowlist.txt", f"README.md\ndocs/*.md\n{name}\n")
                result = self.run_export("--dry-run")
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn("unsafe allowlist", result.stderr)
                self.assertFalse(self.destination.exists())
                path.unlink()

    def test_overlap_is_rejected(self):
        for destination in (self.source, self.source / "out", self.base):
            with self.subTest(destination=destination.name):
                result = self.run_export(destination=destination)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("non-nested", result.stderr)
                self.assertEqual((self.source / "README.md").read_text(), "Public project\n")

    @unittest.skipUnless(symlinks_allowed(), "this account may not create a symlink")
    def test_selected_symlink_is_rejected(self):
        target = self.base / "target.md"
        target.write_text("outside")
        link = self.source / "docs/link.md"
        link.parent.mkdir(exist_ok=True)
        link.symlink_to(target)
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(target.read_text(), "outside")
        self.assertFalse(self.destination.exists())

    @unittest.skipUnless(symlinks_allowed(), "this account may not create a symlink")
    def test_symlinked_destination_parent_is_rejected(self):
        real = self.base / "real"
        real.mkdir()
        link = self.base / "link"
        link.symlink_to(real, target_is_directory=True)
        result = self.run_export(destination=link / "public")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("symlink", result.stderr)
        self.assertEqual(list(real.iterdir()), [])

    @unittest.skipUnless(symlinks_allowed(), "this account may not create a symlink")
    def test_destination_file_symlink_is_rejected(self):
        self.assertEqual(self.run_export().returncode, 0)
        target = self.base / "outside.txt"
        target.write_text("keep")
        public_file = self.destination / "README.md"
        public_file.unlink()
        public_file.symlink_to(target)
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(target.read_text(), "keep")
        self.assertTrue(public_file.is_symlink())

    def test_binary_is_rejected(self):
        (self.source / "README.md").write_bytes(b"hello\x00binary")
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("binary", result.stderr)
        self.assertFalse(self.destination.exists())

    def icon(self, name="assets/icon.png"):
        path = self.source / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00binary")
        return path

    def test_a_binary_asset_is_written_byte_for_byte(self):
        self.write("public-export/allowlist.txt", "README.md\nassets/icon.png\n")
        self.write("public-export/assets.txt", "assets/icon.png\n")
        icon = self.icon()
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        copied = (self.destination / "assets" / "icon.png").read_bytes()
        self.assertEqual(copied, icon.read_bytes())

    def test_a_binary_asset_is_listed_and_refused_without_the_asset_list(self):
        self.write("public-export/allowlist.txt", "README.md\nassets/icon.png\n")
        self.icon()
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("binary", result.stderr)

    def test_an_asset_not_allowlisted_is_refused(self):
        self.write("public-export/assets.txt", "assets/icon.png\n")
        self.icon()
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not allowlisted", result.stderr)

    def test_a_dry_run_writes_no_asset(self):
        self.write("public-export/allowlist.txt", "README.md\nassets/icon.png\n")
        self.write("public-export/assets.txt", "assets/icon.png\n")
        self.icon()
        result = self.run_export("--dry-run")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Asset added: assets/icon.png", result.stdout)
        self.assertFalse(self.destination.exists())

    def test_invalid_policy_and_missing_allowlist_match_are_rejected(self):
        for policy in ("", "../outside.md\n", "missing.md\n"):
            with self.subTest(policy=policy):
                self.write("public-export/allowlist.txt", policy)
                result = self.run_export()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("refused", result.stderr)
                self.assertFalse(self.destination.exists())

    def test_invalid_deny_regex_fails_closed(self):
        self.write("public-export/denylist.txt", "[\n")
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.destination.exists())
        self.assertNotIn("Public project", result.stdout)

    def test_old_leak_is_redacted_from_diff(self):
        self.assertEqual(self.run_export().returncode, 0)
        (self.destination / "README.md").write_text("FORBIDDEN_VALUE\n")
        result = self.run_export("--dry-run")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("redacted", result.stdout)
        self.assertNotIn("FORBIDDEN_VALUE", result.stdout + result.stderr)

    def test_manifest_cannot_authorize_path_traversal(self):
        self.destination.mkdir()
        (self.destination / ".fleet-export.json").write_text(
            '{"format": 1, "files": ["../outside.md"]}')
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("manifest", result.stderr)
        self.assertFalse((self.destination / "README.md").exists())

    def test_real_tree_exports_without_private_handoff(self):
        result = self.run_export(source=ROOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.destination / "AGENTS.md").is_file())
        self.assertTrue((self.destination / "scripts/public-export.py").is_file())
        self.assertFalse((self.destination / "SNAPSHOT.md").exists())
        self.assertFalse((self.destination / ".advisor-context.md").exists())

    def test_real_policy_blocks_private_shapes(self):
        policy = (ROOT / "public-export/denylist.txt").read_text()
        self.write("public-export/denylist.txt", policy)
        samples = ["/" + "Users/example-owner/project", ".claude-" + "personal",
                   "owner-" + "MacBook", "internal-" + "private",
                   "~/." + "secrets" + "/key", "ghp_" + "X" * 24]
        for sample in samples:
            with self.subTest(kind=samples.index(sample)):
                self.write("README.md", sample)
                result = self.run_export("--dry-run")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("denylist", result.stderr)
                self.assertNotIn(sample, result.stdout + result.stderr)

    def test_repeated_export_has_no_diff(self):
        self.assertEqual(self.run_export().returncode, 0)
        result = self.run_export("--dry-run")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("No changes.", result.stdout)
        self.assertEqual((self.destination / "README.md").read_text(), "Public project\n")


def make_binary():
    """The make these cases drive, or None where the machine has none.

    A development machine may put a wrapper ahead of make on PATH; this suite
    drives the chain with a stub, so it must not claim that lane.
    """
    for candidate in ("/usr/bin/make", "/bin/make"):
        if os.path.exists(candidate):
            return candidate
    return shutil.which("make")


@unittest.skipUnless(
    make_binary() and posix_shell(),
    "make or a POSIX shell is not on this machine",
)
class MakeGateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.source = self.base / "source"
        self.source.mkdir()
        policy = (ROOT / "public-export/allowlist.txt").read_text()
        for pattern in policy.splitlines():
            if not pattern or pattern.startswith("#"):
                continue
            for path in ROOT.glob(pattern):
                destination = self.source / path.relative_to(ROOT)
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, destination)

    def run_make(self, *args):
        env = os.environ.copy()
        for name in ("MAKEFLAGS", "MFLAGS", "MAKELEVEL"):
            env.pop(name, None)
        return subprocess.run(
            [make_binary(), "--no-print-directory", ".SHELLFLAGS=-c", *args],
            cwd=self.source, env=env, capture_output=True, text=True,
            check=False, timeout=30,
        )

    def test_quality_fails_when_export_refuses(self):
        agents = self.source / "AGENTS.md"
        original = agents.read_text()
        forbidden = "llm-" + "shared"
        agents.write_text(original + "\nInternal repository: ~/" + forbidden + "/\n")
        result = self.run_make("quality")
        output = result.stdout + result.stderr
        self.assertIn("Doc format passed:", output)
        self.assertIn("Export refused: denylist rule 6", output)
        self.assertNotIn(forbidden, output)
        self.assertNotEqual(result.returncode, 0, output)
        self.assertNotIn("Export leak check passed.", output)

    def test_ci_chain_stops_after_failed_command(self):
        driver = self.base / "make-driver"
        calls = self.source / "calls.txt"
        driver.write_text(
            "#!/bin/bash\n"
            "printf '%s\\n' \"$1\" >> calls.txt\n"
            "if [ \"$1\" = export-check ]; then\n"
            "  echo 'Injected preview failure' >&2\n"
            "  exit 7\n"
            "fi\n"
        )
        driver.chmod(0o755)
        # The driver runs through an explicit shell: make runs a recipe that
        # names MAKE directly, and Windows has no association for an extension
        # free script.
        result = self.run_make("test-ci", f"MAKE=sh '{driver}'")
        output = result.stdout + result.stderr
        self.assertIn("Injected preview failure", output)
        self.assertNotEqual(result.returncode, 0, output)
        self.assertEqual(calls.read_text().splitlines(),
                         ["quality", "test-full", "test-readers", "test-components",
                          "test-components-drift", "test-engine",
                          "build", "export-check"])
        self.assertNotIn("Isolated export and round-trip validation passed.", output)


class HardeningTests(unittest.TestCase):
    """A rule that reads only the text as written is a rule anyone can walk past.

    Each case below spells the denied value a different way and requires the same
    refusal, with a control proving the plain spelling was already refused, and a
    case proving ordinary content that merely looks encoded is left alone.
    """

    DENIED = "FORBIDDEN_VALUE"

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.source = self.base / "source"
        self.destination = self.base / "public"
        self.source.mkdir()
        self.write("public-export/allowlist.txt", "sample.txt\n")
        self.write("public-export/denylist.txt", self.DENIED + "\n")

    def write(self, name, content):
        path = self.source / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content.encode("utf-8"))
        return path

    def run_export(self, *args):
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--source", str(self.source),
             "--destination", str(self.destination), *args],
            capture_output=True, text=True, check=False,
        )

    def refuses(self, line):
        self.write("sample.txt", line + "\n")
        result = self.run_export("--dry-run")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("Export refused", result.stderr)
        return result

    def test_the_plain_spelling_is_the_control(self):
        self.refuses("a line naming " + self.DENIED)

    def test_a_zero_width_character_inside_the_value_does_not_hide_it(self):
        self.refuses("a line naming " + self.DENIED.replace("_", "\u200b_"))

    def test_a_soft_hyphen_inside_the_value_does_not_hide_it(self):
        self.refuses("a line naming " + self.DENIED.replace("_", "\u00ad_"))

    def test_the_value_in_fullwidth_letters_does_not_hide_it(self):
        fullwidth = "".join(chr(ord(char) + 0xFEE0) if char.isalpha() else char
                            for char in self.DENIED)
        self.refuses("a line naming " + fullwidth)

    def test_a_percent_encoded_value_does_not_hide_it(self):
        encoded = self.DENIED.replace("_", "%5F")
        self.refuses("a line naming " + encoded)

    def test_a_base64_encoded_value_does_not_hide_it(self):
        encoded = base64.b64encode(self.DENIED.encode()).decode()
        self.refuses("a line naming " + encoded)

    def test_a_value_spelled_with_percent_escapes_does_not_hide_it(self):
        self.write("public-export/denylist.txt", "MARKER-9\n")
        self.refuses("a line naming MARKER-%39")

    def test_ordinary_content_that_only_looks_encoded_is_left_alone(self):
        self.write("sample.txt", "\n".join([
            "commit 4f3a9c1e7b2d8f5061a4c3e9b7d2f8013569acde",
            "a paragraph with punctuation, and a long word: internationalization",
            "digest aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ]) + "\n")
        result = self.run_export("--dry-run")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_private_identity_term_is_refused_without_being_echoed(self):
        term = "OWNER" + "MARKER" + "9"
        self.write("public-export/owner-identity.txt", "# a comment\n" + term + "\n")
        self.write("sample.txt", "an allowed line mentioning " + term + "\n")
        result = self.run_export("--dry-run")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("private identity term", result.stderr)
        self.assertNotIn(term, result.stderr)
        self.assertNotIn(term, result.stdout)

    def test_an_identity_term_split_by_an_invisible_character_is_still_refused(self):
        term = "OWNER" + "MARKER" + "9"
        self.write("public-export/owner-identity.txt", term + "\n")
        self.write("sample.txt", "an allowed line mentioning "
                    + term.replace("OWNER", "OWN\u200bER") + "\n")
        result = self.run_export("--dry-run")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(term, result.stderr)

    def test_an_empty_identity_file_refuses_nothing(self):
        self.write("public-export/owner-identity.txt", "")
        self.write("sample.txt", "an ordinary line\n")
        result = self.run_export("--dry-run")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_the_identity_inventory_is_never_exportable(self):
        term = "OWNER" + "MARKER" + "9"
        self.write("public-export/owner-identity.txt", term + "\n")
        self.write("public-export/allowlist.txt", "public-export/*\n")
        self.write("sample.txt", "an ordinary line\n")
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        if self.destination.exists():
            self.assertFalse((self.destination / "public-export" / "owner-identity.txt").exists())

    def test_the_owners_personal_configuration_is_never_exportable(self):
        # The private checkout keeps its owner's own configuration and sections in
        # personal/, so an allowlist that reaches it refuses the whole export
        # rather than publishing one file of it.
        self.write("personal/config.json", '{"pane": {"custom": {}}}\n')
        self.write("sample.txt", "an ordinary line\n")
        for pattern in ("personal/*", "personal/config.json", "*/config.json"):
            with self.subTest(pattern=pattern):
                self.write("public-export/allowlist.txt", pattern + "\nsample.txt\n")
                result = self.run_export()
                self.assertNotEqual(result.returncode, 0, pattern)
                self.assertFalse((self.destination / "personal").exists(), pattern)

    def test_the_engines_manifest_directory_is_not_a_provider_home(self):
        # Every plugin carries .claude-plugin/plugin.json; the rule that keeps a
        # personal provider home out of the export matches the same prefix.
        self.write("plugins/llm-fleet/.claude-plugin/plugin.json", '{"name": "fleet"}\n')
        self.write("public-export/allowlist.txt", "plugins/llm-fleet/.claude-plugin/plugin.json\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            (self.destination / "plugins" / "llm-fleet" / ".claude-plugin" / "plugin.json").read_text(),
            '{"name": "fleet"}\n')

    def test_the_engines_environment_noun_is_not_an_environment_file(self):
        # The plugin reads which terminal it runs in through the engine's
        # environment noun; the rule that keeps an environment file out of the
        # export matches the same shape. Assembled from parts, since this file
        # is exported too.
        policy = (ROOT / "public-export/denylist.txt").read_text()
        self.write("public-export/denylist.txt", policy)
        call = "await $" + ".env" + ".get(\"TERM_PROGRAM\")\n"
        self.write("sample.ts", call)
        self.write("public-export/allowlist.txt", "sample.ts\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.destination / "sample.ts").read_text(), call)

    def test_an_environment_file_is_still_refused(self):
        policy = (ROOT / "public-export/denylist.txt").read_text()
        self.write("public-export/denylist.txt", policy)
        # The exception is the engine's method call alone: the same noun naming
        # any file, or the call's name with no call, is still an environment file.
        for sample in ("cp " + ".env" + ".local here", "source config" + ".env" + ".production",
                       "x" + ".env" + ".get", "$" + ".env" + ".production", "$" + ".env" + ".local",
                       "$." + "netrc", "$." + "npmrc", "$" + ".env" + ".get without a call"):
            with self.subTest(sample=sample):
                self.write("README.md", sample + "\n")
                self.write("public-export/allowlist.txt", "README.md\n")
                result = self.run_export("--dry-run")
                self.assertNotEqual(result.returncode, 0, sample)
                self.assertIn("denylist", result.stderr)

    def test_a_process_prefixed_environment_accessor_is_not_an_environment_file(self):
        # Node's own accessor shares the environment file's shape and is code.
        policy = (ROOT / "public-export/denylist.txt").read_text()
        self.write("public-export/denylist.txt", policy)
        source = "const host = " + "process.env." + "HOST_CLI || \"host\";\n"
        self.write("runner.ts", source)
        other = "const token = " + "process.env." + "API_TOKEN;\n"
        self.write("reader.ts", other)
        self.write("public-export/allowlist.txt", "runner.ts\nreader.ts\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.destination / "runner.ts").read_text(), source)

    def test_a_dot_directory_below_home_is_not_a_home_username(self):
        # A state folder below home is not a user's name; a real home still is.
        policy = (ROOT / "public-export/denylist.txt").read_text()
        self.write("public-export/denylist.txt", policy)
        accepted = "{\"stateDir\": \"/machine/" + "home/" + ".local/state/fleet\"}\n"
        self.write("fixture.json", accepted)
        self.write("public-export/allowlist.txt", "fixture.json\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        refused = "read /" + "home/" + "alice/notes\n"
        self.write("README.md", refused)
        self.write("public-export/allowlist.txt", "README.md\n")
        result = self.run_export("--dry-run")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("denylist", result.stderr)

    def test_an_environment_file_named_with_the_engines_noun_is_refused_by_path(self):
        policy = (ROOT / "public-export/denylist.txt").read_text()
        self.write("public-export/denylist.txt", policy)
        name = "config/fixtures/example/$" + ".env" + ".production.json"
        self.write("sample.txt", "an ordinary line\n")
        self.write(name, "{}\n")
        self.write("public-export/allowlist.txt", "sample.txt\n" + name + "\n")
        result = self.run_export("--dry-run")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("denylist", result.stderr)

    def test_a_provider_home_is_still_refused(self):
        # Assembled from parts: this file is exported, and a provider home spelled
        # out here is a provider home the export would have to refuse.
        rule = "\\.(?:claude|codex|gemini)-(?!plugin\\b)[A-Za-z0-9_-]+"
        self.write("public-export/denylist.txt", rule + "\n")
        for suffix in ("-dsk/jobs/state.json", "-kimi/settings.json"):
            name = "homes/." + "claude" + suffix
            with self.subTest(suffix=suffix):
                self.write("sample.txt", "an ordinary line\n")
                self.write(name, "a value\n")
                self.write("public-export/allowlist.txt", "sample.txt\n" + name + "\n")
                result = self.run_export("--dry-run")
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("Export refused", result.stderr)

    def test_a_held_destination_refuses_the_write(self):
        self.write("sample.txt", "an ordinary line\n")
        self.destination.mkdir()
        (self.destination / ".fleet-export.lock").write_text("1")
        result = self.run_export()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("another export holds this destination", result.stderr)
        self.assertFalse((self.destination / "sample.txt").exists())

    def test_a_dry_run_takes_no_lock(self):
        self.write("sample.txt", "an ordinary line\n")
        self.destination.mkdir()
        result = self.run_export("--dry-run")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.destination / ".fleet-export.lock").exists())

    def test_an_abandoned_lock_is_taken_over_and_released(self):
        self.write("sample.txt", "an ordinary line\n")
        self.destination.mkdir()
        lock = self.destination / ".fleet-export.lock"
        lock.write_text("1")
        old = time.time() - 3600
        os.utime(lock, (old, old))
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.destination / "sample.txt").read_text(), "an ordinary line\n")
        self.assertFalse(lock.exists())

    def test_a_console_that_cannot_encode_the_plan_does_not_refuse_the_export(self):
        # Windows console encoding is not a reason to refuse an export that is
        # safe: the plan is a preview, and a character it cannot draw is not a leak.
        self.write("sample.txt", "a line with an em dash " + chr(0x2014) + " inside it\n")
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--source", str(self.source),
             "--destination", str(self.destination), "--dry-run"],
            capture_output=True, text=True, check=False,
            env={**os.environ, "PYTHONIOENCODING": "ascii"},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("Export refused", result.stderr)

    def test_a_released_lock_leaves_a_writable_destination(self):
        self.write("sample.txt", "an ordinary line\n")
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)
        self.write("sample.txt", "a changed line\n")
        second = self.run_export()
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual((self.destination / "sample.txt").read_text(), "a changed line\n")

    def test_an_abandoned_lock_is_not_reported_as_an_unmanaged_file(self):
        self.write("sample.txt", "an ordinary line\n")
        first = self.run_export()
        self.assertEqual(first.returncode, 0, first.stderr)
        lock = self.destination / ".fleet-export.lock"
        lock.write_text("1")
        old = time.time() - 3600
        os.utime(lock, (old, old))
        (self.destination / "sample.txt").write_text("an edited line\n")
        result = self.run_export()
        self.assertEqual(result.returncode, 0, result.stderr)


def exported_paths(root: Path) -> set[str]:
    """Every file the repository's own allowlist selects, as a relative POSIX path."""
    selected: set[str] = set()
    for pattern in (root / "public-export/allowlist.txt").read_text(encoding="utf-8").splitlines():
        if not pattern or pattern.startswith("#"):
            continue
        for path in root.glob(pattern):
            if path.is_file():
                selected.add(path.relative_to(root).as_posix())
    return selected


TYPESCRIPT_STATEMENT = re.compile(r"^[ \t]*(?:import|export)\b")
TYPESCRIPT_DIRECT = re.compile(r"""^[ \t]*(?:import|export)[ \t]*\(?[ \t]*["'](\.{1,2}/[^"']+)["']""")
TYPESCRIPT_SPECIFIER = re.compile(r"""^["'](\.{1,2}/[^"']+)["']""")
TYPESCRIPT_IMPORT_EQUALS = re.compile(
    r"""^[ \t]*(?:import|export)[ \t]+\w+[ \t]*=[ \t]*require\([ \t]*["'](\.{1,2}/[^"']+)["']""")
DYNAMIC_CALL = re.compile(r"(?:import\(|new\s+URL\()")
DYNAMIC_LOADERS = {"spec_from_file_location", "run_path"}
IMPORT_LOADERS = {"import_module", "__import__"}
PATH_JOINERS = {"Path", "PurePath", "join", "joinpath"}
PATH_TRANSFORMS = {"with_name", "with_stem", "with_suffix"}
PROCESS_RUNNERS = {"run", "check_output", "check_call", "call", "Popen", "create_subprocess_exec"}
EXEC_RUNNERS = {"execv", "execve"}
SCRIPT_EXTENSIONS = {".py", ".ts", ".js", ".mjs", ".cjs", ".sh"}
INTERPRETER_NAMES = {"python", "python3", "py", "node", "bash", "sh"}
LOADER_FLAGS = {"--import", "--require", "--loader", "--experimental-loader", "-r"}
PATH_WRAPPERS = {"str", "Path", "PurePath", "fspath", "abspath", "resolve",
                 "realpath", "normpath", "absolute"}
CONTINUATION_CHARS = set(",([{=+-*/<>|&?:\\")
CONTINUATION_WORDS = {"from", "import", "export", "as", "type", "of", "new", "const", "let", "var"}
REAL_EXTENSIONS = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"}


class AmbiguousLoad(RuntimeError):
    """A loaded path whose tail names more than one file: it cannot be read without a guess."""


REGEX_AFTER_KEYWORDS = {
    "return", "typeof", "case", "in", "void", "delete", "throw",
    "new", "instanceof", "else", "do", "yield", "await", "default",
}
CONDITION_KEYWORDS = {"if", "while", "for", "switch"}
IDENTIFIER_CHARS = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$")
POSTFIX_CHARS = set("!+-")


def _skip_gap(text: str, index: int) -> int:
    """Where the next token starts: spaces, line breaks and comments are not tokens."""
    while index < len(text):
        if text[index] in " \t\r\n":
            index += 1
        elif text.startswith("/*", index):
            close = text.find("*/", index + 2)
            index = len(text) if close < 0 else close + 2
        elif text.startswith("//", index):
            newline = text.find("\n", index)
            index = len(text) if newline < 0 else newline
        else:
            break
    return index


def _literal_end(text: str, index: int) -> int:
    """Where the string starting at this quote closes, or the line break it stops at.

    An unterminated quote ends at its own line: masking to the end of the file would
    hide every load below a typo."""
    quote = text[index]
    position = index + 1
    while position < len(text):
        if text[position] == "\\":
            position += 2
            continue
        if text[position] == quote:
            return position + 1
        if text[position] == "\n":
            return position
        position += 1
    return len(text)


def _regex_end(text: str, index: int) -> int:
    """Where a regex literal starting at this slash closes, or -1 when it does not."""
    position = index + 1
    in_class = False
    while position < len(text):
        character = text[position]
        if character == "\\":
            position += 2
            continue
        if character == "\n":
            return -1
        if character == "[":
            in_class = True
        elif character == "]":
            in_class = False
        elif character == "/" and not in_class:
            return position
        position += 1
    return -1


def blank_literals(text: str) -> str:
    """The text with every literal and comment blanked to spaces, same length.

    One forward pass carries what the last significant token was, so a slash divides
    only after a value and a comment's last word is never read as one. A template's
    `${...}` substitution is code, not text: the literal chunks around it are blanked
    and the code inside it is read, so a load written there is found.
    """
    blanked = list(text)
    position = 0
    value_before = False
    dot_before = False
    last_word = ""
    frames: list[str | None] = []
    length = len(text)
    substitutions: list[int] = []

    def blank(start: int, end: int) -> None:
        for offset in range(start, min(end, length)):
            if blanked[offset] != "\n":
                blanked[offset] = " "

    while position < length:
        character = text[position]
        if substitutions and substitutions[-1] < 0:
            # Inside a template's literal text: every byte here is text, not code.
            if character == "\\":
                blank(position, position + 2)
                position += 2
            elif character == "`":
                blank(position, position + 1)
                substitutions.pop()
                position += 1
                value_before, dot_before = True, False
            elif text.startswith("${", position):
                substitutions.append(0)
                position += 2
                value_before, dot_before = False, False
            else:
                blank(position, position + 1)
                position += 1
        elif character in " \t\r\n":
            position += 1
        elif text.startswith("//", position):
            end = text.find("\n", position)
            end = length if end < 0 else end
            blank(position, end)
            position = end
        elif text.startswith("/*", position):
            close = text.find("*/", position + 2)
            end = length if close < 0 else close + 2
            blank(position, end)
            position = end
        elif character in "'\"":
            end = _literal_end(text, position)
            blank(position, end)
            position = end
            value_before, dot_before = True, False
        elif character == "`":
            blank(position, position + 1)
            substitutions.append(-1)
            position += 1
        elif character in IDENTIFIER_CHARS:
            start = position
            while position < length and text[position] in IDENTIFIER_CHARS:
                position += 1
            word = text[start:position]
            in_for_head = bool(frames) and frames[-1] == "for"
            value_before = dot_before or (
                word not in REGEX_AFTER_KEYWORDS and not (word == "of" and in_for_head))
            last_word = word
            dot_before = False
        elif character == "(":
            frames.append(last_word if last_word in CONDITION_KEYWORDS and not dot_before else None)
            last_word = ""
            value_before, dot_before = False, False
            position += 1
        elif character == ")":
            # A condition's `)` ends the head of if, while, for or switch, so what
            # follows it is a statement and a slash there opens a regex.
            condition = frames.pop() if frames else None
            last_word = ""
            value_before, dot_before = condition is None, False
            position += 1
        elif character == ".":
            dot_before = True
            position += 1
        elif character == "/":
            end = -1 if value_before else _regex_end(text, position)
            if end >= 0:
                blank(position, end + 1)
                position = end + 1
                value_before, dot_before = True, False
            else:
                position += 1
                value_before, dot_before = False, False
        elif character in POSTFIX_CHARS and value_before:
            # A postfix `!` or a doubled `++`/`--` ends the value it follows; a single
            # `+` or `-` is binary and the expression continues.
            position += 1
            if character == "!":
                pass
            elif text[position:position + 1] == character:
                position += 1
            else:
                value_before = False
            dot_before = False
        elif character == "{":
            if substitutions:
                substitutions[-1] += 1
            last_word = ""
            value_before, dot_before = False, False
            position += 1
        elif character == "}":
            if substitutions and substitutions[-1] == 0:
                blank(position, position + 1)
                substitutions.pop()
            else:
                if substitutions:
                    substitutions[-1] -= 1
                value_before, dot_before = False, False
            last_word = ""
            position += 1
        else:
            # An object key or a label named for a condition word is not a condition:
            # `{ if: (n) / 2 }` divides, so the word ends where its `:` begins.
            last_word = ""
            value_before = character in ")]"
            dot_before = False
            position += 1
    return "".join(blanked)


def unquoted_from(statement: str) -> int:
    """Where the clause word `from` stands outside a literal or a comment, or -1.

    The clause word is the first one a quoted name follows: `from` is not reserved,
    so a binding or an exported name can carry it (`import { from } from "./x.js"`),
    a member named `from` (`Array.from(...)`) is code, and a `from` used later on the
    same line is code too."""
    masked = blank_literals(statement)
    index = masked.find("from")
    while index >= 0:
        before = masked[index - 1:index]
        after = masked[index + 4:index + 5]
        if (not (before.isalnum() or before in "_$.")
                and not (after.isalnum() or after in "_$")):
            rest = _skip_gap(statement, index + 4)
            if rest < len(statement) and statement[rest] in "'\"":
                return index
        index = masked.find("from", index + 1)
    return -1


def from_clause(statement: str) -> tuple[bool, str | None]:
    """Whether a from clause is complete, and the relative specifier it names.

    A clause is complete only once the word `from` stands before a quoted name;
    one written at the end of a line waits for the name on the line below."""
    index = unquoted_from(statement)
    if index >= 0:
        start = _skip_gap(statement, index + 4)
        if start >= len(statement) or statement[start] not in "'\"":
            return False, None
        match = TYPESCRIPT_SPECIFIER.match(statement[start:])
        return True, match[1] if match else None
    equals = TYPESCRIPT_IMPORT_EQUALS.match(statement)
    if equals:
        return True, equals[1]
    direct = TYPESCRIPT_DIRECT.match(statement)
    return (True, direct[1]) if direct else (False, None)


def statement_ended(statement: str) -> bool:
    """Whether nothing of this statement can follow on a later line."""
    complete, _ = from_clause(statement)
    if complete:
        return True
    depth = 0
    for character in blank_literals(statement):
        if character in "([{":
            depth += 1
        elif character in ")]}":
            depth -= 1
    if depth > 0:
        return False
    tail = statement.rstrip()
    if not tail or tail.endswith(";"):
        return True
    if tail[-1] in CONTINUATION_CHARS:
        return False
    return tail.split()[-1] not in CONTINUATION_WORDS


def dynamic_specifier(text: str, start: int) -> str | None:
    """The relative module a dynamic import or a `new URL(path, base)` call names.

    The name may stand behind a comment a bundler reads, and a template with no
    substitution names it the same way a quoted string does."""
    paren = text.find("(", start)
    if paren < 0:
        return None
    quote = _skip_gap(text, paren + 1)
    if quote >= len(text):
        return None
    delimiter = text[quote]
    if delimiter == "`":
        end = text.find("`", quote + 1)
        if end < 0 or "${" in text[quote + 1:end]:
            return None
        name = text[quote + 1:end]
    elif delimiter in "'\"":
        end = _literal_end(text, quote)
        if not text[end - 1:end] == delimiter:
            return None
        name = text[quote + 1:end - 1]
    else:
        return None
    return name if name.startswith(("./", "../")) else None


def typescript_specifiers(text: str) -> list[str]:
    """The relative specifiers a TypeScript file imports.

    A statement starts where a line begins, or after a `;` on the same line, with
    `import` or `export`, and runs on while brackets are open or its clause waits
    for a name. The starts are read from the masked text, so text that only looks
    like an import inside a fixture string is never read, and neither is a `from`
    that stands inside a string or a comment. A dynamic import and `new URL(path,
    import.meta.url)` name a module without a statement, and are read only where
    the call itself stands outside a string or a comment.
    """
    masked = blank_literals(text)
    # Both sides split on the same character: a line separator Python knows and
    # JavaScript does not would step the raw lines out of step with the masked ones.
    lines = text.split("\n")
    starts: list[tuple[int, int]] = []
    for number, masked_line in enumerate(masked.split("\n")):
        offset = 0
        for segment in masked_line.split(";"):
            column = offset + len(segment) - len(segment.lstrip())
            if TYPESCRIPT_STATEMENT.match(lines[number][column:] if number < len(lines) else ""):
                starts.append((number, column))
            offset += len(segment) + 1
    found: list[str] = []
    for number, column in starts:
        statement = lines[number][column:]
        following = number + 1
        while following < len(lines):
            next_line = lines[following].lstrip()
            if statement_ended(statement) and not (
                    next_line.startswith("from") and not from_clause(statement)[0]):
                break
            # A clause may stand on the line after a closing brace, or end that line
            # and hold its name on the one below.
            statement += "\n" + lines[following]
            following += 1
        specifier = from_clause(statement)[1]
        if specifier:
            found.append(specifier)
    for call in DYNAMIC_CALL.finditer(masked):
        name = dynamic_specifier(text, call.start())
        if name:
            found.append(name)
    return found


def walk_package(start: Path, parts: list[str]) -> set[Path]:
    """The files a dotted name reaches from `start`: the module and each initializer it runs."""
    if not parts:
        return {start / "__init__.py"} if (start / "__init__.py").is_file() else set()
    found: set[Path] = set()
    directory = start
    for part in parts[:-1]:
        directory = directory / part
        initializer = directory / "__init__.py"
        if not initializer.is_file():
            return found
        found.add(initializer)
    last = directory / parts[-1]
    for candidate in (last.with_suffix(".py"), last / "__init__.py"):
        if candidate.is_file():
            found.add(candidate)
    return found


def relative_base(path: Path, level: int) -> Path:
    """The folder a `from . import x` with this many leading dots resolves against."""
    base = path.parent
    for _ in range(level - 1):
        base = base.parent
    return base


class Scopes:
    """What each name holds where a call reads it, resolved the way Python runs it.

    A scope is the module, a class body, a function or a lambda. A name holds a value
    here only when its scope binds it once and that binding is a value this check
    reads; a name a scope binds is shadowed there even when its binding cannot be
    read, so the search never reaches an outer scope past one. A function reads its
    own scope and the functions around it, never a class body, as Python runs it; a
    statement in a class body reads the body, then the module.

    Read: a list or tuple literal (a star spread from another readable list), a `+` of
    two of those, a name, and the assignment of one to a name, annotated or not, with
    `+=` joining its value to the one before. A list changed in place after it was
    bound holds no value this check claims. Not read, and stated as a gap rather than
    guessed at: an f-string, a comprehension's result, a call's result, an attribute
    such as `self.args`, and a name bound twice in one scope."""

    def __init__(self, tree: ast.AST) -> None:
        self.module = tree
        self._parent: dict[int, ast.AST] = {}
        self._bindings: dict[tuple[int, str], ast.expr | None] = {}
        self._scope_of: dict[int, ast.AST] = {}
        self._held_in: dict[int, ast.AST] = {}
        self._visit(tree, tree)

    MUTATING_METHODS = {"append", "extend", "insert", "remove", "pop", "clear",
                        "sort", "reverse", "__setitem__", "__delitem__"}

    def _visit(self, node: ast.AST, scope: ast.AST) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            self._open_function(node, scope)
            return
        if isinstance(node, ast.ClassDef):
            self._open_class(node, scope)
            return
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            self._open_comprehension(node, scope)
            return
        if isinstance(node, ast.Call):
            self._scope_of[id(node)] = scope
            self._shadow_mutated(scope, node)
        if isinstance(node, ast.AnnAssign):
            if node.value is not None:
                self._bind_targets(scope, [node.target], node.value)
        elif isinstance(node, ast.Assign):
            self._bind_targets(scope, node.targets, node.value)
        elif isinstance(node, ast.AugAssign):
            self._augment(scope, node)
        elif isinstance(node, (ast.For, ast.AsyncFor, ast.NamedExpr)):
            self._bind_targets(scope, [node.target], None)
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                if item.optional_vars is not None:
                    self._bind_targets(scope, [item.optional_vars], None)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                name = alias.asname or alias.name.split(".")[0]
                self._bindings[(id(scope), name)] = None
        elif isinstance(node, ast.ExceptHandler) and node.name:
            self._bindings[(id(scope), node.name)] = None
        elif isinstance(node, ast.Delete):
            self._shadow_deleted(scope, node)
        elif isinstance(node, ast.Nonlocal):
            # A nonlocal statement writes the name where the function around it binds it,
            # so that binding no longer holds the value it stated.
            holder = self._parent.get(id(scope))
            while holder is not None and holder is self.module:
                holder = self._parent.get(id(holder))
            if holder is not None:
                for name in node.names:
                    self._bindings[(id(holder), name)] = None
        elif isinstance(node, ast.Global):
            # A global statement makes the function's assignments write the module's name.
            for name in node.names:
                self._bindings[(id(self.module), name)] = None
        for child in ast.iter_child_nodes(node):
            self._visit(child, scope)

    def _open_function(self, node: ast.AST, scope: ast.AST) -> None:
        name = getattr(node, "name", None)
        if name is not None:
            self._bindings[(id(scope), name)] = None
        for decorator in getattr(node, "decorator_list", []):
            self._visit(decorator, scope)
        self._parent[id(node)] = scope
        self._scope_of[id(node)] = node
        arguments = getattr(node, "args", None)
        if arguments is not None:
            for default in arguments.defaults + [d for d in arguments.kw_defaults
                                                 if d is not None]:
                self._visit(default, scope)
            for group in (arguments.posonlyargs, arguments.args, arguments.kwonlyargs):
                for argument in group:
                    self._bindings[(id(node), argument.arg)] = None
            for extra in (arguments.vararg, arguments.kwarg):
                if extra is not None:
                    self._bindings[(id(node), extra.arg)] = None
        body = getattr(node, "body", [])
        for statement in body if isinstance(body, list) else [body]:
            self._visit(statement, node)

    def _open_class(self, node: ast.ClassDef, scope: ast.AST) -> None:
        for decorator in node.decorator_list + node.bases:
            self._visit(decorator, scope)
        self._parent[id(node)] = scope
        self._bindings[(id(scope), node.name)] = None
        for statement in node.body:
            self._visit(statement, node)

    def _open_comprehension(self, node: ast.AST, scope: ast.AST) -> None:
        # Python 3 runs a comprehension in its own scope, and its target does not leak.
        self._parent[id(node)] = scope
        self._scope_of[id(node)] = node
        for generator in getattr(node, "generators", []):
            self._bind_targets(node, [generator.target], None)
            self._visit(generator.iter, node)
            for condition in generator.ifs:
                self._visit(condition, node)
        for part in ("elt", "key", "value"):
            held = getattr(node, part, None)
            if held is not None:
                self._visit(held, node)

    def _shadow_mutated(self, scope: ast.AST, node: ast.Call) -> None:
        """A list changed in place after it was bound no longer holds what it stated.

        The shadow lands where the name is bound, not where the mutation is written: a
        list the module binds and a function appends to is no longer the list it stated."""
        func = node.func
        if not (isinstance(func, ast.Attribute) and func.attr in self.MUTATING_METHODS):
            return
        if isinstance(func.value, ast.Name):
            _, holder = self.holding(func.value.id, scope)
            if holder is not None:
                self._bindings[(id(holder), func.value.id)] = None

    def _shadow_deleted(self, scope: ast.AST, node: ast.Delete) -> None:
        """`del name[i]` changes the list the name holds, as an append does."""
        for target in node.targets:
            held = target.value if isinstance(target, ast.Subscript) else target
            if isinstance(held, ast.Name):
                _, holder = self.holding(held.id, scope)
                if holder is not None:
                    self._bindings[(id(holder), held.id)] = None

    def _bind_targets(self, scope: ast.AST, targets: list[ast.expr],
                      value: ast.expr | None) -> None:
        for target in targets:
            if isinstance(target, ast.Name):
                key = (id(scope), target.id)
                self._bindings[key] = value if key not in self._bindings else None
            else:
                for bound in ast.walk(target):
                    if isinstance(bound, ast.Name):
                        self._bindings[(id(scope), bound.id)] = None

    def _augment(self, scope: ast.AST, node: ast.AugAssign) -> None:
        if not isinstance(node.target, ast.Name) or not isinstance(node.op, ast.Add):
            return
        key = (id(scope), node.target.id)
        prior = self._bindings.get(key)
        self._bindings[key] = (ast.BinOp(left=prior, op=ast.Add(), right=node.value)
                               if prior is not None else None)

    def scope_for(self, node: ast.AST) -> ast.AST:
        """The scope a call sits in."""
        return self._scope_of.get(id(node), self.module)

    def holding(self, name: str, scope: ast.AST) -> tuple[ast.expr | None, ast.AST | None]:
        """The value a name holds here and the scope that binds it."""
        holder: ast.AST | None = scope
        while holder is not None:
            if not isinstance(holder, ast.ClassDef) or holder is scope:
                key = (id(holder), name)
                if key in self._bindings:
                    return self._bindings[key], holder
            holder = self._parent.get(id(holder))
        return None, None

    def value(self, name: str, scope: ast.AST) -> ast.expr | None:
        return self.holding(name, scope)[0]

    def held_in(self, node: ast.AST) -> ast.AST | None:
        """The scope a list element was held in, when it came through a name."""
        return self._held_in.get(id(node))

    def remember(self, node: ast.AST, scope: ast.AST) -> None:
        """Record the scope an element was read in, so it resolves there later."""
        self._held_in.setdefault(id(node), scope)

    def elements(self, node: ast.expr, scope: ast.AST, depth: int = 0) -> list[ast.expr]:
        """The items a node holds as an argv, with a name resolved and a star spread.

        A name is read in the scope that bound it, so a value it holds resolves there
        and not at the call that uses it."""
        if depth > 8:
            return []
        if isinstance(node, (ast.List, ast.Tuple)):
            items: list[ast.expr] = []
            for element in node.elts:
                if isinstance(element, ast.Starred):
                    items.extend(self.elements(element.value, scope, depth + 1))
                else:
                    self._held_in.setdefault(id(element), scope)
                    items.append(element)
            return items
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            joined = (self.elements(node.left, scope, depth + 1)
                      + self.elements(node.right, scope, depth + 1))
            for element in joined:
                self._held_in.setdefault(id(element), scope)
            return joined
        if isinstance(node, ast.Name):
            held, holder = self.holding(node.id, scope)
            if held is None or holder is None:
                return []
            return self.elements(held, holder, depth + 1)
        return []


class NamePaths:
    """The folder names a name holds where a call reads it, as the path helpers' lookup.

    A binding is read in the scope that made it, so a name its value holds resolves
    there and not in the scope of the call. A chain that meets itself stops rather
    than recursing."""

    def __init__(self, scopes: Scopes, scope: ast.AST,
                 seen: frozenset[str] = frozenset()) -> None:
        self._scopes = scopes
        self._scope = scope
        self._seen = seen
        self._cache: dict[str, list[str] | None] = {}

    def get(self, name: str, default: list[str] | None = None) -> list[str] | None:
        if name in self._cache:
            return self._cache[name]
        parts: list[str] | None = None
        held, holder = self._scopes.holding(name, self._scope)
        if held is not None and holder is not None and name not in self._seen:
            parts = path_parts(held, NamePaths(self._scopes, holder,
                                               self._seen | {name}))
        self._cache[name] = parts
        return parts if parts is not None else default

    def __contains__(self, name: object) -> bool:
        return isinstance(name, str) and self.get(name) is not None

    def __getitem__(self, name: str) -> list[str]:
        parts = self.get(name)
        if parts is None:
            raise KeyError(name)
        return parts


def joined_parts(node: ast.Call, assigned: NamePaths) -> list[str] | None:
    """The constant folder names a joinpath() or os.path.join() call appends.

    A first argument that names nothing is the base the call starts from, not a
    name appended to it: `os.path.join(dirname(__file__), "scripts", "x.py")`."""
    func = node.func
    name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", "")
    if name not in PATH_JOINERS:
        return None
    parts: list[str] = []
    for position, argument in enumerate(node.args):
        if isinstance(argument, ast.Constant) and isinstance(argument.value, str):
            parts.append(argument.value)
        elif isinstance(argument, ast.Name) and argument.id in assigned:
            parts.extend(assigned[argument.id])
        elif position == 0 and name in {"join", "Path", "PurePath"}:
            # These take their base as the first argument, so one that names nothing
            # is the base they start from. `joinpath` takes its base as the receiver,
            # so an unresolved first argument there is a gap.
            continue
        else:
            return None
    return parts or None


def flatten(parts: list[str]) -> list[str]:
    """The names, with any name holding a separator split so it compares path by path.

    A `.` names the folder it stands in, so it is dropped: `"./scripts/x.py"` and
    `"scripts/x.py"` reach the same file. A `..` climbs out of the name before it."""
    names: list[str] = []
    for part in parts:
        for piece in part.split("/"):
            if piece in {"", "."}:
                continue
            if piece == "..":
                if names:
                    names.pop()
                continue
            names.append(piece)
    return names


def transformed_parts(node: ast.Call, assigned: NamePaths) -> list[str] | None:
    """The names a with_name(), with_stem() or with_suffix() call ends in.

    A receiver the chain cannot name loses its folder alone: with_name() states the
    whole file name, so its tail is still the file the call loads. `as_uri()` keeps
    the path it was given, which is how a test hands one to node as a prelude."""
    func = node.func
    if isinstance(func, ast.Attribute) and func.attr == "as_uri" and not node.args:
        return path_parts(func.value, assigned)
    if not (isinstance(func, ast.Attribute) and func.attr in PATH_TRANSFORMS):
        return None
    if len(node.args) != 1 or not (isinstance(node.args[0], ast.Constant)
                                   and isinstance(node.args[0].value, str)):
        return None
    added = node.args[0].value
    base = path_parts(func.value, assigned)
    if not base:
        return [added] if func.attr == "with_name" else None
    name = base[-1]
    stem, dot, suffix = name.rpartition(".")
    if func.attr == "with_name":
        return base[:-1] + [added]
    if func.attr == "with_stem":
        return base[:-1] + [added + ("." + suffix if dot else "")]
    return base[:-1] + [(stem if dot else name) + added]


def path_parts(node: ast.expr, assigned: NamePaths) -> list[str] | None:
    """The constant folder names a `/` chain or a joined call ends in, or None."""
    parts: list[str] = []
    while True:
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            if isinstance(node.right, ast.Constant) and isinstance(node.right.value, str):
                parts.append(node.right.value)
            elif isinstance(node.right, ast.Name):
                held = assigned.get(node.right.id)
                if not held:
                    return None
                parts.extend(reversed(held))
            else:
                return None
            node = node.left
        elif isinstance(node, ast.Call):
            transformed = transformed_parts(node, assigned)
            if transformed is not None:
                return flatten(transformed) or None
            appended = joined_parts(node, assigned)
            if appended is None:
                return None
            parts.extend(reversed(appended))
            if not isinstance(node.func, ast.Attribute):
                break
            node = node.func.value
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            return flatten(list(reversed(parts + [node.value]))) or None
        else:
            break
    if isinstance(node, ast.Name) and node.id in assigned:
        if not parts:
            return flatten(assigned[node.id]) or None
        parts.extend(reversed(assigned[node.id]))
    return flatten(list(reversed(parts))) or None


IGNORED_DIRECTORIES = {".git", ".claude", "node_modules"}


def tree_index(root: Path) -> list[str]:
    """Every file under `root` as a relative POSIX path, read once with the heavy folders pruned."""
    root = root.resolve()
    found: list[str] = []
    for folder, directories, files in os.walk(root):
        directories[:] = [name for name in directories if name not in IGNORED_DIRECTORIES]
        base = Path(folder)
        for name in sorted(files):
            path = base / name
            if path.is_file():
                found.append(path.relative_to(root).as_posix())
    return found


def loaded_tail(root: Path, parts: list[str], index: list[str]) -> Path | None:
    """The one file whose relative path ends in these names, or None when none does.

    A folder the call computed is not in the constant chain, so the tail is what is
    left to match. One file answers it; two leave the answer a guess, and a guess is
    reported rather than taken. The tree is read once per check, not once per load:
    a walk of the copy a mutation slice runs in is minutes of work."""
    wanted = "/".join(part for name in parts for part in name.split("/") if part)
    directories = wanted.split("/")
    matches = [relative for relative in index
               if relative.split("/")[-len(directories):] == directories]
    if len(matches) > 1:
        raise AmbiguousLoad("a loaded path names more than one file: %s" % ", ".join(matches))
    return root.resolve() / matches[0] if matches else None


def dynamic_target(call: ast.Call, root: Path, scopes: Scopes,
                   loaders: dict[str, str], index: list[str]) -> Path | None:
    """The file a `spec_from_file_location` or `run_path` call names, when it is a constant path."""
    if isinstance(call.func, ast.Attribute):
        name = call.func.attr
    else:
        bound = getattr(call.func, "id", "")
        name = loaders.get(bound, bound)
    if name not in DYNAMIC_LOADERS:
        return None
    candidates: list[ast.expr] = []
    keyword = "location" if name == "spec_from_file_location" else "path"
    for word in call.keywords:
        if word.arg == keyword:
            candidates.append(word.value)
    if name == "spec_from_file_location":
        # The first positional argument is the module's name; the path is the second.
        candidates.extend(call.args[1:])
        candidates.extend(call.args[:1])
    else:
        candidates.extend(call.args)
    for argument in candidates:
        parts = path_parts(unwrapped(argument),
                           NamePaths(scopes, scopes.scope_for(call)))
        if not parts:
            continue
        # The constant chain may name a folder the call computed, and the root file the
        # chain spells is only the first candidate: one that matches the tail beside it
        # makes the answer a guess, and a guess is reported rather than taken.
        return loaded_tail(root, parts, index)
    return None


def unwrapped(node: ast.expr) -> ast.expr:
    """The path inside `str(...)`, `Path(...)`, `abspath(...)`, `resolve()` or `realpath()`."""
    while isinstance(node, ast.Call):
        name = getattr(node.func, "id", "") or getattr(node.func, "attr", "")
        if name not in PATH_WRAPPERS:
            break
        if node.args:
            node = node.args[0]
        elif isinstance(node.func, ast.Attribute):
            # `path.resolve()` names no argument and keeps its receiver's path.
            node = node.func.value
        else:
            break
    return node


VALUE_FLAGS = LOADER_FLAGS | {"-W", "-X", "-C", "-r", "-o", "-u", "--test-reporter",
                              "--test-reporter-destination", "--input-type", "--conditions"}
ENV_VALUE_FLAGS = {"-u", "-C", "-S", "--unset", "--chdir"}
CODE_FLAGS = {"-c", "-m"}
SHORT_FLAGS = {"-c", "-m", "-u", "-B", "-E", "-I", "-O", "-q", "-s",
               "-S", "-v", "-W", "-X", "-C", "-r", "-i", "-b", "-d"}
ENV_PROGRAMS = {"env"}
ASSIGNMENT_WORD = re.compile(r"[A-Za-z_][A-Za-z0-9_]*=")


def program_word(element: ast.expr, scopes: Scopes,
                 scope: ast.AST) -> tuple[ast.expr, ast.AST]:
    """An argv element with any name it is resolved through, as far as the scopes read.

    A name is read in the scope that bound it, so a program held in a module constant
    resolves there and not at a call that sits inside a function rebinding the name.
    The scope it resolved in comes back with it, so a value the word carries is read there."""
    held, holder = element, scopes.held_in(element) or scope
    for _ in range(8):
        if not isinstance(held, ast.Name):
            break
        value, bound_in = scopes.holding(held.id, holder)
        if value is None or bound_in is None:
            break
        held, holder = value, bound_in
    return held, holder


def interpreter_name(word: ast.expr) -> str | None:
    """The interpreter a program word names, or None when it names one this check reads not."""
    if isinstance(word, ast.Attribute) and word.attr == "executable":
        return "python"
    if isinstance(word, ast.Constant) and isinstance(word.value, str):
        name = Path(word.value).name.lower().split(".")[0]
        if name in INTERPRETER_NAMES or name in ENV_PROGRAMS:
            return name
    return None


def assignment_word(word: ast.expr) -> bool:
    """An `env NAME=VALUE` word, which sets an environment and names no program."""
    return (isinstance(word, ast.Constant) and isinstance(word.value, str)
            and bool(ASSIGNMENT_WORD.match(word.value)))


def flag_word(element: ast.expr, scopes: Scopes, scope: ast.AST) -> str | None:
    """The flag an argv element is, standalone or joined with `=`, or None.

    A short word is one flag, whole: `-Werror` is not `-W` with a value, and `-rn` is
    not node's loader, so a program this check cannot name that carries one is not
    read as node."""
    held, _ = program_word(element, scopes, scope)
    if isinstance(held, ast.Constant) and isinstance(held.value, str):
        text = held.value
        if text.startswith("--"):
            return text.split("=", 1)[0]
        if text.startswith("-") and len(text) > 1:
            return text
    elif (isinstance(held, ast.BinOp) and isinstance(held.op, ast.Add)
          and isinstance(held.left, ast.Constant) and isinstance(held.left.value, str)
          and held.left.value.startswith("--")):
        return held.left.value.split("=", 1)[0]
    return None


def flag_value(element: ast.expr, scopes: Scopes,
               scope: ast.AST) -> tuple[ast.expr, ast.AST] | None:
    """The value a flag carries itself, and the scope that holds it.

    `--import=x` carries a constant, and `"--import=" + x` carries a name the scope
    that bound the flag reads, not the scope of the call that runs it."""
    held, holder = program_word(element, scopes, scope)
    if (isinstance(held, ast.Constant) and isinstance(held.value, str)
            and held.value.startswith("--") and "=" in held.value):
        return ast.Constant(value=held.value.split("=", 1)[1]), holder
    if (isinstance(held, ast.BinOp) and isinstance(held.op, ast.Add)
            and isinstance(held.left, ast.Constant) and isinstance(held.left.value, str)
            and held.left.value.startswith("--") and "=" in held.left.value):
        return held.right, holder
    return None


def module_paths(name: str) -> list[str]:
    """The files Python runs for `-m name`: each initializer, the module and `__main__`."""
    segments = [part for part in name.split(".") if part]
    if not segments:
        return []
    paths = ["/".join(segments[:end]) + "/__init__.py"
             for end in range(1, len(segments) + 1)]
    leaf = "/".join(segments)
    return paths + [leaf + ".py", leaf + "/__main__.py"]


def module_file(element: ast.expr, scopes: Scopes, scope: ast.AST) -> list[ast.expr]:
    """The files a `-m package.module` names, as paths the tail match reads."""
    held, _ = program_word(element, scopes, scope)
    if not (isinstance(held, ast.Constant) and isinstance(held.value, str)):
        return []
    return [ast.Constant(value=path) for path in module_paths(held.value)]


def module_file_text(name: str) -> list[ast.expr]:
    """The files a module name attached to the flag, as `-mpackage.module` writes it."""
    return [ast.Constant(value=path) for path in module_paths(name)]


def child_scripts(call: ast.Call, scopes: Scopes) -> list[ast.expr]:
    """The files a subprocess call hands to an interpreter, when its argv starts a program.

    An exported test that runs `sys.executable scripts/x.py` needs `scripts/x.py` in the
    export just as much as one that imports it, and a node `--import` prelude and entry
    file are the same. What is read is the program's own inputs, and nothing after the
    entry file: a later word is an argument the script receives, and a path among those
    is written, not run.

    A program this check cannot name, as `shutil.which("node")` returns, is read when
    its argv says what it is by carrying a loader flag. An `env` program is stepped
    over, with the assignments and flags it takes, to the program it starts."""
    name = call.func.attr if isinstance(call.func, ast.Attribute) else getattr(call.func, "id", "")
    scope = scopes.scope_for(call)
    if name == "create_subprocess_exec":
        argv: list[ast.expr] = []
        for argument in call.args:
            if isinstance(argument, ast.Starred):
                argv.extend(scopes.elements(argument.value, scope))
            else:
                argv.append(argument)
    elif name in PROCESS_RUNNERS and call.args:
        argv = scopes.elements(call.args[0], scope)
    elif name in PROCESS_RUNNERS:
        keyword = [word for word in call.keywords if word.arg == "args"]
        argv = scopes.elements(keyword[0].value, scope) if keyword else []
    elif name in EXEC_RUNNERS and len(call.args) >= 2:
        return argv_loads(scopes.elements(call.args[1], scope), scopes, scope)
    else:
        return []
    return argv_loads(argv, scopes, scope)


def argv_loads(argv: list[ast.expr], scopes: Scopes, scope: ast.AST) -> list[ast.expr]:
    """The files an argv loads: each loader prelude and the entry file, and nothing after it.

    A flag whose value is attached carries one word, so the entry file stands where the
    next word is: `-Werror x.py` and `--test-reporter=spec x.mjs` both run `x`. A module
    flag names its package's initializers, its module and its `__main__`, whether the name
    is attached (`-mpkg.mod`, `-Im pkg.mod`) or the next word (`-m pkg.mod`). Under
    `node --test` every positional word is a file node runs, so each is read."""
    if not argv:
        return []
    position = 0
    word, _ = program_word(argv[position], scopes, scope)
    program = interpreter_name(word)
    while program in ENV_PROGRAMS:
        position += 1
        while position < len(argv):
            flag = flag_word(argv[position], scopes, scope)
            if assignment_word(argv[position]):
                position += 1
            elif flag is not None:
                position += 2 if flag in ENV_VALUE_FLAGS else 1
            else:
                break
        if position >= len(argv):
            return []
        word, _ = program_word(argv[position], scopes, scope)
        program = interpreter_name(word)
    if program is None:
        loader = any(flag_word(element, scopes, scope) in LOADER_FLAGS for element in argv)
        if not loader:
            return []
    tests = any(flag_word(element, scopes, scope) == "--test" for element in argv)
    loads: list[ast.expr] = []
    position += 1
    while position < len(argv):
        element = argv[position]
        flag = flag_word(element, scopes, scope)
        if flag is None:
            if assignment_word(element):
                position += 1
                continue
            loads.append(element)
            if not tests:
                break
            position += 1
            continue
        if flag in CODE_FLAGS:
            if flag == "-m" and position + 1 < len(argv):
                return loads + module_file(argv[position + 1], scopes, scope)
            return loads
        if flag.startswith("-m") and not flag.startswith("--"):
            return loads + module_file_text(flag[2:])
        carried = flag_value(element, scopes, scope)
        if flag in LOADER_FLAGS:
            if carried is not None:
                value, holder = carried
                scopes.remember(value, holder)
                loads.append(value)
                position += 1
                continue
            if position + 1 < len(argv):
                loads.append(argv[position + 1])
            position += 2
            continue
        if carried is not None or flag in VALUE_FLAGS:
            position += 1 if carried is not None else 2
            continue
        if flag.startswith("-") and "m" in flag and flag.endswith("m"):
            # A cluster of valueless shorts ending in `m`, as `-Im`, takes the next word.
            if position + 1 < len(argv):
                return loads + module_file(argv[position + 1], scopes, scope)
            return loads
        position += 1
    return loads


def loader_calls(call: ast.Call, root: Path, scopes: Scopes,
                 index: list[str]) -> set[Path]:
    """The files a `run_module()` or `SourceFileLoader()` call loads."""
    name = call.func.attr if isinstance(call.func, ast.Attribute) else getattr(call.func, "id", "")
    scope = scopes.scope_for(call)
    found: set[Path] = set()
    if name == "run_module" and call.args:
        word, _ = program_word(call.args[0], scopes, scope)
        if isinstance(word, ast.Constant) and isinstance(word.value, str):
            for relative in module_paths(word.value):
                target = loaded_tail(root, [relative], index)
                if target is not None:
                    found.add(target)
    elif name == "SourceFileLoader" and len(call.args) >= 2:
        parts = path_parts(unwrapped(call.args[1]), NamePaths(scopes, scope))
        if parts:
            target = loaded_tail(root, parts, index)
            if target is not None:
                found.add(target)
    return found


def imported_module(call: ast.Call, packages: dict[str, Path],
                    loaders: dict[str, str], path: Path) -> set[Path]:
    """The files an `importlib.import_module()` or `__import__()` call names by a constant."""
    if isinstance(call.func, ast.Attribute):
        name = call.func.attr
    else:
        bound = getattr(call.func, "id", "")
        name = loaders.get(bound, bound)
    if name not in IMPORT_LOADERS:
        return set()
    argument = call.args[0] if call.args else None
    for word in call.keywords:
        if word.arg == "name":
            argument = word.value
    if not (isinstance(argument, ast.Constant) and isinstance(argument.value, str)):
        return set()
    parts = argument.value.split(".")
    package = packages.get(parts[0])
    if package is None:
        # A module the file's own folder holds, as `import_module("helper")` finds it.
        found: set[Path] = set()
        for end in range(1, len(parts) + 1):
            found |= local_module(path, ".".join(parts[:end]))
        return found
    return {package / "__init__.py"} | walk_package(package, parts[1:])


def local_module(path: Path, name: str) -> set[Path]:
    """The file a module name reaches beside `path`: a sibling module or a package."""
    relative = name.replace(".", "/")
    module = path.parent / (relative + ".py")
    if module.is_file():
        return {module}
    initializer = path.parent / relative / "__init__.py"
    return {initializer} if initializer.is_file() else set()


def loader_bindings(tree: ast.AST) -> dict[str, str]:
    """Each local name an import statement binds to a file or module loader."""
    bindings: dict[str, str] = {}
    known = DYNAMIC_LOADERS | IMPORT_LOADERS
    for node in ast.walk(tree):
        if not (isinstance(node, ast.ImportFrom) and node.module):
            continue
        if node.module.split(".")[0] not in {"importlib", "runpy", "builtins"}:
            continue
        for alias in node.names:
            if alias.name in known:
                bindings[alias.asname or alias.name] = alias.name
    return bindings


def path_inserts(tree: ast.AST, file: Path, root: Path, scopes: Scopes) -> list[Path]:
    """The folders `sys.path.insert()` and `sys.path.append()` calls add, as this tree spells them.

    A folder is read against the repository root and against the file's own folder, because
    a test reaches its support code with `Path(__file__).parent`."""
    found: list[Path] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not node.args:
            continue
        func = node.func
        if not (isinstance(func, ast.Attribute)
                and func.attr in {"insert", "append", "extend"}):
            continue
        receiver = func.value
        if not (isinstance(receiver, ast.Attribute) and receiver.attr == "path"
                and getattr(receiver.value, "id", "") == "sys"):
            continue
        arguments = node.args[1:] if func.attr == "insert" else node.args[:1]
        for argument in arguments:
            parts = path_parts(unwrapped(argument),
                               NamePaths(scopes, scopes.scope_for(node)))
            if not parts:
                continue
            for base in (root, file.parent):
                folder = base / "/".join(parts)
                if folder.is_dir():
                    found.append(folder)
    return found


def imported_files(path: Path, root: Path, packages: dict[str, Path],
                   index: list[str] | None = None) -> set[Path]:
    """Every repository file `path` imports: packages, relative modules, and constant file loads.

    A child process an exported test starts counts, when its argv begins with an
    interpreter. Not read here: a Makefile include, a script a shell file runs, and a
    data table that names files (the plugin's entry table). The exported tree's own
    test run is what proves those, because it starts them."""
    if index is None:
        index = tree_index(root)
    found: set[Path] = set()
    if path.suffix == ".py":
        try:
            tree = ast.parse(path.read_bytes())
        except (SyntaxError, ValueError) as error:
            # A file the check cannot parse is not a file with no imports: a syntax the
            # interpreter predates would otherwise carry every import past the check.
            raise SyntaxError("%s does not parse: %s" % (path, error)) from error
        scopes = Scopes(tree)
        inserted = path_inserts(tree, path, root, scopes)
        loaders = loader_bindings(tree)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    parts = alias.name.split(".")
                    package = packages.get(parts[0])
                    if package is not None:
                        found.add(package / "__init__.py")
                        found |= walk_package(package, parts[1:]) if len(parts) > 1 else set()
                    else:
                        for end in range(1, len(parts) + 1):
                            found |= local_module(path, ".".join(parts[:end]))
                        for folder in inserted:
                            found |= walk_package(folder, parts)
            elif isinstance(node, ast.ImportFrom) and node.level > 0:
                base = relative_base(path, node.level)
                found.add(base / "__init__.py")
                names = ([node.module] if node.module else []) + [
                    (node.module + "." if node.module else "") + alias.name for alias in node.names]
                for name in names:
                    found |= walk_package(base, name.split("."))
            elif isinstance(node, ast.ImportFrom) and node.module:
                package = packages.get(node.module.split(".")[0])
                module_parts = node.module.split(".")
                if package is None:
                    for end in range(1, len(module_parts) + 1):
                        found |= local_module(path, ".".join(module_parts[:end]))
                    for alias in node.names:
                        # `from helpers import extra` loads helpers/extra.py when it exists.
                        found |= local_module(path, node.module + "." + alias.name)
                    for folder in inserted:
                        found |= walk_package(folder, module_parts)
                    continue
                found.add(package / "__init__.py")
                found |= walk_package(package, node.module.split(".")[1:])
                for alias in node.names:
                    found |= walk_package(package, node.module.split(".")[1:] + [alias.name])
            elif isinstance(node, ast.Call):
                target = dynamic_target(node, root, scopes, loaders, index)
                if target is not None:
                    found.add(target)
                found |= imported_module(node, packages, loaders, path)
                found |= loader_calls(node, root, scopes, index)
                for element in child_scripts(node, scopes):
                    holder = scopes.held_in(element) or scopes.scope_for(node)
                    parts = path_parts(unwrapped(element), NamePaths(scopes, holder))
                    if parts and Path(parts[-1]).suffix in SCRIPT_EXTENSIONS:
                        script = loaded_tail(root, parts, index)
                        if script is not None:
                            found.add(script)
    elif path.suffix == ".ts":
        text = path.read_text(encoding="utf-8", errors="replace")
        for relative in typescript_specifiers(text):
            base = relative.split("?")[0].split("#")[0]
            target = (path.parent / base).resolve()
            suffix = target.suffix.lower()
            if suffix == ".js":
                # The host resolves a relative `.js` import to the `.ts` beside it; a
                # real `.js` there, or the declaration beside it, is what Node loads.
                candidates = [target.with_suffix(".ts"), target,
                              target.parent / (target.stem + ".d.ts")]
            elif suffix and suffix not in REAL_EXTENSIONS:
                # A dot in a file's own name (`pane.test`) is not an extension it wrote.
                candidates = [target, Path(str(target) + ".ts"),
                              target / "index.ts", target / "index.d.ts"]
            elif suffix:
                candidates = [target]
            else:
                # A folder specifier is its index module.
                candidates = [Path(str(target) + ".ts"), target / "index.ts", target / "index.d.ts"]
            for candidate in candidates:
                if candidate.is_file():
                    found.add(candidate)
                    break
    return {item.resolve() for item in found if item.is_file()}


def import_gaps(root: Path, exported: set[str]) -> set[str]:
    """Exported files whose repository imports did not ride with them."""
    packages: dict[str, Path] = {}
    for init in (root / "plugins").glob("*/*/__init__.py"):
        packages.setdefault(init.parent.name, init.parent)
    index = tree_index(root)
    gaps: set[str] = set()
    for relative in sorted(exported):
        path = root / relative
        if not path.is_file():
            continue
        for target in imported_files(path, root, packages, index):
            try:
                name = target.relative_to(root.resolve()).as_posix()
            except ValueError:
                continue
            if target.is_file() and name not in exported:
                gaps.add(name)
    return gaps


class ExportedImportClosureTests(unittest.TestCase):
    """An exported module that imports a file the allowlist left behind cannot load."""

    def test_every_exported_module_imports_only_exported_files(self):
        self.assertEqual(sorted(import_gaps(ROOT, exported_paths(ROOT))), [])

    def test_a_tree_missing_a_dependency_names_it(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            readers = root / "plugins/llm-fleet/readers"
            readers.mkdir(parents=True)
            (readers / "__init__.py").write_bytes(b"")
            (readers / "claude_usage.py").write_bytes(b"def read_claude_usage():\n    return None\n")
            (readers / "session_usage.py").write_bytes(
                b"from readers.claude_usage import read_claude_usage\n"
                b"def usage():\n    return read_claude_usage()\n")
            policy = root / "public-export/allowlist.txt"
            policy.write_bytes(b"plugins/llm-fleet/readers/__init__.py\n"
                               b"plugins/llm-fleet/readers/session_usage.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["plugins/llm-fleet/readers/claude_usage.py"])
            policy.write_bytes(b"plugins/llm-fleet/readers/__init__.py\n"
                               b"plugins/llm-fleet/readers/session_usage.py\n"
                               b"plugins/llm-fleet/readers/claude_usage.py\n")
            self.assertEqual(import_gaps(root, exported_paths(root)), set())

    def test_a_relative_import_of_a_left_behind_module_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            readers = root / "plugins/llm-fleet/readers"
            readers.mkdir(parents=True)
            (readers / "__init__.py").write_bytes(b"")
            (readers / "rates.py").write_bytes(b"RATES = {}\n")
            (readers / "agents.py").write_bytes(
                b"from . import rates\nfrom .runtime import clean_name\n")
            (readers / "runtime.py").write_bytes(b"def clean_name(name):\n    return name\n")
            (root / "public-export/allowlist.txt").write_bytes(
                b"plugins/llm-fleet/readers/__init__.py\n"
                b"plugins/llm-fleet/readers/agents.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["plugins/llm-fleet/readers/rates.py",
                              "plugins/llm-fleet/readers/runtime.py"])

    def test_a_package_initializer_left_behind_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            config = root / "plugins/llm-fleet/config"
            config.mkdir(parents=True)
            (config / "__init__.py").write_bytes(b"")
            (config / "loader.py").write_bytes(b"def load():\n    return {}\n")
            (config / "reader.py").write_bytes(b"from config.loader import load\n")
            (root / "public-export/allowlist.txt").write_bytes(
                b"plugins/llm-fleet/config/loader.py\n"
                b"plugins/llm-fleet/config/reader.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["plugins/llm-fleet/config/__init__.py"])

    def test_a_module_loaded_by_path_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/render-review.py").write_bytes(b"def render():\n    return ''\n")
            (root / "tests/test_render_review.py").write_bytes(
                b"from importlib.util import module_from_spec, spec_from_file_location\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'SCRIPT = ROOT / "scripts" / "render-review.py"\n'
                b'SPEC = spec_from_file_location("render_review", SCRIPT)\n')
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_render_review.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["scripts/render-review.py"])

    def test_a_path_loaded_from_a_computed_folder_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            plugin = root / "plugins/secret-shield/bin"
            plugin.mkdir(parents=True)
            (plugin / "secret_values.py").write_bytes(b"def collect():\n    return []\n")
            (root / "tests").mkdir()
            (root / "tests/test_secret_shield.py").write_bytes(
                b"import runpy\n"
                b'scanner = runpy.run_path(str(self.plugin / "bin" / "secret_values.py"))\n')
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_secret_shield.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["plugins/secret-shield/bin/secret_values.py"])

    def test_a_typescript_import_written_over_several_lines_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            components = root / "components"
            components.mkdir()
            (components / "pane.ts").write_bytes(b"export const draw = 1;\n")
            (components / "band.ts").write_bytes(b"export const shown = 2;\n")
            (components / "speech.ts").write_bytes(b"export const said = 3;\n")
            (components / "wrap.ts").write_bytes(
                b"import {\n  draw,\n  SLIDE_MS } from \"./pane.js\";\n"
                b"export { shown\n  from \"./band.js\";\n"
                b"import type { Said\n} from \"./speech.js\";\n")
            names = {path.name for path in imported_files(components / "wrap.ts", root, {})}
            self.assertEqual(names, {"pane.ts", "band.ts", "speech.ts"})

    def test_a_relative_path_inside_a_string_on_a_statement_line_is_not_an_import(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/ghost.ts").write_bytes(b"export const absent = 1;\n")
            source = root / "components/fixture.ts"
            source.write_bytes(
                b'export const TEXT = \'import { draw } from "./ghost.js";\';\n'
                b'export const NOTE = text; // see from "./ghost.js" for the shape\n'
                b'export const load = (name) => import("./pane.ts");\n')
            self.assertEqual(sorted(path.name for path in imported_files(source, root, {})),
                             ["pane.ts"])

    def test_an_indented_side_effect_import_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/register.ts").write_bytes(b"export const ready = 1;\n")
            source = root / "components/entry.ts"
            source.write_bytes(b'  import "./register";\nexport const run = 1;\n')
            self.assertEqual(sorted(path.name for path in imported_files(source, root, {})),
                             ["register.ts"])

    def test_a_folder_specifier_reads_its_index_module(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            types = root / "plugins/llm-fleet/types"
            types.mkdir(parents=True)
            (types / "index.d.ts").write_bytes(b"export interface Fold {}\n")
            (root / "plugins/llm-fleet/hooks").mkdir()
            (root / "plugins/llm-fleet/hooks/hooks.ts").write_bytes(
                b'import type { Fold } from "../types";\n')
            (root / "public-export/allowlist.txt").write_bytes(
                b"plugins/llm-fleet/hooks/hooks.ts\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["plugins/llm-fleet/types/index.d.ts"])

    def test_a_module_named_by_a_dynamic_import_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            components = root / "components"
            components.mkdir()
            (components / "resolve.ts").write_bytes(b"export const load = 1;\n")
            (components / "runner.test.ts").write_bytes(
                b'const module = await import("./resolve.ts");\n'
                b'const path = new URL("./resolve.ts", import.meta.url);\n')
            (root / "public-export/allowlist.txt").write_bytes(b"components/runner.test.ts\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["components/resolve.ts"])

    def test_a_worktree_copy_of_the_file_does_not_hide_the_one_in_the_tree(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            for folder in ("plugins/secret-shield/bin", ".claude/worktrees/copy/plugins/secret-shield/bin"):
                (root / folder).mkdir(parents=True)
                (root / folder / "secret_values.py").write_bytes(b"x = 1\n")
            (root / "tests").mkdir()
            (root / "tests/test_secret_shield.py").write_bytes(
                b"import runpy\n"
                b'scanner = runpy.run_path(str(self.plugin / "bin" / "secret_values.py"))\n')
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_secret_shield.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["plugins/secret-shield/bin/secret_values.py"])

    def test_a_trailing_comment_on_a_terminated_import_does_not_swallow_the_next(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            source = root / "components/wrap.ts"
            source.write_bytes(
                b'import fs from "node:fs"; // for reads\n'
                b'import { draw } from "./pane.js";\n')
            self.assertEqual(sorted(path.name for path in imported_files(source, root, {})),
                             ["pane.ts"])

    def test_a_member_named_from_does_not_swallow_the_next_import(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            source = root / "components/wrap.ts"
            source.write_bytes(
                b"export const xs = Array.from([1], (v) => v * 2)\n"
                b"export const ys = Buffer.from([2])\n"
                b'import { draw } from "./pane.js";\n')
            self.assertEqual(sorted(path.name for path in imported_files(source, root, {})),
                             ["pane.ts"])

    def test_a_from_clause_written_on_its_own_line_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            source = root / "components/wrap.ts"
            source.write_bytes(b'import draw from\n  "./pane.js";\n')
            self.assertEqual(sorted(path.name for path in imported_files(source, root, {})),
                             ["pane.ts"])

    def test_a_second_file_with_the_same_tail_fails_and_names_both(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            for folder in ("plugins/secret-shield/bin", "build/plugins/secret-shield/bin"):
                (root / folder).mkdir(parents=True)
                (root / folder / "secret_values.py").write_bytes(b"x = 1\n")
            (root / "tests").mkdir()
            (root / "tests/test_secret_shield.py").write_bytes(
                b"import runpy\n"
                b'scanner = runpy.run_path(str(self.plugin / "bin" / "secret_values.py"))\n')
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_secret_shield.py\n")
            with self.assertRaises(AmbiguousLoad) as raised:
                import_gaps(root, exported_paths(root))
            self.assertIn("build/plugins/secret-shield/bin/secret_values.py", str(raised.exception))
            self.assertIn("plugins/secret-shield/bin/secret_values.py", str(raised.exception))

    def test_a_path_joined_by_joinpath_or_a_declared_name_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/render-review.py").write_bytes(b"def render():\n    return ''\n")
            (root / "scripts/join-target.py").write_bytes(b"def run():\n    return None\n")
            (root / "tests/test_render_review.py").write_bytes(
                b"import runpy\n"
                b"from importlib.util import spec_from_file_location\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'SCRIPT: Path = ROOT / "scripts" / "render-review.py"\n'
                b'SPEC = spec_from_file_location("render_review", SCRIPT)\n'
                b'OTHER = runpy.run_path(str(ROOT.joinpath("scripts", "join-target.py")))\n')
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_render_review.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["scripts/join-target.py", "scripts/render-review.py"])

    def test_a_specifier_naming_a_dotted_file_reads_the_ts_beside_it(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/pane.test.ts").write_bytes(b"export const checks = 2;\n")
            source = root / "components/runner.test.ts"
            source.write_bytes(
                b'import { checks } from "./pane.test";\n'
                b'const module = await import("./pane.js?v=1");\n')
            self.assertEqual(sorted(path.name for path in imported_files(source, root, {})),
                             ["pane.test.ts", "pane.ts"])

    def test_a_dynamic_load_inside_a_string_is_not_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/ghost.ts").write_bytes(b"export const absent = 1;\n")
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            source = root / "components/wrap.ts"
            source.write_bytes(
                b'export const HELP = \'await import("./ghost.js")\';\n'
                b'export const NOTE = draw; // new URL("./ghost.ts", import.meta.url)\n'
                b'import { draw } from "./pane.js";\n')
            self.assertEqual(sorted(path.name for path in imported_files(source, root, {})),
                             ["pane.ts"])

    def test_a_tail_held_as_one_name_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            plugin = root / "plugins/secret-shield/bin"
            plugin.mkdir(parents=True)
            (plugin / "secret_values.py").write_bytes(b"def collect():\n    return []\n")
            (root / "tests").mkdir()
            (root / "tests/test_secret_shield.py").write_bytes(
                b"import runpy\n"
                b'scanner = runpy.run_path(str(self.plugin / "bin/secret_values.py"))\n')
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_secret_shield.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["plugins/secret-shield/bin/secret_values.py"])

    def test_a_from_clause_after_a_closing_brace_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/band.ts").write_bytes(b"export const shown = 2;\n")
            (root / "components/wrap.ts").write_bytes(
                b"import {\n  draw\n}\n  from \"./pane.js\";\n"
                b"export {\n  shown\n}\n  from \"./band.js\";\n")
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["band.ts", "pane.ts"])

    def test_a_regex_holding_a_quote_does_not_swallow_the_next_import(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'export const Q = /["\']/g;\n'
                b'const m = await import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])
            (root / "components/other.ts").write_bytes(
                b'export const Q = /["\']/g;\n'
                b'import { draw } from "./pane.js";\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/other.ts", root, {})),
                             ["pane.ts"])

    def test_a_tail_matching_the_root_and_a_plugin_fails_and_names_both(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "bin").mkdir()
            (root / "bin/secret_values.py").write_bytes(b"x = 1\n")
            (root / "plugins/secret-shield/bin").mkdir(parents=True)
            (root / "plugins/secret-shield/bin/secret_values.py").write_bytes(b"x = 2\n")
            (root / "tests").mkdir()
            (root / "tests/test_secret_shield.py").write_bytes(
                b"import runpy\n"
                b'scanner = runpy.run_path(str(self.plugin / "bin" / "secret_values.py"))\n')
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_secret_shield.py\n")
            with self.assertRaises(AmbiguousLoad) as raised:
                import_gaps(root, exported_paths(root))
            self.assertIn("bin/secret_values.py", str(raised.exception))
            self.assertIn("plugins/secret-shield/bin/secret_values.py", str(raised.exception))

    def test_a_joinpath_with_an_unresolved_folder_names_nothing(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "tests").mkdir()
            (root / "x.py").write_bytes(b"x = 1\n")
            (root / "tests/test_join.py").write_bytes(
                b"import runpy\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'NAME = runpy.run_path(str(ROOT.joinpath(sub, "x.py")))\n')
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_join.py\n")
            self.assertEqual(import_gaps(root, exported_paths(root)), set())

    def test_a_division_before_a_comment_does_not_mask_the_next_load(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'const h = w / 2; // don\'t\n'
                b'const m = await import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_path_built_by_path_call_with_a_computed_base_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/x.py").write_bytes(b"x = 1\n")
            (root / "tests/test_join.py").write_bytes(
                b"import runpy\n"
                b"from pathlib import Path\n"
                b"HERE = os.path.dirname(__file__)\n"
                b"S = Path(HERE, 'scripts', 'x.py')\n"
                b"runpy.run_path(str(S))\n")
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_join.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))), ["scripts/x.py"])

    def test_a_dot_prefixed_constant_path_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/x.py").write_bytes(b"x = 1\n")
            (root / "tests/test_join.py").write_bytes(
                b"import runpy\n"
                b'runpy.run_path("./scripts/x.py")\n')
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_join.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))), ["scripts/x.py"])

    def test_a_from_clause_split_over_two_lines_after_a_brace_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b"import {\n  draw\n}\n  from\n  \"./pane.js\";\n")
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_regex_after_yield_holding_a_backtick_does_not_mask_the_next_load(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b"function* g() { yield /[`]/; }\n"
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_non_null_assertion_then_a_slash_divides(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b"const r = total! / count; const sep = `/`;\n"
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_postfix_increment_then_a_slash_divides(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b"const r = i++ / 2; const sep = `/`;\n"
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_binding_named_from_is_not_the_clause_word(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            for statement in (b'import { from } from "./pane.js";\n',
                              b'import from from "./pane.js";\n',
                              b'export { draw as from } from "./pane.js";\n'):
                (root / "components/wrap.ts").write_bytes(statement)
                self.assertEqual(
                    sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                    ["pane.ts"], statement)

    def test_a_dynamic_load_inside_a_template_substitution_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'const s = `${(await import("./pane.js")).draw}`;\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_template_nested_inside_a_substitution_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'const t = `${`x${import("./pane.js")}`}`;\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_tagged_template_named_from_is_not_the_clause_word(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'export const t = from`x`; export { a } from "./pane.js";\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_two_statements_on_one_line_are_both_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/other.ts").write_bytes(b"export const other = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'import a from "./other.js"; import b from "./pane.js";\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["other.ts", "pane.ts"])

    def test_a_regex_after_a_condition_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            for statement in ("if (ok) /[`]/.test(s) && go();",
                              "while (ok) /[`]/.exec(s);",
                              "if (ok) !/[`]/.test(s);"):
                (root / "components/wrap.ts").write_bytes(
                    (statement + '\nconst m = import("./pane.js");\n').encode())
                self.assertEqual(
                    sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                    ["pane.ts"], statement)

    def test_a_regex_after_default_or_of_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            for statement in ("export default /[`]/;",
                              "for (const x of /[`]/g.exec(s) ?? []) {}"):
                (root / "components/wrap.ts").write_bytes(
                    (statement + '\nconst m = import("./pane.js");\n').encode())
                self.assertEqual(
                    sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                    ["pane.ts"], statement)

    def test_a_comment_between_the_clause_word_and_its_name_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'import x from /* c */ "./pane.js";\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_binary_operator_before_a_regex_does_not_mask_the_next_load(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'const p = "a" + /[`]/.source;\n'
                b"const q = n - /[']/.lastIndex;\n"
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_substitution_starts_as_code_not_as_the_value_before_it(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b"const s = `${a}${/[/*]/.test(b)}`;\n"
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_from_used_later_on_the_line_is_not_the_clause_word(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            for statement in (b'import x from "./pane.js"; const from = 1;\n',
                              b'import x from "./pane.js"; use(from);\n'):
                (root / "components/wrap.ts").write_bytes(statement)
                self.assertEqual(
                    sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                    ["pane.ts"], statement)

    def test_a_load_survives_the_constructs_that_hold_a_slash_or_a_quote(self):
        statements = [
            "const r = a ? /x/.test(b) : /y/.test(c);",
            "while (i--) { j /= 2; }",
            "const t = `${a}${b}`;",
            "if (/\\d+/.test(s)) { go(); }",
            "const re = /[\"'`]/g;",
            "switch (v) { case /a/: break; }",
            "const n = 0x1F / 2;",
            "const s = `a/${x}` + `${y}/`;",
            'throw new Error(/["]/g.source);',
            "const q = [1, 2].map((v) => v / 2);",
            "label: for (;;) { break label; }",
            "const o = { k: `/` };",
            "x = y instanceof RegExp ? /a/ : /b/;",
            "do { i++ } while (i < 3);",
            'const z = typeof /x/ === "object";',
        ]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            for statement in statements:
                source = statement + '\nconst m = import("./pane.js");\n'
                (root / "components/wrap.ts").write_bytes(source.encode())
                self.assertEqual(
                    sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                    ["pane.ts"], statement)

    def test_a_regex_after_a_commented_line_is_not_read_as_division(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'const patterns = [\n  // match a quote\n  /["\']/,\n];\n'
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_statement_opening_with_a_regex_after_a_comment_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'const a = 1; // the value\n/["\']/.test(s) && go();\n'
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_property_named_like_a_keyword_divides(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b"const r = stats.in / total; const s = '/';\n"
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_contextual_keyword_is_a_value(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b"const of = 4; const r = of / 2; const s = '/';\n"
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_an_unterminated_quote_masks_only_its_own_line(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'const bad = ";\n'
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_regex_after_a_keyword_does_not_mask_the_next_load(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'function f(s) { return /["\']/.test(s); }\n'
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_division_continued_on_the_next_line_does_not_mask_the_next_load(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/wrap.ts").write_bytes(
                b'const h = w\n  / 2; // don\'t\n'
                b'const m = import("./pane.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(root / "components/wrap.ts", root, {})),
                             ["pane.ts"])

    def test_a_typescript_import_inside_a_string_is_not_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "components").mkdir()
            (root / "components/pane.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/resolve.test.ts").write_bytes(
                b'const source = 1;\n'
                b'  const fixture = \'export { value } from "./pane.js";\';\n')
            self.assertEqual(imported_files(root / "components/resolve.test.ts", root, {}), set())

    def test_a_typescript_import_of_an_unexported_module_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            components = root / "components"
            components.mkdir()
            (components / "pane.ts").write_bytes(b"export const draw = 1;\n")
            (components / "band.ts").write_bytes(
                b'import { draw } from "./pane.js";\nexport const shown = draw;\n')
            (root / "public-export/allowlist.txt").write_bytes(b"components/band.ts\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))), ["components/pane.ts"])

    def test_a_python_file_that_does_not_parse_fails_the_check(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "tests").mkdir()
            (root / "tests/helper.py").write_bytes(b"VALUE = 1\n")
            # A file this interpreter cannot parse must fail by name: read as a file
            # with no imports, every import it holds would stand outside the check.
            (root / "tests/test_broken.py").write_bytes(b"import helper\ndef broken(:\n")
            (root / "public-export/allowlist.txt").write_bytes(
                b"tests/helper.py\ntests/test_broken.py\n")
            with self.assertRaises(SyntaxError):
                import_gaps(root, exported_paths(root))

    def test_a_line_separator_inside_a_string_does_not_hide_the_next_import(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/hidden.ts").write_bytes(b"export const shown = 1;\n")
            source = root / "components/reader.ts"
            source.write_bytes(
                b'const s = "a\xe2\x80\xa8b";\n'
                b"// page\x0c\n"
                b'import "./hidden.js";\n')
            self.assertEqual(sorted(path.name for path in imported_files(source, root, {})),
                             ["hidden.ts"])

    def test_a_dynamic_import_names_a_module_written_without_quotes_or_behind_a_comment(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/template.ts").write_bytes(b"export const a = 1;\n")
            (root / "components/ignored.ts").write_bytes(b"export const b = 2;\n")
            source = root / "components/loader.ts"
            source.write_bytes(
                b"const one = await import(`./template.ts`);\n"
                b'const two = await import(/* @vite-ignore */ "./ignored.ts");\n')
            self.assertEqual(sorted(path.name for path in imported_files(source, root, {})),
                             ["ignored.ts", "template.ts"])

    def test_a_module_loaded_through_a_location_keyword_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/helper.py").write_bytes(b"def run():\n    return 1\n")
            (root / "tests/test_helper.py").write_bytes(
                b"from pathlib import Path\n"
                b"from importlib.util import module_from_spec, spec_from_file_location\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'SPEC = spec_from_file_location("helper", location=ROOT / "scripts" / "helper.py")\n')
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_helper.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["scripts/helper.py"])

    def test_a_module_loaded_beside_the_file_with_name_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "tests").mkdir()
            (root / "tests/helper.py").write_bytes(b"def run():\n    return 1\n")
            (root / "tests/test_helper.py").write_bytes(
                b"import runpy\nfrom pathlib import Path\n"
                b'runpy.run_path(str(Path(__file__).with_name("helper.py")))\n')
            (root / "public-export/allowlist.txt").write_bytes(b"tests/test_helper.py\n")
            self.assertEqual(sorted(import_gaps(root, exported_paths(root))),
                             ["tests/helper.py"])

    def test_a_sibling_package_initializer_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "tests/helpers").mkdir(parents=True)
            (root / "tests/helpers/__init__.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/reader.py").write_bytes(b"from helpers import VALUE\n")
            (root / "tests/importer.py").write_bytes(b"import helpers\n")
            for name in ("reader.py", "importer.py"):
                self.assertEqual(imported_files(root / "tests" / name, root, {}),
                                 {(root / "tests/helpers/__init__.py").resolve()})

    def test_a_module_made_importable_by_a_path_insert_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/helper.py").write_bytes(b"def run():\n    return 1\n")
            (root / "tests/test_insert.py").write_bytes(
                b"import sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'sys.path.insert(0, str(ROOT / "scripts"))\n'
                b"import helper\n")
            self.assertEqual(imported_files(root / "tests/test_insert.py", root, {}),
                             {(root / "scripts/helper.py").resolve()})

    def test_a_relative_import_of_a_real_javascript_file_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/helper.js").write_bytes(b"export const a = 1;\n")
            (root / "components/user.ts").write_bytes(b'import { a } from "./helper.js";\n')
            self.assertEqual(imported_files(root / "components/user.ts", root, {}),
                             {(root / "components/helper.js").resolve()})

    def test_a_relative_import_of_a_declaration_file_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "plugins/llm-fleet/types").mkdir(parents=True)
            (root / "plugins/llm-fleet/hooks").mkdir(parents=True)
            (root / "plugins/llm-fleet/types/index.d.ts").write_bytes(b"export interface Fold {}\n")
            (root / "plugins/llm-fleet/hooks/hooks.ts").write_bytes(
                b'import type { Fold } from "../types/index.js";\n')
            self.assertEqual(
                imported_files(root / "plugins/llm-fleet/hooks/hooks.ts", root, {}),
                {(root / "plugins/llm-fleet/types/index.d.ts").resolve()})

    def test_a_module_named_by_import_module_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            readers = root / "plugins/llm-fleet/readers"
            readers.mkdir(parents=True)
            (readers / "__init__.py").write_bytes(b"")
            (readers / "hidden.py").write_bytes(b"VALUE = 1\n")
            (readers / "loader.py").write_bytes(
                b"import importlib\nimportlib.import_module(\"readers.hidden\")\n")
            (readers / "other.py").write_bytes(b"__import__(\"readers.hidden\")\n")
            packages = {"readers": readers}
            expected = {(readers / "__init__.py").resolve(), (readers / "hidden.py").resolve()}
            for name in ("loader.py", "other.py"):
                self.assertEqual(imported_files(readers / name, root, packages), expected)

    def test_a_load_naming_a_submodule_beside_a_package_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "tests/helpers").mkdir(parents=True)
            (root / "tests/helpers/__init__.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/helpers/extra.py").write_bytes(b"EXTRA = 2\n")
            (root / "tests/reader.py").write_bytes(b"from helpers import extra\n")
            self.assertEqual(imported_files(root / "tests/reader.py", root, {}),
                             {(root / "tests/helpers/__init__.py").resolve(),
                              (root / "tests/helpers/extra.py").resolve()})

    def test_a_loader_bound_to_another_name_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "scripts").mkdir()
            (root / "readers").mkdir()
            (root / "readers/__init__.py").write_bytes(b"")
            (root / "scripts/helper.py").write_bytes(b"def run():\n    return 1\n")
            (root / "readers/hidden.py").write_bytes(b"VALUE = 1\n")
            (root / "tests").mkdir()
            (root / "tests/test_bindings.py").write_bytes(
                b"from importlib import import_module as load\n"
                b"from importlib.util import spec_from_file_location as make_spec\n"
                b'load("readers.hidden")\n'
                b'SPEC = make_spec("helper", location="scripts/helper.py")\n')
            names = imported_files(root / "tests/test_bindings.py", root, {})
            self.assertEqual(names, {(root / "scripts/helper.py").resolve()})
            names = imported_files(root / "tests/test_bindings.py", root,
                                   {"readers": root / "readers"})
            self.assertEqual(names, {(root / "scripts/helper.py").resolve(),
                                     (root / "readers/__init__.py").resolve(),
                                     (root / "readers/hidden.py").resolve()})

    def test_a_script_an_exported_test_runs_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/check-format.py").write_bytes(b"print('ok')\n")
            (root / "tests/test_format.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"SCRIPT = Path(__file__).resolve().parent.parent / 'scripts' / 'check-format.py'\n"
                b"subprocess.run([sys.executable, str(SCRIPT)], check=True)\n")
            names = imported_files(root / "tests/test_format.py", root, {})
            self.assertEqual(names, {(root / "scripts/check-format.py").resolve()})

    def test_a_typescript_file_an_exported_script_runs_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "scripts").mkdir()
            (root / "components/review.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/resolve.ts").write_bytes(b"export const load = 1;\n")
            (root / "scripts/render.py").write_bytes(
                b"import subprocess\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'PRELUDE = (ROOT / "components" / "resolve.ts").as_uri()\n'
                b"subprocess.run(\n"
                b'    ["node", "--import", PRELUDE, str(ROOT / "components" / "review.ts")],\n'
                b"    check=True)\n")
            names = imported_files(root / "scripts/render.py", root, {})
            self.assertEqual(names, {(root / "components/review.ts").resolve(),
                                     (root / "components/resolve.ts").resolve()})

    def test_a_script_path_in_an_argv_that_starts_with_a_program_is_not_a_load(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/helper.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_word.py").write_bytes(
                b"import subprocess\n"
                b'subprocess.run(["git", "status", "scripts/helper.py"])\n')
            self.assertEqual(imported_files(root / "tests/test_word.py", root, {}), set())

    def test_an_argv_bound_to_a_name_before_the_call_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/runner.py").write_bytes(b"print('ok')\n")
            (root / "tests/test_run.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'SCRIPT = ROOT / "scripts" / "runner.py"\n'
                b'ARGS = [sys.executable, str(SCRIPT), "--directory", "tests"]\n'
                b"subprocess.run(ARGS, check=True)\n")
            names = imported_files(root / "tests/test_run.py", root, {})
            self.assertEqual(names, {(root / "scripts/runner.py").resolve()})

    def test_an_argv_name_bound_twice_is_not_guessed_at(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/two.py").write_bytes(b"VALUE = 2\n")
            (root / "tests/test_run.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'ARGS = [sys.executable, str(ROOT / "scripts" / "one.py")]\n'
                b'ARGS = [sys.executable, str(ROOT / "scripts" / "two.py")]\n'
                b"subprocess.run(ARGS, check=True)\n")
            self.assertEqual(imported_files(root / "tests/test_run.py", root, {}), set())

    def test_a_starred_prelude_in_an_argv_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "scripts").mkdir()
            (root / "components/run.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/resolve.ts").write_bytes(b"export const load = 1;\n")
            (root / "scripts/demo.py").write_bytes(
                b"import subprocess\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'NODE_PRELUDE = ["--import", (ROOT / "components" / "resolve.ts").as_uri()]\n'
                b"subprocess.run(\n"
                b'    ["node", *NODE_PRELUDE, str(ROOT / "components" / "run.ts")],\n'
                b"    check=True)\n")
            names = imported_files(root / "scripts/demo.py", root, {})
            self.assertEqual(names, {(root / "components/run.ts").resolve(),
                                     (root / "components/resolve.ts").resolve()})

    def test_an_argv_name_bound_in_two_functions_resolves_in_each(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/two.py").write_bytes(b"VALUE = 2\n")
            (root / "tests/test_both.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b"def run_one():\n"
                b'    args = [sys.executable, str(ROOT / "scripts" / "one.py")]\n'
                b"    subprocess.run(args, check=True)\n"
                b"def run_two():\n"
                b'    args = [sys.executable, str(ROOT / "scripts" / "two.py")]\n'
                b"    subprocess.run(args, check=True)\n")
            names = imported_files(root / "tests/test_both.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve(),
                                     (root / "scripts/two.py").resolve()})

    def test_an_argv_whose_program_is_a_runtime_value_is_read_by_its_loader_flag(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "scripts").mkdir()
            (root / "components/run.ts").write_bytes(b"export const draw = 1;\n")
            (root / "components/resolve.ts").write_bytes(b"export const load = 1;\n")
            (root / "scripts/suite.py").write_bytes(
                b"import shutil\nimport subprocess\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'PRELUDE = ["--import", (ROOT / "components" / "resolve.ts").as_uri()]\n'
                b'found = shutil.which("node")\n'
                b"subprocess.run([found, *PRELUDE, \"--test\", str(ROOT / \"components\" / \"run.ts\")])\n")
            names = imported_files(root / "scripts/suite.py", root, {})
            self.assertEqual(names, {(root / "components/run.ts").resolve(),
                                     (root / "components/resolve.ts").resolve()})

    def test_a_shadowed_argv_name_does_not_fall_back_to_the_module_binding(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_shadow.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'ARGS = [sys.executable, str(ROOT / "scripts" / "one.py")]\n'
                b"def run():\n"
                b'    ARGS = [sys.executable, "first"]\n'
                b'    ARGS = [sys.executable, "second"]\n'
                b"    subprocess.run(ARGS, check=True)\n")
            self.assertEqual(imported_files(root / "tests/test_shadow.py", root, {}), set())

    def test_a_rebound_path_name_reads_where_each_call_stands(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/two.py").write_bytes(b"VALUE = 2\n")
            (root / "tests/test_scope.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'SCRIPT = ROOT / "scripts" / "one.py"\n'
                b"def run_two():\n"
                b'    SCRIPT = ROOT / "scripts" / "two.py"\n'
                b"    subprocess.run([sys.executable, str(SCRIPT)])\n"
                b"subprocess.run([sys.executable, str(SCRIPT)])\n")
            names = imported_files(root / "tests/test_scope.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve(),
                                     (root / "scripts/two.py").resolve()})

    def test_an_annotated_argv_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_annotated.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'ARGS: list[str] = [sys.executable, str(ROOT / "scripts" / "one.py")]\n'
                b"subprocess.run(ARGS)\n")
            names = imported_files(root / "tests/test_annotated.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve()})

    def test_a_joined_loader_flag_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "scripts/pre.ts").write_bytes(b"export const load = 1;\n")
            (root / "scripts/run.ts").write_bytes(b"export const draw = 1;\n")
            (root / "scripts/demo.py").write_bytes(
                b"import shutil\nimport subprocess\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'found = shutil.which("node")\n'
                b"subprocess.run([found, \"--import=\" + (ROOT / \"scripts\" / \"pre.ts\").as_uri(),\n"
                b"                \"--test\", str(ROOT / \"scripts\" / \"run.ts\")])\n")
            names = imported_files(root / "scripts/demo.py", root, {})
            self.assertEqual(names, {(root / "scripts/pre.ts").resolve(),
                                     (root / "scripts/run.ts").resolve()})

    def test_an_interpreter_held_in_a_name_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_named_program.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b"PYTHON = sys.executable\n"
                b'subprocess.run([PYTHON, str(ROOT / "scripts" / "one.py")])\n')
            names = imported_files(root / "tests/test_named_program.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve()})

    def test_a_parameter_holding_the_argv_shadows_the_module_one(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_parameter.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'ARGS = [sys.executable, str(ROOT / "scripts" / "one.py")]\n'
                b"def run(ARGS):\n"
                b"    subprocess.run(ARGS)\n")
            self.assertEqual(imported_files(root / "tests/test_parameter.py", root, {}), set())

    def test_a_class_attribute_does_not_bind_in_the_module(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_class_body.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'ARGS = [sys.executable, str(ROOT / "scripts" / "one.py")]\n'
                b"class Holder:\n"
                b'    ARGS = ["git", "status"]\n'
                b"subprocess.run(ARGS)\n")
            names = imported_files(root / "tests/test_class_body.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve()})

    def test_a_starred_list_of_lists_is_spread_to_the_flag(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "scripts/pre.ts").write_bytes(b"export const load = 1;\n")
            (root / "scripts/run.ts").write_bytes(b"export const draw = 1;\n")
            (root / "scripts/nested.py").write_bytes(
                b"import shutil\nimport subprocess\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'LOADER = ["--import", (ROOT / "scripts" / "pre.ts").as_uri()]\n'
                b'OPTS = [*LOADER, "--test"]\n'
                b'found = shutil.which("node")\n'
                b'subprocess.run([found, *OPTS, str(ROOT / "scripts" / "run.ts")])\n')
            names = imported_files(root / "scripts/nested.py", root, {})
            self.assertEqual(names, {(root / "scripts/pre.ts").resolve(),
                                     (root / "scripts/run.ts").resolve()})

    def test_an_argv_built_by_concatenation_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_concat.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b"BASE = [sys.executable]\n"
                b'subprocess.run(BASE + [str(ROOT / "scripts" / "one.py")])\n')
            names = imported_files(root / "tests/test_concat.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve()})

    def test_an_argv_extended_after_it_is_bound_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_extend.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b"ARGS = [sys.executable]\n"
                b'ARGS += [str(ROOT / "scripts" / "one.py")]\n'
                b"subprocess.run(ARGS)\n")
            names = imported_files(root / "tests/test_extend.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve()})

    def test_an_argv_passed_by_keyword_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_keyword.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'ARGS = [sys.executable, str(ROOT / "scripts" / "one.py")]\n'
                b"subprocess.run(args=ARGS)\n")
            names = imported_files(root / "tests/test_keyword.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve()})

    def test_an_async_subprocess_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_async.py").write_bytes(
                b"import asyncio\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b"async def run():\n"
                b'    await asyncio.create_subprocess_exec(sys.executable,\n'
                b'                                          str(ROOT / "scripts" / "one.py"))\n')
            names = imported_files(root / "tests/test_async.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve()})

    def test_a_program_started_through_env_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "scripts").mkdir()
            (root / "components/run.ts").write_bytes(b"export const draw = 1;\n")
            (root / "scripts/env_run.py").write_bytes(
                b"import subprocess\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'subprocess.run(["/usr/bin/env", "node", str(ROOT / "components" / "run.ts")])\n')
            names = imported_files(root / "scripts/env_run.py", root, {})
            self.assertEqual(names, {(root / "components/run.ts").resolve()})

    def test_an_argument_after_the_entry_file_is_not_a_load(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/two.py").write_bytes(b"VALUE = 2\n")
            (root / "tests/test_argument.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b"subprocess.run([sys.executable, str(ROOT / \"scripts\" / \"one.py\"),\n"
                b'                "--write", str(ROOT / "scripts" / "two.py")])\n')
            names = imported_files(root / "tests/test_argument.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve()})

    def test_a_method_is_its_own_scope(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/a.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/b.py").write_bytes(b"VALUE = 2\n")
            (root / "tests/test_methods.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b"class Runner:\n"
                b"    def a(self):\n"
                b'        ARGV = [sys.executable, str(ROOT / "scripts" / "a.py")]\n'
                b"        subprocess.run(ARGV)\n"
                b"    def b(self):\n"
                b'        ARGV = [sys.executable, str(ROOT / "scripts" / "b.py")]\n'
                b"        subprocess.run(ARGV)\n")
            names = imported_files(root / "tests/test_methods.py", root, {})
            self.assertEqual(names, {(root / "scripts/a.py").resolve(),
                                     (root / "scripts/b.py").resolve()})

    def test_a_method_never_reads_a_class_attribute(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/a.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/b.py").write_bytes(b"VALUE = 2\n")
            (root / "tests/test_method_scope.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'SCRIPT = ROOT / "scripts" / "a.py"\n'
                b"class Runner:\n"
                b'    SCRIPT = ROOT / "scripts" / "b.py"\n'
                b"    def run(self):\n"
                b"        subprocess.run([sys.executable, str(SCRIPT)])\n")
            names = imported_files(root / "tests/test_method_scope.py", root, {})
            self.assertEqual(names, {(root / "scripts/a.py").resolve()})

    def test_a_short_flag_before_the_script_is_stepped_over(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_short_flag.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'subprocess.run([sys.executable, "-u", str(ROOT / "scripts" / "one.py")])\n'
                b'subprocess.run([sys.executable, "-X", "dev", str(ROOT / "scripts" / "one.py")])\n')
            names = imported_files(root / "tests/test_short_flag.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve()})

    def test_a_short_loader_flag_names_its_file(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "scripts/pre.js").write_bytes(b"export const load = 1;\n")
            (root / "scripts/run.js").write_bytes(b"export const draw = 1;\n")
            (root / "scripts/demo.py").write_bytes(
                b"import shutil\nimport subprocess\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'found = shutil.which("node")\n'
                b'subprocess.run([found, "-r", str(ROOT / "scripts" / "pre.js"),\n'
                b'                str(ROOT / "scripts" / "run.js")])\n')
            names = imported_files(root / "scripts/demo.py", root, {})
            self.assertEqual(names, {(root / "scripts/pre.js").resolve(),
                                     (root / "scripts/run.js").resolve()})

    def test_a_starred_async_argv_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_star_async.py").write_bytes(
                b"import asyncio\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'ARGV = [sys.executable, str(ROOT / "scripts" / "one.py")]\n'
                b"async def run():\n"
                b"    await asyncio.create_subprocess_exec(*ARGV)\n")
            names = imported_files(root / "tests/test_star_async.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve()})

    def test_a_value_reads_in_the_scope_that_bound_it(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/a.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/b.py").write_bytes(b"VALUE = 2\n")
            (root / "tests/test_held_scope.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'SCRIPT = ROOT / "scripts" / "a.py"\n'
                b"ARGV = [sys.executable, str(SCRIPT)]\n"
                b"def run():\n"
                b'    SCRIPT = ROOT / "scripts" / "b.py"\n'
                b"    subprocess.run(ARGV)\n")
            names = imported_files(root / "tests/test_held_scope.py", root, {})
            self.assertEqual(names, {(root / "scripts/a.py").resolve()})

    def test_a_held_program_reads_in_the_scope_that_bound_it(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/one.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_held_program.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b"PYTHON = sys.executable\n"
                b"PROGRAM = PYTHON\n"
                b"def run():\n"
                b'    PYTHON = "cat"\n'
                b'subprocess.run([PROGRAM, str(ROOT / "scripts" / "one.py")])\n')
            names = imported_files(root / "tests/test_held_program.py", root, {})
            self.assertEqual(names, {(root / "scripts/one.py").resolve()})

    def test_an_imported_name_shadows_the_module_one(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/b.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_import_shadow.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"from os import environ as ARGV\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'ARGV = [sys.executable, str(ROOT / "scripts" / "b.py")]\n'
                b"subprocess.run(ARGV)\n")
            self.assertEqual(imported_files(root / "tests/test_import_shadow.py", root, {}), set())

    def test_a_function_name_shadows_a_module_path(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/b.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_def_shadow.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'SCRIPT = ROOT / "scripts" / "b.py"\n'
                b"def SCRIPT():\n"
                b"    return 1\n"
                b"subprocess.run([sys.executable, str(SCRIPT)])\n")
            self.assertEqual(imported_files(root / "tests/test_def_shadow.py", root, {}), set())

    def test_an_except_name_shadows_the_module_one(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/b.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_except_shadow.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'ARGV = [sys.executable, str(ROOT / "scripts" / "b.py")]\n'
                b"try:\n"
                b"    pass\n"
                b"except Exception as ARGV:\n"
                b"    subprocess.run(ARGV)\n")
            self.assertEqual(imported_files(root / "tests/test_except_shadow.py", root, {}), set())

    def test_a_comprehension_target_shadows_inside_it_only(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/b.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_comprehension.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'ARGV = [sys.executable, str(ROOT / "scripts" / "b.py")]\n'
                b'[subprocess.run(ARGV) for ARGV in ["git", "status"]]\n')
            self.assertEqual(imported_files(root / "tests/test_comprehension.py", root, {}), set())

    def test_a_global_rebinding_makes_the_module_name_unreadable(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/b.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_global.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'ARGV = [sys.executable, str(ROOT / "scripts" / "b.py")]\n'
                b"def rebind():\n"
                b"    global ARGV\n"
                b'    ARGV = ["git", "status"]\n'
                b"subprocess.run(ARGV)\n")
            self.assertEqual(imported_files(root / "tests/test_global.py", root, {}), set())

    def test_a_list_changed_in_place_after_binding_holds_no_value(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/a.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/b.py").write_bytes(b"VALUE = 2\n")
            (root / "tests/test_mutated.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b"ARGV = [sys.executable]\n"
                b'ARGV.append(str(ROOT / "scripts" / "a.py"))\n'
                b"subprocess.run(ARGV)\n")
            self.assertEqual(imported_files(root / "tests/test_mutated.py", root, {}), set())

    def test_a_name_on_the_right_of_a_path_join_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/a.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_join_name.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent.parent\n"
                b'NAME = "a.py"\n'
                b"subprocess.run([sys.executable, str(ROOT / \"scripts\" / NAME)])\n")
            names = imported_files(root / "tests/test_join_name.py", root, {})
            self.assertEqual(names, {(root / "scripts/a.py").resolve()})

    def test_a_module_run_with_dash_m_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/a.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_module_run.py").write_bytes(
                b"import subprocess\nimport sys\n"
                b'subprocess.run([sys.executable, "-m", "scripts.a"])\n')
            names = imported_files(root / "tests/test_module_run.py", root, {})
            self.assertEqual(names, {(root / "scripts/a.py").resolve()})

    def test_a_typescript_import_equals_is_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/hidden.ts").write_bytes(b"export const shown = 1;\n")
            source = root / "components/equals.ts"
            source.write_bytes(b'import fs = require("./hidden.js");\n')
            self.assertEqual(sorted(path.name for path in imported_files(source, root, {})),
                             ["hidden.ts"])

    def test_an_object_key_named_for_a_condition_does_not_mask_the_next_import(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "components").mkdir()
            (root / "components/hidden.ts").write_bytes(b"export const shown = 1;\n")
            source = root / "components/wrap.ts"
            source.write_bytes(
                b"const o = { if: (n) / 2, label: `a / b` };\n"
                b'import "./hidden.js";\n')
            self.assertEqual(sorted(path.name for path in imported_files(source, root, {})),
                             ["hidden.ts"])


    def test_a_list_changed_inside_a_function_no_longer_holds_what_the_module_stated(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "scripts/a.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/b.py").write_bytes(b"VALUE = 2\n")
            (root / "run.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent\n"
                b'ARGV = [sys.executable, str(ROOT / "scripts" / "a.py")]\n'
                b"def go():\n"
                b'    ARGV.append(str(ROOT / "scripts" / "b.py"))\n'
                b"    subprocess.run(ARGV)\n")
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, set())

    def test_a_deleted_element_leaves_the_list_unreadable(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "scripts/a.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/b.py").write_bytes(b"VALUE = 2\n")
            (root / "run.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent\n"
                b'ARGV = [sys.executable, str(ROOT / "scripts" / "a.py"),'
                b' str(ROOT / "scripts" / "b.py")]\n'
                b"del ARGV[1]\n"
                b"subprocess.run(ARGV)\n")
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, set())

    def test_a_nonlocal_rebinding_leaves_the_outer_name_unreadable(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "scripts/a.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/b.py").write_bytes(b"VALUE = 2\n")
            (root / "run.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent\n"
                b"def outer():\n"
                b'    argv = [sys.executable, str(ROOT / "scripts" / "a.py")]\n'
                b"    def swap():\n"
                b"        nonlocal argv\n"
                b'        argv = [sys.executable, str(ROOT / "scripts" / "b.py")]\n'
                b"    swap()\n"
                b"    subprocess.run(argv)\n")
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, set())

    def test_a_value_a_flag_carries_reads_where_the_flag_was_bound(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "tests").mkdir()
            (root / "tests/hook.mjs").write_bytes(b"export {};\n")
            (root / "tests/other.mjs").write_bytes(b"export {};\n")
            (root / "tests/e.mjs").write_bytes(b"export {};\n")
            (root / "run.py").write_bytes(
                b"import subprocess\n"
                b'HOOK = "tests/hook.mjs"\n'
                b'FLAG = "--import=" + HOOK\n'
                b"def t():\n"
                b'    HOOK = "tests/other.mjs"\n'
                b'    subprocess.run(["node", FLAG, "tests/e.mjs"])\n')
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, {(root / "tests/hook.mjs").resolve(),
                                     (root / "tests/e.mjs").resolve()})

    def test_a_flag_with_its_value_attached_steps_over_one_word(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "scripts/b.py").write_bytes(b"VALUE = 1\n")
            (root / "run.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent\n"
                b'subprocess.run([sys.executable, "-Werror", str(ROOT / "scripts" / "b.py")])\n'
                b'subprocess.run([sys.executable, "-Xutf8", str(ROOT / "scripts" / "b.py")])\n')
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, {(root / "scripts/b.py").resolve()})

    def test_a_test_reporter_attached_to_its_flag_leaves_the_entry_file(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "tests").mkdir()
            (root / "tests/a.test.mjs").write_bytes(b"export {};\n")
            (root / "run.py").write_bytes(
                b"import subprocess\n"
                b'subprocess.run(["node", "--test", "--test-reporter=spec",'
                b' "tests/a.test.mjs"])\n')
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, {(root / "tests/a.test.mjs").resolve()})

    def test_a_short_word_is_one_flag_so_a_loader_letter_in_it_loads_nothing(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "scripts/x.sh").write_bytes(b"true\n")
            (root / "run.py").write_bytes(
                b"import subprocess\n"
                b'subprocess.run(["grep", "-rn", "TODO", "scripts/x.sh"])\n'
                b'subprocess.run(["rm", "-rf", "scripts/x.sh"])\n')
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, set())

    def test_a_resolved_path_is_read_through_its_receiver(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "scripts/b.py").write_bytes(b"VALUE = 1\n")
            (root / "run.py").write_bytes(
                b"import os\nimport subprocess\nimport sys\nfrom pathlib import Path\n"
                b"ROOT = Path(__file__).resolve().parent\n"
                b'subprocess.run([sys.executable, str((ROOT / "scripts" / "b.py").resolve())])\n'
                b'subprocess.run([sys.executable, os.path.realpath('
                b'str(ROOT / "scripts" / "b.py"))])\n')
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, {(root / "scripts/b.py").resolve()})

    def test_a_parent_segment_climbs_out_of_the_name_before_it(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests").mkdir()
            (root / "scripts/b.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/test_parent.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b'SCRIPT = Path(__file__).parent / ".." / "scripts" / "b.py"\n'
                b"subprocess.run([sys.executable, str(SCRIPT)])\n")
            names = imported_files(root / "tests/test_parent.py", root, {})
            self.assertEqual(names, {(root / "scripts/b.py").resolve()})

    def test_a_dotted_local_module_reads_each_segment(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "tests/helpers").mkdir(parents=True)
            (root / "tests/helpers/__init__.py").write_bytes(b"\n")
            (root / "tests/helpers/extra.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/helpers/sub.py").write_bytes(b"def f():\n    return 1\n")
            (root / "tests/test_dotted.py").write_bytes(
                b"import helpers.extra\nfrom helpers.sub import f\n")
            names = imported_files(root / "tests/test_dotted.py", root, {})
            self.assertEqual(names, {(root / "tests/helpers/__init__.py").resolve(),
                                     (root / "tests/helpers/extra.py").resolve(),
                                     (root / "tests/helpers/sub.py").resolve()})

    def test_a_folder_appended_to_the_path_is_a_root_for_the_import(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "tests/support").mkdir(parents=True)
            (root / "scripts/tool.py").write_bytes(b"VALUE = 1\n")
            (root / "tests/support/tool.py").write_bytes(b"VALUE = 2\n")
            (root / "tests/test_append.py").write_bytes(
                b"import sys\nfrom pathlib import Path\n"
                b'ROOT = Path(__file__).resolve().parent.parent\n'
                b'sys.path.append(str(ROOT / "scripts"))\n'
                b"import tool\n")
            (root / "tests/test_insert.py").write_bytes(
                b"import sys\nfrom pathlib import Path\n"
                b'sys.path.insert(0, str(Path(__file__).parent / "support"))\n'
                b"import tool\n")
            self.assertEqual(imported_files(root / "tests/test_append.py", root, {}),
                             {(root / "scripts/tool.py").resolve()})
            self.assertEqual(imported_files(root / "tests/test_insert.py", root, {}),
                             {(root / "tests/support/tool.py").resolve()})

    def test_under_node_test_every_positional_word_is_a_file(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "tests").mkdir()
            (root / "tests/a.test.mjs").write_bytes(b"export {};\n")
            (root / "tests/b.test.mjs").write_bytes(b"export {};\n")
            (root / "run.py").write_bytes(
                b"import subprocess\n"
                b'subprocess.run(["node", "--test", "tests/a.test.mjs",'
                b' "tests/b.test.mjs"])\n')
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, {(root / "tests/a.test.mjs").resolve(),
                                     (root / "tests/b.test.mjs").resolve()})

    def test_a_module_flag_reads_the_package_initializers_and_the_main_module(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "tool").mkdir()
            (root / "tool/__init__.py").write_bytes(b"\n")
            (root / "tool/__main__.py").write_bytes(b"print(1)\n")
            (root / "scripts").mkdir()
            (root / "scripts/__init__.py").write_bytes(b"\n")
            (root / "scripts/b.py").write_bytes(b"VALUE = 1\n")
            (root / "run.py").write_bytes(
                b"import subprocess\nimport sys\n"
                b'subprocess.run([sys.executable, "-m", "tool"])\n'
                b'subprocess.run([sys.executable, "-m", "scripts.b"])\n'
                b'subprocess.run([sys.executable, "-mscripts.b"])\n'
                b'subprocess.run([sys.executable, "-Im", "scripts.b"])\n')
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, {(root / "tool/__init__.py").resolve(),
                                     (root / "tool/__main__.py").resolve(),
                                     (root / "scripts/__init__.py").resolve(),
                                     (root / "scripts/b.py").resolve()})

    def test_a_flag_whose_word_names_no_file_is_still_stepped_over(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "scripts/b.py").write_bytes(b"VALUE = 1\n")
            (root / "scripts/x.sh").write_bytes(b"true\n")
            (root / "tests").mkdir()
            (root / "tests/e.mjs").write_bytes(b"export {};\n")
            (root / "run.py").write_bytes(
                b"import subprocess\nimport sys\nfrom pathlib import Path\n"
                b'ROOT = Path(__file__).resolve().parent\n'
                b'subprocess.run(["py", "-3", str(ROOT / "scripts" / "b.py")])\n'
                b'subprocess.run(["bash", "-o", "pipefail", "scripts/x.sh"])\n'
                b'subprocess.run(["env", "-u", "NODE_OPTIONS", "node", "tests/e.mjs"])\n')
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, {(root / "scripts/b.py").resolve(),
                                     (root / "scripts/x.sh").resolve(),
                                     (root / "tests/e.mjs").resolve()})

    def test_a_module_loaders_and_an_exec_call_are_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "scripts").mkdir()
            (root / "scripts/b.py").write_bytes(b"VALUE = 1\n")
            (root / "tests").mkdir()
            (root / "tests/helper.py").write_bytes(b"VALUE = 1\n")
            (root / "run.py").write_bytes(
                b"import importlib\nimport os\nimport runpy\nimport sys\n"
                b"from importlib.machinery import SourceFileLoader\n"
                b"from pathlib import Path\n"
                b'ROOT = Path(__file__).resolve().parent\n'
                b'runpy.run_module("scripts.b")\n'
                b'SourceFileLoader("b", str(ROOT / "scripts" / "b.py")).load_module()\n'
                b'os.execv(sys.executable, [sys.executable, str(ROOT / "scripts" / "b.py")])\n'
                b'importlib.import_module("tests.helper")\n')
            names = imported_files(root / "run.py", root, {})
            self.assertEqual(names, {(root / "scripts/b.py").resolve(),
                                     (root / "tests/helper.py").resolve()})


class ExportDocumentationTests(unittest.TestCase):
    def test_export_rule_ids_are_unique(self):
        doc = (ROOT / "docs" / "private-to-public-export.md").read_text(encoding="utf-8")
        rule_ids = [line.split("|")[1].strip() for line in doc.splitlines()
                    if line.startswith("| DOC7-")]
        self.assertIn("DOC7-68", rule_ids)
        self.assertIn("DOC7-69", rule_ids)
        self.assertCountEqual(rule_ids, set(rule_ids))


class ExportedMutantsTests(unittest.TestCase):
    """The declaration rides the export, so every file a mutant names has to ride with it."""

    def test_every_file_a_declared_mutant_names_is_exported(self):
        exported = exported_paths(ROOT)
        self.assertIn("mutation/mutants.json", exported)
        mutants = json.loads((ROOT / "mutation/mutants.json").read_text(encoding="utf-8"))["mutants"]
        self.assertGreater(len(mutants), 0)
        missing: set[str] = set()
        for mutant in mutants:
            named = [mutant["file"]]
            for argument in mutant["suite"]:
                if (ROOT / argument).is_file():
                    named.append(argument)
            for path in named:
                if path not in exported:
                    missing.add(path)
        self.assertEqual(sorted(missing), [],
                         "named by a mutant in the exported declaration but not exported")

    def test_a_file_left_out_of_the_allowlist_is_named(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "public-export").mkdir()
            (root / "tests").mkdir()
            (root / "tests/kept.py").write_bytes(b"")
            (root / "tests/left.py").write_bytes(b"")
            (root / "public-export/allowlist.txt").write_bytes(b"# tests\ntests/kept.py\n")
            exported = exported_paths(root)
            self.assertIn("tests/kept.py", exported)
            self.assertNotIn("tests/left.py", exported)
            self.assertNotIn("public-export/allowlist.txt", exported)


if __name__ == "__main__":
    unittest.main()
