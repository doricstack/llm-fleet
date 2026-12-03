"""The README's demo is redrawn from its readings, and the tree refuses a stale one.

The demo is three readings of one sample machine, and a GIF that outlives a
change to those readings would show a machine that no longer exists. These cases
drive the script through real files in a temporary folder and stub programs on
the path, the way the still image's cases do.
"""

import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "render-pane-gif.py"

READINGS = b'{"width": 40, "frames": [{"a": 1}, {"a": 2}]}\n'

# Each stub answers the one thing the script asks of it: the renderer prints a
# pane, the rasterizer writes a picture, the animator writes the animation. They
# are real programs on the path, not patched functions, which is how a runner
# without the real tools fails.
NODE = "#!/bin/sh\nprintf 'llm-fleet demo\\nNeeds you 2\\nRate-limit headroom\\n'\n"
RASTERIZER = ("#!/bin/sh\nwhile [ $# -gt 0 ]; do\n  case $1 in -o) shift; out=$1;; esac\n"
              "  shift\ndone\nprintf png > \"$out\"\n")
ANIMATOR = "#!/bin/sh\nfor last in \"$@\"; do :; done\nprintf gif > \"$last\"\n"


def load():
    spec = importlib.util.spec_from_file_location("render_pane_gif", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


RENDER = load()


def assets(base: Path) -> Path:
    (base / "demo").mkdir(parents=True, exist_ok=True)
    (base / "demo" / "readings.json").write_bytes(READINGS)
    return base


def tools(folder: Path, names: tuple[str, ...]) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    for name, body in (("node", NODE), ("rsvg-convert", RASTERIZER), ("magick", ANIMATOR)):
        if name not in names:
            continue
        path = folder / name
        path.write_bytes(body.encode("utf-8"))
        path.chmod(0o755)
    return folder


class Problems(unittest.TestCase):
    """What the check says about a folder whose demo and readings disagree."""

    def test_a_missing_demo_is_named(self):
        with tempfile.TemporaryDirectory() as tmp:
            found = RENDER.problems(assets(Path(tmp)))
        self.assertEqual(len(found), 1)
        self.assertIn("run make pane-gif", found[0])

    def test_a_missing_sidecar_is_named(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = assets(Path(tmp))
            (folder / "pane-demo.gif").write_bytes(b"gif")
            found = RENDER.problems(folder)
        self.assertEqual(len(found), 1)
        self.assertIn("pane-demo.source", found[0])

    def test_a_sidecar_from_other_readings_is_named(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = assets(Path(tmp))
            (folder / "pane-demo.gif").write_bytes(b"gif")
            (folder / "pane-demo.source").write_text("0" * 64 + "\n", encoding="utf-8")
            found = RENDER.problems(folder)
        self.assertIn("other readings", found[0])

    def test_a_sidecar_that_matches_is_accepted(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = assets(Path(tmp))
            (folder / "pane-demo.gif").write_bytes(b"gif")
            (folder / "pane-demo.source").write_text(RENDER.sidecar_text(folder),
                                                     encoding="utf-8")
            self.assertEqual(RENDER.problems(folder), [])
            self.assertEqual(RENDER.sidecar_text(folder).strip(), RENDER.digest(
                folder / "demo" / "readings.json"))


class Drawing(unittest.TestCase):
    """What the script does with and without the programs it needs."""

    def test_no_rasterizer_leaves_the_tree_alone(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = assets(Path(tmp) / "assets")
            code = subprocess.run([sys.executable, str(SCRIPT), "--assets", str(folder)],
                                  env={"PATH": tmp, "HOME": tmp},
                                  capture_output=True, text=True).returncode
            self.assertFalse((folder / "pane-demo.gif").exists())
        self.assertEqual(code, 2)

    @unittest.skipIf(os.name == "nt", "the stubs are POSIX shell scripts")
    def test_no_animator_leaves_the_tree_alone(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as bin_dir:
            folder = assets(Path(tmp) / "assets")
            path = tools(Path(bin_dir), ("node", "rsvg-convert"))
            code = subprocess.run([sys.executable, str(SCRIPT), "--assets", str(folder)],
                                  env={"PATH": str(path), "HOME": bin_dir},
                                  capture_output=True, text=True).returncode
            self.assertFalse((folder / "pane-demo.gif").exists())
        self.assertEqual(code, 2)

    @unittest.skipIf(os.name == "nt", "the stubs are POSIX shell scripts")
    def test_no_renderer_leaves_the_tree_alone(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as bin_dir:
            folder = assets(Path(tmp) / "assets")
            path = tools(Path(bin_dir), ("rsvg-convert", "magick"))
            code = subprocess.run([sys.executable, str(SCRIPT), "--assets", str(folder)],
                                  env={"PATH": str(path), "HOME": bin_dir},
                                  capture_output=True, text=True).returncode
            self.assertFalse((folder / "pane-demo.gif").exists())
        self.assertEqual(code, 2)

    @unittest.skipIf(os.name == "nt", "the stubs are POSIX shell scripts")
    def test_the_programs_write_the_demo_and_its_source_hash(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as bin_dir:
            folder = assets(Path(tmp) / "assets")
            path = tools(Path(bin_dir), ("node", "rsvg-convert", "magick"))
            result = subprocess.run([sys.executable, str(SCRIPT), "--assets", str(folder)],
                                    env={"PATH": str(path), "HOME": bin_dir},
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual((folder / "pane-demo.gif").read_bytes(), b"gif")
            self.assertEqual(
                (folder / "pane-demo.source").read_text(encoding="utf-8").strip(),
                RENDER.digest(folder / "demo" / "readings.json"))

    @unittest.skipIf(os.name == "nt", "the stubs are POSIX shell scripts")
    def test_a_renderer_that_fails_writes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as bin_dir:
            folder = assets(Path(tmp) / "assets")
            path = tools(Path(bin_dir), ("node", "rsvg-convert", "magick"))
            (path / "node").write_bytes(b"#!/bin/sh\nexit 3\n")
            (path / "node").chmod(0o755)
            result = subprocess.run([sys.executable, str(SCRIPT), "--assets", str(folder)],
                                    env={"PATH": str(path), "HOME": bin_dir},
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertIn("refused a reading", result.stderr)
            self.assertFalse((folder / "pane-demo.gif").exists())

    def test_readings_without_frames_are_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = assets(Path(tmp))
            (folder / "demo" / "readings.json").write_bytes(b'{"width": 40, "frames": []}\n')
            with self.assertRaises(ValueError):
                RENDER.frames(folder)

    @unittest.skipIf(os.name == "nt", "the renderer stub is a POSIX executable")
    def test_a_renderer_printing_an_undecodable_byte_is_read_as_utf_8(self):
        # The pane prints UTF-8 whatever code page this machine prefers. A byte
        # that page cannot decode is replaced, never raised through the run.
        with tempfile.TemporaryDirectory() as bin_dir:
            node = Path(bin_dir) / "node"
            node.write_bytes(b"#!/usr/bin/env python3\nimport sys\n"
                             b"sys.stdout.buffer.write(b'\\xff\\n')\n")
            node.chmod(0o755)
            previous = os.environ.get("PATH", "")
            os.environ["PATH"] = bin_dir + os.pathsep + previous
            try:
                self.assertEqual(RENDER.render_text({}, 40), "�")
            finally:
                os.environ["PATH"] = previous


class Painting(unittest.TestCase):
    """The frames are the renderer's text, and the painting says which line is which."""

    def test_a_state_word_keeps_its_pane_color(self):
        painted = RENDER.spans("  webhook retry is waiting for you roster   waiting")
        colors = {text: color for _, _, text, color in painted if text.strip()}
        self.assertEqual(colors.get("is waiting for you"), RENDER.WARNING)
        self.assertEqual(colors.get("waiting"), RENDER.WARNING)

    def test_the_footer_is_drawn_quiet_and_the_card_rule_is_not_a_word(self):
        self.assertEqual([(text, color) for _, _, text, color in
                          RENDER.spans("llm-fleet 0.4.34 | Doric Stack LLC | MIT")
                          if text][0], ("llm-fleet 0.4.34 | Doric Stack LLC | MIT",
                                        RENDER.MUTED))
        rule = RENDER.spans("╭────────╮")
        self.assertEqual({color for _, _, text, color in rule if text.strip()},
                         {RENDER.MUTED})

    def test_a_frame_is_one_svg_on_the_canvas_it_was_given(self):
        svg = RENDER.svg_frame(["Needs you 2"], 20, 4)
        self.assertIn('width="{0}"'.format(int(RENDER.PAD * 2 + 20 * RENDER.CELL)), svg)
        self.assertIn('height="{0}"'.format(int(RENDER.PAD * 2 + 4 * RENDER.LINE_HEIGHT)),
                      svg)
        self.assertIn("Needs you", svg)
        self.assertTrue(svg.startswith("<svg"))
        self.assertTrue(svg.rstrip().endswith("</svg>"))


class ExitCode(unittest.TestCase):
    """The check is what the quality gate reads."""

    def test_a_stale_folder_exits_one(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = assets(Path(tmp))
            (folder / "pane-demo.gif").write_bytes(b"gif")
            (folder / "pane-demo.source").write_text("0" * 64 + "\n", encoding="utf-8")
            code = subprocess.run([sys.executable, str(SCRIPT), "--check", "--assets", str(folder)],
                                  capture_output=True, text=True).returncode
        self.assertEqual(code, 1)

    def test_the_committed_tree_passes(self):
        code = subprocess.run([sys.executable, str(SCRIPT), "--check"],
                              capture_output=True, text=True).returncode
        self.assertEqual(code, 0)


class CheckoutLineEndings(unittest.TestCase):
    """A Windows checkout writes CRLF, and the demo was drawn from LF."""

    def test_a_crlf_checkout_hashes_the_same_as_an_lf_one(self):
        with tempfile.TemporaryDirectory() as tmp:
            lf = assets(Path(tmp) / "lf")
            crlf = assets(Path(tmp) / "crlf")
            (crlf / "demo" / "readings.json").write_bytes(
                (lf / "demo" / "readings.json").read_bytes().replace(b"\n", b"\r\n"))
            self.assertEqual(RENDER.digest(crlf / "demo" / "readings.json"),
                             RENDER.digest(lf / "demo" / "readings.json"))


if __name__ == "__main__":
    unittest.main()
