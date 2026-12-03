"""Read Codex usage linked to tool calls in one Claude session."""

from __future__ import annotations

from collections import defaultdict, deque
from contextlib import contextmanager
from datetime import datetime
from itertools import islice
import json
import os
from pathlib import Path
import re
import stat
from typing import Any, Iterable, Mapping

from readers.runtime import printable, valid_job_id
from readers.shell_launch import recognize


MISSING = "usage not recorded for this session"
TOKEN_FIELDS = {"newInput": "input_tokens", "cacheRead": "cached_input_tokens",
                "cacheWrite": "cache_write_input_tokens", "output": "output_tokens",
                "reasoning": "reasoning_output_tokens", "total": "total_tokens"}


def _object(value):
    return value if isinstance(value, dict) else {}


def _identifier(value):
    return value if valid_job_id(value) else None


def _result_bodies(content):
    """Decode the transport record once. Its result and content fields are the answer."""
    envelope = _object(content)
    if envelope.get("isError") is True:
        return
    if isinstance(envelope.get("content"), list) and "structuredContent" not in envelope:
        content = envelope["content"]
    parts = content if isinstance(content, list) else [content]
    for part in parts:
        if _object(part).get("type") == "text":
            part = part.get("text")
        if isinstance(part, str):
            try:
                part = json.loads(part)
            except (ValueError, RecursionError):
                continue
        body = _object(part)
        if body.get("isError") is not True:
            yield body
            if isinstance(body.get("structuredContent"), dict):
                yield body["structuredContent"]


def _codex_target(name, args):
    """Resolve the Codex method and its arguments for either tool-call envelope."""
    if name in ("mcp__mcp-broker__broker_call_tool", "mcp__mcp_broker__broker_call_tool"):
        name = printable(args.get("name"))
        args = _object(args.get("arguments"))
    elif name.startswith("mcp__codex__"):
        name = "codex." + name.removeprefix("mcp__codex__").replace("_", "-")
    return (name if name == "codex" or name.startswith("codex.") else ""), args


def _links(records, problems):
    calls, threads, operations = {}, defaultdict(set), defaultdict(set)
    for record in records:
        message = _object(_object(record).get("message"))
        blocks = message.get("content")
        if not isinstance(blocks, list):
            continue
        owner = (_identifier(record.get("sessionId")), _identifier(record.get("agentId")))
        for block in blocks:
            block = _object(block)
            kind = block.get("type")
            if kind == "tool_result" and message.get("role", record.get("type")) == "user":
                identifier = _identifier(block.get("tool_use_id"))
                if identifier and not block.get("is_error"):
                    for body in _result_bodies(block.get("content")):
                        for key in ("threadId", "thread_id"):
                            if thread := _identifier(body.get(key)):
                                threads[owner, identifier].add(thread)
                        operation = body.get("operation_id")
                        if isinstance(operation, str) and operation:
                            operations[owner, identifier].add(operation)
            if kind != "tool_use" or message.get("role", record.get("type")) != "assistant":
                continue
            name = printable(block.get("name")).lower()
            args = _object(block.get("input"))
            target, tool_args = _codex_target(name, args)
            direct = bool(target)
            shell = False
            if name in ("bash", "shell", "powershell"):
                launch = recognize(args.get("command"), "codex", powershell=name == "powershell")
                shell = bool(launch.arguments)
                if launch.incomplete:
                    problems.add(launch.incomplete)
            if direct or shell:
                identifier = _identifier(block.get("id"))
                key = (owner, identifier or f"unnamed:{len(calls)}")
                calls[key] = (direct, target)
                if direct:
                    operation = tool_args.get("operation_id")
                    if isinstance(operation, str) and operation:
                        operations[key].add(operation)
    return _group_links(calls, threads, operations)


def _group_links(calls, threads, operations):
    by_invocation, observed = defaultdict(set), {}
    for key, (direct, target) in calls.items():
        owner, identifier = key
        call = ":".join(["tool", *(value for value in owner if value), identifier])
        run = call
        linked = threads[key] if direct else ()
        poll = target in ("codex.task-status", "codex.task-result", "codex.close-task")
        if direct:
            ids = operations[key]
            if len(ids) == 1:
                run = "operation:" + next(iter(ids))
            elif len(ids) > 1:
                # Conflicting input/result identities cannot link a start to a thread.
                linked = ()
        if not poll or linked:
            observed.setdefault(run, call)
        by_invocation[run].update(linked)
    roots, unknown = {}, []
    for run, ids in by_invocation.items():
        if len(ids) == 1:
            roots[next(iter(ids))] = None
        elif run in observed:
            unknown.append(observed[run])
    return roots, unknown


ROLLOUT_NAME = "rollout-*.jsonl"
ENTRY_LIMIT = "rollout directory entry limit reached"


def _walk(root, max_files, problems, scan=os.scandir, *, dated: bool):
    """Bound entries visited across the whole tree, including unrelated names.

    A dated walk reads only the year, month and day folders Codex writes. An
    undated walk also finds a rollout directly under the folder, and descends
    into any folder of the tree, so the statusline's newest-rollout read keeps
    its reach while spending no more entries than the bound allows.
    """
    # Allow date directories and filename hints without charging a content read.
    remaining = 16 * max_files

    def visit(folder, level):
        nonlocal remaining
        if remaining == 0:
            problems.add(ENTRY_LIMIT)
            return
        try:
            with scan(folder) as listing:
                entries = [Path(entry.path) for entry in islice(listing, remaining)]
                remaining -= len(entries)
                if remaining == 0 and next(listing, None) is not None:
                    problems.add(ENTRY_LIMIT)
        except OSError:
            problems.add("rollout directory unreadable")
            return
        for entry in sorted(entries, reverse=True):
            if entry.match(ROLLOUT_NAME) and (not dated or level == 3):
                yield entry
                continue
            if level >= 3:
                continue
            if dated and not re.fullmatch(r"[0-9]{4}" if level == 0 else r"[0-9]{2}",
                                          entry.name):
                continue
            try:
                if entry.is_symlink() or entry.resolve() != entry:
                    problems.add("linked rollout directory refused")
                elif entry.is_dir():
                    yield from visit(entry, level + 1)
            except (OSError, RuntimeError):
                problems.add("rollout directory unreadable")

    yield from visit(root, 0)


def _candidates(root, max_files, problems, scan=os.scandir):
    """Bound entries visited across the whole tree, including unrelated names."""
    yield from _walk(root, max_files, problems, scan, dated=True)


def rollout_files(root, max_files, problems, scan=os.scandir):
    """Rollout files the entry bound admits, newest names first."""
    yield from _walk(root, max_files, problems, scan, dated=False)


@contextmanager
def _open(path, root):
    if path.resolve(strict=True) != path or not path.is_relative_to(root):
        raise OSError("outside configured root")
    flags = os.O_RDONLY
    for flag in ("O_NOFOLLOW", "O_NONBLOCK", "O_BINARY"):
        flags |= getattr(os, flag, 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise OSError("not a regular file")
        yield stream


def _header(raw):
    record = json.loads(raw)
    if _object(record).get("type") != "session_meta":
        return {}
    return _object(record.get("payload"))


_ROLLOUT_STAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-")


def _search_order(root, roots, max_files, problems):
    """Find linked filenames first. Only their date range needs a descendant scan."""
    linked, others = [], []
    for path in _candidates(root, max_files, problems):
        name = path.stem.removeprefix("rollout-")
        stamp = _ROLLOUT_STAMP.match(name)
        thread = name[stamp.end():] if stamp else name
        date = (path.parent, stamp.group() if stamp else "")
        if thread in roots:
            linked.append((path, date, thread))
        else:
            others.append((path, date))
    if not linked:
        return
    for path, _, thread in linked:
        yield path, thread
    earliest = min(date for _, date, _ in linked)
    # _candidates already walks the date folders and timestamped filenames newest first.
    for path, date in others:
        if date >= earliest:
            yield path, None


def _index(root, roots, max_files, max_bytes, problems):
    files, children = {}, defaultdict(list)
    inspected = 0
    for path, expected in _search_order(root, roots, max_files, problems):
        if inspected >= max_files:
            problems.add("rollout file limit reached")
            break
        try:
            with _open(path, root) as stream:
                line = stream.readline(max_bytes + 1)
                inspected += 1
            if len(line) > max_bytes:
                problems.add("rollout metadata exceeds byte limit")
                continue
            meta = _header(line)
        except (OSError, RuntimeError, ValueError):
            problems.add("unreadable or malformed linked rollout" if expected
                         else "unreadable or malformed rollout metadata")
            continue
        thread = _identifier(meta.get("id"))
        if not thread:
            problems.add("rollout thread identity missing")
            continue
        if (expected or thread in roots) and thread != expected:
            problems.add("rollout filename and thread identity disagree")
            continue
        if thread in files:
            files[thread] = None
            problems.add("duplicate rollout thread identity")
            continue
        spawn = _object(_object(_object(meta.get("source")).get("subagent")).get("thread_spawn"))
        parent = _identifier(meta.get("parent_thread_id", spawn.get("parent_thread_id")))
        role = printable(meta.get("agent_role", spawn.get("agent_role"))) or None
        files[thread] = (path, role)
        if parent:
            children[parent].append(thread)
    return files, children


def _run(thread, model=None, role=None):
    return {"runId": thread, "model": model, "role": role, "calls": None,
            "perRequest": False, "requests": []}


def _count(value):
    return value if type(value) is int and value >= 0 else None


def _request(usage, identifier, stamp):
    counts = {key: _count(usage.get(field)) for key, field in TOKEN_FIELDS.items()}
    inclusive, cached, written = counts["newInput"], counts["cacheRead"], counts["cacheWrite"]
    counts["newInput"] = None
    if inclusive is not None and cached is not None:
        remaining = inclusive - cached - (written or 0)
        if remaining >= 0 and ("cache_write_input_tokens" not in usage or written is not None):
            counts["newInput"] = remaining
        elif remaining < 0:
            counts["cacheRead"] = None
    epoch = None
    if isinstance(stamp, str):
        try:
            moment = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
            if moment.tzinfo:
                epoch = moment.timestamp()
        except (OSError, OverflowError, ValueError):
            pass
    return {"requestId": identifier, **counts, "atEpoch": epoch}


def _events(data, thread, problems):
    lines = iter(data.split(b"\n"))
    meta = _header(next(lines))
    if meta.get("id") != thread:
        raise ValueError("rollout identity changed")
    boundary = _count(meta.get("subagent_history_start_ordinal"))
    for line in lines:
        if not line.strip():
            continue
        try:
            event = json.loads(line)
            if not isinstance(event, dict):
                raise ValueError("invalid record")
        except (ValueError, RecursionError):
            problems.add("malformed rollout record")
            continue
        ordinal = _count(event.get("ordinal"))
        if boundary is not None and ordinal is not None and ordinal < boundary:
            continue
        yield event


def _merge_usage(previous, usage, problems):
    for field in TOKEN_FIELDS.values():
        count = _count(usage.get(field))
        if count is None:
            continue
        if field not in previous:
            previous[field] = count
        elif previous[field] != count:
            previous[field] = None
            problems.add("conflicting measurements for one response")


def _check_total(total, requests, problems):
    for field in TOKEN_FIELDS:
        figures = [request[field] for request in requests]
        if total[field] is not None and all(n is not None for n in figures):
            if total[field] > sum(figures):
                problems.add("cumulative usage exceeds recorded responses")
                return


def _measure(data, thread, role, problems):
    models, responses, turn_totals, anonymous = {}, {}, {}, {}
    current = thread_total = None
    observations, foreign_turns = [], set()
    for event in _events(data, thread, problems):
        p = _object(event.get("payload"))
        turn = _identifier(p.get("turn_id"))
        if p.get("thread_id", thread) != thread:
            if turn:
                foreign_turns.add(turn)
            continue
        if event.get("type") == "turn_context":
            current = printable(p.get("model")) or None
            if turn:
                models[turn] = current
        elif event.get("type") == "token_usage_record":
            observations.append((turn, current, p, event.get("timestamp")))

    for turn, current, p, stamp in observations:
        model = models.get(turn) if turn else current
        identifier = _identifier(p.get("response_id"))
        usage = _object(p.get("usage"))
        if identifier and (usage or "usage" in p):
            _, _, _, previous = responses.setdefault(identifier, (turn, model, stamp, {}))
            _merge_usage(previous, usage, problems)
        if _object(p.get("thread_token_usage")):
            thread_total = _request(p["thread_token_usage"], None, stamp)
        if turn and _object(p.get("turn_token_usage")):
            turn_totals[turn] = (model, _request(p["turn_token_usage"], None, stamp))
        if usage and not identifier:
            item = _request(usage, None, stamp)
            if turn in anonymous and anonymous[turn][1] != item:
                problems.add("usage without a response identity")
            anonymous[turn] = (model, item)
        if not any((usage, p.get("thread_token_usage"), p.get("turn_token_usage"))):
            problems.add("request usage not recorded")

    by_turn = defaultdict(list)
    for identifier, (turn, model, stamp, counts) in responses.items():
        by_turn[turn].append((model, _request(counts, identifier, stamp)))
    for turn, (model, total) in turn_totals.items():
        if turn in by_turn:
            _check_total(total, [req for _, req in by_turn[turn]], problems)
        else:
            by_turn[turn].append((model, total))
    for turn, item in anonymous.items():
        if turn is None and not by_turn and thread_total is not None:
            continue  # Only the thread checkpoint has an attributable scope.
        if turn not in by_turn:
            by_turn[turn].append(item)
        elif turn not in turn_totals:
            problems.add("usage without a response identity")
    values = [item for group in by_turn.values() for item in group]
    known_models = {model for turn, model in models.items() if turn not in foreign_turns}
    if thread_total is not None:
        if values:
            _check_total(thread_total, [req for _, req in values], problems)
        else:
            model = next(iter(known_models)) if len(known_models) == 1 else None
            values.append((model, thread_total))

    rows = {}
    for model, request in values:
        row = rows.setdefault(model, _run(thread, model, role))
        row["requests"].append(request)
        if model is None:
            problems.add("model not recorded")
        if any(request[key] is None for key in ("newInput", "cacheRead", "output")):
            problems.add("token counts incomplete")
    for row in rows.values():
        row["perRequest"] = all(r["requestId"] is not None for r in row["requests"])
        if row["perRequest"]:
            row["calls"] = len(row["requests"])
    if not rows:
        problems.add(MISSING)
        return [_run(thread, model, role) for model in dict.fromkeys(models.values()) or [current]]
    for turn, model in models.items():
        if turn in foreign_turns or turn in by_turn:
            continue
        if not by_turn and thread_total is not None and len(known_models) == 1:
            continue  # The whole thread used this model, so its subtotal is known.
        problems.add(MISSING)
        row = rows.setdefault(model, _run(thread, model, role))
        row["perRequest"] = False
        row["calls"] = None
    return list(rows.values())


def read_codex_usage(parent_records: Iterable[dict], sessions_dir: str | Path | None,
                     limits: Mapping[str, int]) -> dict[str, Any]:
    """Read at most sessionUsageFiles rollouts, each bounded by agentTranscriptBytes."""
    max_files, max_bytes = limits["sessionUsageFiles"], limits["agentTranscriptBytes"]
    if any(type(n) is not int or n <= 0 for n in (max_files, max_bytes)):
        raise ValueError("Codex usage limits must be positive integers")
    problems = set()
    roots, unknown = _links(parent_records, problems)
    if unknown:
        problems.add(MISSING)
    runs = [_run(identifier) for identifier in unknown]
    state, reason = "ready", None
    try:
        root = Path(sessions_dir).resolve(strict=True) if sessions_dir else None
        if root is None:
            state, reason = "unconfigured", "Codex sessions directory unconfigured"
        else:
            with os.scandir(root):
                pass
    except (OSError, RuntimeError):
        state, reason = "unavailable", "Codex sessions directory unavailable"

    if reason:
        problems.add(reason)
        runs.extend(_run(thread) for thread in roots)
    elif roots:
        files, children = _index(root, roots, max_files, max_bytes, problems)
        pending, visited = deque(roots), set()
        healthy = False
        while pending:
            thread = pending.popleft()
            if thread in visited:
                continue
            visited.add(thread)
            entry = files.get(thread)
            if entry is None:
                runs.append(_run(thread))
                problems.add(MISSING)
                # A missing intermediate file need not hide an explicitly linked child.
                if thread not in files:
                    pending.extend(children[thread])
                continue
            pending.extend(children[thread])
            path, role = entry
            try:
                with _open(path, root) as stream:
                    data = stream.read(max_bytes + 1)
                if len(data) > max_bytes:
                    problems.add("rollout byte limit reached")
                    data = data[:max_bytes].rpartition(b"\n")[0]
                runs.extend(_measure(data, thread, role, problems))
                healthy = True
            except (OSError, RuntimeError, ValueError):
                problems.add("unreadable or malformed linked rollout")
                runs.append(_run(thread, role=role))
        if not healthy and any("malformed" in p or "unreadable" in p for p in problems):
            state = "failed"
    elif not unknown:
        state = "unavailable" if problems else "empty"
    incomplete = sorted(problems)
    return {"provider": "codex", "state": state, "reason": reason or next(iter(incomplete), None),
            "incomplete": incomplete, "runs": runs}
