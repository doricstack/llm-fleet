#!/usr/bin/env python3
"""The statusline payload writer: the host's own document, recorded as it arrived.

The host hands its statusline payload to one command on stdin. The pane's
Session section reads a file, so something has to keep what the host handed
over, and this is that something. Its input is another program's bytes and is
read as untrusted: bounded by the configured limit, never truncated, and
written whole or not at all.

Every case runs the real script as a separate process against a real
configuration file and a real folder, because the two properties that matter
most here are about the file system: a refusal leaves the last recording
exactly as it was, and two sessions writing at once leave one whole recording
and never half of each.
"""

import errno
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest

import paths  # noqa: F401  (puts the plugin root on the path)

from config.loader import ConfigError, load_config, load_schema
from readers import payload as writer
from readers.runtime import MAX_STREAM_BYTES, read_byte_limit

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "plugins" / "llm-fleet" / "readers" / "payload.py"

LIMIT = 1024


class PayloadCase(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name).resolve()
        self.out = self.root / "out"
        self.target = self.out / "payload.json"
        self.config = self.root / "config.json"

    def tearDown(self) -> None:
        self.directory.cleanup()

    def configured(self, payload: object = "target", limit: int | None = LIMIT) -> None:
        document: dict = {"stateDir": str(self.root / "state")}
        source: dict = {}
        if payload == "target":
            source["payload"] = str(self.target)
        elif payload is not None:
            source["payload"] = str(payload)
        document["sources"] = {"statusline": source}
        if limit is not None:
            document["limits"] = {"hostPayloadBytes": limit}
        self.config.write_bytes(json.dumps(document).encode("utf-8"))

    def start(self, *arguments: str, env: dict[str, str] | None = None) -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            [sys.executable, str(SCRIPT), "--config", str(self.config), *arguments],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            cwd=str(self.root), env=env)

    def write(self, data: bytes, *arguments: str,
              env: dict[str, str] | None = None) -> subprocess.CompletedProcess[bytes]:
        process = self.start(*arguments, env=env)
        stdout, stderr = process.communicate(data)
        return subprocess.CompletedProcess(process.args, process.returncode, stdout, stderr)

    def shown(self, result: subprocess.CompletedProcess[bytes]) -> str:
        return result.stderr.decode("utf-8", errors="replace")

    def link(self, path: Path, target: Path, *, directory: bool = False) -> None:
        try:
            path.symlink_to(target, target_is_directory=directory)
        except OSError as error:
            if getattr(error, "winerror", None) != 1314:
                raise
            self.skipTest("Windows did not grant permission to create symlinks")


class RecordingTests(PayloadCase):
    def test_the_payload_is_recorded_exactly_as_it_arrived(self):
        # The file is what a second reader parses, so it is the host's bytes and
        # not this layer's rendering of them: spacing, order and escapes stay.
        self.configured()
        payload = b'{"session_id":"s-1",  "model":   {"id":"claude-opus-5-5"}}\n'
        result = self.write(payload)
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertEqual(result.stdout, b"")
        self.assertEqual(self.target.read_bytes(), payload)

    def test_a_path_naming_the_session_is_filled_from_the_payload(self):
        # One renderer serves every session on the machine, so a path holding
        # the placeholder writes one file per session rather than one file that
        # is whatever rendered last.
        self.configured(payload=str(self.out / "{session}.json"))
        payload = json.dumps({"session_id": "abc-1_XY", "model": {"id": "m"}}).encode("utf-8")
        result = self.write(payload)
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertEqual((self.out / "abc-1_XY.json").read_bytes(), payload)
        self.assertFalse((self.out / "{session}.json").exists())

    def test_an_empty_stream_is_an_empty_recording_not_a_failure(self):
        # The renderer can run with no session behind it. That is nothing to
        # say, which the Session section draws as empty rather than failed.
        self.configured()
        result = self.write(b"")
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertTrue(self.target.is_file())
        self.assertEqual(self.target.read_bytes(), b"")

    def test_the_folder_the_payload_goes_in_is_made_when_it_is_missing(self):
        self.configured(payload=self.root / "deeper" / "still" / "payload.json")
        result = self.write(b"{}")
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertEqual((self.root / "deeper" / "still" / "payload.json").read_bytes(), b"{}")

    def test_a_payload_that_is_not_json_is_recorded_when_no_session_is_named(self):
        # Recording is not validating: the reader that parses this file reports
        # what it cannot read, and refusing it here would lose the evidence.
        self.configured()
        result = self.write(b"not json at all")
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertEqual(self.target.read_bytes(), b"not json at all")

    def test_a_fixed_payload_path_is_recorded_over_a_final_symlink(self):
        self.configured()
        elsewhere = self.root / "elsewhere.json"
        elsewhere.write_bytes(b"keep me")
        self.out.mkdir()
        self.link(self.target, elsewhere)
        result = self.write(b"{}")
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertEqual(self.target.read_bytes(), b"{}")
        self.assertFalse(self.target.is_symlink())
        self.assertEqual(elsewhere.read_bytes(), b"keep me")


class RefusalTests(PayloadCase):
    def test_a_session_target_cannot_follow_a_link_outside_the_configured_folder(self):
        outside = self.root / "outside"
        outside.mkdir()
        target = outside / "payload.json"
        target.write_bytes(b"keep me")
        self.out.mkdir()
        self.link(self.out / "current", outside, directory=True)
        self.configured(self.out / "{session}" / "payload.json")
        result = self.write(b'{"session_id":"current"}')
        self.assertEqual(result.returncode, 2, self.shown(result))
        self.assertIn("outside", self.shown(result))
        self.assertEqual(target.read_bytes(), b"keep me")

    def test_a_session_target_refuses_a_final_symlink_outside_its_folder(self):
        self.configured(self.out / "{session}.json")
        elsewhere = self.root / "elsewhere.json"
        elsewhere.write_bytes(b"keep me")
        self.out.mkdir()
        link = self.out / "current.json"
        self.link(link, elsewhere)
        result = self.write(b'{"session_id":"current"}')
        self.assertEqual(result.returncode, 2, self.shown(result))
        self.assertIn("outside", self.shown(result))
        self.assertTrue(link.is_symlink())
        self.assertEqual(elsewhere.read_bytes(), b"keep me")

    def test_a_write_failure_does_not_expose_the_session_identifier(self):
        self.configured(self.out / "{session}" / "payload.json")
        (self.out / "private-session").mkdir(parents=True)
        (self.out / "private-session" / "payload.json").mkdir()
        result = self.write(b'{"session_id":"private-session"}')
        self.assertEqual(result.returncode, 1)
        self.assertIn("cannot write", self.shown(result))
        self.assertNotIn("private-session", self.shown(result))

    def test_excessive_json_nesting_is_refused_without_a_traceback(self):
        self.configured(self.out / "{session}.json", limit=None)
        for levels in (512, 2000, 400_000):
            with self.subTest(levels=levels):
                result = self.write(b'{"session_id":"private-session","deep":'
                                    + b"[" * levels + b"0" + b"]" * levels + b"}")
                self.assertEqual(result.returncode, 2, self.shown(result))
                self.assertIn("nesting", self.shown(result))
                self.assertNotIn("private-session", self.shown(result))
                self.assertFalse(self.out.exists())

    def nesting_the_parser_refuses(self) -> int:
        """A depth this interpreter cannot parse, measured here rather than written down.

        The bound is the interpreter version's and the stack's, and it differs
        widely between them, so no figure is written down. The shallowest depth
        that raises is found by halving, and four times it leaves headroom for
        the parse running under a few more frames.
        """
        low, high = 1, 1024
        while True:
            try:
                json.loads("[" * high + "]" * high)
            except RecursionError:
                break
            low, high = high, high * 2
        while low + 1 < high:
            middle = (low + high) // 2
            try:
                json.loads("[" * middle + "]" * middle)
                low = middle
            except RecursionError:
                high = middle
        return high * 4

    def test_an_overnested_configuration_is_refused_by_name_not_raised(self):
        # A document nested past the parser's recursion bound is malformed, not a
        # crash: the loader reports it and the run carries on with defaults. The
        # bound depends on the interpreter and its stack, so it is measured in
        # the process reading the file rather than assumed.
        depth = self.nesting_the_parser_refuses()
        self.config.write_bytes(b'{"stateDir":' + b"[" * depth + b"0" + b"]" * depth + b"}")
        with self.assertRaises(ConfigError) as caught:
            load_config(str(self.config), dict(os.environ))
        self.assertIn("E_CONFIG_MALFORMED",
                      [entry["code"] for entry in caught.exception.errors])

    def test_no_configured_path_is_refused_by_name(self):
        self.configured(payload=None)
        result = self.write(b'{"session_id":"s-1"}')
        self.assertEqual(result.returncode, 2)
        self.assertIn("sources.statusline.payload", self.shown(result))
        self.assertEqual(result.stdout, b"")

    def test_one_byte_over_the_limit_is_refused_and_the_last_recording_kept(self):
        # Refusing beats truncating: a payload cut off is a different document,
        # and the pane would report the host as never having sent those fields.
        self.configured()
        self.out.mkdir()
        self.target.write_bytes(b"the last good recording")
        result = self.write(b"x" * (LIMIT + 1))
        self.assertEqual(result.returncode, 2)
        self.assertIn("larger than", self.shown(result))
        self.assertEqual(self.target.read_bytes(), b"the last good recording")

    def test_a_payload_exactly_at_the_limit_is_written(self):
        self.configured()
        payload = b"y" * LIMIT
        result = self.write(payload)
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertEqual(self.target.read_bytes(), payload)

    def test_configuration_cannot_raise_the_payload_ceiling(self):
        self.configured(limit=512 * 1024 * 1024)
        self.out.mkdir()
        self.target.write_bytes(b"previous")
        result = self.write(b"x" * (1024 * 1024 + 1))
        self.assertEqual(result.returncode, 2, self.shown(result))
        self.assertIn("1048576", self.shown(result))
        self.assertEqual(self.target.read_bytes(), b"previous")

    def test_a_limit_below_zero_is_no_bytes_and_one_above_the_ceiling_is_the_ceiling(self):
        # A hand-edited document can state a negative bound. A negative budget
        # is no bytes rather than an unending read, and the ceiling holds too.
        self.assertEqual(read_byte_limit(-5), 0)
        self.assertEqual(read_byte_limit(MAX_STREAM_BYTES * 4), MAX_STREAM_BYTES)
        self.assertEqual(read_byte_limit(4096), 4096)

    def test_the_limit_is_the_one_the_configuration_states(self):
        # The default is a megabyte; a payload well over this case's limit is
        # ordinary under the default, so the bound is read rather than assumed.
        self.configured(limit=None)
        payload = b"z" * (LIMIT * 4)
        result = self.write(payload)
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertEqual(self.target.read_bytes(), payload)

    def test_a_session_identifier_that_could_climb_out_names_nothing(self):
        # The identifier arrives in the payload, which is another program's
        # untrusted bytes; it may only name a file inside the configured folder.
        self.configured(payload=str(self.out / "{session}.json"))
        for identifier in ("../escaped", "a/b", "a b", "", "x" * 129):
            with self.subTest(identifier=identifier):
                payload = json.dumps({"session_id": identifier}).encode("utf-8")
                result = self.write(payload)
                self.assertEqual(result.returncode, 2)
                self.assertIn("session", self.shown(result).lower())
                self.assertFalse((self.root / "escaped.json").exists())
                self.assertFalse(self.out.exists())

    def test_a_session_path_with_no_readable_payload_is_refused(self):
        self.configured(payload=str(self.out / "{session}.json"))
        for payload in (b"", b"not json", b'{"session_id": "a/b"}', b'{"session_id": 7}'):
            with self.subTest(payload=payload):
                result = self.write(payload)
                self.assertEqual(result.returncode, 2, payload)

    def test_a_configuration_the_loader_refuses_is_refused_by_name(self):
        self.config.write_bytes(b'{"noSuchSetting": 1}')
        result = self.write(b"{}")
        self.assertEqual(result.returncode, 2)
        self.assertIn("noSuchSetting", self.shown(result))

    @unittest.skipIf(os.name == "nt",
                     "Windows stores a path as UTF-16, so it holds a lone surrogate")
    def test_a_payload_path_with_a_lone_surrogate_is_refused_without_a_traceback(self):
        # A configured path is text the file system has to encode, and a lone
        # surrogate cannot be encoded. It is a refused path, not a crash: the
        # writer says so and leaves the last recording as it was.
        self.configured(payload=str(self.out / "bad\ud800.json"))
        self.out.mkdir()
        self.target.write_bytes(b"the last good recording")
        result = self.write(b"{}")
        self.assertEqual(result.returncode, 2, self.shown(result))
        self.assertIn("file system can hold", self.shown(result))
        self.assertNotIn("Traceback", self.shown(result))
        self.assertEqual(self.target.read_bytes(), b"the last good recording")

    def test_a_regular_file_as_parent_reports_a_write_failure(self):
        self.out.write_bytes(b"previous")
        self.configured()
        result = self.write(b"{}")
        self.assertEqual(result.returncode, 1, self.shown(result))
        self.assertIn("cannot write the statusline payload", self.shown(result))
        self.assertNotIn("Traceback", self.shown(result))
        self.assertEqual(self.out.read_bytes(), b"previous")


class WrapperTests(PayloadCase):
    def renderer(self, source: str) -> tuple[str, ...]:
        return ("--render", sys.executable, "-c", source)

    def test_wrapper_requires_a_renderer_command(self):
        self.configured()
        result = self.write(b"{}", "--render")
        self.assertEqual(result.returncode, 2)
        self.assertIn("requires a renderer command", self.shown(result))
        self.assertFalse(self.target.exists())

    def test_wrapper_sends_the_original_bytes_and_preserves_the_renderers_status(self):
        self.configured()
        payload = b'{"session_id":"one",  "version":"two"}\n'
        result = self.write(payload, *self.renderer(
            "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read()); sys.exit(23)"))
        self.assertEqual(result.returncode, 23, self.shown(result))
        self.assertEqual(result.stdout, payload)
        self.assertEqual(self.target.read_bytes(), payload)

    def test_wrapper_preserves_literal_option_separator_and_inherited_environment(self):
        self.configured()
        result = self.write(b"{}", *self.renderer(
            "import json, os, sys; print(json.dumps([sys.argv[1:], "
            "os.environ['ANTHROPIC_FLEET_TEST']]))"),
            "--", "x", env={**os.environ, "ANTHROPIC_FLEET_TEST": "renderer-fixture"})
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertEqual(json.loads(result.stdout), [["--", "x"], "renderer-fixture"])

    def test_wrapper_renders_when_the_configuration_exceeds_the_json_nesting_limit(self):
        self.config.write_bytes(b"[" * 2000)
        result = self.write(b"{}", *self.renderer(
            "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read()); sys.exit(23)"))
        self.assertEqual(result.returncode, 23, self.shown(result))
        self.assertEqual(result.stdout, b"{}")
        self.assertIn("configuration was refused", self.shown(result))
        self.assertNotIn("Traceback", self.shown(result))
        self.assertFalse(self.target.exists())

    def test_wrapper_refuses_oversized_input_without_starting_the_renderer(self):
        self.configured()
        self.out.mkdir()
        self.target.write_bytes(b"previous")
        process = self.start(*self.renderer("print('renderer started')"))
        try:
            assert process.stdin is not None
            process.stdin.write(b"x" * (LIMIT + 1))
            process.stdin.flush()
            # The overrun byte is sufficient. The producer has not closed stdin.
            self.assertEqual(process.wait(timeout=15), 2)
        finally:
            if process.poll() is None:
                process.kill()
            stdout, stderr = process.communicate()
        self.assertEqual(stdout, b"")
        self.assertIn(b"larger than", stderr)
        self.assertEqual(self.target.read_bytes(), b"previous")

    def test_wrapper_renders_when_recording_has_no_target(self):
        self.configured(payload=None)
        result = self.write(b"{}", *self.renderer(
            "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())"))
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertEqual(result.stdout, b"{}")
        self.assertIn("no payload path", self.shown(result))

    def test_wrapper_renders_when_the_configuration_is_refused(self):
        self.config.write_bytes(b'{"noSuchSetting": 1}')
        result = self.write(b"{}", *self.renderer(
            "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read()); sys.exit(23)"))
        self.assertEqual(result.returncode, 23, self.shown(result))
        self.assertEqual(result.stdout, b"{}")
        self.assertIn("noSuchSetting", self.shown(result))
        self.assertFalse(self.target.exists())

    def test_wrapper_uses_the_schema_limit_when_the_configuration_is_refused(self):
        self.config.write_bytes(b'{"noSuchSetting": 1, "limits": {"hostPayloadBytes": 1}}')
        limit = next(field["default"] for field in load_schema()["fields"]
                     if field["path"] == "limits.hostPayloadBytes")
        command = self.renderer("import sys; print(len(sys.stdin.buffer.read()))")
        accepted = self.write(b"x" * limit, *command)
        self.assertEqual(accepted.returncode, 0, self.shown(accepted))
        self.assertEqual(accepted.stdout.strip(), str(limit).encode("ascii"))
        refused = self.write(b"x" * (limit + 1), *command)
        self.assertEqual(refused.returncode, 2, self.shown(refused))
        self.assertEqual(refused.stdout, b"")
        self.assertIn("larger than", self.shown(refused))
        self.assertFalse(self.target.exists())

    def test_wrapper_renders_when_the_payload_path_contains_nul(self):
        self.configured(payload=str(self.out / "nul\0payload.json"))
        result = self.write(b"{}", *self.renderer(
            "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())"))
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertEqual(result.stdout, b"{}")
        self.assertIn("configured payload path could not be resolved", self.shown(result))
        self.assertNotIn("Traceback", self.shown(result))
        self.assertFalse(self.out.exists())

    def test_wrapper_keeps_the_renderers_status_when_the_path_cannot_be_written(self):
        self.out.write_bytes(b"previous")
        self.configured()
        result = self.write(b"{}", *self.renderer(
            "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read()); sys.exit(23)"))
        self.assertEqual(result.returncode, 23, self.shown(result))
        self.assertEqual(result.stdout, b"{}")
        self.assertIn("cannot write the statusline payload", self.shown(result))
        self.assertNotIn("Traceback", self.shown(result))
        self.assertEqual(self.out.read_bytes(), b"previous")

    def test_wrapper_reports_an_unavailable_renderer_without_echoing_the_payload(self):
        self.configured()
        result = self.write(b'secret-payload', "--render", str(self.root / "unavailable"))
        self.assertEqual(result.returncode, 1, self.shown(result))
        self.assertIn("cannot start the statusline renderer", self.shown(result))
        self.assertNotIn("secret-payload", self.shown(result))

    def test_wrapper_passes_the_resolved_executable_to_the_renderer(self):
        self.configured()
        executable = Path(sys.executable)
        # A macOS framework shim replaces argv[0] before Python can report it.
        framework = Path(sys.base_prefix) / "Resources/Python.app/Contents/MacOS/Python"
        if sys.platform == "darwin" and framework.is_file():
            executable = framework
        env = dict(os.environ, PATH=str(executable.parent))
        result = self.write(b"{}", "--render", executable.name, "-c",
                            "import os, sys; sys.stdout.buffer.write(os.fsencode(sys.orig_argv[0]))",
                            env=env)
        self.assertEqual(result.returncode, 0, self.shown(result))
        launched = Path(os.fsdecode(result.stdout))
        self.assertTrue(launched.is_absolute(), repr(launched))
        self.assertTrue(launched.samefile(executable), (launched, executable))
        self.assertEqual(self.target.read_bytes(), b"{}")

    @unittest.skipIf(os.name == "nt", "POSIX searches past an executable with a missing interpreter")
    def test_wrapper_retains_native_lookup_after_a_path_candidate_fails(self):
        self.configured()
        executable = Path(sys.executable)
        commands = self.root / "commands"
        commands.mkdir()
        broken = commands / executable.name
        missing = self.root / "missing"
        broken.write_bytes(b"#!" + os.fsencode(missing) + b"\n")
        broken.chmod(0o700)
        env = dict(os.environ, PATH=os.pathsep.join((str(commands), str(executable.parent))))
        result = self.write(b"{}", "--render", executable.name, "-c", "print('system-renderer')",
                            env=env)
        self.assertEqual(result.returncode, 0, self.shown(result))
        self.assertEqual(result.stdout.strip(), b"system-renderer")
        self.assertEqual(self.target.read_bytes(), b"{}")

    @unittest.skipUnless(os.name == "nt", "Windows resolves batch commands through PATHEXT")
    def test_wrapper_resolves_batch_renderers_on_the_windows_path(self):
        self.configured()
        commands = self.root / "renderer commands"
        commands.mkdir()
        env = dict(os.environ, PATH=str(commands), PATHEXT=".COM;.EXE;.BAT;.CMD")
        for extension in (".cmd", ".bat"):
            path = commands / ("test-renderer" + extension)
            path.write_bytes(b"@echo off\r\necho %~1\r\nexit /b 23\r\n")
            try:
                for command in (path.stem, str(path)):
                    with self.subTest(extension=extension, command=command):
                        result = self.write(b"{}", "--render", command, "ccstatusline", env=env)
                        self.assertEqual(result.returncode, 23, self.shown(result))
                        self.assertEqual(result.stdout.strip(), b"ccstatusline")
                        self.assertEqual(self.target.read_bytes(), b"{}")
            finally:
                path.unlink()

    @unittest.skipUnless(os.name == "nt", "Windows searches system directories outside PATH")
    def test_wrapper_retains_native_lookup_for_a_windows_system_executable(self):
        self.configured()
        commands = self.root / "commands"
        commands.mkdir()
        env = dict(os.environ, PATH=str(commands), PATHEXT=".COM;.EXE;.BAT;.CMD")
        for copy in (None, b"This is not an executable"):
            with self.subTest(path_candidate=copy is not None):
                if copy is not None:
                    (commands / "cmd.exe").write_bytes(copy)
                result = self.write(b"{}", "--render", "cmd.exe", "/d", "/c", "echo system-renderer",
                                    env=env)
                self.assertEqual(result.returncode, 0, self.shown(result))
                self.assertEqual(result.stdout.strip(), b"system-renderer")
                self.assertEqual(self.target.read_bytes(), b"{}")

    def test_wrapper_preserves_the_shell_status_of_a_terminated_renderer(self):
        self.configured()
        result = self.write(b"{}", *self.renderer(
            "import os, signal, sys; "
            "sys.exit(143) if os.name == 'nt' else os.kill(os.getpid(), signal.SIGTERM)"))
        self.assertEqual(result.returncode, 143, self.shown(result))
        self.assertEqual(result.stdout, b"")
        self.assertEqual(self.target.read_bytes(), b"{}")


class AtomicityTests(PayloadCase):
    def test_windows_sharing_violation_retries_a_real_atomic_replace(self):
        self.out.mkdir()
        temporary = self.out / "temporary"
        temporary.write_bytes(b"new")
        self.target.write_bytes(b"old")
        attempts = 0

        def replace(source, target):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                self.assertEqual(self.target.read_bytes(), b"old")
                error = PermissionError(errno.EACCES, "sharing violation")
                error.winerror = 32
                raise error
            return temporary.replace(target)

        writer.replace_recording(str(temporary), self.target, replace=replace)
        self.assertEqual(attempts, 2)
        self.assertEqual(self.target.read_bytes(), b"new")
        self.assertFalse(temporary.exists())

    def test_replace_retries_are_bounded_and_other_errors_fail_immediately(self):
        for winerror, expected_attempts in ((32, 4), (17, 1)):
            with self.subTest(winerror=winerror):
                attempts = 0
                error = PermissionError(errno.EACCES, "replace refused")
                error.winerror = winerror

                def replace(source, target):
                    nonlocal attempts
                    attempts += 1
                    raise error

                with self.assertRaises(PermissionError) as refusal:
                    writer.replace_recording("temporary", self.target, replace=replace)
                self.assertIs(refusal.exception, error)
                self.assertEqual(attempts, expected_attempts)

    def test_two_sessions_writing_at_once_leave_one_whole_recording(self):
        # The pane must never read half of one session's payload and half of
        # another's. Each writer builds its own file beside the target and
        # renames it over in one step, so the reader sees before or after.
        self.configured(limit=None)
        self.out.mkdir()
        first = b"a" * 300_000
        second = b"b" * 300_000
        for _ in range(4):
            processes = [self.start(), self.start()]
            threads = [threading.Thread(target=process.communicate, args=(data,))
                       for process, data in zip(processes, (first, second))]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=120)
            codes = [process.wait(timeout=120) for process in processes]
            self.assertEqual(codes, [0, 0])
            recorded = self.target.read_bytes()
            self.assertIn(recorded, (first, second))
            # No piece of either recording is left behind under another name.
            self.assertEqual(sorted(path.name for path in self.out.iterdir()), ["payload.json"])


if __name__ == "__main__":
    unittest.main()
