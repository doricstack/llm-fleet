"""Read agy's reported totals from matched Claude shell tool uses and results."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable, Mapping
from datetime import datetime
import json
from typing import Any

from readers.shell_launch import recognize


_COUNTS = {
    "newInput": "input_tokens",
    "cacheRead": "cache_read_tokens",
    "output": "output_tokens",
    "reasoning": "thinking_tokens",
    "total": "total_tokens",
}


def _format(words: list[str]) -> str | None:
    mode = None
    args = iter(words)
    for word in args:
        if word == "--":
            break
        if word in ("--prompt", "-p", "--model", "--json-schema"):
            next(args, None)
        elif word == "--output-format":
            mode = next(args, None)
        elif word.startswith("--output-format="):
            mode = word.partition("=")[2]
    return mode if mode == "json" else None


def _invocation(block: dict) -> tuple[bool, str | None, str | None]:
    """Only attribute stdout when it belongs to one observed JSON launch."""
    if block.get("name") not in ("Bash", "PowerShell"):
        return False, None, None
    inputs = block.get("input")
    command = inputs.get("command") if isinstance(inputs, dict) else None
    launch = recognize(command, "agy", powershell=block["name"] == "PowerShell")
    if not launch.arguments:
        return False, None, launch.incomplete
    mode = _format(launch.arguments[0]) if launch.owns_stdout else None
    return True, mode, launch.incomplete


class _OversizedResult(ValueError):
    """The matched tool result exceeds the configured UTF-8 byte limit."""


def _stdout(content: Any, limit: int) -> str | None:
    if isinstance(content, str):
        parts = (content,)
    elif isinstance(content, list):
        if not all(isinstance(item, dict) and item.get("type") == "text"
                   and isinstance(item.get("text"), str) for item in content):
            return None
        parts = tuple(item["text"] for item in content)
    else:
        return None
    size = max(len(parts) - 1, 0)
    for part in parts:
        if len(part) > limit - size:
            raise _OversizedResult
        size += len(part.encode("utf-8", "surrogatepass"))
        if size > limit:
            raise _OversizedResult
    return "\n".join(parts)


def _envelope(content: Any, limit: int) -> dict | None:
    text = _stdout(content, limit)
    if not text:
        return None
    try:
        event = json.loads(text)
        if not isinstance(event, dict) or event.get("type") not in (None, "result"):
            return None
        return event
    except (ValueError, RecursionError):
        return None


def _epoch(stamp: Any) -> float | None:
    if isinstance(stamp, str):
        try:
            parsed = datetime.fromisoformat(stamp)
            if parsed.tzinfo is not None:
                return parsed.timestamp()
        except (ValueError, OverflowError, OSError):
            pass
    return None


def _request(usage: Any, stamp: Any) -> dict | None:
    if not isinstance(usage, dict):
        return None
    request = {}
    for key, source in _COUNTS.items():
        count = usage.get(source)
        request[key] = count if type(count) is int and count >= 0 else None
    if all(value is None for value in request.values()):
        return None
    return {**request, "cacheWrite": None, "requestId": None, "atEpoch": _epoch(stamp)}


def read_agy_usage(parent_records: Iterable[Any], limits: Mapping[str, Any]) -> dict[str, Any]:
    """Join shell launches to stdout by tool-use ID across the supplied records."""
    launches: dict[tuple[str, str, bool, str], str | None] = {}
    results: dict[tuple[str, str, bool, str], list[tuple[Any, Any]]] = defaultdict(list)
    incomplete: list[str] = []
    limit = limits["agentTranscriptBytes"]
    if type(limit) is not int or limit < 1:
        reason = "invalid transcript byte limit"
        return {"provider": "gemini", "state": "failed", "reason": reason,
                "incomplete": [reason], "runs": []}
    for record in parent_records:
        if not isinstance(record, dict):
            if "malformed transcript record" not in incomplete:
                incomplete.append("malformed transcript record")
            continue
        if not isinstance(record.get("message"), dict):
            continue
        blocks = record["message"].get("content")
        if not isinstance(blocks, list):
            continue
        session = record.get("sessionId", "")
        agent = record.get("agentId", "")
        if not isinstance(session, str) or not isinstance(agent, str):
            if "invalid transcript owner" not in incomplete:
                incomplete.append("invalid transcript owner")
            continue
        owner = (session, agent, record.get("isSidechain") is True)
        for block in blocks:
            if not isinstance(block, dict):
                continue
            if record.get("type") == "assistant" and block.get("type") == "tool_use":
                observed, mode, problem = _invocation(block)
                if problem and problem not in incomplete:
                    incomplete.append(problem)
                if observed:
                    identifier = block.get("id")
                    if isinstance(identifier, str) and identifier.strip():
                        launches.setdefault((*owner, identifier), mode)
                    elif "tool-use ID not recorded" not in incomplete:
                        incomplete.append("tool-use ID not recorded")
            elif record.get("type") == "user" and block.get("type") == "tool_result":
                identifier = block.get("tool_use_id")
                if isinstance(identifier, str) and identifier.strip():
                    results[(*owner, identifier)].append((block.get("content"), record.get("timestamp")))

    runs = []
    for key, mode in launches.items():
        identifier = key[-1]
        model = request = None
        missing_usage = f"{identifier}: usage not recorded"
        if mode:
            for content, stamp in results.get(key, ()):
                try:
                    event = _envelope(content, limit)
                except _OversizedResult:
                    missing_usage = f"{identifier}: usage not recorded (result exceeds byte limit {limit})"
                    continue
                if event is None:
                    continue
                name = event.get("model")
                name = name.strip() if isinstance(name, str) and name.strip() else None
                request = _request(event.get("usage"), stamp)
                if request is not None:
                    model = name
                    break
                if name is not None:
                    model = name
        if request is None:
            incomplete.append(missing_usage)
        else:
            missing = [key for key in ("newInput", "cacheRead", "output") if request[key] is None]
            if missing:
                incomplete.append(f"{identifier}: {', '.join(missing)} not recorded")
        if model is None:
            incomplete.append(f"{identifier}: model not recorded")
        runs.append({"runId": identifier, "model": model, "role": None, "calls": None,
                     "perRequest": False, "requests": [] if request is None else [request]})

    state = "ready" if runs else "unavailable" if incomplete else "empty"
    reason = None if runs else "no runs"
    if incomplete:
        reason = incomplete[0]
    return {"provider": "gemini", "state": state, "reason": reason, "incomplete": incomplete,
            "runs": runs}
