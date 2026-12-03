"""Read DeepSeek worker usage linked to one parent session by the launcher record.

The launcher (``dsk``) starts a worker as a Claude Code session whose home is
the configured DeepSeek home, and writes one small record for it under
``<DeepSeek home>/fleet-parents/<worker session id>.json``:

    {"type": "fleet_parent", "parent_session_id": "<parent host session id>"}

A worker is read only when that record names this parent exactly. The worker's
transcript is the ordinary host transcript under
``<DeepSeek home>/projects/<folder>/<worker session id>.jsonl``, so the parent
walk and the reader helpers are the same ones the session's own transcripts use.

Two rules keep the figures honest:

- an unlinked or foreign worker is excluded from the rows and the sums. A
  launch seen in this parent with no matching record is kept as a run whose
  usage nobody recorded, never priced from another worker's transcript;
- a worker's host cost record is never drawn. A DeepSeek bill is priced from
  the worker's own token buckets at the configured rates, one request at a
  time and unrounded before they are summed. A bucket the transcript did not
  state is absent, never zero, and a model no rate prices is named unpriced.

Every read is bounded: the launcher records and the transcripts share
``limits.sessionUsageFiles`` entry inspections, each launcher record is parsed
within ``limits.agentTranscriptBytes``, each transcript is read through
``read_tail`` under the same bound, and an identifier that could climb out of
the home is refused rather than opened.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
import json
import math
import os
from pathlib import Path
import re
import stat
import time
from typing import Any

from readers import agents
from readers import rates as provider_rates
from readers.rate_cards import RateError
from readers.runtime import read_bounded_json
from readers.shell_launch import recognize


MISSING = "usage not recorded for this session"
PARENT_UNAVAILABLE = "parent link unavailable"
RECORD_LIMIT = "launcher record limit reached"
SEARCH_LIMIT = "worker transcript search limit reached"
BYTE_LIMIT = "worker transcript byte limit reached"
# A worker identifier names a launcher record and a transcript under the home,
# so only the shape the launcher writes may reach a path.
WORKER_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
WORDS = 80


def _count(value: Any) -> int | None:
    """A recorded token count, or None when the value is not one."""
    return value if type(value) is int and value >= 0 else None


def _stamp(value: Any) -> float | None:
    return agents._seconds(value)


def _homes(config: Mapping[str, Any]) -> list[Path]:
    """Every enabled provider home that serves DeepSeek, in configured order."""
    homes: list[Path] = []
    seen: set[str] = set()
    for provider in config.get("providers") or ():
        if not isinstance(provider, Mapping) or provider.get("enabled", True) is not True:
            continue
        if provider.get("usageProvider") != "deepseek":
            continue
        home = provider.get("home")
        if not isinstance(home, str) or not home:
            continue
        path = Path(home)
        try:
            key = str(path.resolve(strict=True))
        except (OSError, RuntimeError):
            key = str(path)
        if key in seen:
            continue
        seen.add(key)
        homes.append(path)
    return homes


def _parent_id(records: Iterable[Any], session_id: Any) -> tuple[str | None, set[str]]:
    """This parent's host session id, and any reason no exact parent can be named."""
    if isinstance(session_id, str) and WORKER_ID.fullmatch(session_id):
        return session_id, set()
    found: set[str] = set()
    for record in records:
        if not isinstance(record, Mapping):
            continue
        value = record.get("sessionId")
        if isinstance(value, str) and WORKER_ID.fullmatch(value):
            found.add(value)
    if len(found) == 1:
        return found.pop(), set()
    if len(found) > 1:
        return None, {"parent session is ambiguous"}
    return None, {PARENT_UNAVAILABLE}


def _launches(records: Iterable[Any]) -> tuple[list[str], set[str]]:
    """DeepSeek launches observed in this parent, once per tool-use ID."""
    launches: list[str] = []
    seen: set[str] = set()
    problems: set[str] = set()
    for record in records:
        if not isinstance(record, Mapping) or record.get("type") != "assistant":
            continue
        message = record.get("message")
        blocks = message.get("content") if isinstance(message, Mapping) else None
        if not isinstance(blocks, list):
            continue
        for block in blocks:
            if not isinstance(block, Mapping) or block.get("type") != "tool_use":
                continue
            tool, args = block.get("name"), block.get("input")
            if tool not in ("Bash", "PowerShell") or not isinstance(args, Mapping):
                continue
            launch = recognize(args.get("command"), "deepseek",
                               powershell=tool == "PowerShell")
            if launch.incomplete:
                problems.add(launch.incomplete)
            if not launch.arguments:
                continue
            identifier = block.get("id")
            if isinstance(identifier, str) and identifier.strip():
                if identifier not in seen:
                    seen.add(identifier)
                    launches.append(identifier)
            else:
                problems.add("tool-use ID not recorded")
    return launches, problems


class _Budget:
    """One share of the read bound, spent by launcher records and searches."""

    def __init__(self, limit: int) -> None:
        self.left = limit

    def take(self) -> bool:
        if self.left <= 0:
            return False
        self.left -= 1
        return True


def _markers(home: Path, max_bytes: int, budget: _Budget
             ) -> tuple[dict[str, str], set[str], bool, bool]:
    """Each worker's claimed parent in one home, and why a record was not read.

    The third value says parent attribution is unavailable there. The fourth
    says why: a record that cannot be read is a refusal, while a home with no
    launcher folder at all is the legacy layout, where nothing was tampered
    with and a session that launched no worker has nothing to attribute.
    """
    folder = home / "fleet-parents"
    claims: dict[str, str] = {}
    problems: set[str] = set()
    broken = False
    try:
        info = os.lstat(folder)
    except FileNotFoundError:
        return claims, problems, True, False
    except OSError:
        return claims, problems, True, False
    if not stat.S_ISDIR(info.st_mode):
        return claims, problems, True, False
    try:
        with os.scandir(folder) as listing:
            for entry in listing:
                if not budget.take():
                    problems.add(RECORD_LIMIT)
                    break
                name = entry.name
                if not name.endswith(".json"):
                    continue
                worker = name[:-len(".json")]
                if not WORKER_ID.fullmatch(worker):
                    problems.add("worker identifier refused")
                    continue
                record = read_bounded_json(Path(entry.path), max_bytes)
                if record is None:
                    problems.add("launcher record unreadable")
                    broken = True
                    continue
                claimed = record.get("parent_session_id") if isinstance(record, dict) else None
                if (not isinstance(record, dict) or record.get("type") != "fleet_parent"
                        or not isinstance(claimed, str) or not WORKER_ID.fullmatch(claimed)):
                    problems.add("malformed launcher record")
                    broken = True
                    continue
                claims[worker] = claimed
    except OSError:
        problems.add("launcher folder unreadable")
        return claims, problems, True, True
    return claims, problems, broken, broken


def _transcript(home: Path, worker: str, budget: _Budget,
                problems: set[str]) -> Path | None:
    """The worker's transcript under one home, newest folder if two hold it."""
    projects = home / "projects"
    try:
        info = os.lstat(projects)
    except OSError:
        return None
    if not stat.S_ISDIR(info.st_mode):
        return None
    name = worker + ".jsonl"
    found: list[Path] = []
    try:
        with os.scandir(projects) as listing:
            for entry in listing:
                if not budget.take():
                    problems.add(SEARCH_LIMIT)
                    break
                try:
                    if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                        continue
                except OSError:
                    problems.add("worker projects folder unreadable")
                    continue
                candidate = Path(entry.path) / name
                if candidate.is_symlink():
                    problems.add("linked worker transcript refused")
                    continue
                if candidate.is_file():
                    found.append(candidate)
    except OSError:
        problems.add("worker projects folder unreadable")
        return None
    if not found:
        return None
    path = _newest(found)
    if path is None:
        return None
    try:
        root = home.resolve(strict=True)
        resolved = path.resolve(strict=True)
    except (OSError, RuntimeError):
        problems.add("worker transcript unreadable")
        return None
    if not resolved.is_relative_to(root):
        problems.add("worker transcript outside the configured home")
        return None
    return resolved


def _newest(found: list[Path]) -> Path | None:
    """The newest of several transcripts, skipping one that vanished."""
    newest: Path | None = None
    newest_time = 0.0
    for candidate in found:
        try:
            moment = candidate.stat().st_mtime
        except OSError:
            # The entry was listed and then removed; it is skipped, not fatal.
            continue
        if newest is None or moment > newest_time:
            newest, newest_time = candidate, moment
    return newest


def _records(data: bytes, problems: set[str]) -> list[dict[str, Any]]:
    """The transcript's parseable records, counting malformed lines once."""
    records: list[dict[str, Any]] = []
    for line in data.splitlines():
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except (ValueError, UnicodeDecodeError, RecursionError):
            problems.add("malformed worker transcript record")
            continue
        if isinstance(record, dict):
            records.append(record)
        else:
            problems.add("malformed worker transcript record")
    return records


def _usage(message: Mapping[str, Any]) -> dict[str, Any] | None:
    """A response's token buckets, in either shape a DeepSeek worker can write.

    The host transcript is the Claude one, whose input counts are already
    disjoint. The DeepSeek API's own counts are inclusive, so its miss count (or
    its prompt count less the cache hits) is the new input. A bucket the record
    did not state stays None: missing is never zero.
    """
    usage = message.get("usage")
    if not isinstance(usage, Mapping):
        return None
    claude = any(key in usage for key in (
        "input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens",
        "output_tokens"))
    if claude:
        # The host transcript's counters are disjoint, so the recorded input is
        # the new input and its cache counters are not taken out of it.
        return {
            "newInput": _count(usage.get("input_tokens")),
            "cacheRead": _count(usage.get("cache_read_input_tokens")),
            "cacheWrite": _count(usage.get("cache_creation_input_tokens")),
            "output": _count(usage.get("output_tokens")),
            "reasoning": _count(usage.get("reasoning_output_tokens")),
            "total": _count(usage.get("total_tokens")),
            "split": usage.get("cache_creation"),
            "inconsistent": False,
        }
    prompt = _count(usage.get("prompt_tokens"))
    hit = _count(usage.get("prompt_cache_hit_tokens"))
    miss = _count(usage.get("prompt_cache_miss_tokens"))
    completion = _count(usage.get("completion_tokens"))
    if prompt is None and completion is None and miss is None:
        return None
    if miss is not None:
        new_input = miss
    elif prompt is not None and hit is not None:
        new_input = prompt - hit if prompt >= hit else None
    else:
        new_input = prompt
    details = usage.get("completion_tokens_details")
    reasoning = _count(details.get("reasoning_tokens")) if isinstance(details, Mapping) else None
    return {"newInput": new_input, "cacheRead": hit, "cacheWrite": 0,
            "output": completion, "reasoning": reasoning,
            "total": _count(usage.get("total_tokens")), "split": None,
            "inconsistent": new_input is None and prompt is not None and hit is not None}


def _model(message: Mapping[str, Any]) -> str | None:
    value = message.get("model")
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value[:WORDS] if value else None


RATE_SOURCES = ("live", "cached", "table")


def _rate_source(info: Mapping[str, Any], rate_key: str, family: str) -> str:
    """Where the rate behind one request came from: live, cached or the table."""
    # The tier key that priced the request is read first, so a long-prompt
    # request reports the -over- card's state and not the base card's.
    for key in (rate_key, family):
        entry = info.get(key) if key else None
        state = entry.get("state") if isinstance(entry, Mapping) else None
        if state in RATE_SOURCES:
            return state
    return "table"


def _price(model: str | None, usage: Mapping[str, Any],
           stamp: float | None, prices: Mapping[str, Any], families: list[str],
           info: Mapping[str, Any]) -> tuple[float | None, str | None, str | None]:
    """One request's unrounded cost, where its rate came from, or why it has none."""
    if model is None:
        return None, None, "model not recorded"
    if any(usage[key] is None for key in ("newInput", "cacheRead", "cacheWrite", "output")):
        return None, None, MISSING
    family = agents.family_of(model, families)
    counts = {"input": usage["newInput"], "cacheRead": usage["cacheRead"],
              "cacheWrite5m": usage["cacheWrite"], "cacheWrite1h": 0,
              "output": usage["output"]}
    try:
        rate_key = agents.request_price_key(counts, family, prices)
        provider = agents.write_provider(prices, rate_key, model)
        if usage["split"] is not None:
            long_lived = agents.long_write_tokens(usage["split"], usage["cacheWrite"], provider)
            counts["cacheWrite5m"] = usage["cacheWrite"] - long_lived
            counts["cacheWrite1h"] = long_lived
        spent = agents.estimate_at_key(counts, rate_key, prices, stamp, provider)
    except RateError as exc:
        return None, None, str(exc)
    if spent is None:
        return None, None, "unpriced"
    return spent, _rate_source(info, rate_key, family), None


def _request(identifier: str | None, usage: Mapping[str, Any] | None,
             stamp: float | None) -> dict[str, Any]:
    buckets = usage or {}
    return {"requestId": identifier,
            "newInput": buckets.get("newInput"),
            "cacheRead": buckets.get("cacheRead"),
            "cacheWrite": buckets.get("cacheWrite"),
            "output": buckets.get("output"),
            "reasoning": buckets.get("reasoning"),
            "total": buckets.get("total"),
            "atEpoch": stamp}


def _run(identifier: str, model: str | None) -> dict[str, Any]:
    return {"runId": identifier, "model": model, "role": None, "calls": None,
            "perRequest": False, "requests": []}


def _worker_runs(identifier: str, data: bytes, truncated: bool,
                 prices: Mapping[str, Any], families: list[str],
                 info: Mapping[str, Any], seen: set[str],
                 problems: set[str]) -> list[dict[str, Any]]:
    """One worker transcript's runs, one per model, each request priced once."""
    rows: dict[str | None, dict[str, Any]] = {}
    unmeasured: dict[str, tuple[str | None, float | None]] = {}
    for record in _records(data, problems):
        if record.get("type") != "assistant":
            continue
        message = record.get("message")
        if not isinstance(message, Mapping):
            continue
        model = _model(message)
        usage = _usage(message)
        if model == agents.PLACEHOLDER_MODEL:
            continue
        stamp = _stamp(record.get("timestamp"))
        raw = message.get("id")
        identifier_value = raw.strip() if isinstance(raw, str) and raw.strip() else None
        if identifier_value is not None and identifier_value in seen:
            continue
        if identifier_value is not None and usage is None:
            unmeasured.setdefault(identifier_value, (model, stamp))
            continue
        if usage is None:
            continue
        if identifier_value is not None:
            seen.add(identifier_value)
            unmeasured.pop(identifier_value, None)
        if usage.get("inconsistent"):
            problems.add("input smaller than its cached counts")
        request = _request(identifier_value, usage, stamp)
        spent, source, reason = _price(model, usage, stamp, prices, families, info)
        if spent is None:
            problems.add(reason or MISSING)
        else:
            request["costUsd"] = spent
            request["rateSource"] = source
        row = rows.setdefault(model, _run(identifier, model))
        row["requests"].append(request)
    for identifier_value, (model, stamp) in unmeasured.items():
        if identifier_value in seen:
            continue
        problems.add(MISSING)
        row = rows.setdefault(model, _run(identifier, model))
        row["requests"].append(_request(identifier_value, None, stamp))
    runs = list(rows.values())
    for row in runs:
        requests = row["requests"]
        priced = bool(requests) and all("costUsd" in request for request in requests)
        row["priced"] = priced
        row["costUsd"] = math.fsum(request["costUsd"] for request in requests) if priced else None
        row["perRequest"] = bool(requests) and all(
            request["requestId"] is not None for request in requests)
        row["calls"] = len(requests) if row["perRequest"] else None
        row["complete"] = (not truncated and bool(requests) and priced
                           and all(_measured(request) for request in requests))
    return runs


def _measured(request: Mapping[str, Any]) -> bool:
    """Whether every billable bucket of one request was stated."""
    return all(request.get(key) is not None
               for key in ("newInput", "cacheRead", "cacheWrite", "output"))


def read_deepseek_usage(records: Iterable[Any], config: Mapping[str, Any],
                        limits: Mapping[str, Any], now: float | None = None,
                        session_id: str | None = None) -> dict[str, Any]:
    """DeepSeek worker usage linked to this parent, priced from the workers' own tokens.

    `session_id` names the parent when the caller has it. Without it the parent
    is taken from the records' own identifiers; records that do not name one
    leave parent attribution unavailable rather than guessing a link.
    """
    if config.get("sources", {}).get("sessionUsage", {}).get("enabled") is False:
        return {"provider": "deepseek", "state": "disabled", "reason": None,
                "incomplete": [], "runs": [], "subtotalUsd": None, "priced": False,
                "complete": False}
    max_files = limits["sessionUsageFiles"]
    max_bytes = limits["agentTranscriptBytes"]
    if type(max_files) is not int or max_files <= 0 or type(max_bytes) is not int \
            or max_bytes <= 0:
        raise ValueError("DeepSeek usage limits must be positive integers")
    records = list(records)
    parent, parent_problems = _parent_id(records, session_id)
    launches, launches_problems = _launches(records)
    problems: set[str] = set(parent_problems) | launches_problems
    homes = _homes(config)
    unavailable = not homes or parent is None
    claims: dict[str, tuple[str, list[Path]]] = {}
    conflicts: set[str] = set()
    budget = _Budget(max_files)
    tampered = False
    for home in homes:
        found, home_problems, missing, broken = _markers(home, max_bytes, budget)
        problems |= home_problems
        unavailable = unavailable or missing
        tampered = tampered or broken
        for worker, claimed in found.items():
            held = claims.get(worker)
            if held is not None and held[0] != claimed:
                conflicts.add(worker)
                claims.pop(worker, None)
                problems.add("conflicting parent link")
            elif worker not in conflicts:
                places = held[1] if held is not None else []
                if home not in places:
                    places.append(home)
                claims[worker] = (claimed, places)
    linked = [worker for worker in sorted(claims)
              if claims[worker][0] == parent and worker not in conflicts]
    clock = time.time() if now is None else float(now)
    prices: Mapping[str, Any] = {}
    info: Mapping[str, Any] = {}
    families: list[str] = []
    runs: list[dict[str, Any]] = []
    if linked:
        prices, info = provider_rates.priced(config, clock)
        families = agents.price_families(prices)
    seen: set[str] = set()
    read_workers = 0
    for worker in linked:
        path = None
        for home in claims[worker][1]:
            path = _transcript(home, worker, budget, problems)
            if path is not None:
                break
        if path is None:
            problems.add(MISSING)
            runs.append({**_run(worker, None), "priced": False, "costUsd": None,
                         "complete": False})
            read_workers += 1
            continue
        try:
            data, truncated = agents.read_tail(path, max_bytes)
        except (OSError, ValueError):
            problems.add("worker transcript unreadable")
            problems.add(MISSING)
            runs.append({**_run(worker, None), "priced": False, "costUsd": None,
                         "complete": False})
            read_workers += 1
            continue
        if truncated:
            problems.add(BYTE_LIMIT)
        runs.extend(_worker_runs(worker, data, truncated, prices, families, info,
                                 seen, problems))
        read_workers += 1
    for launch in launches[:max(0, len(launches) - read_workers)]:
        problems.add(MISSING)
        runs.append({**_run(launch, None), "priced": False, "costUsd": None,
                     "complete": False})
    priced_runs = [run for run in runs if run["priced"]]
    subtotal = math.fsum(run["costUsd"] for run in priced_runs) if priced_runs else None
    priced = bool(runs) and len(priced_runs) == len(runs)
    # A missing parent link is a gap only where it hides something: with a
    # launch in this transcript, the worker it started cannot be attributed,
    # so the provider is partial. With no launch at all nothing was routed
    # through DeepSeek from here, and the reading is an empty bill rather than
    # a hole in the total.
    if unavailable and runs:
        problems.add(PARENT_UNAVAILABLE)
    if runs:
        state = "ready"
        complete = not problems and all(run["complete"] for run in runs)
    elif tampered or parent_problems - {PARENT_UNAVAILABLE}:
        # A marker that could not be read is a refusal, not an absence: it
        # could have held a link, so the reading says it could not answer.
        state = "unavailable"
        complete = False
    else:
        # No launch and no refusal: nothing was routed through DeepSeek from
        # this transcript, so an absent launcher folder is an empty bill.
        problems.discard(PARENT_UNAVAILABLE)
        state = "empty"
        complete = not problems
    incomplete = sorted(problems)
    reason = (("parent session is ambiguous" if parent_problems - {PARENT_UNAVAILABLE}
               else None)
              or (PARENT_UNAVAILABLE if unavailable and runs else None)
              or (incomplete[0] if incomplete else None))
    return {"provider": "deepseek", "state": state, "reason": reason,
            "incomplete": incomplete, "runs": runs,
            "subtotalUsd": subtotal, "priced": priced, "complete": complete}
