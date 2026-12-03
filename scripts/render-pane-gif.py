#!/usr/bin/env python3
"""Draw the README's looping pane demo from sample readings.

The still beside it is one picture of the pane, and a pane that only ever shows
one moment says nothing about what changes in it: an inbox that clears, a
session that stops waiting, figures that move as work continues. This script
takes the same sample machine at three moments, renders each reading through the
pane's own review renderer (the one `make review` uses), draws the text it
prints as one SVG frame per reading, and turns the frames into a looping GIF.

Nothing in a frame is drawn by hand: every word and figure comes from the
readings in `plugins/llm-fleet/assets/demo/readings.json`, run through
`components/review.ts`. The only choices here are how the text is painted.

`--check` compares the sidecar beside the GIF against those readings, which is
what `make quality` runs: it needs no renderer, so a runner without one still
refuses a demo that has fallen behind its source. Drawing needs `node`,
`rsvg-convert` and ImageMagick's `magick` (or `convert`); without them the script
says which one is missing and writes nothing.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "plugins" / "llm-fleet" / "assets"
READINGS_NAME = "demo/readings.json"
GIF_NAME = "pane-demo.gif"
SIDECAR_NAME = "pane-demo.source"
RENDERER = ROOT / "components" / "review.ts"
RESOLVE = ROOT / "components" / "resolve.ts"

FONT_SIZE = 13
CELL = 7.9
LINE_HEIGHT = 17
PAD = 22
RADIUS = 18
FRAME_MS = 1400

BACKGROUND = "#0B0911"
RULE = "#2A2633"
TEXT = "#F5F1E8"
MUTED = "#8A8578"
SUCCESS = "#C4F06A"
WARNING = "#E8B24A"
ERROR = "#E2685C"

# The card's own rule, drawn as the glyphs the renderer printed. A frame colors
# them apart from the words they hold so the boxes read as boxes.
CARD_CHARS = set("─│╭╮╰╯")
BAR_CHARS = set("━")

# Phrases the renderer printed for a state, painted the color the pane paints
# that state. Longest first, so "Waiting for you" is not read as "waiting".
STATE_PHRASES: list[tuple[str, str]] = [
    ("Nothing needs you", SUCCESS),
    ("Waiting for you", WARNING),
    ("is waiting for you", WARNING),
    ("Waiting on you", WARNING),
    ("Needs you", WARNING),
    ("waiting", WARNING),
    ("Could not compare", WARNING),
    ("Could not read", ERROR),
    ("could not check", WARNING),
    ("needs you", WARNING),
    ("Working", SUCCESS),
    ("working", SUCCESS),
    ("failed", ERROR),
    ("unavailable", MUTED),
    ("not reported", MUTED),
    ("no runs", MUTED),
    ("unknown", WARNING),
    ("merged", SUCCESS),
    ("active", SUCCESS),
    ("done", MUTED),
]

UPDATED = re.compile(r"Updated \d+s ago")


def digest(path: Path) -> str:
    """The readings' hash with line endings normalized, as the still's sidecar does."""
    text = path.read_bytes()
    return hashlib.sha256(text.replace(b"\r\n", b"\n")).hexdigest()


def readings_path(assets: Path) -> Path:
    return assets / READINGS_NAME


def sidecar_text(assets: Path) -> str:
    return digest(readings_path(assets)) + "\n"


def where(assets: Path, name: str) -> str:
    return str(Path(name)) if assets == ASSETS else "{0}/{1}".format(assets.name, name)


def problems(assets: Path = ASSETS) -> list[str]:
    """Why the committed GIF is not the demo of the committed readings."""
    source = readings_path(assets)
    gif = assets / GIF_NAME
    sidecar = assets / SIDECAR_NAME
    if not source.is_file():
        return ["{0} is missing".format(where(assets, READINGS_NAME))]
    if not gif.is_file():
        return ["{0} is missing; run make pane-gif".format(where(assets, GIF_NAME))]
    if not sidecar.is_file():
        return ["{0} is missing; run make pane-gif".format(where(assets, SIDECAR_NAME))]
    if sidecar.read_text(encoding="utf-8").strip() != digest(source):
        return ["{0} was drawn from other readings; run make pane-gif".format(
            where(assets, GIF_NAME))]
    return []


def frames(assets: Path = ASSETS) -> tuple[int, list[dict]]:
    """The width and the readings the demo is drawn from."""
    document = json.loads(readings_path(assets).read_text(encoding="utf-8"))
    width = document.get("width", 120)
    listed = document.get("frames")
    if not isinstance(width, int) or width < 20 or not isinstance(listed, list) or not listed:
        raise ValueError("readings.json needs a width and a non-empty frame list")
    for entry in listed:
        if not isinstance(entry, dict):
            raise ValueError("readings.json holds a frame that is not a reading")
    return width, listed


def render_text(document: dict, width: int) -> str:
    """One reading, through the pane's own review renderer."""
    completed = subprocess.run(
        ["node", "--import", RESOLVE.as_uri(), str(RENDERER), str(width)],
        input=json.dumps(document), capture_output=True, text=True, check=False,
        encoding="utf-8", errors="replace", cwd=str(ROOT),
    )
    if completed.returncode != 0:
        raise RuntimeError("the pane renderer refused a reading:\n" + completed.stderr[-2000:])
    return completed.stdout.rstrip("\n")


def spans(line: str) -> list[tuple[int, int, str, str]]:
    """One line as (start, end, text, color) runs, painting what the pane colors."""
    taken: list[tuple[int, int, str]] = []
    for phrase, color in STATE_PHRASES:
        pattern = re.compile(r"(?<![A-Za-z0-9_-])" + re.escape(phrase)
                             + r"(?![A-Za-z0-9_-])")
        for match in pattern.finditer(line):
            if any(start < match.end() and match.start() < end for start, end, _ in taken):
                continue
            taken.append((match.start(), match.end(), color))
    for match in UPDATED.finditer(line):
        if not any(start < match.end() and match.start() < end for start, end, _ in taken):
            taken.append((match.start(), match.end(), MUTED))
    mark = line.find("▬●")
    if mark >= 0 and not any(start < mark + 2 and mark < end for start, end, _ in taken):
        taken.append((mark, mark + 2, SUCCESS))
    for index, character in enumerate(line):
        if character in CARD_CHARS or character in BAR_CHARS:
            if any(start <= index < end for start, end, _ in taken):
                continue
            taken.append((index, index + 1,
                          SUCCESS if character in BAR_CHARS else MUTED))
    if line.startswith("llm-fleet "):
        taken = [(0, len(line), MUTED)]
    taken.sort()
    runs: list[tuple[int, int, str, str]] = []
    cursor = 0
    for start, end, color in taken:
        if start > cursor:
            runs.append((cursor, start, line[cursor:start], TEXT))
        runs.append((start, end, line[start:end], color))
        cursor = max(cursor, end)
    if cursor < len(line):
        runs.append((cursor, len(line), line[cursor:], TEXT))
    return runs


def escape(value: str) -> str:
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def svg_frame(lines: list[str], columns: int, rows: int) -> str:
    """One reading's text as a picture, in the pane's own colors.

    Every frame is drawn on the same canvas, so the card does not change size
    between two moments of one machine: only a reading's own lines move.
    """
    width = int(PAD * 2 + columns * CELL)
    height = int(PAD * 2 + max(rows, len(lines)) * LINE_HEIGHT)
    parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="{0}" height="{1}" '
        'viewBox="0 0 {0} {1}" role="img" '
        'aria-label="The llm-fleet pane, drawn from a sample machine">'.format(width, height),
        '<rect width="{0}" height="{1}" rx="{2}" fill="{3}" stroke="{4}" '
        'stroke-width="1.5"/>'.format(width, height, RADIUS, BACKGROUND, RULE),
    ]
    for row, line in enumerate(lines):
        if not line:
            continue
        y = PAD + row * LINE_HEIGHT + FONT_SIZE
        drawn = "".join(
            '<tspan fill="{0}">{1}</tspan>'.format(color, escape(line[start:end]))
            for start, end, text, color in spans(line) if text
        )
        parts.append(
            '<text x="{0}" y="{1}" xml:space="preserve" '
            'textLength="{2}" lengthAdjust="spacing" font-family="Menlo, DejaVu Sans Mono, '
            'Consolas, monospace" font-size="{3}" fill="{4}">{5}</text>'.format(
                PAD, y, len(line) * CELL, FONT_SIZE, TEXT, drawn))
    parts.append("</svg>")
    return "\n".join(parts) + "\n"


def draw(assets: Path = ASSETS) -> int:
    gif = assets / GIF_NAME
    sidecar = assets / SIDECAR_NAME
    width, documents = frames(assets)
    rasterizer = shutil.which("rsvg-convert")
    if rasterizer is None:
        sys.stderr.write("Unavailable: rsvg-convert is not on PATH, so the demo was not drawn.\n"
                         "The committed GIF and its sidecar are unchanged.\n")
        return 2
    animator = shutil.which("magick") or shutil.which("convert")
    if animator is None:
        sys.stderr.write("Unavailable: ImageMagick's magick or convert is not on PATH, so the "
                         "frames cannot be animated.\nThe committed GIF and its sidecar are "
                         "unchanged.\n")
        return 2
    if shutil.which("node") is None:
        sys.stderr.write("Unavailable: node is not on PATH, so the pane could not be rendered.\n"
                         "The committed GIF and its sidecar are unchanged.\n")
        return 2
    try:
        rendered = [render_text(document, width).splitlines() for document in documents]
    except (RuntimeError, ValueError) as failure:
        sys.stderr.write(str(failure) + "\n")
        return 1
    columns = max(max((len(line) for line in lines), default=0) for lines in rendered)
    columns = max(columns, width)
    rows = max((len(lines) for lines in rendered), default=0)
    with tempfile.TemporaryDirectory(prefix="fleet-demo-") as folder:
        work = Path(folder)
        images: list[str] = []
        for index, lines in enumerate(rendered):
            svg = work / "frame-{0}.svg".format(index)
            png = work / "frame-{0}.png".format(index)
            svg.write_text(svg_frame(lines, columns, rows), encoding="utf-8")
            drawn = subprocess.run([rasterizer, "-o", str(png), str(svg)],
                                   capture_output=True, text=True)
            if drawn.returncode != 0:
                sys.stderr.write("rsvg-convert refused frame {0}:\n{1}\n".format(
                    index, drawn.stderr[-2000:]))
                return 1
            images.append(str(png))
        animated = subprocess.run(
            [animator, "-delay", str(FRAME_MS // 10), "-loop", "0", *images,
             "-layers", "Optimize", str(work / GIF_NAME)],
            capture_output=True, text=True)
        if animated.returncode == 0:
            partial = gif.with_name(GIF_NAME + ".part")
            shutil.copyfile(work / GIF_NAME, partial)
            os.replace(partial, gif)
    if animated.returncode != 0:
        sys.stderr.write("ImageMagick refused the frames:\n{0}\n".format(
            animated.stderr[-2000:]))
        return 1
    sidecar.write_text(sidecar_text(assets), encoding="utf-8")
    sys.stdout.write("Drew {0} and recorded its source in {1}\n".format(
        where(assets, GIF_NAME), where(assets, SIDECAR_NAME)))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Draw the README's looping pane demo")
    parser.add_argument("--check", action="store_true",
                        help="refuse a GIF that is not drawn from the committed readings")
    parser.add_argument("--assets", type=Path, default=ASSETS,
                        help="the folder holding the demo and the still beside it")
    args = parser.parse_args(argv)
    if not args.check:
        return draw(args.assets)
    found = problems(args.assets)
    for line in found:
        sys.stderr.write(line + "\n")
    if not found:
        sys.stdout.write("The pane demo is drawn from the committed readings.\n")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
