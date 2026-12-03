#!/usr/bin/env python3
"""The pacer reader: the machine's run slots, read through pacer's own status.

Pacer gives a heavy run (a test suite, a mutation run, a build) one of a fixed
number of machine-wide slots, and a caller waits for one when all are taken.
Whether a slot is taken is decided by the lock pacer holds on it, so this
reader never looks at the locks itself: it runs the configured command with
`status --json` and reports what pacer says. The answer is someone else's
output, so it is bounded in time and bytes, every field is checked, and text
is cut before it is drawn.

A held slot can also be wedged: the run it holds is gone, stopped, or has stood
past what it declared. The status alone cannot say that, so while any slot is
held this reader also runs the same command with `watch --json`, which
classifies each held slot as finished, healthy, suspect or wedge and exits 1
when it saw anything suspect. That exit is an answer, and its reading is
attached to the slot. The look is an extra: a pacer too old to have the
command, one that fails, overruns or prints something else leaves the status
reading exactly as it was, because a missing liveness read is not a failed
section.

Pacer's first version records neither the callers waiting for a slot nor the
runs that finished in its status. A field it did not send is reported as None,
never as an empty list: nobody waiting and nobody counted are different
answers.

Pacer's watch command updates its watchdog state file. An explicit
`--set on|off` runs the same command with `on` or `off` and reads status again.

Run with: python3 plugins/llm-fleet/readers/pacer.py --config <path>
"""

from __future__ import annotations

import argparse
from datetime import datetime
from pathlib import Path
from queue import Empty, Queue
import json
import os
import subprocess
import sys
from threading import Lock, Thread
import time
from typing import Any, BinaryIO, Mapping

if __package__ in (None, ""):
    import plugin_root  # noqa: F401  (puts the plugin root on the import path)

from config.loader import ConfigError, load_config
from readers.custom import run_bounded_json
from readers.load import project_of, working_directories
from readers.runtime import child_environment, cut, resolve_command

SOURCE = "pacer"
STATUS = ("status", "--json")
# The watchdog's own reading of each held slot, asked for only while a slot is
# held. It exits 1 when it saw anything suspect, and that report is its answer.
WATCH = ("watch", "--json")
WATCH_ACCEPTED = (0, 1)
# The four ways the watchdog classifies a held slot. A word outside these is
# another tool's, and grounding a row on it would say a state it never did.
WATCH_STATES = frozenset({"finished", "healthy", "suspect", "wedge"})
# How pacer says where its switch's answer came from.
SWITCH_SOURCES = frozenset({"missing", "file", "corrupt", "env"})
# A slot list longer than this is not a machine's slots; it is drawn as failed.
MAX_SLOTS = 64
MAX_RUNS = 50
MAX_WAITING = 50
MAX_OUTSIDE = 64
# The most of a refused switch's own words read before they are cut.
SAID_BYTES = 4096
# How long the one call that reads a slot's folder is given. It answers from the
# kernel's process table, so a call that takes longer is a machine in trouble.
ROOT_SECONDS = 3.0
# A stalled mount can hold a filesystem call past a read's deadline. The first
# read installs its lock, shared by every subsequent read in this process.
_PROJECT_LOCKS = {}


def _source(config: Mapping[str, Any]) -> Mapping[str, Any]:
    sources = config.get("sources")
    declared = sources.get(SOURCE) if isinstance(sources, Mapping) else None
    return declared if isinstance(declared, Mapping) else {}


def _empty(state: str, reason: str | None = None) -> dict[str, Any]:
    """A document with nothing read, and the reason when there is one to give."""
    errors = [{"source": SOURCE, "reason": reason}] if reason else []
    return {"state": state, "enabled": None, "switchSource": None, "reason": None,
            "version": None, "slotCount": None, "workersPerRun": None, "qos": None,
            "nice": None, "slots": [], "waiting": None, "recent": None, "outside": None,
            "outsideCount": None, "outsideCpu": None, "outsideRssKb": None, "errors": errors}


def _count(value: Any) -> int | None:
    """A non-negative whole number, or None for anything else."""
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value


def _whole(value: Any) -> int | None:
    """A whole number, a negative one included, or None for anything else.

    Pacer's nice value is signed: a negative one raises priority, and reading it
    as a count would drop it.
    """
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def _seconds(value: Any) -> float | None:
    """A finite, non-negative number of seconds, or None."""
    if (isinstance(value, bool) or not isinstance(value, (int, float))
            or not 0 <= value <= sys.float_info.max):
        return None
    return float(value)


def _moment(value: Any) -> float | None:
    """An ISO 8601 time that states its zone, as epoch seconds, or None.

    A time with no zone would be read as this machine's local time, which is a
    guess at what the writer meant, so it is refused rather than placed.
    """
    if not isinstance(value, str):
        return None
    try:
        moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return moment.timestamp() if moment.tzinfo is not None else None
    except (OverflowError, OSError, ValueError):
        # A moment the parser or the platform cannot place is no time at all,
        # and a reader must not crash on a figure the tool itself wrote.
        return None


def _roots(document: Mapping[str, Any], environment: Mapping[str, str],
           seconds: float = ROOT_SECONDS, *, max_bytes: int) -> dict[int, Path]:
    """The folder each busy slot's run started in, by pid.

    Pacer publishes the folder's name only, so the folder is read from the
    process itself, one bounded lsof call for every pid at once, through the
    same reader the load section uses. A holder pacer already names a folder
    for is taken as written. A platform without lsof answers nothing, and a
    slot then shows no project rather than a guess. `seconds` is the bound on
    that one call; the default is the kernel-lookup bound production uses, and
    a test on a loaded machine may give it more room.
    """
    held: dict[int, Path] = {}
    wanted: list[int] = []
    for entry in document.get("slots") or []:
        if not isinstance(entry, Mapping):
            continue
        holder = entry.get("holder") if entry.get("busy") else None
        if not isinstance(holder, Mapping):
            continue
        pid = _count(holder.get("pid"))
        if pid is None:
            continue
        named = holder.get("cwd") or holder.get("root")
        if isinstance(named, str) and named.strip():
            held[pid] = Path(named.strip())
        else:
            wanted.append(pid)
    if wanted and seconds > 0:
        for pid, directory in working_directories(wanted, environment, seconds, max_bytes).items():
            held.setdefault(pid, directory)
    return held


def _project(pid: int | None, roots: Mapping[int, Path]) -> str | None:
    """The project a run's folder belongs to, and the folder's own name for a
    copy outside any repository, which is what a scratch build is."""
    directory = roots.get(pid) if pid is not None else None
    if directory is None:
        return None
    found = project_of(directory)
    if found is not None:
        return found[0]
    return directory.name or None


def _projects(roots: Mapping[int, Path], deadline: float) -> dict[int, str | None]:
    """Return the project names the filesystem supplied before the shared deadline."""
    if not roots or time.monotonic() >= deadline:
        return {}
    # Two simultaneous first reads both receive the lock setdefault kept.
    guard = _PROJECT_LOCKS.setdefault(SOURCE, Lock())
    if not guard.acquire(timeout=max(0, deadline - time.monotonic())):
        return {}
    answers: Queue[tuple[int, str | None]] = Queue()

    def probe() -> None:
        try:
            for pid in roots:
                if time.monotonic() >= deadline:
                    break
                try:
                    name = _project(pid, roots)
                except (OSError, ValueError, RuntimeError):
                    name = None
                answers.put((pid, name))
        finally:
            guard.release()

    try:
        Thread(target=probe, daemon=True).start()
    except RuntimeError:
        guard.release()
        return {}
    found = {}
    for _ in roots:
        try:
            pid, name = answers.get(timeout=max(0, deadline - time.monotonic()))
        except Empty:
            break
        found[pid] = name
    return found


def _slot(entry: Any, limit: int) -> dict[str, Any] | None:
    """One slot, or None when it carries no number or no busy flag.

    The holder is the text pacer wrote into the lock file, and the lock, not the
    text, says whether the slot is busy: a holder that cannot be read leaves the
    slot busy with nobody named.
    """
    if not isinstance(entry, Mapping):
        return None
    number = _count(entry.get("slot"))
    busy = entry.get("busy")
    if number is None or not isinstance(busy, bool):
        return None
    holder = entry.get("holder") if busy else None
    holder = holder if isinstance(holder, Mapping) else {}
    pid = _count(holder.get("pid"))
    return {"slot": number, "busy": busy, "pid": pid,
            "name": cut(entry.get("name"), limit),
            "repo": cut(holder.get("repo"), limit),
            "project": None,
            "startedAt": _moment(holder.get("started_at"))}


def _waiting(value: Any, limit: int) -> list[dict[str, Any]] | None:
    """The callers waiting for a slot, or None when pacer did not say."""
    if not isinstance(value, list):
        return None
    callers = []
    for entry in value[:MAX_WAITING]:
        if not isinstance(entry, Mapping):
            continue
        since = _moment(entry.get("since"))
        if since is None:
            continue
        callers.append({"pid": _count(entry.get("pid")),
                        "repo": cut(entry.get("repo"), limit),
                        "since": since})
    return callers


def _recent(value: Any, limit: int, reason_limit: int) -> list[dict[str, Any]] | None:
    """The runs that finished, newest first, or None when pacer did not say.

    A record without its time or its exit code is dropped: an exit nobody wrote
    is not a pass, and a run with no time cannot be placed.
    """
    if not isinstance(value, list):
        return None
    runs = []
    for entry in value[:MAX_RUNS]:
        if not isinstance(entry, Mapping):
            continue
        at = _moment(entry.get("ts"))
        code = entry.get("exit")
        if at is None or isinstance(code, bool) or not isinstance(code, int):
            continue
        runs.append({"at": at, "repo": cut(entry.get("repo"), limit),
                     "waitSeconds": _seconds(entry.get("wait_s")),
                     "runSeconds": _seconds(entry.get("run_s")),
                     "exit": code, "slot": _count(entry.get("slot")),
                     "mode": cut(entry.get("mode"), 24),
                     "reason": cut(entry.get("reason"), reason_limit)})
    return runs


def _outside(value: Any, limit: int) -> list[dict[str, Any]] | None:
    """The heavy work running outside pacer's slots, or None when pacer did not say.

    Pacer reads these from the process table, so an entry it could not fill is
    left unnamed here rather than filled in: a process with no pattern is still
    a process, and its load is what the row is for.
    """
    if not isinstance(value, list):
        return None
    processes = []
    for entry in value[:MAX_OUTSIDE]:
        if not isinstance(entry, Mapping):
            continue
        processes.append({"pid": _count(entry.get("pid")),
                          "pattern": cut(entry.get("pattern"), limit),
                          "cpu": _seconds(entry.get("cpu")),
                          "rssKb": _count(entry.get("rss_kb"))})
    return processes


def parse_status(document: Any, limit: int, *, reason_limit: int) -> dict[str, Any]:
    """Pacer's status as the pane reads it, or a failed document naming what is wrong."""
    if not isinstance(document, Mapping):
        return _empty("failed", "the status is not an object")
    # A refused status is one object holding `error`, so its own words are the
    # reason: read as a status it would say only that the switch is missing.
    refused = document.get("error")
    if isinstance(refused, str) and refused.strip():
        return _empty("failed", cut(refused, reason_limit))
    enabled = document.get("enabled")
    if not isinstance(enabled, bool):
        return _empty("failed", "the status has no enabled switch")
    settings = document.get("config")
    settings = settings if isinstance(settings, Mapping) else {}
    count = _count(settings.get("slots"))
    if count is None:
        return _empty("failed", "the status names no number of slots")
    listed = document.get("slots")
    if not isinstance(listed, list) or len(listed) > MAX_SLOTS:
        return _empty("failed", "the status has no slots list")
    slots = [slot for slot in (_slot(entry, limit) for entry in listed)
             if slot is not None]
    # A slot dropped or never listed would be counted as free in "N of M busy".
    if len(slots) != len(listed):
        return _empty("failed", "the status has a slot the pane cannot read")
    numbers = [slot["slot"] for slot in slots]
    # A number repeated would draw one slot twice, and one past any machine's
    # slots is not a slot at all.
    if len(set(numbers)) != len(numbers) or any(number >= MAX_SLOTS for number in numbers):
        return _empty("failed", "the status has a slot the pane cannot read")
    # Pacer lists every slot file on disk, and `config set slots` can shrink
    # the pool while runs still hold the slots above it (pacer's own
    # slot_numbers). A listing longer than the pool is that real state, so it
    # is read and drawn; a pool slot missing from it would be counted as free.
    inside = sum(1 for number in numbers if number < count)
    if inside < count:
        return _empty("failed", "the status lists {0} of {1} slots".format(inside, count))
    source = document.get("source")
    if not isinstance(source, str):
        source = None
    version = document.get("version")
    return {
        "state": "ready", "enabled": enabled,
        "switchSource": source if source in SWITCH_SOURCES else None,
        "reason": cut(document.get("reason"), reason_limit),
        "version": _count(version),
        "slotCount": count,
        "workersPerRun": _count(settings.get("workers_per_run")),
        "qos": cut(settings.get("qos"), 24),
        "nice": _whole(settings.get("nice")),
        "slots": sorted(slots, key=lambda slot: slot["slot"]),
        "waiting": _waiting(document.get("waiting"), limit),
        "recent": _recent(document.get("recent"), limit, reason_limit),
        "outside": _outside(document.get("outside"), reason_limit),
        "outsideCount": _count(document.get("outside_count")),
        "outsideCpu": _seconds(document.get("outside_cpu")),
        "outsideRssKb": _count(document.get("outside_rss_kb")),
        "errors": [],
    }


def parse_watch(document: Any, limit: int) -> dict[tuple[int, int, float], dict[str, Any]]:
    """The watchdog's readings by slot, holder PID, and holder start time.

    The look is an extra on top of the status, never the status itself, so a
    document that is not one is dropped rather than failing the section: a pacer
    from before the watchdog answers a usage error, and one that failed on the
    way prints something that is not this object. An entry without a number or
    with an unknown state or missing holder identity is dropped alone.
    """
    if not isinstance(document, Mapping):
        return {}
    listed = document.get("slots")
    if not isinstance(listed, list) or len(listed) > MAX_SLOTS:
        return {}
    readings: dict[tuple[int, int, float], dict[str, Any]] = {}
    for entry in listed:
        if not isinstance(entry, Mapping):
            continue
        number = _count(entry.get("slot"))
        state = entry.get("state")
        if number is None or not isinstance(state, str) or state not in WATCH_STATES:
            continue
        holder = entry.get("holder")
        if not isinstance(holder, Mapping):
            continue
        pid = _count(holder.get("pid"))
        started_at = _moment(holder.get("started_at"))
        if pid is None or started_at is None:
            continue
        readings[(number, pid, started_at)] = {
            "state": state, "reason": cut(entry.get("reason"), limit),
            "ageSeconds": _seconds(entry.get("age_s")),
            "unchangedSeconds": _seconds(entry.get("persisted_s")),
        }
    return readings


def attach_liveness(slots: list[dict[str, Any]], resolved: list[str],
                    child: Mapping[str, str], seconds: float, max_bytes: int,
                    limit: int) -> None:
    """Attach the watchdog's reading to each held slot it named, in place.

    Nothing is asked on a machine holding no slot: the answer would be a list of
    finished slots, which the pane draws just as it draws no liveness at all.
    Any failure of this look is silence, not an error, and it gets only what is
    left of the read's one time limit after the status answered.
    """
    if not any(slot["busy"] for slot in slots):
        return
    output, reason = run_bounded_json([*resolved, *WATCH], child, seconds, max_bytes,
                                      accepted=WATCH_ACCEPTED)
    if reason is not None:
        return
    readings = parse_watch(output, limit)
    for slot in slots:
        identity = (slot["slot"], slot["pid"], slot["startedAt"])
        reading = readings.get(identity)
        if reading is not None:
            slot["liveness"] = reading


def _command(config: Mapping[str, Any], environ: Mapping[str, str]
             ) -> tuple[list[str] | None, dict[str, Any] | None]:
    """The resolved command, or the document that says why there is none to run."""
    declared = _source(config)
    if declared.get("enabled") is False or declared.get("state") == "disabled":
        return None, _empty("disabled")
    command = declared.get("command")
    if not isinstance(command, list) or not command or not all(isinstance(word, str)
                                                               for word in command):
        return None, _empty("unconfigured")
    resolved = resolve_command(command, environ)
    if resolved is None:
        return None, _empty("unavailable", command[0] + " is not on PATH")
    return resolved, None


def _read_status(config: Mapping[str, Any], resolved: list[str], child: Mapping[str, str],
                 deadline: float, root_seconds: float) -> dict[str, Any]:
    limits = config["limits"]
    limit = int(limits["nameCharacters"])
    reason_limit = int(limits["questionCharacters"])
    max_bytes = int(limits["jobStateBytes"])
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return _empty("failed", "its status did not answer in time")
    output, reason = run_bounded_json([*resolved, *STATUS], child, remaining, max_bytes)
    if reason is not None:
        return _empty("failed", reason)
    document = parse_status(output, limit, reason_limit=reason_limit)
    if document["state"] != "ready":
        return document
    slots = document["slots"]
    remaining = deadline - time.monotonic()
    if remaining > 0:
        attach_liveness(slots, resolved, child, remaining, max_bytes, reason_limit)
    roots = _roots(output, child, min(root_seconds, deadline - time.monotonic()), max_bytes=max_bytes)
    projects = _projects(roots, deadline)
    for slot in slots:
        slot["project"] = cut(projects.get(slot["pid"]), limit)
    return document


def read_pacer(config: Mapping[str, Any], *,
               environ: Mapping[str, str] | None = None,
               timeout: float | None = None,
               root_seconds: float = ROOT_SECONDS) -> dict[str, Any]:
    """Read status and liveness, then fill project names within the remaining time."""
    seconds = float(config["timeouts"]["commandSeconds"]) if timeout is None else timeout
    deadline = time.monotonic() + seconds
    environment = os.environ if environ is None else environ
    child = child_environment(config["runtime"]["childEnvironment"], environment)
    resolved, refusal = _command(config, child)
    if refusal is not None:
        return refusal
    assert resolved is not None
    return _read_status(config, resolved, child, deadline, root_seconds)


def _diagnostic(stream: BinaryIO, result: Queue[bytes]) -> None:
    """Drain one pipe without retaining more than the prefix of a switch diagnostic."""
    prefix = bytearray()
    try:
        with stream:
            while chunk := stream.read(16384):
                prefix.extend(chunk[:SAID_BYTES - len(prefix)])
    except OSError:
        pass
    result.put(bytes(prefix))


def _last_bytes(stream: "Queue[bytes]", deadline: float) -> bytes:
    """What a reader thread stored for a child that has ended, or nothing.

    The child has exited, so a thread that has not stored its last bytes yet
    will not be waited on past the deadline: a switch that wrote nothing has
    nothing to report, and a missing diagnostic is no bytes, never a timeout.
    """
    try:
        return stream.get(timeout=max(0, deadline - time.monotonic()))
    except Empty:
        return b""


def _run_switch(argv: list[str], child: Mapping[str, str], deadline: float) -> str | None:
    """Run the switch to completion and prefer its stderr when it refuses."""
    try:
        process = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   stdin=subprocess.DEVNULL, env=dict(child), bufsize=0)
    except OSError as caught:
        return caught.strerror or type(caught).__name__
    assert process.stdout is not None and process.stderr is not None
    stdout: Queue[bytes] = Queue(maxsize=1)
    stderr: Queue[bytes] = Queue(maxsize=1)
    try:
        for stream, result in ((process.stdout, stdout), (process.stderr, stderr)):
            Thread(target=_diagnostic, args=(stream, result), daemon=True).start()
        code = process.wait(timeout=max(0, deadline - time.monotonic()))
        error = _last_bytes(stderr, deadline)
        output = _last_bytes(stdout, deadline)
    except subprocess.TimeoutExpired:
        return "the switch did not answer in time"
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
    if code == 0:
        return None
    return cut((error or output).decode("utf-8", "replace"), 200) or "the switch refused it"


def set_pacer(config: Mapping[str, Any], on: bool, *,
              environ: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Switch pacer on or off through its command, then read what it says now.

    The switch and the read after it share the one command limit, so the
    caller waiting on both is never left waiting longer than it was told. What
    the command printed is someone else's bytes: it is decoded with anything
    that is not text replaced, and cut, before it is said.
    """
    environment = dict(os.environ if environ is None else environ)
    child = child_environment(config["runtime"]["childEnvironment"], environment)
    resolved, refusal = _command(config, child)
    if refusal is not None:
        return refusal
    assert resolved is not None
    word = "on" if on else "off"
    seconds = float(config["timeouts"]["commandSeconds"])
    deadline = time.monotonic() + seconds
    reason = _run_switch([*resolved, word], child, deadline)
    if reason is not None:
        return _empty("failed", reason)
    answer = _read_status(config, resolved, child, deadline, ROOT_SECONDS)
    if answer["state"] == "failed" and answer["errors"]:
        answer["errors"][0]["reason"] = "pacer switched {0}; {1}".format(
            word, answer["errors"][0]["reason"])
    return answer


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read pacer's run slots, or move its switch")
    parser.add_argument("--config", default=None,
                        help="the configuration document; the declared default is used without it")
    parser.add_argument("--set", choices=("on", "off"), default=None,
                        help="switch pacer on or off, then print what it says")
    parser.add_argument("--pretty", action="store_true")
    args = parser.parse_args(argv)
    try:
        config = load_config(args.config)
    except ConfigError as caught:
        print(json.dumps(_empty("failed", str(caught))))
        return 2
    document = read_pacer(config) if args.set is None else set_pacer(config, args.set == "on")
    print(json.dumps(document, indent=2 if args.pretty else None))
    return 0 if document["state"] != "failed" or args.set is None else 1


if __name__ == "__main__":
    sys.exit(main())
