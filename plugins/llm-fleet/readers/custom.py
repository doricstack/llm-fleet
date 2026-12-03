#!/usr/bin/env python3
"""The custom-section reader: sections a person adds by naming a command.

Each section declared under `pane.custom` runs its command once per reading and
draws the object the command prints. The command is someone else's program, so
its output is untrusted: it is bounded in time and in bytes, a row that does not
carry a title is skipped, a figure is published only when it is a whole number,
and a bar is drawn only when the command gave both its parts. Each section
answers for itself, so one command that fails leaves the others drawn.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import os
import json
from queue import Empty, Queue
import subprocess
from threading import Thread
import time
from typing import Any, BinaryIO, Mapping

from .runtime import child_environment, cut, read_byte_limit, read_with_sentinel, resolve_command

PREFIX = "custom:"
# A pane row per entry, and no more: a command that prints a thousand rows is
# drawn as the first of them, with the count it printed kept for the heading.
ROW_CAP = 50
# The states a row may name. Anything else draws plain rather than being guessed
# into a color it did not ask for.
STATES = frozenset({"working", "running", "active", "waiting", "blocked", "failed", "error",
                    "passed", "done"})


def _count(value: Any) -> int | None:
    """A non-negative whole number, or None for anything else."""
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value


def custom_row(entry: Any, limit: int) -> dict[str, Any] | None:
    """One printed row, or None when it has no title to draw."""
    if not isinstance(entry, Mapping):
        return None
    title = cut(entry.get("title"), limit)
    if title is None:
        return None
    state = entry.get("state")
    done = _count(entry.get("done"))
    total = _count(entry.get("total"))
    # A bar needs both its parts, and a whole that holds the part: a figure the
    # command did not give is not filled in, and one that cannot be drawn is
    # dropped rather than drawn past its own end.
    if done is None or not total or done > total:
        done = total = None
    failed = _count(entry.get("failed")) if total is not None else None
    if failed is not None and done is not None and failed > done:
        failed = None
    return {
        "title": title,
        "state": state.lower() if isinstance(state, str) and state.lower() in STATES else None,
        "detail": cut(entry.get("detail"), limit),
        "slot": cut(entry.get("slot"), limit),
        "done": done,
        "total": total,
        "failed": failed,
    }


def _capture_stdout(stream: BinaryIO, max_bytes: int,
                    result: Queue[bytearray | OSError]) -> None:
    with stream:
        try:
            output = read_with_sentinel(stream, max_bytes)
        except OSError as error:
            result.put(error)
        else:
            result.put(output)


def run_bounded_output(argv: list[str], environment: Mapping[str, str], timeout: float,
                       max_bytes: int, *, accepted: tuple[int, ...] | None = (0,)
                       ) -> tuple[bytearray | None, str | None]:
    """Capture a command's bounded stdout. A caller may accept partial results on any exit."""
    max_bytes = read_byte_limit(max_bytes)
    deadline = time.monotonic() + timeout
    try:
        process = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   env=dict(environment), stdin=subprocess.DEVNULL, bufsize=0)
    except OSError as caught:
        return None, caught.strerror or type(caught).__name__
    assert process.stdout is not None
    result: Queue[bytearray | OSError] = Queue(maxsize=1)
    # The reader owns the pipe. On a timeout the caller can return even if a
    # descendant inherited stdout and has yet to close it.
    reader = Thread(target=_capture_stdout, args=(process.stdout, max_bytes, result), daemon=True)
    try:
        reader.start()
        output = result.get(timeout=max(0, deadline - time.monotonic()))
        if isinstance(output, OSError):
            return None, output.strerror or type(output).__name__
        if len(output) > max_bytes:
            return None, "output over {0} bytes".format(max_bytes)
        code = process.wait(timeout=max(0, deadline - time.monotonic()))
    except (Empty, subprocess.TimeoutExpired):
        return None, "timed out after {0:g}s".format(timeout)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
    if accepted is not None and code not in accepted:
        return None, "exit {0}".format(code)
    return output, None


def run_bounded_json(argv: list[str], environment: Mapping[str, str], timeout: float,
                     max_bytes: int, *, accepted: tuple[int, ...] = (0,)
                     ) -> tuple[Any, str | None]:
    """Parse a command's bounded stdout, accepting the specified exit codes."""
    output, reason = run_bounded_output(argv, environment, timeout, max_bytes, accepted=accepted)
    if output is None:
        return None, reason
    try:
        return json.loads(output.decode("utf-8")), None
    except (ValueError, RecursionError):
        return None, "output was not JSON"


def read_section(key: str, section: Mapping[str, Any],
                 child: Mapping[str, str], limit: int, max_bytes: int) -> dict[str, Any]:
    """One section's document: its state, its rows, and why it has none."""
    document: dict[str, Any] = {
        "state": "unavailable", "title": section["title"], "legend": section["legend"],
        "visible": bool(section["visible"]), "collapsed": bool(section["collapsed"]),
        "off": bool(section["off"]),
        "hideWhenEmpty": bool(section["hideWhenEmpty"]),
        "maxRows": int(section["maxRows"]),
        "summary": None, "rows": [], "printed": 0, "errors": [],
    }
    source = PREFIX + key
    command = list(section["command"])
    resolved = resolve_command(command, child)
    if resolved is None:
        document["errors"].append({"source": source, "reason": command[0] + " is not on PATH"})
        return document
    output, reason = run_bounded_json(resolved, child, float(section["timeoutSeconds"]), max_bytes)
    if reason is None and (not isinstance(output, Mapping) or not isinstance(output.get("rows"), list)):
        reason = "output had no rows list"
    if reason is not None:
        document["state"] = "failed"
        document["errors"].append({"source": source, "reason": reason})
        return document
    rows = []
    for entry in output["rows"]:
        row = custom_row(entry, limit)
        if row is not None:
            rows.append(row)
    document["printed"] = len(rows)
    document["rows"] = rows[:ROW_CAP]
    document["summary"] = cut(output.get("summary"), limit)
    document["state"] = "ready" if rows else "empty"
    return document


def read_custom(config: Mapping[str, Any], *,
                environ: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Every declared custom section, in the order the document declares them."""
    declared = (config.get("pane") or {}).get("custom") or {}
    result: dict[str, Any] = {"state": "disabled", "sections": {}, "errors": []}
    if not declared:
        return result
    environment = dict(os.environ if environ is None else environ)
    child = child_environment(config["runtime"]["childEnvironment"], environment)
    limit = int(config["limits"]["questionCharacters"])
    max_bytes = int(config["limits"]["jobStateBytes"])
    keys = list(declared)
    with ThreadPoolExecutor(max_workers=min(len(keys), 8)) as pool:
        documents = list(pool.map(
            lambda key: read_section(key, declared[key], child, limit, max_bytes),
            keys))
    for key, document in zip(keys, documents):
        result["sections"][key] = document
        result["errors"].extend(document["errors"])
    result["state"] = "ready"
    return result
