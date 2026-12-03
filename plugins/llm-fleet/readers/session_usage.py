"""Attribute provider usage to the exact parent transcript selected by the host."""

from __future__ import annotations

from collections.abc import Iterator
import json
import os
import re
import time
from pathlib import Path
from typing import Any, Mapping

from readers import agents
from readers import rates
from readers.agents import read_tail
from readers.agy_usage import read_agy_usage
from readers.claude_usage import read_claude_usage
from readers.codex_usage import read_codex_usage
from readers.deepseek_usage import read_deepseek_usage


SESSION_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
# The host writes one project folder per working directory and encodes the path
# into its name by replacing every character that is not a letter or a digit
# with a hyphen, so a session's folder is known without listing the projects.
PROJECT_NAME = re.compile(r"[^A-Za-z0-9]")
SEARCH_LIMIT = "parent project search limit reached"


def _folders(config: Mapping[str, Any]) -> Iterator[Path]:
    """The project folder each enabled provider home keeps its transcripts in."""
    for provider in config["providers"]:
        if not provider["enabled"] or not provider.get("home"):
            continue
        projects = Path(provider["home"]) / "projects"
        if projects.is_symlink():
            raise ValueError("parent projects folder is a link")
        yield projects


def _transcript(folder: Path, session_id: str) -> Path | None:
    """This session's transcript in one project folder, or nothing."""
    candidate = folder / (session_id + ".jsonl")
    if candidate.is_symlink():
        raise ValueError("parent transcript is a link")
    if candidate.is_file():
        return candidate.resolve(strict=True)
    return None


def _derived(config: Mapping[str, Any], session_id: str, cwd: str) -> set[Path]:
    """The transcripts the working directory names, without any folder scan.

    The host fixes a session's project folder when the session starts, and its
    working directory can move after that, so the folder is also looked for at
    each parent of the reported path, nearest first. A folder holding this
    session's transcript stops the search there.
    """
    homes = list(_folders(config))
    folder = Path(cwd)
    while True:
        encoded = PROJECT_NAME.sub("-", str(folder))
        found: set[Path] = set()
        for projects in homes:
            candidate = projects / encoded
            try:
                if candidate.is_symlink() or not candidate.is_dir():
                    continue
            except OSError:
                continue
            path = _transcript(candidate, session_id)
            if path is not None:
                found.add(path)
        if found:
            return found
        parent = folder.parent
        if parent == folder:
            return set()
        folder = parent


def _scanned(config: Mapping[str, Any], session_id: str,
             budget: int) -> tuple[set[Path], list[str]]:
    """Transcripts found by a bounded scan, and every search the bound cut short."""
    found: set[Path] = set()
    incomplete: list[str] = []
    for projects in _folders(config):
        if budget == 0:
            incomplete.append(SEARCH_LIMIT)
            break
        try:
            entries = os.scandir(projects)
        except FileNotFoundError:
            continue
        with entries:
            for entry in entries:
                if budget == 0:
                    incomplete.append(SEARCH_LIMIT)
                    break
                budget -= 1
                if not entry.is_dir(follow_symlinks=False):
                    continue
                candidate = Path(entry.path) / (session_id + ".jsonl")
                if candidate.is_symlink():
                    raise ValueError("parent transcript is a link")
                if candidate.is_file():
                    found.add(candidate.resolve(strict=True))
        if incomplete:
            break
    return found, incomplete


def _parent(config: Mapping[str, Any], session_id: str,
            cwd: str | None = None) -> tuple[Path | None, list[str]]:
    """This session's transcript, its folder derived from the cwd when it can be.

    The working directory names the folder directly, so the common read spends
    no budget on a scan. A scan remains for a path that derives nothing, and
    exhausting its bound marks the search incomplete while keeping what it
    found: the bound is the read's cost, not a reason to abandon the usage.
    """
    if not isinstance(session_id, str) or not SESSION_ID.fullmatch(session_id):
        raise ValueError("missing or unsafe parent session ID")
    if isinstance(cwd, str) and cwd:
        found = _derived(config, session_id, cwd)
        if len(found) > 1:
            raise ValueError("parent transcript is ambiguous")
        if found:
            return found.pop(), []
    found, incomplete = _scanned(config, session_id, config["limits"]["sessionUsageFiles"])
    if len(found) > 1:
        raise ValueError("parent transcript is ambiguous")
    return (found.pop() if found else None), incomplete


# The rate sources `rates.priced` reports. A rate the table supplies and no
# card has read is a table rate, which is also what a family no card names
# falls back to.
RATE_SOURCES = ("live", "cached", "table")
UNPRICED = "no published rate for "


def _prices(config: Mapping[str, Any], now: float) -> tuple[dict[str, Any], Mapping[str, Any]]:
    """The merged price group, and what each model was priced from.

    A damaged rate cache is not a reason to draw no cost at all: the shipped
    table still prices every model it names, so the read falls back to it.
    """
    try:
        return rates.priced(config, now)
    except (OSError, ValueError, RuntimeError):
        return dict(config["sources"]["agents"]), {}


def _rate_source(info: Mapping[str, Any], rate_key: str) -> str:
    """Where the rate behind one request came from: live, cached or the table.

    The tier key that priced the request is read, so a long-prompt request
    reports the -over- card's state and not the base card's.
    """
    entry = info.get(rate_key)
    state = entry.get("state") if isinstance(entry, Mapping) else None
    return state if state in RATE_SOURCES else "table"


def _price(request: Mapping[str, Any], model: Any, prices: Mapping[str, Any],
           families: list[str], info: Mapping[str, Any]) -> tuple[float | None, str | None,
                                                                    str | None]:
    """One request at the published rates, or the reason it has no applicable rate."""
    if not isinstance(model, str) or not model.strip():
        return None, None, "model not recorded"
    family = agents.family_of(model, families)
    if family == "other":
        return None, None, UNPRICED + model
    missing = request.get("_missing")
    if isinstance(missing, list) and missing:
        return None, None, "token counts not recorded: " + ", ".join(missing)
    if (request.get("newInput") is None or request.get("cacheRead") is None
            or request.get("output") is None):
        return None, None, "token counts not recorded"
    written = request.get("cacheWrite")
    written = 0 if not isinstance(written, int) or isinstance(written, bool) else written
    # The tier is chosen on the whole prompt, which is the new input plus the
    # cached reads and writes the provider billed at their own rates.
    usage = {"input": request["newInput"], "cacheRead": request["cacheRead"],
             "output": request["output"], "cacheWrite5m": written, "cacheWrite1h": 0}
    try:
        rate_key = agents.request_price_key(usage, family, prices)
        provider = agents.write_provider(prices, rate_key, model)
        long_lived = agents.long_write_tokens(request.get("_split"), written, provider)
        usage["cacheWrite5m"], usage["cacheWrite1h"] = written - long_lived, long_lived
        cost = agents.estimate_at_key(usage, rate_key, prices, request.get("atEpoch"), provider)
    except agents.RateError as exc:
        return None, None, str(exc)
    if cost is None:
        return None, None, UNPRICED + model
    return float(cost), _rate_source(info, rate_key), None


def _price_block(block: dict[str, Any], prices: Mapping[str, Any], families: list[str],
                 info: Mapping[str, Any]) -> None:
    """Price every request in a provider block; an unpriced request carries no cost."""
    for run in block["runs"]:
        model = run.get("model")
        for request in run["requests"]:
            cost, source, marker = _price(request, model, prices, families, info)
            for key in [key for key in request if key.startswith("_")]:
                del request[key]
            if cost is None:
                # A request the session layer cannot price carries no cost: a
                # figure its own reader had written is dropped, never kept
                # beside "unpriced".
                request.pop("costUsd", None)
                request.pop("rateSource", None)
                request["unpriced"] = marker
            else:
                request.pop("unpriced", None)
                request["costUsd"] = cost
                request["rateSource"] = source


def _summary(block: dict[str, Any]) -> None:
    """A block's run, subtotal, price and completeness facts.

    A subtotal is the sum of what was priced, never a missing request read as a
    zero, and an empty check is a proven zero. A provider that was never asked
    (disabled, or unconfigured with no run) adds no figure and no gap.
    """
    runs = block["runs"]
    for run in runs:
        requests = run["requests"]
        costs = [request["costUsd"] for request in requests if "costUsd" in request]
        measured = run.get("complete")
        run["costUsd"] = sum(costs) if costs else None
        run["priced"] = bool(requests) and len(costs) == len(requests)
        # A run its own reader already called incomplete, a truncated worker
        # transcript, stays incomplete: repricing here must not clear that.
        run["complete"] = run["priced"] and measured is not False and all(
            request.get("newInput") is not None and request.get("cacheRead") is not None
            and request.get("output") is not None for request in requests)
    costs = [run["costUsd"] for run in runs if run["costUsd"] is not None]
    subtotal = sum(costs) if costs else None
    state = block.get("state")
    problems = block.get("incomplete") or []
    if state == "empty":
        block.update(subtotalUsd=0.0, priced=True, complete=not problems)
    elif state == "disabled" or (state == "unconfigured" and not runs):
        # A provider that was never asked adds no figure and no gap. An
        # unconfigured provider that was invoked holds runs, so it is not
        # answered: it falls through to the priced floor and the caller counts.
        block.update(subtotalUsd=None, priced=True, complete=True)
    elif state == "ready":
        priced = bool(runs) and all(run["priced"] for run in runs)
        block.update(subtotalUsd=subtotal, priced=priced,
                     complete=priced and not problems
                     and all(run["complete"] for run in runs))
    else:
        block.update(subtotalUsd=subtotal, priced=False, complete=False)


def session_usage(config: Mapping[str, Any], session_id: str,
                  cwd: str | None = None, now: float | None = None) -> dict:
    clock = time.time() if now is None else float(now)
    usage = {"sessionId": session_id, "providers": [],
             "totalUsd": None, "priced": False, "complete": False}
    if not config["sources"]["sessionUsage"]["enabled"]:
        return {**usage, "state": "disabled"}
    limits = config["limits"]
    try:
        path, search = _parent(config, session_id, cwd)
    except (OSError, ValueError, RuntimeError) as error:
        return {**usage, "state": "unavailable", "reason": str(error)}
    if path is None:
        return {**usage, "state": "unavailable",
                "reason": "parent transcript not found in configured homes",
                "incomplete": search}
    try:
        data, truncated = read_tail(path, limits["agentTranscriptBytes"])
    except (OSError, ValueError, RuntimeError) as error:
        return {**usage, "state": "unavailable", "reason": str(error)}
    problems = list(search)
    if truncated:
        problems.append("parent transcript byte limit reached")
    records = []
    for line in data.splitlines():
        if not line.strip():
            continue
        try:
            record = json.loads(line)
            if not isinstance(record, dict):
                raise ValueError("invalid transcript record")
        except (ValueError, RecursionError):
            if "malformed parent transcript record" not in problems:
                problems.append("malformed parent transcript record")
            continue
        if (record.get("sessionId", session_id) == session_id and not record.get("agentId")
                and record.get("isSidechain") is not True):
            records.append(record)
    providers = [read_claude_usage(path, records, limits),
                 read_agy_usage(records, limits),
                 read_codex_usage(records, config["sources"]["statusline"].get("codexSessions"), limits),
                 read_deepseek_usage(records, config, limits, clock, session_id)]
    prices, info = _prices(config, clock)
    families = agents.price_families(prices)
    for block in providers:
        _price_block(block, prices, families, info)
        _summary(block)
    known = [block["subtotalUsd"] for block in providers if block["subtotalUsd"] is not None]
    total = sum(known) if known else None
    # A provider that was never asked adds neither a figure nor a gap. An
    # unconfigured provider that was invoked (it holds runs) was asked, so it
    # is counted here, and with nothing priced the total becomes a floor.
    considered = [block for block in providers
                  if block["state"] != "disabled"
                  and not (block["state"] == "unconfigured" and not block["runs"])]
    priced = bool(considered) and total is not None and all(
        block["priced"] for block in considered)
    complete = priced and not problems and all(block["complete"] for block in considered)
    return {**usage, "state": "ready", "providers": providers, "incomplete": problems,
            "totalUsd": total, "priced": priced, "complete": complete}
