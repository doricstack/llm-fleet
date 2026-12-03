#!/usr/bin/env python3
"""What a person installs is what this repository says it is.

The install line in each README names the plugin by its manifest name and the
published repository as its marketplace; the repository's marketplace file lists
each plugin at the folder that holds it, and marketplace entries defer to
the plugin manifest for its version. A rename or a version raised in
one file and not the others fails here, before anyone types a line that answers
`Plugin not found`.
"""

import json
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "plugins" / "llm-fleet"
MANIFEST = PLUGIN / ".claude-plugin" / "plugin.json"
PUBLISHED = ROOT / ".claude-plugin" / "marketplace.json"
LOCAL = PLUGIN / ".claude-plugin" / "marketplace.json"
SHIELD = ROOT / "plugins" / "secret-shield"
READMES = (ROOT / "README.md", PLUGIN / "README.md")
ALLOWLIST = ROOT / "public-export" / "allowlist.txt"
ASSET_LIST = ROOT / "public-export" / "assets.txt"
SHIELD_ICON = SHIELD / ".claude-plugin" / "icon.png"
# The published half of the repository pair; the export is what writes it.
REPOSITORY = "doricstack/llm-fleet"
SEMVER = re.compile(r"^\d+\.\d+\.\d+$")
INSTALL = re.compile(r"^/plugin install (?P<name>\S+) --marketplace (?P<source>\S+)$", re.MULTILINE)


def read(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def install_lines(text: str) -> list[tuple[str, str]]:
    """The install lines inside the fenced blocks of this text."""
    blocks = re.findall(r"^```[^\n]*\n(.*?)^```", text, flags=re.MULTILINE | re.DOTALL)
    found: list[tuple[str, str]] = []
    for body in blocks:
        for line in INSTALL.finditer(body):
            found.append((line.group("name"), line.group("source")))
    return found


class InstallLine(unittest.TestCase):
    def test_install_lines_are_read_only_from_code_blocks(self) -> None:
        text = "/plugin install a --marketplace o/r\n\n```\n/plugin install b --marketplace o/r\n```\n"
        self.assertEqual(install_lines(text), [("b", "o/r")])

    def test_each_readme_installs_the_manifest_name_from_the_published_repository(self) -> None:
        name = read(MANIFEST)["name"]
        for readme in READMES:
            with self.subTest(readme=readme.relative_to(ROOT).as_posix()):
                self.assertEqual(install_lines(readme.read_text(encoding="utf-8")),
                                 [(name, REPOSITORY)])


class Marketplaces(unittest.TestCase):
    def entry(self, path: Path, name: str = "llm-fleet") -> dict:
        entries = [row for row in read(path)["plugins"] if row["name"] == name]
        self.assertEqual(len(entries), 1, f"{name} must have one marketplace entry")
        return entries[0]

    def test_shield_is_independent_in_both_marketplaces(self) -> None:
        manifest = read(SHIELD / ".claude-plugin" / "plugin.json")
        self.assertEqual(manifest["name"], "secret-shield")
        self.assertRegex(manifest["version"], SEMVER)
        for path, source in (
            (PUBLISHED, "./plugins/secret-shield"),
            (SHIELD / ".claude-plugin" / "marketplace.json", "./"),
        ):
            with self.subTest(marketplace=path.relative_to(ROOT).as_posix()):
                entry = self.entry(path, manifest["name"])
                self.assertEqual(entry["source"], source)
                self.assertNotIn("version", entry)
                self.assertEqual(entry["description"], manifest["description"])
        self.assertEqual(install_lines((SHIELD / "README.md").read_text(encoding="utf-8")),
                         [(manifest["name"], REPOSITORY)])

    def test_shield_runtime_is_allowlisted(self) -> None:
        listed = set(ALLOWLIST.read_text(encoding="utf-8").splitlines())
        paths = (".claude-plugin/plugin.json", ".claude-plugin/marketplace.json", "README.md",
                 "hooks/hooks.json", "hooks/shield.ts", "hooks/logic.ts", "hooks/session.ts",
                 "bin/contract.json", "components/entries.ts", "bin/secret_values.py")
        for path in paths:
            with self.subTest(path=path):
                self.assertIn((SHIELD / path).relative_to(ROOT).as_posix(), listed)

    def test_the_published_marketplace_lists_the_plugin_at_its_folder(self) -> None:
        manifest = read(MANIFEST)
        document = read(PUBLISHED)
        self.assertEqual(document["name"], REPOSITORY.split("/")[1])
        entry = self.entry(PUBLISHED)
        self.assertEqual(entry["name"], manifest["name"])
        self.assertTrue(entry["source"].startswith("./"), "a marketplace source is relative")
        self.assertEqual((ROOT / entry["source"]).resolve(), PLUGIN.resolve())

    def test_the_local_marketplace_serves_the_same_plugin_from_its_own_folder(self) -> None:
        entry = self.entry(LOCAL)
        self.assertEqual(entry["name"], read(MANIFEST)["name"])
        self.assertEqual(entry["source"], "./")

    def test_one_version_everywhere(self) -> None:
        # The manifest is the one place the version is written. A marketplace
        # entry that sets one only earns a validation warning, because the
        # manifest wins at install; the pane's footer constant is generated from
        # the manifest and checked below.
        version = read(MANIFEST)["version"]
        self.assertRegex(version, SEMVER)
        for path in (PUBLISHED, LOCAL):
            with self.subTest(marketplace=path.relative_to(ROOT).as_posix()):
                self.assertNotIn("version", self.entry(path))

    def test_the_pane_footer_names_the_installed_version(self) -> None:
        # The host gives a plugin no way to read its own manifest, so the footer
        # carries the number as a constant and this test is what keeps it true.
        text = (PLUGIN / "components" / "version.ts").read_text(encoding="utf-8")
        found = re.search(r'PLUGIN_VERSION = "([^"]+)"', text)
        self.assertIsNotNone(found, "the pane's version constant is named")
        self.assertEqual(found.group(1) if found else "", read(MANIFEST)["version"])

    def test_one_owner_and_one_description(self) -> None:
        manifest = read(MANIFEST)
        for path in (PUBLISHED, LOCAL):
            with self.subTest(marketplace=path.relative_to(ROOT).as_posix()):
                self.assertEqual(read(path)["owner"]["name"], manifest["author"]["name"])
                self.assertEqual(self.entry(path)["description"], manifest["description"])


class Assets(unittest.TestCase):
    def test_shield_has_a_512_pixel_png_in_both_export_lists(self) -> None:
        relative = SHIELD_ICON.relative_to(ROOT).as_posix()
        for listing in (ALLOWLIST, ASSET_LIST):
            self.assertIn(relative, listing.read_text(encoding="utf-8").splitlines())
        data = SHIELD_ICON.read_bytes()
        self.assertEqual(data[:16], b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
        self.assertEqual(struct.unpack(">II", data[16:24]), (512, 512))

    def test_the_example_pane_names_the_installed_version(self) -> None:
        # The demo pane is drawn once as an image and nothing regenerates it, so
        # this is what keeps its footer from naming a version nobody installed.
        text = (PLUGIN / "assets" / "pane-example.svg").read_text(encoding="utf-8")
        self.assertIn("llm-fleet {} | Doric Stack LLC | MIT".format(read(MANIFEST)["version"]), text)


class Export(unittest.TestCase):
    def test_shield_publication_passes_the_real_export_policy(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            source = work / "source"
            policy = source / "public-export"
            policy.mkdir(parents=True)
            entries = [line for line in ALLOWLIST.read_text(encoding="utf-8").splitlines()
                       if line.startswith("plugins/secret-shield/")
                       or line in ("tests/test_secret_shield.py", "components/secret-shield.test.ts")]
            self.assertGreater(len(entries), 10)
            for entry in entries:
                target = source / entry
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / entry, target)
            (policy / "allowlist.txt").write_bytes(("\n".join(entries) + "\n").encode())
            assets = set(ASSET_LIST.read_text(encoding="utf-8").splitlines())
            (policy / "assets.txt").write_bytes(
                "".join(entry + "\n" for entry in entries if entry in assets).encode()
            )
            shutil.copyfile(ROOT / "public-export" / "denylist.txt", policy / "denylist.txt")
            destination = work / "public"
            result = subprocess.run(
                [sys.executable, str(ROOT / "scripts" / "public-export.py"), "--dry-run",
                 "--source", str(source), "--destination", str(destination)],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(destination.exists())

    def test_the_readme_picture_is_the_tree_it_ships_with(self) -> None:
        """The front page showed 0.4.22 for months, because its image was a release upload."""
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        pictures = re.findall(r"!\[[^\]]*\]\((?P<url>[^)\s]+)\)", readme)
        self.assertIn("plugins/llm-fleet/assets/pane-example.png", pictures)
        self.assertFalse(any("releases/download" in url for url in pictures))
        checked = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "render-pane-image.py"), "--check"],
            cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)

    def test_the_published_tree_carries_what_an_install_reads(self) -> None:
        listed = set(ALLOWLIST.read_text(encoding="utf-8").splitlines())
        for path in (PUBLISHED, MANIFEST, PLUGIN / "README.md", ROOT / "README.md"):
            with self.subTest(path=path.relative_to(ROOT).as_posix()):
                self.assertIn(path.relative_to(ROOT).as_posix(), listed)


if __name__ == "__main__":
    unittest.main()
