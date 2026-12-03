#!/usr/bin/env python3
"""Session economics: what this session's transcript says it spent and saved.

A transcript is append-only JSONL, one record per line, written by the host while
the session runs. The cache saving is summed directly from it rather than sampled
per render: the statusline only runs on interaction, so an accumulator folded at
render time misses every API call between two renders and undercounts badly.

The prices are the ones the agent cards use, `sources.agents`, so a session is
priced once. In dollars, at the model family's rates:

    saved = cache_read * (input_rate - cache_read_rate)
            - cache_write_5m * (write_5m_rate - input_rate)
            - cache_write_1h * (write_1h_rate - input_rate)

that is, what the cached tokens would have cost at the input rate, less what was
paid to read and write them. Anthropic defaults unsplit writes to its short
lifetime, which never overstates the saving. OpenAI writes require a lifetime
the host recorded. The token figure is the same saving in input tokens at the
family's input rate.

Both figures are reported as read. A cold session can show a negative difference,
and this layer states it rather than clamping it: the renderer suppresses a
negative saving from the line, and it cannot do that if the number never arrives.

Run with: python3 plugins/llm-fleet/readers/transcript.py --path <transcript.jsonl>
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import time
from typing import Any, Mapping

if __package__ in (None, ""):
    import plugin_root  # noqa: F401  (puts the plugin root on the import path)

from config.loader import ConfigError, load_config
from readers.agents import (PLACEHOLDER_MODEL, _seconds, cache_write_rate, family_of,
                           long_write_tokens, price_families, price_key, write_provider)
from readers.rates import RateError, priced, request_rate

STATE_READY = "ready"
STATE_EMPTY = "empty"
STATE_UNAVAILABLE = "unavailable"
STATE_FAILED = "failed"

USAGE_KEYS = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")
TOKEN_KEYS = (*USAGE_KEYS, "output_tokens")
LONG_LIVED_KEY = "ephemeral_1h_input_tokens"


class TranscriptError(ValueError):
    """The transcript cannot be read at all."""


def _rate(value: Any) -> float | None:
    """A configured rate, or None for anything that is not a number."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def rates_for(family: str, prices: Mapping[str, Any], prompt_tokens: int = 0, *,
              stamp: float | None = None, short_writes: bool = True, long_writes: bool = True,
              provider: str | None = None) -> dict[str, float] | None:
    """The four figures a saving is priced from, or None when one is missing.

    The family's rate and no other: a model outside the configured families
    has no saving rather than one priced at another family's rate.
    """
    family = price_key(family, prompt_tokens, prices)
    if provider is None:
        provider = write_provider(prices, family)
    scheduled = request_rate(prices, family, stamp)
    figures = {}
    for name, key in (("input", "inputPricePerMTok"), ("cacheRead", "cacheReadPricePerMTok")):
        if scheduled is not None:
            figures[name] = scheduled[name]
            continue
        table = prices.get(key)
        rate = _rate(table.get(family)) if isinstance(table, Mapping) else None
        if rate is None:
            return None
        figures[name] = rate
    for lifetime, used in (("5m", short_writes), ("1h", long_writes)):
        if not used:
            continue
        rate = cache_write_rate(prices, family, lifetime, figures["input"], provider)
        if rate is None:
            raise RateError(f"{family}: no published cache write price for the {lifetime} bucket")
        figures["write" + lifetime] = rate
    return figures


def saved_usd(cache_write_5m: int, cache_write_1h: int, cache_read: int,
              rates: Mapping[str, float]) -> float:
    """What the cache saved, in dollars, against paying the input rate for every token.

    Negative when the write premium outweighs the reads, as a cold session's does.
    """
    scaled = cache_read * (rates["input"] - rates["cacheRead"])
    if cache_write_5m:
        scaled -= cache_write_5m * (rates["write5m"] - rates["input"])
    if cache_write_1h:
        scaled -= cache_write_1h * (rates["write1h"] - rates["input"])
    return scaled / 1_000_000


def message_id(record: Any) -> str | None:
    """The identifier of the response an assistant record belongs to, if it names one."""
    message = record.get("message") if isinstance(record, dict) else None
    identifier = message.get("id") if isinstance(message, dict) else None
    return identifier if isinstance(identifier, str) else None


def _counted(value: Any, key: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise TranscriptError(f"the {key} count is not a count")
    return value


def usage_of(record: Any) -> tuple[int, int, int] | None:
    """Read the aggregate counts independently of provider-specific write lifetimes."""
    if not isinstance(record, dict):
        raise TranscriptError("the record is not an object")
    if record.get("type") != "assistant":
        return None
    message = record.get("message")
    if message is None:
        return None
    if not isinstance(message, dict):
        raise TranscriptError("the message is not an object")
    usage = message.get("usage")
    if usage is None:
        return None
    if not isinstance(usage, dict):
        raise TranscriptError("the usage block is not an object")
    uncached, written, read = (_counted(usage.get(key, 0), key) for key in USAGE_KEYS)
    return uncached, written, read


def usage_counts(record: Any) -> dict[str, int] | None:
    """The counts a record states, keyed by their transcript field, or None.

    None is a record that carries no usage. Only the fields the record actually
    states are returned: a field it omitted is not a zero, and a later copy of
    the same response may supply it. The host splits a cache write by its
    lifetime in a nested block, and a count that is not a count or a split that
    is not an object is damage. Whether the lifetime split agrees with the write
    total is the provider's question, answered when the response is priced.
    """
    if not isinstance(record, dict):
        raise TranscriptError("the record is not an object")
    if record.get("type") != "assistant":
        return None
    message = record.get("message")
    if message is None:
        return None
    if not isinstance(message, dict):
        raise TranscriptError("the message is not an object")
    usage = message.get("usage")
    if usage is None:
        return None
    if not isinstance(usage, dict):
        raise TranscriptError("the usage block is not an object")
    counts = {key: _counted(usage[key], key) for key in TOKEN_KEYS if key in usage}
    split = usage.get("cache_creation")
    if split is not None:
        if not isinstance(split, dict):
            raise TranscriptError("the cache write split is not an object")
        _counted(split.get(LONG_LIVED_KEY, 0), LONG_LIVED_KEY)
    return counts


MEASUREMENTS = {
    "input_tokens": "inputTokens",
    "cache_creation_input_tokens": "cacheCreationTokens",
    "cache_read_input_tokens": "cacheReadTokens",
    "output_tokens": "outputTokens",
}
# One copy of a response: the counts it states, the model it names, the host's
# write-lifetime split, and the request's timestamp.
UsageCopy = tuple[dict[str, int], str | None, Any, float | None]


def settle_copies(copies: list[UsageCopy]) -> tuple[dict[str, int], str | None, list[str]]:
    """Fill absent fields from other copies, keeping any disagreement explicit."""
    complete = any(all(key in usage for key in USAGE_KEYS) for usage, _, _, _ in copies)
    counts: dict[str, int] = {}
    problems: list[str] = []
    for key in MEASUREMENTS:
        values = {usage[key] for usage, _, _, _ in copies if key in usage}
        if len(values) == 1:
            counts[key] = values.pop()
        elif values:
            problems.append(f"conflicting {key}")
        elif key in USAGE_KEYS:
            problems.append(f"{key} not recorded")
    models = {model for _, model, _, _ in copies if model is not None}
    if len(models) > 1:
        problems.append("conflicting model")
    if not complete and not problems:
        problems.append("no complete usage copy")
    return counts, models.pop() if len(models) == 1 else None, problems


def split_hour(copies: list[UsageCopy], written: int,
               provider: str) -> tuple[int | None, list[str], int]:
    """The long-lived writes one response records, and each copy that failed.

    The host writes one response as a record per content block, and a later
    block may carry the corrected lifetime a damaged one did not. The first
    split the provider accepts prices the response. A copy whose split the host
    damaged is counted as damage, and a well-formed split whose lifetime is
    unpublished leaves the response unpriced rather than damaged.
    """
    hour = None
    reasons: list[str] = []
    damaged = 0
    conflict = False
    for _, _, split, _ in copies:
        try:
            candidate = long_write_tokens(split, written, provider)
        except RateError as exc:
            if provider != "openai" and damaged_host_split(split, written):
                damaged += 1
            else:
                reasons.append(str(exc))
            continue
        if conflict:
            continue
        if hour is None:
            hour = candidate
        elif hour != candidate:
            # Two copies accept a split but disagree about it, so the response
            # has no trustworthy lifetime and cannot be priced. Clearing the
            # hour is what makes the caller withhold the saving.
            hour = None
            conflict = True
            reasons.append("conflicting cache write lifetime split")
    return hour, reasons, damaged


def read_bounded(path: Path, max_bytes: int) -> tuple[bytes, bool]:
    """The bytes of a file, and whether the limit cut the read short."""
    with path.open("rb") as handle:
        data = handle.read(max_bytes + 1)
    return data[:max_bytes], len(data) > max_bytes


def damaged_host_split(split: Any, written: int) -> bool:
    """Damage in the host's original one-hour field, independent of its price."""
    if split is None:
        return False
    if not isinstance(split, dict):
        return True
    hour = split.get("ephemeral_1h_input_tokens", 0)
    return type(hour) is not int or not 0 <= hour <= written


def scan(data: bytes, truncated: bool, model_id: str | None, prices: Mapping[str, Any]) -> dict[str, Any]:
    """Count each request once and price it at its own model and prompt length."""
    lines = data.split(b"\n")
    if truncated and lines:
        # A cut read ends mid-record. Dropping the partial line keeps a damaged
        # count out of the sum, and the truncation is named by the caller.
        lines = lines[:-1]
    damaged = 0
    keys = price_families(prices)
    session_family = family_of(model_id, keys)
    used_families: set[str] = set()
    input_rates: set[float] = set()
    dollars = token_equivalent = 0.0
    priced = convertible = True
    refusal = None
    # The host writes one response as a record per content block, each carrying
    # the response's whole usage. Counting records counts a response once per
    # block, so a response is counted once, by its identifier, and its copies
    # are settled together.
    responses: dict[str | int, list[UsageCopy]] = {}
    for index, raw in enumerate(lines):
        if not raw.strip():
            continue
        try:
            record = json.loads(raw)
            usage = usage_of(record)
            counts = usage_counts(record)
        except (TranscriptError, UnicodeDecodeError, json.JSONDecodeError):
            # A transcript is written while it is read, so a damaged record is
            # expected and counted rather than treated as the end of the file.
            damaged += 1
            continue
        if usage is None:
            continue
        message = record["message"]
        model = message.get("model")
        if model == PLACEHOLDER_MODEL or (not any(usage) and not message["usage"].get("output_tokens")):
            continue
        identifier = message_id(record)
        if model is not None and (not isinstance(model, str) or not model.strip()):
            model = ""
        split = message["usage"].get("cache_creation")
        responses.setdefault(identifier if identifier is not None else index, []).append(
            (counts, model, split, _seconds(record.get("timestamp"))))

    totals: dict[str, int] = {}
    incomplete: list[str] = []
    inputs_complete = True
    records = 0
    long_lived_total = 0
    for identifier, copies in responses.items():
        usage, model, problems = settle_copies(copies)
        can_price = not problems
        inputs_complete = inputs_complete and all(key in usage for key in USAGE_KEYS)
        # Output is reported but is not an input to cache savings. A missing
        # output count leaves the savings measurable when all inputs agree.
        if not any("output_tokens" in copy for copy, _, _, _ in copies):
            problems.append("output_tokens not recorded")
        if problems:
            incomplete.append(f"response {identifier}: " + ", ".join(problems))
        if not can_price:
            priced = False

        counted = True
        hour = None
        family = "other"
        stamp = next((copy_stamp for _, _, _, copy_stamp in copies if copy_stamp is not None), None)
        if can_price and model != "":
            uncached, written, read = (usage[key] for key in USAGE_KEYS)
            try:
                family = family_of(model, keys) if model is not None else session_family
                key = price_key(family, uncached + written + read, prices)
                provider = write_provider(prices, key, model or model_id)
            except RateError as exc:
                refusal = str(exc)
                name = model if isinstance(model, str) and model else model_id or family
                if name not in refusal:
                    refusal = f"{name}: {refusal}"
                priced = False
            else:
                hour, reasons, copies_damaged = split_hour(copies, written, provider)
                damaged += copies_damaged
                if hour is None and reasons:
                    # A well-formed split whose lifetime has no price: the
                    # response is counted, and its saving is not.
                    priced = False
                    refusal = refusal or f"{model or model_id or family}: {reasons[0]}"
                elif hour is None and copies_damaged:
                    # Every copy carried a damaged lifetime split: the host
                    # never measured this response, so it is not counted.
                    counted = False
        elif can_price:
            # A model that is not a name cannot be priced, and it must not
            # borrow the session's model instead.
            used_families.add("other")
            priced = False

        if not counted:
            continue
        records += 1
        for key, count in usage.items():
            totals[key] = totals.get(key, 0) + count
        if not can_price or model == "" or hour is None:
            continue
        used_families.add(family)
        long_lived_total += hour
        try:
            rates = rates_for(family, prices, uncached + written + read, stamp=stamp,
                              short_writes=written > hour, long_writes=hour > 0, provider=provider)
        except RateError as exc:
            refusal = str(exc)
            name = model if isinstance(model, str) and model else model_id or family
            if name not in refusal:
                refusal = f"{name}: {refusal}"
            priced = False
            continue
        if rates is None:
            refusal = refusal or f"{model or model_id}: no published token price"
            priced = False
            continue
        input_rates.add(rates["input"])
        saving = saved_usd(written - hour, hour, read, rates)
        dollars += saving
        if rates["input"] > 0:
            token_equivalent += saving * 1_000_000 / rates["input"]
        else:
            convertible = False
    result: dict[str, Any] = {"records": records, "damagedRecords": damaged}
    for key, field in MEASUREMENTS.items():
        result[field] = totals.get(key) if records else 0
    result["cacheWrite1hTokens"] = long_lived_total if records else 0
    if incomplete:
        result["incomplete"] = incomplete
    if inputs_complete:
        result["rawTokens"] = sum(totals.get(key, 0) for key in USAGE_KEYS)
    if not records:
        used_families.add(session_family)
        try:
            rates = rates_for(session_family, prices, short_writes=False, long_writes=False)
        except RateError as exc:
            refusal = str(exc)
            rates = None
        priced = rates is not None
        if rates is not None:
            input_rates.add(rates["input"])
    if len(used_families) == 1:
        result["priceFamily"] = next(iter(used_families))
    if not priced:
        if refusal:
            result["reason"] = refusal
        result["prices"] = "absent"
        return result
    if len(input_rates) == 1:
        result["pricePerMTok"] = next(iter(input_rates))
    if records:
        result["savedUsd"] = round(dollars, 4)
        if convertible:
            result["savedTokens"] = round(token_equivalent)
    return result


def read_transcript(path: str | Path | None, *, max_bytes: int, model_id: str | None,
                    prices: Mapping[str, Any]) -> dict[str, Any]:
    """This session's economics, or the state that says why there are none.

    `prices` is the `sources.agents` group: the family rates and the cache
    write multipliers the agent cards price a session at.
    """
    if max_bytes < 1:
        return {"state": STATE_FAILED, "reason": "the byte limit must be positive"}
    if not path:
        return {"state": STATE_UNAVAILABLE, "reason": "the host named no transcript"}
    target = Path(path).expanduser()
    if not target.is_file():
        return {"state": STATE_UNAVAILABLE, "reason": "the transcript is not there",
                "path": str(target)}
    try:
        data, truncated = read_bounded(target, max_bytes)
    except OSError as error:
        return {"state": STATE_FAILED, "reason": type(error).__name__, "path": str(target)}
    if not data.strip():
        return {"state": STATE_EMPTY, "reason": "the transcript holds no records",
                "path": str(target), "bytes": len(data), "truncated": False}
    totals = scan(data, truncated, model_id, prices)
    document: dict[str, Any] = {
        "state": STATE_READY if totals["records"] else STATE_EMPTY,
        "path": str(target),
        "bytes": len(data),
        "truncated": truncated,
    }
    document.update(totals)
    if truncated:
        document["reason"] = f"the transcript is longer than {max_bytes} bytes"
    if totals["records"] == 0 and totals["damagedRecords"]:
        document["reason"] = "no record in the transcript could be read"
    return document


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sum a session transcript's economics")
    parser.add_argument("--config", default=None)
    parser.add_argument("--path", default=None, help="the transcript to read")
    parser.add_argument("--model", default=None, help="the model identifier the session runs")
    parser.add_argument("--max-bytes", type=int, default=None)
    parser.add_argument("--pretty", action="store_true")
    args = parser.parse_args(argv)
    try:
        config = load_config(args.config)
    except ConfigError as refusal:
        json.dump({"configErrors": refusal.errors}, sys.stdout, indent=2)
        sys.stdout.write("\n")
        return 2
    limit = args.max_bytes if args.max_bytes is not None else config["limits"]["hostPayloadBytes"]
    prices, _ = priced(config, time.time())
    document = read_transcript(args.path, max_bytes=limit, model_id=args.model, prices=prices)
    json.dump(document, sys.stdout, indent=2 if args.pretty else None, sort_keys=False)
    sys.stdout.write("\n")
    return 0 if document["state"] == STATE_READY else 1


if __name__ == "__main__":
    raise SystemExit(main())
