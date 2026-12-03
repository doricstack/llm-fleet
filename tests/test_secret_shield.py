"""Exercise a standalone copy through its real collector process."""

import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins" / "secret-shield"
CANONICAL = ROOT / "plugins" / "llm-fleet" / "config" / "schema.json"
ENV_LOCAL = ".env" ".local"
NETRC = "." "netrc"
UNAVAILABLE = b"secret shield: collection unavailable\n"


def refusal_message(result) -> bytes:
    """The collector's refusal, with the platform's line ending folded to LF.

    A child process on Windows writes CRLF through text mode; the message is
    what a case is about, not the line ending it arrived with.
    """
    return result.stderr.replace(b"\r\n", b"\n")


class ShieldCollector(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.plugin = self.home / "standalone plugin"
        shutil.copytree(PLUGIN, self.plugin)
        self.config = self.home / "fleet.json"
        self.env = {"HOME": str(self.home), "FLEET_CONFIG": str(self.config)}
        if os.name == "nt":
            self.env["SystemRoot"] = os.environ["SystemRoot"]

    def configure(self, **settings):
        self.config.write_bytes(json.dumps({"mods": {"secretShield": settings}}).encode())

    def run_helper(self, action, *arguments):
        return subprocess.run(
            [sys.executable, "-I", "-B", str(self.plugin / "bin" / "secret_values.py"), action, *arguments],
            cwd=self.home, env=self.env, capture_output=True, timeout=15, check=False,
        )

    def response(self, action, *arguments):
        result = self.run_helper(action, *arguments)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, b"")
        return json.loads(result.stdout)

    def test_collector_runs_on_the_stated_floor(self):
        # CI also runs this file under the minimum Python version.
        self.configure(enabled=True, storePaths=["floor.env"])
        (self.home / "floor.env").write_bytes(b"DEMO_KEY=synthetic-floor-value\n")
        settings = self.response("--settings")
        collection = self.response("--collect")
        self.assertTrue(settings["enabled"])
        self.assertEqual(collection["revision"], settings["revision"])
        self.assertEqual(collection["values"], ["synthetic-floor-value"])

    def test_collector_opens_nothing_for_writing_and_no_socket(self):
        self.configure(enabled=True, storePaths=["synthetic.env"])
        (self.home / "synthetic.env").write_bytes(b"DEMO_KEY=synthetic-audit-value\n")
        audit = textwrap.dedent("""\
            import os
            import runpy
            import sys

            sys.argv = sys.argv[1:]
            attempts = []
            write_flags = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND
            def observe(event, args):
                if event == "socket.connect" or (event == "open" and args[2] & write_flags):
                    attempts.append(event)
                    raise PermissionError(event)

            sys.addaudithook(observe)
            try:
                runpy.run_path(sys.argv[0], run_name="__main__")
            finally:
                if attempts:
                    raise RuntimeError(attempts)
            """)
        for action in ("--settings", "--collect"):
            with self.subTest(action=action):
                result = subprocess.run(
                    [sys.executable, "-I", "-B", "-c", audit,
                     str(self.plugin / "bin" / "secret_values.py"), action],
                    cwd=self.home, env=self.env, capture_output=True, timeout=15, check=False,
                )
                self.assertEqual((result.returncode, result.stderr), (0, b""))
                response = json.loads(result.stdout)
                if action == "--collect":
                    self.assertEqual(response["values"], ["synthetic-audit-value"])
                else:
                    self.assertTrue(response["enabled"])

    def test_quoted_url_passwords(self):
        self.configure(enabled=True)
        schemes = ("postgres", "postgresql", "postgresql+driver", "mysql", "mongodb",
                   "mongodb+srv", "redis", "rediss", "amqp", "mariadb", "mssql")
        expected = set()
        for index, scheme in enumerate(schemes):
            for suffix, quote in (("SINGLE", "'"), ("DOUBLE", '"')):
                password = f"sample{quote}part-{index}"
                expected.add(password)
                prefix = scheme + "://fixture:"
                self.env[f"ADDRESS_{index}_{suffix}"] = prefix + password + "@db/path"
                self.env[f"UNFINISHED_{index}_{suffix}"] = (
                    quote + prefix + "unfinished" + quote + "," + quote + prefix + password + "@db" + quote
                )
        self.assertEqual(set(self.response("--collect")["values"]), expected)

    def test_sensitive_name_table(self):
        self.configure(enabled=True)
        words = ("key", "token", "secret", "password", "pass", "pwd", "dsn", "auth",
                 "credential", "salt", "cookie", "private")
        suffixes = ("name", "domain", "path", "file", "dir", "url", "uri", "endpoint",
                    "host", "port", "samesite", "secure", "httponly", "max_age", "expires",
                    "ttl", "enabled", "header", "length", "timeout", "region", "version",
                    "type", "mode", "algorithm", "prefix", "format")
        rows = [(f"Demo_{word}_Value", True) for word in words]
        rows += [(f"Demo_Token_{suffix}", False) for suffix in suffixes]
        rows += [("PWD", False), ("OLDPWD", False), ("ordinary", False)]
        expected = {}
        for index, (name, sensitive) in enumerate(rows):
            value = f"synthetic-name-case-{index}"
            self.env[name] = value
            expected[value] = (name, sensitive)
        collected = self.response("--collect")["values"]
        for value, (name, sensitive) in expected.items():
            with self.subTest(name=name):
                self.assertEqual(value in collected, sensitive)

    def test_named_credential_file_is_collected_without_configured_sources(self):
        self.configure(enabled=True, storePaths=[], projectRoots=[])
        folder = self.home / "named"
        folder.mkdir()
        named = folder / (".env" + ".local")
        named.write_bytes(b"DEMO_TOKEN=only-in-named-store")
        self.assertEqual(self.response("--collect")["values"], [])
        self.assertEqual(self.response("--collect", "--also", str(named))["values"],
                         ["only-in-named-store"])

    def test_all_named_files_are_collected(self):
        self.configure(enabled=True)
        first = self.home / "first"
        second = self.home / "second"
        first.write_bytes(b"DEMO_TOKEN=first-named-value")
        second.write_bytes(b"DEMO_TOKEN=second-named-value")
        result = self.response("--collect", "--also", str(first), "--also", str(second), "--also", str(first))
        self.assertEqual(result["values"], ["first-named-value", "second-named-value"])
        self.assertEqual(result["snapshots"], ["DEMO_TOKEN=first-named-value", "DEMO_TOKEN=second-named-value",
                                              "DEMO_TOKEN=first-named-value"])

    def test_repeated_json_members_all_contribute_values(self):
        path = self.home / "settings.json"
        content = (
            b'{"items":[{"token":"first-sample","token":"second-sample"}],\r\n'
            b' "items":[{"token":"third-sample","title":"ordinary-sample"}],'
            b' "pin":123456,"apiKey":1.2345600e+06,"apiKey":"fourth-sample"}\r\n'
        )
        path.write_bytes(content)
        self.configure(enabled=True, storePaths=[str(path)])
        expected = sorted(["first-sample", "second-sample", "third-sample", "fourth-sample",
                           "1.2345600e+06", "1234560.0"])
        catalog = self.response("--collect")
        self.assertEqual(catalog["values"], expected)
        self.assertNotIn("snapshots", catalog)
        named = self.response("--collect", "--also", str(path))
        self.assertEqual(named["values"], expected)
        self.assertEqual(named["snapshots"], [content.decode("utf-8")])

    def test_named_netrc_under_a_path_with_spaces(self):
        self.configure(enabled=True, storePaths=[], projectRoots=[])
        folder = self.home / "fixture home"
        folder.mkdir()
        named = folder / NETRC
        named.write_bytes(b"machine fixture.invalid login test password only-in-fixture-netrc\n")
        self.assertEqual(self.response("--collect")["values"], [])
        result = self.response("--collect", "--also", str(named))
        self.assertIn("only-in-fixture-netrc", result["values"])

    def test_discovered_dotenv_parse_error_withholds_collection(self):
        self.configure(enabled=True, projectRoots=[str(self.home)], projectDepth=0)
        (self.home / ENV_LOCAL).write_bytes(b"DEMO_KEY=synthetic-known\nDEMO_TOKEN='unfinished")
        self.assert_collection_failed_without("synthetic-known")

    def test_dotenv_assignment_spaces_and_literal_backslash(self):
        self.configure(enabled=True, storePaths=[ENV_LOCAL], minimumLengths=1)
        (self.home / ENV_LOCAL).write_bytes(b"DEMO_TOKEN = spaced-value\nKEY=ab\\cd\n")
        self.assertEqual(set(self.response("--collect")["values"]), {"spaced-value", r"ab\cd"})

    def test_dotenv_comment_only_value_is_empty(self):
        self.configure(enabled=True, storePaths=[ENV_LOCAL])
        (self.home / ENV_LOCAL).write_bytes(b"DEMO_TOKEN= # example comment")
        self.assertEqual(self.response("--collect")["values"], [])

    def test_compound_shell_assignment_does_not_keep_the_separator(self):
        self.configure(enabled=True, storePaths=["store.cfg"])
        (self.home / "store.cfg").write_bytes(b'export API_KEY="compound-value-123"; echo hi\n')
        values = self.response("--collect")["values"]
        self.assertEqual(values, ["compound-value-123"])

    def test_project_walk_name_matching_follows_the_platform(self):
        root = self.home / "project"
        root.mkdir()
        (root / (".ENV" + ".LOCAL")).write_bytes(b"DEMO_TOKEN=case-variant-value")
        self.configure(enabled=True, projectRoots=[str(root)], projectDepth=1)
        # Windows compares names without case; POSIX compares them as written.
        expected = ["case-variant-value"] if os.name == "nt" else []
        self.assertEqual(self.response("--collect")["values"], expected)

    def test_named_password_below_floor_withholds_mixed_git_store(self):
        self.configure(enabled=True)
        path = self.home / ".git-credentials"
        path.write_bytes(b"https://" b"fixture-login:x@host.invalid")
        result = self.run_helper("--collect", "--also", str(path))
        self.assertEqual((result.returncode, result.stdout), (1, b""))

    def test_named_url_credential_below_floor_withholds_mixed_store(self):
        self.configure(enabled=True)
        path = self.home / "synthetic.env"
        for url in ("example://" "user:x@example.invalid",
                    "example://example.invalid/?token=%78"):
            with self.subTest(url=url):
                path.write_bytes(("DEMO_TOKEN=synthetic-long-value\nADDRESS=" + url).encode())
                result = self.run_helper("--collect", "--also", str(path))
                self.assertEqual((result.returncode, result.stdout), (1, b""))

    def test_named_credential_formats(self):
        self.configure(enabled=True)
        for filename, data, expected in (
            (".aws/credentials", "[default]\naws_secret_access_key = fixture-aws", "fixture-aws"),
            ("." "pypirc", "[upload]\npassword = fixture-pypi", "fixture-pypi"),
            (NETRC, 'machine host.invalid login demo password "fixture netrc"', "fixture netrc"),
            ("." "npmrc", "//registry.invalid/:_authToken=fixture-npm", "fixture-npm"),
            (".git-credentials", "https://" "demo:fixture%2Dgit@host.invalid", "fixture-git"),
        ):
            with self.subTest(filename=filename):
                path = self.home / filename
                path.parent.mkdir(exist_ok=True)
                path.write_bytes(data.encode())
                self.assertIn(expected, self.response("--collect", "--also", str(path))["values"])

    def test_unrecognized_named_store_withholds_even_after_another_source(self):
        self.configure(enabled=True)
        self.env["DEMO_TOKEN"] = "synthetic-known"
        path = self.home / "credentials"
        path.write_bytes(b"an unrecognized credential record")
        result = self.run_helper("--collect", "--also", str(path))
        self.assertEqual((result.returncode, result.stdout), (1, b""))
        path.write_bytes(b"# comment only\n\n")
        self.assertEqual(self.response("--collect", "--also", str(path))["values"], ["synthetic-known"])

    def test_named_path_requires_absolute_location(self):
        self.configure(enabled=True)
        (self.home / ENV_LOCAL).write_bytes(b"DEMO_SECRET=wrong-directory-value")
        result = self.run_helper("--collect", "--also", ENV_LOCAL)
        self.assertEqual((result.returncode, result.stdout), (1, b""))

    def test_named_json_rejects_comment_disguised_as_empty(self):
        self.configure(enabled=True)
        path = self.home / "auth.json"
        path.write_bytes(b"# invalid synthetic credential document")
        result = self.run_helper("--collect", "--also", str(path))
        self.assertEqual((result.returncode, result.stdout), (1, b""))

    def test_netrc_escaped_password_retains_its_file_spelling(self):
        self.configure(enabled=True)
        path = self.home / NETRC
        path.write_bytes(b'machine host.invalid login demo password "fixture\\ word"')
        values = self.response("--collect", "--also", str(path))["values"]
        self.assertEqual(set(values), {"fixture word", r"fixture\ word"})

    def test_more_named_store_formats_collect_or_withhold(self):
        self.configure(enabled=True)
        for name, data, expected in (
            (".pgpass", b"host:1234:db:demo:fixture\\:pg", "fixture:pg"),
            (".docker/config.json", b'{"auths":{"host.invalid":{"auth":"fixture-docker"}}}', "fixture-docker"),
            (".kube/config", b"users:\n - user:\n     token: fixture-kube", None),
            (".KUBE/config", b'{"users":[{"token":"fixture-kube"}]}',
             "fixture-kube" if os.name == "nt" else None),
        ):
            with self.subTest(name=name):
                path = self.home / name
                path.parent.mkdir(exist_ok=True)
                path.write_bytes(data)
                if expected is None:
                    result = self.run_helper("--collect", "--also", str(path))
                    self.assertEqual((result.returncode, result.stdout), (1, b""))
                else:
                    self.assertIn(expected, self.response("--collect", "--also", str(path))["values"])

    def test_missing_named_file_refuses_collection(self):
        self.configure(enabled=True)
        self.env["DEMO_TOKEN"] = "sample-value-123"
        result = self.run_helper("--collect", "--also", str(self.home / "missing"))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(refusal_message(result), UNAVAILABLE)

    def test_off_by_default_and_does_not_read_stores(self):
        self.configure(storePaths=["missing.env"])
        self.env["DEMO_TOKEN"] = "sample-value-123"
        result = self.response("--settings")
        self.assertFalse(result["enabled"])
        self.assertEqual(self.response("--collect"), {"enabled": False})

    def test_settings_do_not_emit_secret_values(self):
        self.configure(enabled=True, refreshMs=44, retryMs=22, collectTimeoutMs=333)
        self.env["DEMO_TOKEN"] = "sample-value-123"
        result = self.response("--settings")
        self.assertEqual(result["minimumLengths"], 6)
        self.assertEqual((result["refreshMs"], result["retryMs"], result["collectTimeoutMs"]),
                         (44, 22, 333))
        self.assertNotIn("sample-value-123", str(result))

    def test_one_threshold_for_environment_store_and_urls(self):
        self.configure(enabled=True, storePaths=["store.env"], minimumLengths=8)
        self.env["DEMO_TOKEN"] = "seven77"
        self.env["DEMO_KEY"] = "eight888"
        (self.home / "store.env").write_bytes(
            b"DEMO_SECRET=abcdefgh\nDEMO_PASSWORD=abcde12\n"
            b"CONNECTION=example://" b"user:pass1234@example.invalid/?token=secret12\n"
        )
        result = self.response("--collect")
        self.assertEqual(result["minimumLengths"], 8)
        self.assertEqual(set(result["values"]), {"eight888", "abcdefgh", "pass1234", "secret12"})

    def test_database_url_empty_username_collects_decoded_password_above_floor(self):
        self.configure(enabled=True, minimumLengths=6)
        self.env["CONNECTION"] = "rediss://" + ":fixture%3Avalue@example.invalid"
        self.env["SECOND_CONNECTION"] = "redis://" + ":x@example.invalid"
        values = self.response("--collect")["values"]
        self.assertEqual(set(values), {"fixture:value", "fixture%3Avalue"})

    def test_bundled_contract_matches_canonical_rows(self):
        canonical = json.loads(CANONICAL.read_bytes())
        actual = json.loads((self.plugin / "bin" / "contract.json").read_bytes())
        expected = {key: canonical[key] for key in
                    ("supportedSchemaVersions", "environment", "configFile", "numberLimits")}
        expected["fields"] = [row for row in canonical["fields"]
                              if row["path"].startswith("mods.secretShield.")]
        self.assertEqual(actual, expected)

    def link(self, link, target, *, directory=False):
        try:
            link.symlink_to(target, target_is_directory=directory)
        except OSError as error:
            if os.name == "nt" and error.winerror in (5, 1314):
                self.skipTest("Windows requires permission to create symbolic links")
            raise

    def test_project_walk_follows_linked_directories_and_ignores_cycles(self):
        root = self.home / "project"
        root.mkdir()
        target = self.home / "real"
        (target / "deeper").mkdir(parents=True)
        named = target / (".env" + ".local")
        named.write_bytes(b"DEMO_TOKEN=linked-project-value")
        (target / "deeper" / named.name).write_bytes(b"DEMO_TOKEN=out-of-depth-value")
        self.link(root / "linked", target, directory=True)
        self.link(root / "alias", target, directory=True)
        self.link(target / "cycle", root, directory=True)
        self.configure(enabled=True, projectRoots=[str(root)], projectDepth=1)
        self.assertEqual(self.response("--collect")["values"], ["linked-project-value"])

    def test_project_walk_yields_each_real_directory_once_across_roots(self):
        root = self.home / "project"
        root.mkdir()
        target = self.home / "real"
        target.mkdir()
        named = target / (".env" + ".local")
        named.write_bytes(b"DEMO_TOKEN=linked-project-value")
        self.link(root / "linked", target, directory=True)
        self.link(root / "alias", target, directory=True)
        self.link(target / "cycle", root, directory=True)
        scanner = runpy.run_path(str(self.plugin / "bin" / "secret_values.py"))
        for roots in ([root], [root, target]):
            paths = scanner["project_files"](roots, 6)
            self.assertEqual([path.resolve() for path in paths], [named.resolve()])

    def test_short_surrogate_and_form_query(self):
        self.configure(enabled=True)
        path = self.home / "synthetic.json"
        path.write_bytes(json.dumps({"token": "\ud800", "secret": "sibling-value",
                                    "url": "https://" "u:pass+word@host.invalid/?token=space+value"}).encode())
        values = self.response("--collect", "--also", str(path))["values"]
        self.assertIn("sibling-value", values)
        self.assertIn("pass+word", values)
        self.assertIn("space value", values)

    def test_lone_surrogate_does_not_hide_other_catalog_entries(self):
        self.configure(enabled=True, storePaths=["store.json"])
        store = {"apiToken": "bad\ud800fixture", "sessionToken": "good-fixture-value",
                 "clientToken": "paired-\U0001f512-fixture"}
        (self.home / "store.json").write_bytes(json.dumps(store).encode())
        self.assertEqual(self.response("--collect")["values"],
                         ["good-fixture-value", "paired-\U0001f512-fixture"])

    def test_walk_can_read_a_symlinked_dotenv_beside_an_unusable_dotenv(self):
        root = self.home / "project"
        root.mkdir()
        target = self.home / "linked.env"
        target.write_bytes(b"DEMO_TOKEN=linked-dotenv-value")
        self.link(root / (".env" + ".local"), target)
        self.link(root / (".env" + ".production" + ".local"), self.home / "missing")
        self.configure(enabled=True, projectRoots=[str(root)])
        self.assertEqual(self.response("--collect")["values"], ["linked-dotenv-value"])

    @unittest.skipIf(os.name == "nt", "chmod does not deny directory access on Windows")
    def test_an_unreadable_subdirectory_does_not_hide_readable_siblings(self):
        root = self.home / "project"
        root.mkdir()
        blocked = root / "blocked"
        blocked.mkdir()
        self.addCleanup(blocked.chmod, 0o700)
        blocked.chmod(0)
        try:
            list(blocked.iterdir())
        except PermissionError:
            pass
        else:
            self.skipTest("the test user can read directories without permission bits")
        (root / (".env" + ".local")).write_bytes(b"DEMO_TOKEN=readable-dotenv-value")
        self.configure(enabled=True, projectRoots=[str(root)])
        self.assertEqual(self.response("--collect")["values"], ["readable-dotenv-value"])

    def test_bounded_project_walk_and_multiline_shell(self):
        self.configure(enabled=True, projectRoots=["$HOME/projects"], projectDepth=1,
                       continuationLimit=2, storePaths=["store.env"])
        project = self.home / "projects" / "first"
        (project / "deeper").mkdir(parents=True)
        (project / (".env" + ".local")).write_bytes(b"DEMO_TOKEN=project-fixture-value")
        (project / "deeper" / (".env" + ".production" + ".local")).write_bytes(b"DEMO_TOKEN=excluded-fixture-value")
        (self.home / "store.env").write_bytes(b"export DEMO_PASSWORD='line one\nline two'\n")
        self.assertEqual(set(self.response("--collect")["values"]),
                         {"project-fixture-value", "line one\nline two"})
        self.configure(enabled=True, storePaths=["store.env"], continuationLimit=1)
        self.assert_collection_failed_without("line one")

    def assert_collection_failed_without(self, value):
        result = self.run_helper("--collect")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(refusal_message(result), UNAVAILABLE)
        self.assertNotIn(value.encode(), result.stderr)

    def test_partial_failure_does_not_emit_any_values_or_paths(self):
        self.configure(enabled=True, storePaths=["store.env", "sensitive-fixture-name.json"])
        (self.home / "store.env").write_bytes(b"DEMO_KEY=sample-value-123\n")
        (self.home / "sensitive-fixture-name.json").write_bytes(b'{"token":"sensitive-fixture-name"')
        self.assert_collection_failed_without("sensitive-fixture-name")

    def test_missing_source_refuses_even_when_another_source_succeeds(self):
        self.configure(enabled=True, storePaths=["sensitive-fixture-name.env"])
        self.env["DEMO_TOKEN"] = "sample-value-123"
        self.assert_collection_failed_without("sample-value-123")

    def test_configured_directory_oversized_store_and_invalid_root_withhold(self):
        self.env["DEMO_TOKEN"] = "synthetic-prior-value"
        oversized = self.home / "oversized.env"
        oversized.write_bytes(b"#" * (4 * 1024 * 1024 + 1))
        cases = [("storePaths", self.home), ("storePaths", oversized), ("projectRoots", oversized)]
        if hasattr(os, "mkfifo"):
            fifo = self.home / "synthetic-pipe.env"
            os.mkfifo(fifo)
            cases.append(("storePaths", fifo))
        for field, path in cases:
            with self.subTest(field=field, name=path.name):
                self.configure(enabled=True, **{field: [str(path)]})
                self.assert_collection_failed_without("synthetic-prior-value")

    @unittest.skipIf(os.name == "nt", "chmod does not deny file access on Windows")
    def test_unreadable_configured_store_withholds(self):
        path = self.home / "unreadable.env"
        path.write_bytes(b"DEMO_KEY=synthetic-unreadable-value")
        self.configure(enabled=True, storePaths=[str(path)])
        self.addCleanup(path.chmod, 0o600)
        path.chmod(0)
        try:
            path.read_bytes()
        except PermissionError:
            self.assert_collection_failed_without("synthetic-unreadable-value")
        else:
            self.skipTest("the test user can read files without permission bits")

    def test_json_ancestors_and_url_encoding(self):
        self.configure(enabled=True, storePaths=["store.json"])
        (self.home / "store.json").write_bytes(json.dumps({
            "credentials": ["sample-value-123"],
            "url": "example://" + "user:pass%40word@example.invalid",
        }).encode())
        self.assertEqual(set(self.response("--collect")["values"]),
                         {"sample-value-123", "pass%40word", "pass@word"})

    def test_url_credentials_in_named_format_fields(self):
        self.configure(enabled=True)
        for filename, data, expected in (
            (".git-credentials", b"https://" b"demo:fixture-pass@host.invalid/?token=fixture-query",
             "fixture-query"),
            (NETRC, b"machine host.invalid login demo password https://" b"demo:fixture-inner@host.invalid",
             "fixture-inner"),
            (".pgpass", b"host:1234:db:demo:https\\://" b"demo\\:fixture-inner@host.invalid",
             "fixture-inner"),
        ):
            with self.subTest(filename=filename):
                path = self.home / filename
                path.write_bytes(data)
                self.assertIn(expected, self.response("--collect", "--also", str(path))["values"])

    def test_named_kube_config_requires_json_even_when_it_has_only_comments(self):
        self.configure(enabled=True)
        path = self.home / ".kube" / "config"
        path.parent.mkdir()
        path.write_bytes(b"# synthetic yaml comment\n")
        result = self.run_helper("--collect", "--also", str(path))
        self.assertEqual((result.returncode, result.stdout), (1, b""))

    def test_below_floor_url_encoding_and_shell_hash(self):
        self.configure(enabled=True, storePaths=["store.env"])
        (self.home / "store.env").write_bytes(
            b"DEMO_TOKEN=word#inside # trailing comment\n"
            b"CONNECTION=example://" b"user:%61%62%63@example.invalid\n"
        )
        self.assertEqual(self.response("--collect")["values"], ["word#inside"])

    def test_invalid_explicit_config_fails_without_echoing_input(self):
        self.config.write_bytes(b'{"mods":{"secretShield":{"minimumLengths":"sensitive-fixture-value"}}}')
        self.assert_collection_failed_without("sensitive-fixture-value")

    def test_each_config_refusal_class_withholds(self):
        for name, value in (
            ("invalid-json", b"{"),
            ("unknown-key", {"mods": {"secretShield": {"unknown": True}}}),
            ("wrong-type", {"mods": {"secretShield": {"enabled": "true"}}}),
            ("fraction", {"mods": {"secretShield": {"projectDepth": 1.5}}}),
            ("under-minimum", {"mods": {"secretShield": {"minimumLengths": 0}}}),
            ("above-maximum", {"mods": {"secretShield": {"minimumLengths": 2 ** 53}}}),
            ("unsupported-version", {"schemaVersion": 2}),
        ):
            with self.subTest(name=name):
                self.config.write_bytes(value if isinstance(value, bytes) else json.dumps(value).encode())
                self.assert_invalid_settings()
        for path in ("~/fixture", "%HOME%/fixture", "$UNSET/fixture", ""):
            for field in ("storePaths", "projectRoots"):
                with self.subTest(field=field, path=path):
                    self.configure(enabled=True, **{field: [path]})
                    self.assert_invalid_settings()
        if os.name == "nt":
            other_drive = "Y:" if self.home.drive.upper() == "Z:" else "Z:"
            self.configure(enabled=True, storePaths=[other_drive + "synthetic.env"])
            self.assert_invalid_settings()
        self.configure(enabled=True)
        for selector in (self.config.name, "~/fleet.json", "%HOME%/fleet.json",
                         "$UNSET/fleet.json"):
            with self.subTest(selector=selector):
                self.env["FLEET_CONFIG"] = selector
                self.assert_invalid_settings()

    def assert_invalid_settings(self):
        result = self.run_helper("--settings")
        self.assertEqual((result.returncode, result.stdout, refusal_message(result)),
                         (1, b"", UNAVAILABLE))


if __name__ == "__main__":
    unittest.main()
