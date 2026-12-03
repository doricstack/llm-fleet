#!/usr/bin/env python3
"""The statusline payload writer: record what the host handed the status line.

The host hands its statusline payload to one command on stdin, and the pane
cannot see it: it reads a file. This is the command that keeps the payload
where `sources.statusline.payload` says, so the pane's Session section can draw
the figures the host already computed, and the statusline command a person
already runs is left to draw its lines as it always did.

The bytes are another program's, so they are read as untrusted input:

- the stream is bounded by `limits.hostPayloadBytes`, and one byte over is a
  refusal rather than a truncation. A payload cut off is a different document,
  and every field missing from it would read as a field the host never sent;
- a configured path holding `{session}` is filled from the payload's own
  `session_id`, and an identifier that could name a file outside that folder
  names nothing;
- the recording is built beside the target and renamed over it in one step, so
  two sessions writing at once leave one whole payload and never half of each,
  and a refusal leaves the last recording exactly as it was;
- an empty stream is an empty recording: the renderer ran with no session
  behind it, which the Session section draws as empty rather than failed.

Recording by itself prints nothing on stdout. With --render, the original
bytes are also fed to the renderer through a pipe after the bounded read.

Run with: python3 plugins/llm-fleet/readers/payload.py [--config <path>] [--render <command> [args ...]]
"""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time
from typing import Callable, Mapping

if __package__ in (None, ""):
    import plugin_root  # noqa: F401  (puts the plugin root on the import path)

from config.loader import ConfigError, load_config, load_schema
from readers.runtime import read_byte_limit, read_with_sentinel, resolve_command
from readers.session import SESSION_PLACEHOLDER, parse_payload, payload_path, recording_directory

EXIT_WRITTEN = 0
# A write that failed: the machine would not take the recording.
EXIT_FAILED = 1
# A payload that is not recorded, and the reason: no target, too large, no
# usable session to name the file after, or a configuration the loader refused.
EXIT_REFUSED = 2
# The name a recording is built under before it replaces the last one. It is in
# the target's own folder, so the rename is a rename and not a copy across
# filesystems.
TEMPORARY_PREFIX = ".statusline-payload-"
REPLACE_RETRY_DELAYS = (0.025, 0.05, 0.1)
# Windows can report access denied, sharing violation, or lock violation when
# a reader has opened the destination without sharing delete access.
WINDOWS_REPLACE_BUSY = frozenset({5, 32, 33})


def read_payload(limit: int) -> tuple[bytes | None, str | None]:
    """The whole stream, or the reason it is not recorded when it runs past `limit`."""
    limit = read_byte_limit(limit)
    data = read_with_sentinel(sys.stdin.buffer, limit)
    if len(data) > limit:
        return None, ("the payload is larger than the configured limit of "
                      "{0} bytes".format(limit))
    return bytes(data), None


def session_identifier(payload: bytes) -> str | None:
    """The session the payload was the host's answer for, when it names one."""
    try:
        document = parse_payload(payload)
    except ValueError:
        return None
    identifier = document.get("session_id") if isinstance(document, dict) else None
    return identifier if isinstance(identifier, str) else None


def target_for(declared: str, payload: bytes) -> tuple[Path | None, str | None]:
    """Name the recording, inspecting the payload only for a session template."""
    identifier = ""
    if SESSION_PLACEHOLDER in declared:
        try:
            identifier = session_identifier(payload) or ""
        except RecursionError:
            return None, "the statusline payload exceeds the JSON nesting limit"
    return payload_path(declared, identifier, writing=True)


def replace_recording(temporary: str, path: str, *,
                      replace: Callable[[str, str], None] = os.replace) -> None:
    """Retry a Windows file lock for at most 175 ms of waiting."""
    for delay in REPLACE_RETRY_DELAYS:
        try:
            replace(temporary, path)
            return
        except OSError as caught:
            if getattr(caught, "winerror", None) not in WINDOWS_REPLACE_BUSY:
                raise
            time.sleep(delay)
    replace(temporary, path)


def write_atomically(path: Path, data: bytes) -> None:
    """Put `data` at `path` whole or not at all.

    The bytes are written to a file of their own beside the target, flushed to
    the disk, and renamed over it, which is one step on every platform this
    plugin runs on. A reader therefore sees the old payload or the new one, and
    two writers cannot interleave inside one file.
    """
    with recording_directory(path, create=True) as directory:
        temporary = TEMPORARY_PREFIX + secrets.token_hex(16)
        handle = directory.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
        try:
            with os.fdopen(handle, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            replace_recording(temporary, path.name, replace=directory.replace)
        except BaseException:
            try:
                directory.unlink(temporary)
            except OSError:
                pass
            raise


def record(declared: str | None, data: bytes) -> int:
    """Record a bounded payload and report any refusal on stderr."""
    if not declared:
        sys.stderr.write("no payload path is configured (sources.statusline.payload), "
                         "so there is nowhere to record it\n")
        return EXIT_REFUSED
    target, reason = target_for(declared, data)
    if target is None:
        sys.stderr.write((reason or "the payload path names no file") + "\n")
        return EXIT_REFUSED
    try:
        write_atomically(target, data)
    except UnicodeEncodeError:
        # A lone surrogate in the configured path is text the file system
        # cannot encode. It is a path that names no file, not a failed write.
        sys.stderr.write("the configured payload path is not a name the file "
                         "system can hold\n")
        return EXIT_REFUSED
    except OSError as caught:
        sys.stderr.write("cannot write the statusline payload (errno {0})\n".format(caught.errno))
        return EXIT_FAILED
    return EXIT_WRITTEN


def render(data: bytes, command: list[str], environ: Mapping[str, str]) -> int:
    """Pipe the original bytes to the renderer and return its shell exit status."""
    resolved = resolve_command(command, environ) or command
    try:
        try:
            result = subprocess.run(resolved, input=data, env=environ, check=False)
        except OSError:
            if resolved == command:
                raise
            # Native lookup can find a usable command after a PATH match fails.
            result = subprocess.run(command, input=data, env=environ, check=False)
    except OSError as caught:
        sys.stderr.write("cannot start the statusline renderer (errno {0})\n"
                         .format(caught.errno))
        return EXIT_FAILED
    return result.returncode if result.returncode >= 0 else 128 - result.returncode


def run(config_path: str | None, environ: Mapping[str, str],
        renderer: list[str] | None = None) -> int:
    """Record one payload and optionally feed it to an existing statusline."""
    try:
        config = load_config(config_path, environ=dict(environ))
    except ConfigError as caught:
        sys.stderr.write("the configuration was refused: {0}\n".format(caught))
        if renderer is None:
            return EXIT_REFUSED
        config = None
    if config is None:
        declared = None
        limit = next(field["default"] for field in load_schema()["fields"]
                     if field["path"] == "limits.hostPayloadBytes")
    else:
        declared = config["sources"]["statusline"]["payload"]
        limit = int(config["limits"]["hostPayloadBytes"])
    if not declared and renderer is None:
        return record(declared, b"")
    data, reason = read_payload(limit)
    if data is None:
        sys.stderr.write((reason or "the payload could not be read") + "\n")
        return EXIT_REFUSED
    status = EXIT_REFUSED
    try:
        if config is not None:
            status = record(declared, data)
    finally:
        if renderer is not None:
            status = render(data, renderer, environ)
    return status


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Record the statusline payload the host sends on stdin")
    parser.add_argument("--config", default=None,
                        help="the configuration document; the declared default is used without it")
    parser.add_argument("--render", nargs=argparse.REMAINDER,
                        help="the existing renderer command and its arguments")
    arguments = sys.argv[1:] if argv is None else argv
    # argparse interprets a literal -- even inside REMAINDER. The renderer's
    # argument tail belongs to the renderer, so parse only the wrapper prefix.
    boundary = next((i for i, word in enumerate(arguments)
                     if word == "--render" or word.startswith("--render=")), len(arguments))
    args = parser.parse_args(arguments[:boundary + 1])
    renderer = None if args.render is None else [*args.render, *arguments[boundary + 1:]]
    if renderer == [] or (renderer is not None and not renderer[0]):
        parser.error("--render requires a renderer command")
    return run(args.config, os.environ, renderer)


if __name__ == "__main__":
    raise SystemExit(main())
