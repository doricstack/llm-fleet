"""Read a Claude session's own usage from its transcript and its subagents.

The host writes one record per content block, each repeating the same
`message.id` and the same usage, so usage is counted once per response rather
than once per record. Each subagent writes its own transcript to
`<session id>/subagents/agent-<id>.jsonl` beside the session's, and its role is
the `agentType` in the `agent-<id>.meta.json` written beside it.

The token buckets are disjoint: the recorded input, cache-read and cache-write
counters each stand alone, so the recorded input is already the new input and
nothing is subtracted from it. Reasoning is kept as detail and is not added to
the output it is already part of, and a cumulative total is never charged beside
the buckets it sums.
"""

from __future__ import annotations

from datetime import datetime
import json
import os
from pathlib import Path
import stat
from typing import Any, Iterable, Mapping

from readers.agents import MAX_SUBAGENT_FILES, PLACEHOLDER_MODEL, read_tail
from readers.runtime import read_bounded_json


MAIN_ROLE = "main"
ROLE_NOT_RECORDED = "subagent (role not recorded)"
SUBFOLDER = "subagents"
TRANSCRIPT_PREFIX = "agent-"
META_SUFFIX = ".meta.json"
TRANSCRIPT_SUFFIX = ".jsonl"

TRANSCRIPT_LIMIT = "subagent transcript limit reached"
FOLDER_PROBLEM = "subagents path is not a folder"
UNREADABLE = "unreadable subagent transcript"
CUT = "subagent transcript byte limit reached"
MALFORMED = "malformed subagent transcript record"
NO_IDENTITY = "response identity not recorded"
CONFLICT = "conflicting usage for one response"

CORE = ("input", "cacheRead", "cacheWrite", "output")


def _count(value: Any) -> int | None:
    """A token count as the host writes one, or None for anything else."""
    return value if type(value) is int and value >= 0 else None


def _seconds(stamp: Any) -> float | None:
    """An ISO timestamp as epoch seconds, or None."""
    if not isinstance(stamp, str):
        return None
    try:
        parsed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except (OSError, ValueError, OverflowError):
        return None
    return parsed.timestamp() if parsed.tzinfo is not None else None


def _model(message: Mapping[str, Any]) -> str | None:
    name = message.get("model")
    return name.strip() if isinstance(name, str) and name.strip() else None


def _counts(usage: Mapping[str, Any]) -> dict[str, int | None]:
    """The counts one usage object records, each None where it recorded none."""
    reasoning = _count(usage.get("reasoning_output_tokens"))
    if reasoning is None:
        reasoning = _count(usage.get("thinking_tokens"))
    return {"input": _count(usage.get("input_tokens")),
            "cacheRead": _count(usage.get("cache_read_input_tokens")),
            "cacheWrite": _count(usage.get("cache_creation_input_tokens")),
            "output": _count(usage.get("output_tokens")),
            "reasoning": reasoning}


def _split(usage: Mapping[str, Any]) -> dict[str, int] | None:
    """The recorded cache-write lifetimes, or None when none was written."""
    split = usage.get("cache_creation")
    if not isinstance(split, Mapping):
        return None
    counts: dict[str, int] = {}
    for key in ("ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"):
        count = _count(split.get(key))
        if count is not None:
            counts[key] = count
    return counts or None


def _score(counts: Mapping[str, Any]) -> int:
    return sum(1 for key in CORE if counts.get(key) is not None)


def _complete(counts: Mapping[str, Any]) -> bool:
    return all(counts.get(key) is not None for key in CORE)


def _conflicting(old: Mapping[str, Any], new: Mapping[str, Any]) -> bool:
    """True where two copies both record a field and disagree about it."""
    for key in CORE:
        if old.get(key) is not None and new.get(key) is not None and old[key] != new[key]:
            return True
    return False


def _copy(record: Mapping[str, Any], message: Mapping[str, Any],
          usage: Mapping[str, Any], role: str, run_id: str) -> dict[str, Any]:
    counts = _counts(usage)
    return {"counts": counts, "split": _split(usage), "role": role, "runId": run_id,
            "model": _model(message), "stamp": _seconds(record.get("timestamp"))}


def _merge(stored: dict[str, dict[str, Any]], identifier: str,
           copy: dict[str, Any], problems: set[str]) -> None:
    """Keep one copy of a response: the complete one, and its originating role."""
    old = stored.get(identifier)
    if old is None:
        stored[identifier] = copy
        return
    if copy["model"] and old["model"] and copy["model"] != old["model"]:
        problems.add(CONFLICT)
        return
    # A copy that names no model keeps the one the other copy named.
    if copy["model"] is None and old["model"]:
        copy["model"] = old["model"]
    if old["model"] is None and copy["model"]:
        old["model"] = copy["model"]
    new_count = _score(copy["counts"])
    old_count = _score(old["counts"])
    if new_count < old_count:
        return
    # Two copies that both record a field and disagree about it are a conflict,
    # whichever copy records more of the others.
    if _conflicting(old["counts"], copy["counts"]):
        problems.add(CONFLICT)
        return
    if new_count > old_count:
        # A response written without one of its counts first, and again with it.
        # The counts come from the complete copy; the role stays with the
        # transcript that wrote the response first where the echo is the parent.
        if old["role"] != MAIN_ROLE and copy["role"] == MAIN_ROLE:
            copy["role"], copy["runId"] = old["role"], old["runId"]
        if copy["split"] is None and old["split"] is not None:
            copy["split"] = old["split"]
        stored[identifier] = copy
        return
    # The same response, written by the parent as well as the agent that
    # produced it, or in two partial copies that each record a different field.
    if _complete(old["counts"]) and _complete(copy["counts"]):
        # Both copies are whole, so the originating role is the one that is not
        # the parent's echo.
        if old["role"] == MAIN_ROLE and copy["role"] != MAIN_ROLE:
            old["role"], old["runId"] = copy["role"], copy["runId"]
            old["stamp"] = copy["stamp"]
        return
    # Partial copies are joined field by field, so a response measured across
    # two records becomes one complete copy instead of losing the other half.
    for key in CORE:
        if old["counts"].get(key) is None and copy["counts"].get(key) is not None:
            old["counts"][key] = copy["counts"][key]
    if old["split"] is None and copy["split"] is not None:
        old["split"] = copy["split"]


def _assistant(record: Mapping[str, Any]) -> tuple[Mapping[str, Any], Mapping[str, Any]] | None:
    """A record's message and usage, or None where it is not a measured turn."""
    if record.get("type") != "assistant":
        return None
    message = record.get("message")
    if not isinstance(message, Mapping) or message.get("model") == PLACEHOLDER_MODEL:
        return None
    usage = message.get("usage")
    if not isinstance(usage, Mapping):
        return None
    return message, usage


def _collect(records: Iterable[Any], role: str, run_id: str,
             stored: dict[str, dict[str, Any]], anonymous: list[dict[str, Any]],
             problems: set[str]) -> None:
    """Take each of one transcript's measured responses once."""
    for record in records:
        if not isinstance(record, Mapping):
            continue
        found = _assistant(record)
        if found is None:
            continue
        message, usage = found
        copy = _copy(record, message, usage, role, run_id)
        identifier = message.get("id")
        if not isinstance(identifier, str) or not identifier.strip():
            problems.add(NO_IDENTITY)
            anonymous.append(copy)
            continue
        _merge(stored, identifier, copy, problems)


def _role(folder: Path, stem: str, limit: int) -> str:
    document = read_bounded_json(folder / (stem + META_SUFFIX), limit)
    if isinstance(document, Mapping):
        role = document.get("agentType")
        if isinstance(role, str) and role.strip():
            return role.strip()
    return ROLE_NOT_RECORDED


def _folder(transcript: Path, problems: set[str]) -> Path | None:
    """The subagent folder beside a transcript, or None where there is none."""
    session = transcript.parent / transcript.stem
    folder = session / SUBFOLDER
    # The session folder is a segment of the path, so a link or a file there
    # would be followed into somewhere else: skip either rather than read it.
    try:
        info = os.lstat(session)
    except FileNotFoundError:
        return None
    except OSError:
        problems.add(FOLDER_PROBLEM)
        return None
    if not stat.S_ISDIR(info.st_mode):
        return None
    try:
        info = os.lstat(folder)
    except FileNotFoundError:
        return None
    except OSError:
        problems.add(FOLDER_PROBLEM)
        return None
    if not stat.S_ISDIR(info.st_mode):
        problems.add(FOLDER_PROBLEM)
        return None
    return folder


def _listed(folder: Path, problems: set[str]) -> list[Path]:
    try:
        with os.scandir(folder) as entries:
            names = sorted(entry.name for entry in entries
                           if entry.name.startswith(TRANSCRIPT_PREFIX)
                           and entry.name.endswith(TRANSCRIPT_SUFFIX))
    except OSError:
        problems.add(FOLDER_PROBLEM)
        return []
    if len(names) > MAX_SUBAGENT_FILES:
        problems.add(TRANSCRIPT_LIMIT)
    return [folder / name for name in names[:MAX_SUBAGENT_FILES]]


def _records(data: bytes, problems: set[str]) -> Iterable[dict[str, Any]]:
    for raw in data.split(b"\n"):
        if not raw.strip():
            continue
        try:
            record = json.loads(raw)
            if not isinstance(record, dict):
                raise ValueError("invalid record")
        except (ValueError, UnicodeDecodeError, RecursionError):
            problems.add(MALFORMED)
            continue
        yield record


def _request(identifier: str | None, copy: Mapping[str, Any]) -> dict[str, Any]:
    """One response's disjoint buckets and the counts it did not record."""
    counts = copy["counts"]
    input_tokens, cache_read = counts["input"], counts["cacheRead"]
    cache_write, output = counts["cacheWrite"], counts["output"]
    missing: list[str] = []
    new_input = None
    if input_tokens is None:
        missing.append("input")
    else:
        # The recorded input is already the new input: Claude's cache counters
        # stand apart from it, so none of them is taken out of it.
        new_input = input_tokens
    if cache_read is None:
        missing.append("cacheRead")
    if cache_write is None:
        missing.append("cacheWrite")
    if output is None:
        missing.append("output")
    total = None
    if (new_input is not None and cache_read is not None
            and cache_write is not None and output is not None):
        total = new_input + cache_read + cache_write + output
    request: dict[str, Any] = {
        "requestId": identifier,
        "newInput": new_input,
        "cacheRead": cache_read,
        "cacheWrite": cache_write,
        "output": output,
        "reasoning": counts["reasoning"],
        "total": total,
        "atEpoch": copy["stamp"],
        "_split": copy["split"],
    }
    if missing:
        request["_missing"] = missing
    return request


def _runs(stored: Mapping[str, dict[str, Any]],
          anonymous: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    grouped: dict[tuple[str, str, str | None], dict[str, Any]] = {}
    for identifier, copy in stored.items():
        key = (copy["runId"], copy["role"], copy["model"])
        run = grouped.setdefault(key, {"runId": copy["runId"], "model": copy["model"],
                                       "role": copy["role"], "requests": []})
        run["requests"].append(_request(identifier, copy))
    for copy in anonymous:
        key = (copy["runId"], copy["role"], copy["model"])
        run = grouped.setdefault(key, {"runId": copy["runId"], "model": copy["model"],
                                       "role": copy["role"], "requests": []})
        run["requests"].append(_request(None, copy))
    runs = []
    for run in grouped.values():
        requests = run["requests"]
        per_request = all(request["requestId"] is not None for request in requests)
        run["calls"] = len(requests) if per_request else None
        run["perRequest"] = per_request
        runs.append(run)
    return runs


def read_claude_usage(transcript: Path, parent_records: Iterable[Any],
                      limits: Mapping[str, Any]) -> dict[str, Any]:
    """One Claude session's usage, from its own transcript and its subagents."""
    problems: set[str] = set()
    stored: dict[str, dict[str, Any]] = {}
    anonymous: list[dict[str, Any]] = []
    _collect(parent_records, MAIN_ROLE, transcript.stem, stored, anonymous, problems)
    folder = _folder(transcript, problems)
    if folder is not None:
        bound = limits["agentTranscriptBytes"]
        meta_bound = int(limits["jobStateBytes"])
        for path in _listed(folder, problems):
            try:
                data, cut = read_tail(path, bound)
            except (OSError, ValueError, RuntimeError):
                problems.add(UNREADABLE)
                continue
            if cut:
                problems.add(CUT)
            role = _role(folder, path.stem, meta_bound)
            run_id = path.stem.removeprefix(TRANSCRIPT_PREFIX) or path.stem
            _collect(_records(data, problems), role, run_id, stored, anonymous, problems)
    runs = _runs(stored, anonymous)
    state = "ready" if runs else ("unavailable" if problems else "empty")
    return {"provider": "claude", "state": state,
            "reason": sorted(problems)[0] if problems else None,
            "incomplete": sorted(problems), "runs": runs}
