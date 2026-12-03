#!/usr/bin/env python3
"""A job's project: the repository a run belongs to, not the folder it sits in.

The pane draws it as a column, so the reader is the only place that can tell a
worktree from the repository that owns it: a worktree folder holds a `.git` file
naming its repository, and a folder no repository holds is called by its own
name.
"""

import json
import os
from pathlib import Path
import tempfile
import unittest

import paths  # noqa: F401  (puts the plugin root on the path)

from readers import jobs
from readers import roster
from test_readers import ReaderCase, provider_row


class ProjectTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name).resolve()

    def tearDown(self) -> None:
        self.directory.cleanup()

    def test_a_worktree_names_the_repository_that_owns_it(self):
        project = self.root / "workbench"
        project.mkdir()
        (project / ".git").mkdir()
        worktree = self.root / "elsewhere" / "perf-zod"
        worktree.mkdir(parents=True)
        (worktree / ".git").write_text(
            "gitdir: " + str(project / ".git" / "worktrees" / "perf-zod") + "\n",
            encoding="utf-8")
        self.assertEqual(jobs.project_name(str(worktree), 200), "workbench")

    def test_a_folder_outside_a_repository_is_its_own_name(self):
        scratch = self.root / "scratch" / "copy-one"
        scratch.mkdir(parents=True)
        self.assertEqual(jobs.project_name(str(scratch), 200), "copy-one")

    def test_a_project_name_is_masked_on_the_way_to_the_pane(self):
        # A folder named with a secret in it is a name the pane draws, so the
        # mask runs on it as it does on every other display name.
        secret = self.root / "token=abc12345-project"
        secret.mkdir()
        self.assertEqual(jobs.project_name(str(secret), 200), "[masked]")

    def test_a_folder_named_only_with_spaces_names_no_project(self):
        # A blank cell and no cell draw the same, so the row says neither.
        if os.name == "nt":
            self.skipTest("Windows drops trailing spaces from a folder name, so it cannot be made there")
        blank = self.root / "blank names" / "   "
        blank.mkdir(parents=True)
        self.assertIsNone(jobs.project_name(str(blank), 200))

    def test_a_name_keeps_the_spaces_the_folder_gives_it(self):
        # Only a name with nothing but spaces is no name: a project called
        # " app " is drawn as the folder spells it, like every other display
        # name, not trimmed to "app".
        spaced = self.root / "spaced" / " app "
        spaced.mkdir(parents=True)
        self.assertEqual(jobs.project_name(str(spaced), 200), " app ")

    def test_a_job_with_no_folder_names_no_project(self):
        # Nothing to read is not a project called nothing.
        self.assertIsNone(jobs.project_name("", 200))
        self.assertIsNone(jobs.project_name(None, 200))
        self.assertIsNone(jobs.project_name(17, 200))

    def test_a_long_name_reaches_the_pane_bounded(self):
        # A folder name the filesystem allows, past the limit the reader keeps.
        odd = self.root / ("p" * 250)
        odd.mkdir()
        self.assertLessEqual(len(jobs.project_name(str(odd), 100) or ""), 100)

    def test_a_name_past_the_name_bound_is_cut_there(self):
        # The name bound is finite, and far past any real name: a name longer
        # than it is cut at it rather than at the bound meant for question text.
        self.assertEqual(jobs.project_name("/" + "n" * 600, 512), "n" * 512)

    def test_summary_text_keeps_the_question_bound(self):
        # What a job is doing is summary text, not a name: it keeps the bound a
        # row shows a question at.
        folder = self.root / "jobs" / "busy"
        folder.mkdir(parents=True)
        (folder / "state.json").write_bytes(json.dumps({
            "detail": "d" * 50, "fan": [{"kind": "tool", "label": "l" * 50}]
        }).encode("utf-8"))
        detail, fan = jobs.job_activity(self.root, "busy",
                                        {"questionCharacters": 10, "jobStateBytes": 65536})
        self.assertEqual(detail, "d" * 10)
        self.assertEqual(fan[0]["label"], "l" * 10)


class StateTimeTests(unittest.TestCase):
    def test_a_moment_the_platform_cannot_convert_is_no_time(self):
        # An extreme aware timestamp parses, and on a platform whose converter
        # refuses it the reader must answer no time rather than end the read.
        # CPython 3.11 to 3.14 convert this one, so the case holds the rule
        # everywhere and the guard's own path where the platform raises.
        state = {"state": "blocked", "updatedAt": "9999-12-31T23:59:59-23:59"}
        try:
            seconds = jobs.state_entered_at(state, "blocked")
        except (OverflowError, OSError):
            self.fail("an extreme moment ended the read")
        self.assertTrue(seconds is None or seconds > 0)

    def test_a_file_with_no_zone_is_no_time(self):
        state = {"state": "blocked", "updatedAt": "2026-10-12T09:00:00"}
        self.assertIsNone(jobs.state_entered_at(state, "blocked"))


class RosterDisplayTests(ReaderCase):
    def test_failure_rows_keep_distinct_masked_names_and_the_shared_explanation(self):
        prefix = "x" * 72
        raw_prefix = "token=abc12345 " + prefix
        shown_prefix = "[masked] " + prefix
        project = self.root / ("project-" + "p" * 64)
        project.mkdir()
        message = "Model unavailable token=abc12345"
        self.rows(self.primary, [
            provider_row("one", state="failed", name=raw_prefix + "A", cwd=str(project), reason=message),
            provider_row("two", state="error", name=raw_prefix + "B", cwd=str(project), error=message),
        ])
        config = self.config({"providers": self.homes("primary"),
                              "limits": {"questionCharacters": 40}})
        reading = roster.read_providers(config, environ=self.environment(), now=1.0)
        rows = {job["id"]: job for job in reading["jobs"]}
        self.assertEqual([rows[key]["name"] for key in ("one", "two")],
                         [shown_prefix + "A", shown_prefix + "B"])
        for job in rows.values():
            self.assertEqual(job["project"], project.name)
            self.assertEqual(job.get("reason"), "Model unavailable [masked]")


if __name__ == "__main__":
    unittest.main()
