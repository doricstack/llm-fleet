#!/usr/bin/env python3
"""What this session has spent, and the parameters it is running under.

The host hands its payload to the statusline command on stdin, and that command
is the only process that ever sees it. So the payload this reads is the one a
renderer recorded, at the path the configuration names, and this layer reads it
rather than asking the host for a second copy.

Two rules hold it together, and both are about not inventing a figure:

- a field the payload did not carry stays absent. A session whose context window
  the host never reported is not a session at 0% of it, and the pane cannot tell
  the difference unless this layer keeps them apart;
- a payload that is not there is a state rather than a zero. The renderer may
  never have run, or the session may be the first one since it did, and both are
  "nobody has told us" rather than "spent nothing".

The machine-wide spend is read from the folder the status line keeps its
priced session files in, bounded by the same byte limit as the payload: a file
older than the configured window is not counted, and a file that cannot be read
or priced is counted as skipped rather than drawn as spend.

Read-only by design: this opens files and reports what they hold.

Run with: python3 plugins/llm-fleet/readers/session.py --config <path>
"""

from __future__ import annotations

import argparse
from contextlib import contextmanager, suppress
from datetime import datetime
import json
import math
import os
from pathlib import Path
import stat
import sys
import time
from typing import Any, Callable, Iterator, Mapping

if __package__ in (None, ""):
    import plugin_root  # noqa: F401  (puts the plugin root on the import path)

from config.loader import ConfigError, load_config
from readers.codex_usage import ENTRY_LIMIT, rollout_files
from readers.runtime import (READ_FLAGS, clean_name, read_bounded_json, read_byte_limit,
                             read_with_sentinel)
from readers.session_usage import SESSION_ID, session_usage

# The name the status line gives each priced session's file.
SPEND_FILE = "*-session-*.json"
# A window the resolved configuration cannot have produced still has to draw
# something, and the declared default is the one the schema documents.
DEFAULT_SPEND_SECONDS = 86400

# A test's hook, run once the payload is measured and before it is read, so a
# file that grows after it is opened can be staged without a timing race.
_grew: Callable[[], None] | None = None

STATE_READY = "ready"
STATE_EMPTY = "empty"
STATE_UNAVAILABLE = "unavailable"
STATE_FAILED = "failed"
STATE_DISABLED = "disabled"

# Every field this layer reads, as a path into the payload. The name is what the
# pane draws, so the two stay in step by construction rather than by memory.
FIELDS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("costUsd", ("cost", "total_cost_usd")),
    ("durationMs", ("cost", "total_duration_ms")),
    ("apiDurationMs", ("cost", "total_api_duration_ms")),
    ("linesAdded", ("cost", "total_lines_added")),
    ("linesRemoved", ("cost", "total_lines_removed")),
    ("inputTokens", ("context_window", "total_input_tokens")),
    ("outputTokens", ("context_window", "total_output_tokens")),
    ("remainingPercent", ("context_window", "remaining_percentage")),
    ("windowSize", ("context_window", "context_window_size")),
    ("cacheReadTokens", ("context_window", "current_usage", "cache_read_input_tokens")),
    ("cacheCreationTokens", ("context_window", "current_usage",
                             "cache_creation_input_tokens")),
    ("fiveHourUsedPercent", ("rate_limits", "five_hour", "used_percentage")),
    ("fiveHourResetsAt", ("rate_limits", "five_hour", "resets_at")),
    ("sevenDayUsedPercent", ("rate_limits", "seven_day", "used_percentage")),
    ("weekResetsAt", ("rate_limits", "seven_day", "resets_at")),
    ("spendUsedPercent", ("rate_limits", "spend_limit", "used_percentage")),
)
TEXTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("sessionId", ("session_id",)),
    ("sessionName", ("session_name",)),
    ("cwd", ("cwd",)),
    ("version", ("version",)),
    ("model", ("model", "id")),
    ("modelName", ("model", "display_name")),
    ("outputStyle", ("output_style",)),
)
# The parameters a session runs under, which the payload may carry as a value or
# as an object. They are reported as written rather than interpreted: this layer
# does not know what an effort level means, and a word it guessed at would be one
# the pane draws as a fact.
PARAMETERS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("effort", ("effort",)),
    ("thinking", ("thinking",)),
    ("promptCache", ("prompt_cache",)),
    ("worktree", ("worktree",)),
    ("pullRequest", ("pr",)),
)


def number(value: Any) -> float | int | None:
    """A number, or nothing. A boolean is not a number, however Python counts it."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if -sys.float_info.max <= value <= sys.float_info.max else None


def at(payload: Mapping[str, Any], *path: str) -> Any:
    node: Any = payload
    for key in path:
        if not isinstance(node, dict) or key not in node:
            return None
        node = node[key]
    return node


def named(value: Any) -> Any:
    """A payload value as a pane can draw it: a scalar, or nothing at all.

    A dict or a list is reported by whether it holds anything rather than by its
    own text, because `{'used': 3}` drawn on a row is the pane printing the shape
    of an object at somebody. What the pane wants to know about a worktree or a
    pull request is that there is one.
    """
    if isinstance(value, str):
        return value
    if isinstance(value, bool):
        return "yes" if value else "no"
    if isinstance(value, dict):
        return "present" if value else None
    if isinstance(value, list):
        return str(len(value)) + " set" if value else None
    return number(value)


def priced_cost(document: Any) -> float | None:
    """The cost a status line file holds, or nothing when it holds no usable one.

    The same rule serves one session's file and the machine-wide sum: a figure
    that is absent, not a number, not finite or negative is money this layer
    cannot prove, and a guess would be a bill nobody sent.
    """
    usage = document.get("usage") if isinstance(document, dict) else None
    cost = usage.get("cost") if isinstance(usage, dict) else None
    if isinstance(cost, bool) or not isinstance(cost, (int, float)):
        return None
    try:
        if not math.isfinite(cost) or cost < 0:
            return None
    except OverflowError:
        # An integer past the range a float can hold is no figure this layer
        # can price, and drawing it would be a cost nobody can pay.
        return None
    return float(cost)


def spend_in_window(source: Mapping[str, Any], limit: int, *,
                    now: float | None = None) -> dict[str, Any] | None:
    """What every routed session spent inside the window, as the status line priced it.

    One file per routed session, each written when its session last spent. Only
    a file written inside the window counts; a file that cannot be read, is over
    the byte bound, or holds no usable cost is counted as skipped rather than
    summed as nothing. A folder that is not there is a state, never a zero: the
    machine did not spend `$0.00`, nobody could see what it spent.

    The figure is absent when every file inside the window was skipped: a sum of
    nothing that lost something is not the same claim as a machine that spent
    nothing, and only the second one may be drawn as a cost.
    """
    folder = source.get("sessionCosts")
    if not folder:
        return None
    directory = Path(str(folder))
    try:
        if not directory.is_dir():
            return {"spendWindowState": STATE_UNAVAILABLE}
        candidates = sorted(directory.glob(SPEND_FILE))
    except OSError:
        return {"spendWindowState": STATE_UNAVAILABLE}
    window = source.get("spendSeconds")
    if isinstance(window, bool) or not isinstance(window, int) or window < 1:
        window = DEFAULT_SPEND_SECONDS
    clock = time.time() if now is None else float(now)
    cutoff = clock - window
    total = 0.0
    counted = 0
    skipped = 0
    for candidate in candidates:
        try:
            written = candidate.stat().st_mtime
        except OSError:
            skipped += 1
            continue
        # A file older than the window is not counted and is not a refusal: it
        # is a session that spent nothing inside the stretch being asked about.
        if written < cutoff:
            continue
        cost = priced_cost(read_bounded_json(candidate, limit))
        if cost is None:
            skipped += 1
            continue
        total += cost
        counted += 1
    document: dict[str, Any] = {"spendWindowState": STATE_READY,
                                "spendWindowFiles": counted,
                                "spendWindowSkipped": skipped}
    if counted or not skipped:
        document["spendWindowUsd"] = round(total, 6)
    return document


# Where a declared payload path names the session it belongs to.
SESSION_PLACEHOLDER = "{session}"


# Keep payload nesting consistent across versions of Python's JSON parser.
MAX_PAYLOAD_JSON_DEPTH = 512


def parse_payload(raw: bytes | bytearray) -> Any:
    # The host reader also passes through nested objects. Filter floating-point
    # overflow while decoding so even a nested value stays serializable.
    def finite_float(text: str) -> float | None:
        value = float(text)
        return value if math.isfinite(value) else None

    document = json.loads(raw.decode("utf-8"), parse_float=finite_float, parse_constant=finite_float)
    pending = [(document, 1)] if isinstance(document, (dict, list)) else []
    while pending:
        item, depth = pending.pop()
        if depth > MAX_PAYLOAD_JSON_DEPTH:
            raise RecursionError("statusline JSON nesting limit exceeded")
        children = item.values() if isinstance(item, dict) else item
        pending.extend((child, depth + 1) for child in children
                       if isinstance(child, (dict, list)))
    return document


def payload_path(declared: str, session_id: str, *, writing: bool = False
                 ) -> tuple[Path | None, str | None]:
    """Resolve the same session target for both sides of the recording."""
    uses_session = SESSION_PLACEHOLDER in declared
    if uses_session and (not session_id or not SESSION_ID.fullmatch(str(session_id))):
        return None, "the payload path names a session and there is no usable session_id"

    try:
        if "\0" in declared:
            raise ValueError("embedded null character in the configured payload path")
        target = Path(declared.replace(SESSION_PLACEHOLDER, str(session_id)))
        # The writer uses the resolved parent and replaces the final entry.
        destination = target.parent.resolve() / target.name
        if not uses_session:
            return (destination if writing else destination.resolve()), None

        folder_parts = []
        for part in Path(declared).parent.parts:
            if SESSION_PLACEHOLDER in part:
                break
            folder_parts.append(part)
        folder = Path(*folder_parts).resolve()
        resolved = destination.resolve()
    except (OSError, RuntimeError, ValueError):
        return None, "the configured payload path could not be resolved"

    if (not destination.is_relative_to(folder)
            or not resolved.is_relative_to(folder) or resolved == folder):
        return None, "the payload target resolves outside the configured folder"
    return (destination if writing else resolved), None


class RecordingDirectory:
    """Open and replace entries in the canonical parent returned by payload_path."""

    def __init__(self, parent: Path, fd: int | None):
        self.parent = parent
        self.fd = fd
        self.identity = parent.stat() if fd is None else None

    def _checked_path(self, name: str) -> Path:
        if (self.parent.resolve(strict=True) != self.parent
                or not os.path.samestat(self.identity, self.parent.stat())):
            raise OSError("the recording directory changed")
        return self.parent / name

    def open(self, name: str, flags: int) -> int:
        flags |= getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
        if self.fd is None:
            path = self._checked_path(name)
            if path.resolve() != path:
                raise OSError("the recording entry changed")
            return os.open(path, flags, 0o600)
        return os.open(name, flags, 0o600, dir_fd=self.fd)

    def replace(self, source: str, target: str) -> None:
        if self.fd is None:
            os.replace(self._checked_path(source), self._checked_path(target))
        else:
            os.replace(source, target, src_dir_fd=self.fd, dst_dir_fd=self.fd)

    def unlink(self, name: str) -> None:
        if self.fd is None:
            os.unlink(self._checked_path(name))
        else:
            os.unlink(name, dir_fd=self.fd)


@contextmanager
def recording_directory(path: Path, *, create: bool = False) -> Iterator[RecordingDirectory]:
    """Walk the checked absolute path without following a replacement link."""
    parent = path.parent
    if os.open not in os.supports_dir_fd or not hasattr(os, "O_DIRECTORY"):
        # Python on Windows has no directory-relative open or rename. Prove
        # the canonical parent before creating it and again at each use.
        if parent.resolve() != parent:
            raise OSError("the recording directory changed")
        if create:
            parent.mkdir(parents=True, exist_ok=True)
        yield RecordingDirectory(parent, None)
        return
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(parent.anchor, flags)
    try:
        for part in parent.parts[1:]:
            try:
                child = os.open(part, flags, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                with suppress(FileExistsError):
                    os.mkdir(part, 0o700, dir_fd=fd)
                child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield RecordingDirectory(parent, fd)
    finally:
        os.close(fd)


def provider_cost(source: Mapping[str, Any], session_id: str, model: str,
                  limit: int) -> float | None:
    """What a routed session spent, as the status line priced it.

    The host's own cost is an Anthropic-table figure: on a session routed to
    another provider it is not that provider's money, and on this machine it has
    read about eighty-eight times the real spend. The status line prices a routed
    session from its transcript at the provider's rates and keeps the answer in
    one file per session, which this reads rather than recomputing.

    Nothing is reported for a Claude model, whose host figure is the right one,
    and nothing for a file that is absent, ambiguous or does not hold a cost.
    """
    folder = source.get("sessionCosts")
    if not folder or not session_id or not SESSION_ID.fullmatch(str(session_id)):
        return None
    if str(model).lower().startswith("claude"):
        return None
    directory = Path(str(folder))
    try:
        candidates = sorted(directory.glob("*-session-" + str(session_id) + ".json"))
    except OSError:
        return None
    # One file per provider, and a session runs under one provider. Two files
    # naming one session is a state this cannot price, and a guess would be the
    # wrong provider's money.
    if len(candidates) != 1:
        return None
    return priced_cost(read_bounded_json(candidates[0], limit))


# A session running under Codex is the one whose own rate-limit windows this
# layer can read; the host's payload and the priced-spend memo are not where
# Codex keeps them.
CODEX_MODELS = ("codex", "gpt-")
# A rollout is a transcript of the whole session and grows to megabytes. The
# last rate-limit line is what this reads, so it reads the end of the file and
# never more than the byte bound the caller names.
ROLLOUT_SCAN_LINES = 2000


def read_tail(path: Path, limit: int) -> str | None:
    """The last `limit` bytes of a file, as text, or nothing it could not read.

    A tail that starts mid-line drops that partial line: it is not a record, and
    parsing half a record is how a figure gets invented. The file is opened the
    way every other reader opens one: never through a link, never waiting on a
    pipe, and only when the descriptor turns out to be a regular file.
    """
    if os.path.islink(path):
        return None
    try:
        handle = os.open(path, READ_FLAGS)
    except OSError:
        return None
    try:
        info = os.fstat(handle)
        if not stat.S_ISREG(info.st_mode):
            return None
        start = max(0, info.st_size - limit)
        os.lseek(handle, start, os.SEEK_SET)
        chunks = []
        remaining = min(limit, info.st_size - start)
        while remaining > 0:
            chunk = os.read(handle, remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b"".join(chunks)
    except OSError:
        return None
    finally:
        os.close(handle)
    if start > 0:
        cut = data.find(b"\n")
        data = data[cut + 1:] if cut >= 0 else b""
    return data.decode("utf-8", errors="replace")


# The label the headroom table prints beside a figure, so a person reading it
# knows which evidence it came from: the host's own report, the file the status
# line writes for the account, or the newest rollout Codex wrote.
CODEX_SOURCE = "Codex rollout"


def codex_window(name: str, entry: Any) -> dict[str, Any] | None:
    """One window as the pane can draw it: every unusable figure left out.

    A percentage outside nought to a hundred, a non-number, or a value JSON's
    own parser let through as infinity is absent rather than drawn as nought,
    which would be this layer stating a spend the rollout never reported.
    """
    if not isinstance(entry, dict):
        return None
    window: dict[str, Any] = {"name": name}
    used = number(entry.get("used_percent"))
    if used is not None and math.isfinite(used) and 0 <= used <= 100:
        window["usedPercent"] = used
    minutes = number(entry.get("window_minutes"))
    if minutes is not None and math.isfinite(minutes) and minutes > 0:
        window["windowMinutes"] = minutes
    resets = number(entry.get("resets_at"))
    if resets is not None and math.isfinite(resets):
        window["resetsAt"] = resets
    return window


def codex_credit(credits: Any) -> float | None:
    """The credit balance Codex reports, or nothing when there is none to report.

    The rollout writes the balance as a decimal string, so a string that parses
    as a finite number is a balance and anything else is not one.
    """
    if not isinstance(credits, dict) or credits.get("has_credits") is not True \
            or credits.get("unlimited") is True:
        return None
    balance = number(credits.get("balance"))
    if balance is None and isinstance(credits.get("balance"), str):
        try:
            balance = number(float(credits["balance"]))
        except ValueError:
            return None
    return float(balance) if balance is not None and math.isfinite(balance) else None


def _regular_file(path: Path) -> os.stat_result | None:
    """The file's own metadata when it is a regular file, or nothing.

    `lstat` never follows a link and a file that vanished since the walk saw it
    is only a skipped rollout. A directory, a pipe or a link is not a rollout,
    and reading one would be this layer trusting a name the session owns.
    """
    try:
        info = path.lstat()
    except OSError:
        return None
    return info if stat.S_ISREG(info.st_mode) else None


def codex_limits(folder: str | Path | None, limit: int, files: int,
                 scan: Any = os.scandir) -> dict[str, Any]:
    """The rate-limit windows the newest Codex rollout reports, or unavailable.

    Codex writes one rollout per session under `~/.codex/sessions`, and the last
    `token_count` event in it carries the windows the person is metered by. A
    folder that is not there, or a rollout whose tail holds no parseable limits,
    is a state that says so: nothing here is reported as a nought.

    Discovery is the same bounded walk session attribution uses, so a sessions
    folder holding more entries than the configured limit costs this read only
    the entries the bound admits. `scan` is the folder listing, named by a test
    that counts what a read visits.
    """
    def unavailable(reason: str) -> dict[str, Any]:
        return {"state": STATE_UNAVAILABLE,
                "errors": [{"source": "session", "reason": reason}]}

    if not folder:
        return unavailable("no folder is configured for Codex sessions")
    try:
        directory = Path(str(folder)).resolve(strict=True)
    except (OSError, RuntimeError):
        return unavailable("the Codex sessions folder is not there")
    if not directory.is_dir():
        return unavailable("the Codex sessions folder is not there")
    newest: Path | None = None
    newest_at = -1.0
    problems: set[str] = set()
    try:
        for candidate in rollout_files(directory, files, problems, scan=scan):
            info = _regular_file(candidate)
            if info is None:
                continue
            modified = info.st_mtime
            if modified > newest_at:
                newest, newest_at = candidate, modified
    except OSError:
        return unavailable("the Codex sessions folder could not be read")
    if newest is None:
        if ENTRY_LIMIT in problems:
            return unavailable("the Codex sessions folder holds no rollout within the entry limit")
        return unavailable("the Codex sessions folder holds no rollout")
    tail = read_tail(newest, limit)
    if tail is None:
        return unavailable("the newest rollout could not be read")
    for line in reversed(tail.splitlines()[-ROLLOUT_SCAN_LINES:]):
        try:
            record = json.loads(line)
        except (json.JSONDecodeError, ValueError):
            # A rollout is appended to while it is read, so its final line can
            # be half written. That line is skipped, never drawn.
            continue
        if not isinstance(record, dict) or record.get("type") != "event_msg":
            continue
        payload = record.get("payload")
        if not isinstance(payload, dict) or payload.get("type") != "token_count":
            continue
        limits = payload.get("rate_limits")
        if not isinstance(limits, dict):
            continue
        windows = [window for name in ("primary", "secondary")
                   if (window := codex_window(name, limits.get(name))) is not None]
        if not windows:
            continue
        found: dict[str, Any] = {"state": STATE_READY, "provider": "codex",
                                 "source": CODEX_SOURCE, "windows": windows}
        balance = codex_credit(limits.get("credits"))
        if balance is not None:
            found["creditsBalance"] = balance
        return found
    return unavailable("the newest rollout carries no rate limits")


def codex_folder(source: Mapping[str, Any]) -> Path | None:
    """Where Codex keeps its rollouts: the configured folder, and no other."""
    declared = source.get("codexSessions")
    return Path(str(declared)) if declared else None


# A Claude session whose payload carries no windows still has an account behind
# it, and the status line writes that account's windows to one file.
CLAUDE_MODELS = ("claude",)
# The file the status line writes, and the windows it holds: the key in that
# file, the name the pane draws it under, and the minutes it spans.
CLAUDE_LIMITS_FILE = "claude-rate-limits.json"
CLAUDE_CREDITS_FILE = "claude-credits.json"
CLAUDE_WINDOWS = (("five_hour", "five_hour", 300), ("weekly", "weekly", 10080))

# The payload fields that report each of those windows, by the length it spans:
# a field present here is this session's own report of that window, and the
# account's file is read for the window it did not report. A reset alone is a
# report: the file must not stand over a timestamp the host itself sent.
CLAUDE_WINDOW_FIELDS = (("fiveHourUsedPercent", 300), ("fiveHourResetsAt", 300),
                        ("sevenDayUsedPercent", 10080), ("weekResetsAt", 10080))


CLAUDE_FILE_SOURCE = "Status line limits file"


def claude_window(name: str, minutes: float, entry: Any) -> dict[str, Any] | None:
    """One window as the pane can draw it, with every unusable figure left out.

    The same rule the Codex windows follow: a percentage outside nought to a
    hundred, or a figure that is not finite, is absent rather than drawn as
    nought, which would state a spend the file never reported.
    """
    if not isinstance(entry, dict):
        return None
    window: dict[str, Any] = {"name": name, "windowMinutes": minutes}
    used = number(entry.get("percent"))
    if used is not None and math.isfinite(used) and 0 <= used <= 100:
        window["usedPercent"] = used
    resets = number(entry.get("resets_at"))
    if resets is not None and math.isfinite(resets):
        window["resetsAt"] = resets
    return window


def claude_limits_path(source: Mapping[str, Any]) -> Path | None:
    """Where the status line writes the account's windows: configured, or beside the spend."""
    declared = source.get("claudeLimits")
    if declared:
        return Path(str(declared))
    folder = source.get("sessionCosts")
    if folder:
        return Path(str(folder)) / CLAUDE_LIMITS_FILE
    return None


def _claude_doc_epoch(document: Mapping[str, Any]) -> float | None:
    epoch = number(document.get("epoch"))
    if epoch is not None and math.isfinite(epoch) and epoch > 0:
        return epoch
    for key in ("ts", "fetched_at"):
        raw = document.get(key)
        if isinstance(raw, str) and raw.strip():
            try:
                return datetime.fromisoformat(raw.strip().replace("Z", "+00:00")).timestamp()
            except ValueError:
                continue
    return None


def claude_limits(source: Mapping[str, Any], limit: int) -> dict[str, Any] | None:
    """The Claude windows the status line or credit probe last wrote, preferring
    the fresher timestamp per window when both claude-rate-limits.json and
    sibling claude-credits.json are present.
    """
    def unavailable(reason: str) -> dict[str, Any]:
        return {"state": STATE_UNAVAILABLE,
                "errors": [{"source": "session", "reason": reason}]}

    path = claude_limits_path(source)
    if path is None:
        return None
    credits_path = path.parent / CLAUDE_CREDITS_FILE
    has_primary = path.is_file()
    has_credits = credits_path.is_file()
    if not has_primary and not has_credits:
        return unavailable("the status line has not written Claude rate limits")

    primary_doc = read_bounded_json(path, limit) if has_primary else None
    credits_doc = read_bounded_json(credits_path, limit) if has_credits else None
    if has_primary and not isinstance(primary_doc, dict) and not isinstance(credits_doc, dict):
        return unavailable("the Claude rate limits file could not be read")

    docs: list[tuple[float, dict[str, Any]]] = []
    if isinstance(primary_doc, dict):
        docs.append((_claude_doc_epoch(primary_doc) or 0.0, primary_doc))
    if isinstance(credits_doc, dict):
        credits_ts = _claude_doc_epoch(credits_doc)
        if credits_ts is not None:
            docs.append((credits_ts, credits_doc))
    docs.sort(key=lambda item: item[0], reverse=True)

    windows: list[dict[str, Any]] = []
    for key, name, minutes in CLAUDE_WINDOWS:
        for _stamp, doc in docs:
            window = claude_window(name, minutes, doc.get(key))
            if window is not None and ("usedPercent" in window or "resetsAt" in window):
                windows.append(window)
                break
    if not windows:
        return unavailable("the Claude rate limits file carries no windows")
    return {"state": STATE_READY, "provider": "claude", "source": CLAUDE_FILE_SOURCE,
            "windows": windows}


def session_limits(source: Mapping[str, Any], model: str, limit: int, files: int,
                   document: Mapping[str, Any] | None = None) -> Any:
    """The provider's own windows for this session, and nothing for any other.

    Codex's windows come from its rollout. A Claude session reads the account's
    windows from the status line only when its payload did not carry them: the
    payload is this session's own report and stands over a file written for the
    whole account. A session routed to another provider has neither, and drawing
    one machine's limits on another provider's session would be a figure that
    session never reported.
    """
    if not source.get("enabled"):
        return None
    if str(model).lower().startswith(CODEX_MODELS):
        found = codex_limits(codex_folder(source), limit, files)
        if found.get("state") == STATE_READY and "creditsBalance" in found:
            found["credits"] = found.pop("creditsBalance")
        return found
    if not str(model).lower().startswith(CLAUDE_MODELS):
        return None
    carried = document if document and document.get("state") == STATE_READY else {}
    # Per window, not per provider: the payload stands over the file for each
    # window it reported, and only that one. Dropping the file because one
    # window came back lost the other window entirely.
    reported = {minutes for field, minutes in CLAUDE_WINDOW_FIELDS if field in carried}
    found = claude_limits(source, limit)
    if found is None:
        return None
    if found.get("state") != STATE_READY:
        # The file saying it cannot be read is news the payload already covers
        # when it carried a window; drawn beside a figure the host did send, it
        # is a state about a file nobody needed.
        return None if reported else found
    windows = [window for window in found["windows"]
               if window.get("windowMinutes") not in reported]
    if not windows:
        return None
    return {**found, "windows": windows}


def read_session(config: Mapping[str, Any], *, session_id: str = "",
                 model: str = "", now: float | None = None) -> dict[str, Any]:
    """This session's figures and the machine's window spend.

    The spend crosses every routed session on the machine rather than this one
    alone, so it is attached to whatever the session's own figures report. A
    session whose payload is missing still has a machine behind it, and the
    card beside its cost has a figure to draw while the rest waits for the
    engine. Linked provider usage has its own switch and transcript source.
    """
    document = session_figures(config, session_id=session_id, model=model, now=now)
    # The working directory that names the parent transcript's project folder
    # is the payload's own field, and a routed session's priced figure keeps it
    # beside the cost it replaced.
    cwd = document.get("cwd")
    document["sessionUsage"] = session_usage(
        config, session_id, cwd=cwd if isinstance(cwd, str) else None, now=now)
    source = config["sources"]["statusline"]
    if source["enabled"]:
        spend = spend_in_window(source, int(config["limits"]["jobStateBytes"]), now=now)
        if spend is not None:
            document.update(spend)
    return document


def session_figures(config: Mapping[str, Any], *, session_id: str = "",
                    model: str = "", now: float | None = None) -> dict[str, Any]:
    """This session's figures, or the state that says why there are none."""
    document = figures(config, session_id=session_id, model=model, now=now)
    document["limits"] = session_limits(config["sources"]["statusline"], model,
                                        int(config["limits"]["jobStateBytes"]),
                                        int(config["limits"]["sessionUsageFiles"]),
                                        document)
    return document


def figures(config: Mapping[str, Any], *, session_id: str = "",
            model: str = "", now: float | None = None) -> dict[str, Any]:
    """The payload's figures, or the state that says why there are none."""
    source = config["sources"]["statusline"]
    if not source["enabled"]:
        return {"state": STATE_DISABLED, "errors": []}
    priced = provider_cost(source, session_id, model, int(config["limits"]["jobStateBytes"]))
    document = payload_figures(config, session_id, now=now)
    if priced is not None:
        # The provider's own figure replaces the host's: both are costs, and one
        # of them is the money this session actually spends. The payload's other
        # figures are kept beside it, so a routed session still knows its model
        # and its context from what the renderer recorded.
        document["providerCostUsd"] = priced
        document["costSource"] = "provider"
        if document["state"] in (STATE_UNAVAILABLE, STATE_EMPTY):
            # The priced figure makes this a ready session, and the reason it
            # was not one was that the payload was missing. That reason is the
            # state the document just left, not a warning to draw beside the
            # money the transcript proves: keeping it would put "no payload
            # path is configured" on a pane that is showing a priced session.
            document["state"] = STATE_READY
            document["errors"] = []
    return document


def missing_payload(state: str, reason: str | None = None) -> dict[str, Any]:
    return {"state": state, "parameters": {},
            "absent": [name for name, _ in (*FIELDS, *TEXTS, *PARAMETERS)],
            "errors": [{"source": "session", "reason": reason}] if reason else []}


def payload_figures(config: Mapping[str, Any], session_id: str, *,
                    now: float | None = None) -> dict[str, Any]:
    """What the renderer recorded for this session, or the state saying why not."""
    source = config["sources"]["statusline"]
    declared = source.get("payload")
    if not declared:
        return missing_payload(STATE_UNAVAILABLE, "no payload path is configured")
    path, reason = payload_path(str(declared), session_id)
    if path is None:
        return missing_payload(STATE_UNAVAILABLE, reason)
    limit = read_byte_limit(int(config["limits"]["hostPayloadBytes"]))
    try:
        # The descriptor supplies both the file type and the bytes. The
        # sentinel catches growth after opening and regular files with size 0.
        with recording_directory(path) as directory:
            handle = directory.open(path.name, READ_FLAGS)
        with os.fdopen(handle, "rb", buffering=0) as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise FileNotFoundError
            if _grew is not None:
                _grew()
            raw = read_with_sentinel(stream, limit) if info.st_size <= limit else b""
    except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
        return missing_payload(STATE_UNAVAILABLE, "the renderer has not written a payload")
    except OSError as caught:
        return missing_payload(STATE_FAILED, type(caught).__name__)
    if info.st_size > limit or len(raw) > limit:
        return missing_payload(STATE_FAILED, "the payload is larger than the configured limit")
    if not raw.strip():
        return missing_payload(STATE_EMPTY)
    try:
        payload = parse_payload(raw)
    except ValueError as caught:
        return missing_payload(STATE_FAILED, type(caught).__name__)
    except RecursionError:
        return missing_payload(STATE_FAILED, "JSON nesting limit exceeded")
    document = document_of(payload, int(config["limits"]["nameCharacters"]))
    if document["state"] == STATE_READY:
        if (session_id and SESSION_PLACEHOLDER not in str(declared)
                and document.get("sessionId") != session_id):
            return missing_payload(STATE_UNAVAILABLE, "the recording does not identify this session")
        clock = time.time() if now is None else now
        if clock - info.st_mtime > config["cache"]["snapshotSeconds"]:
            document["state"] = "stale"
            document["errors"].append({"source": "session", "reason": "the recording is stale"})
    return document


def document_of(payload: Any, name_limit: int) -> dict[str, Any]:
    """The payload as the pane's own document, with every absent field named."""
    if not isinstance(payload, dict):
        return missing_payload(STATE_FAILED, "the JSON payload must be an object")
    if not payload:
        return missing_payload(STATE_EMPTY)
    document: dict[str, Any] = {"state": STATE_READY, "errors": [], "absent": []}
    for name, path in FIELDS:
        value = number(at(payload, *path))
        if value is None:
            document["absent"].append(name)
        else:
            document[name] = value
    for name, path in TEXTS:
        value = at(payload, *path)
        if name == "sessionName":
            value = clean_name(value, name_limit)
        if isinstance(value, str) and value:
            document[name] = value
        else:
            document["absent"].append(name)
    parameters: dict[str, Any] = {}
    for name, path in PARAMETERS:
        value = named(at(payload, *path))
        if value is None:
            document["absent"].append(name)
        else:
            parameters[name] = value
    document["parameters"] = parameters
    return document


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read this session's cost and parameters")
    parser.add_argument("--config", default=None)
    parser.add_argument("--session", default="", help="this session's identifier")
    parser.add_argument("--model", default="", help="the model this session runs")
    parser.add_argument("--pretty", action="store_true")
    args = parser.parse_args(argv)
    try:
        config = load_config(args.config)
    except ConfigError as refusal:
        json.dump({"configErrors": refusal.errors}, sys.stdout, indent=2)
        sys.stdout.write("\n")
        return 2
    document = read_session(config, session_id=args.session, model=args.model)
    json.dump(document, sys.stdout, indent=2 if args.pretty else None, sort_keys=False)
    sys.stdout.write("\n")
    return 0 if document["state"] == STATE_READY else 1


if __name__ == "__main__":
    raise SystemExit(main())
