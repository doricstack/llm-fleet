#!/usr/bin/env python3
"""The machine surface a reader may use, and the invariants that bound it.

A reader never touches the machine directly: it calls through here, so the
policy a read obeys is visible in one place. Three things are invariants rather
than preferences, because a config file must not be able to weaken them:

- a child process never inherits a provider credential,
- a job identifier is validated before it is used to build a path,
- a read is bounded in time and in bytes.

Everything else, including which variables to strip, comes from the resolved
configuration.
"""

from __future__ import annotations

from contextlib import closing
from functools import lru_cache
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import shlex
import shutil
import signal
import stat
import subprocess
import tempfile
from threading import Thread
import time
from typing import Any, BinaryIO, Callable, Iterator, Mapping, NamedTuple, Sequence


# A job id names its own folder under the provider home. Nothing that could
# climb out of that folder, and nothing that is not a plain identifier.
JOB_ID = re.compile(r"[A-Za-z0-9_-]+")
# Windows defines neither flag; an explicit link check covers it there.
_NO_FOLLOW = getattr(os, "O_NOFOLLOW", 0)
# Windows opens a descriptor in text mode unless told otherwise, which turns
# every CRLF into LF as it reads: byte counts stop matching the file, and a
# bound measured in bytes stops meaning what it says.
_BINARY = getattr(os, "O_BINARY", 0)
_NON_BLOCKING = getattr(os, "O_NONBLOCK", 0)


class ReaderFailure(RuntimeError):
    """A read that could not be completed, with a reason fit for a pane row."""


def child_environment(policy: Mapping[str, Any], environ: Mapping[str, str],
                      **extra: str) -> dict[str, str]:
    """The environment a child command may see.

    Inherited provider credentials never reach a child: the roster command needs
    none, and a child that does not hold a key cannot leak one.

    A name is compared the way the platform compares environment names. Windows
    ignores case, so a variable stored as `openai_api_key` reaches a child as
    OPENAI_API_KEY; a comparison that honored case would leave that key in place.
    """
    def folded(name: str) -> str:
        return name.upper() if os.name == "nt" else name

    prefixes = tuple(folded(prefix) for prefix in policy.get("stripPrefixes", ()))
    names = frozenset(folded(name) for name in policy.get("stripNames", ()))
    child = {key: value for key, value in environ.items()
             if not folded(key).startswith(prefixes) and folded(key) not in names}
    child.update(extra)
    return child


def _path_form(name: str,
               splitdrive: Callable[[str], tuple[str, str]] = os.path.splitdrive) -> bool:
    """Whether a word names a path rather than a name to look up.

    A separator makes it one, and so does a Windows drive designation: `C:evil`
    names a file in that drive's current folder, and joining it to a search
    directory would discard the directory rather than look inside it. The
    platform supplies `splitdrive`; a test passes ntpath's to hold the Windows
    rule on a machine whose paths have no drive.
    """
    drive, _ = splitdrive(name)
    return bool(drive) or os.sep in name or bool(os.altsep and os.altsep in name)


def resolve_command(argv: list[str], environ: Mapping[str, str], *,
                    path_only: bool = False,
                    splitdrive: Callable[[str], tuple[str, str]] = os.path.splitdrive
                    ) -> list[str] | None:
    """A configured argv with its executable resolved, or None when it is absent.

    A name carrying a separator or a drive designation is taken as a path; a bare
    name is looked up on the PATH the child will actually receive, so a resolution
    that succeeds here cannot fail inside the child. With path_only, relative
    paths and PATH entries are excluded so the session cannot supply a program.
    """
    if not argv:
        return None
    name = argv[0]
    if _path_form(name, splitdrive):
        return list(argv) if (not path_only or Path(name).is_absolute()) and os.path.exists(name) else None
    located = _search_absolute_path(name, environ) if path_only else shutil.which(
        name, path=environ.get("PATH"))
    if located is None:
        return None
    return [located, *argv[1:]]


def _search_absolute_path(name: str, environ: Mapping[str, str]) -> str | None:
    if os.name == "nt":
        environ = {key.upper(): value for key, value in environ.items()}
    directories = [folder for folder in environ.get("PATH", "").split(os.pathsep)
                   if Path(folder).is_absolute()]
    if os.name != "nt":
        return shutil.which(name, path=os.pathsep.join(directories))
    # shutil.which can prepend the current directory on Windows and reads the
    # parent's PATHEXT. Search only directories and extensions the child has.
    name = name.rstrip(". ")
    extensions = environ.get("PATHEXT", "").split(os.pathsep)
    names = [name] if Path(name).suffix else [
        name + suffix for suffix in extensions
        if suffix.startswith(".") and not any(character in suffix for character in "\\/:\0")
    ]
    for folder in directories:
        for candidate in names:
            target = os.path.join(folder, candidate)
            if os.path.isfile(target):
                return target
    return None


# Keep cleanup bounded even if a descendant escaped and retained a pipe.
_CLEANUP_SECONDS = 1.0


def _win_error() -> OSError:
    """The OS error a failed kernel32 call leaves.

    `ctypes.WinError` exists only on Windows, and this class is driven by a test
    on every platform through the api seam, so the same failure reads as an
    OSError everywhere rather than as an AttributeError off Windows."""
    import ctypes

    factory = getattr(ctypes, "WinError", None)
    error = getattr(ctypes, "get_last_error", lambda: 0)()
    return factory(error) if factory is not None else OSError(error)


class _WindowsCommandJob:
    """Hold descendants even when a command exits before taskkill can walk its tree."""

    def __init__(self, api: Any = None) -> None:
        import ctypes
        from ctypes import wintypes

        if api is None:
            api = ctypes.WinDLL("kernel32", use_last_error=True)
            api.CreateJobObjectW.restype = wintypes.HANDLE
            handle = wintypes.HANDLE(api.CreateJobObjectW(None, None))
            if not handle:
                raise _win_error()
        else:
            # A machine without kernel32 drives this class through an api that
            # records each call; the job handle comes from it too.
            handle = api.handle
        self.api = api
        self.handle = handle

    def admit(self, process: subprocess.Popen) -> None:
        """Assign the suspended process before its first instruction can start a child."""
        import ctypes
        from ctypes import wintypes

        api = self.api
        if not api.AssignProcessToJobObject(self.handle, wintypes.HANDLE(int(process._handle))):
            raise _win_error()

        # Popen closes the primary thread handle from CreateProcess. Open that
        # one thread by its owning PID while it is still suspended.
        class ThreadEntry(ctypes.Structure):
            _fields_ = [(key, wintypes.DWORD) for key in
                        ("size", "usage", "tid", "pid", "priority", "delta", "flags")]

        api.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        api.OpenThread.restype = wintypes.HANDLE
        snapshot = wintypes.HANDLE(api.CreateToolhelp32Snapshot(4, 0))  # TH32CS_SNAPTHREAD
        if snapshot.value == wintypes.HANDLE(-1).value:
            raise _win_error()
        try:
            entry = ThreadEntry()
            entry.size = ctypes.sizeof(entry)
            found = api.Thread32First(snapshot, ctypes.byref(entry))
            while found:
                if entry.pid == process.pid:
                    thread = wintypes.HANDLE(api.OpenThread(2, False, entry.tid))  # SUSPEND_RESUME
                    if not thread:
                        raise _win_error()
                    try:
                        if api.ResumeThread(thread) == -1:
                            raise _win_error()
                        return
                    finally:
                        api.CloseHandle(thread)
                found = api.Thread32Next(snapshot, ctypes.byref(entry))
            raise OSError("cannot find the command's suspended thread")
        finally:
            api.CloseHandle(snapshot)

    def stop(self, process: subprocess.Popen, environ: Mapping[str, str]) -> None:
        import ctypes

        try:
            if process.poll() is None:
                directory = ctypes.create_unicode_buffer(32768)
                length = self.api.GetSystemDirectoryW(directory, len(directory))
                if not 0 < length < len(directory):
                    raise _win_error()
                system = Path(directory.value)
                killer = subprocess.Popen(
                    [str(system / "taskkill.exe"), "/T", "/F", "/PID", str(process.pid)],
                    cwd=system, env=dict(environ), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL)
                try:
                    killer.wait(timeout=_CLEANUP_SECONDS)
                except subprocess.TimeoutExpired:
                    killer.kill()
                    killer.wait(timeout=_CLEANUP_SECONDS)
        finally:
            # taskkill cannot follow the tree through an already-exited parent.
            self.api.TerminateJobObject(self.handle, 1)
            self.close()

    def close(self) -> None:
        self.api.CloseHandle(self.handle)


def _pid_exists(pid: int) -> bool:
    """Whether the kernel still knows a PID, this reader's own zombie included."""
    if os.name == "nt":
        # os.kill on Windows terminates rather than probes. This path is never
        # reached there, and answering "gone" only keeps it from signalling.
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        # A process this user may not signal still exists.
        return True
    return True


def _kqueue_exited(pid: int, kqueue: Any = None, kevent: Any = None) -> bool:
    """Whether a process watch saw an exit, on a platform without os.waitid.

    Darwin reports a fresh registration on a process that has already exited as
    an error event. While the kernel still knows the PID it is this reader's
    own unreaped zombie, so the exit is real and the group is this reader's to
    signal. Once the kernel no longer knows the PID, someone else reaped it and
    its number may already name another process: raising says so, and the caller
    then stops owning the group. `kqueue` and `kevent` are the platform's own; a
    test supplies its own pair where the filter is not available.
    """
    import select
    factory = kqueue or select.kqueue
    make = kevent or (lambda value: select.kevent(
        value, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD,
        fflags=select.KQ_NOTE_EXIT))
    try:
        with closing(factory()) as events:
            ready = events.control([make(pid)], 1, 0)
    except ProcessLookupError:
        raise ChildProcessError("the process was reaped outside this reader") from None
    error = getattr(select, "KQ_EV_ERROR", 0x4000)
    if any(getattr(entry, "flags", 0) & error for entry in ready):
        if not _pid_exists(pid):
            raise ChildProcessError("the process was reaped outside this reader")
        return True
    return bool(ready)


def _exited(process: subprocess.Popen) -> bool:
    """Observe exit without freeing the POSIX PID used to identify our group."""
    if os.name == "nt":
        return process.poll() is not None  # Popen retains its Windows process handle.
    if hasattr(os, "waitid"):
        return os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG) is not None
    # Python 3.11 on macOS exposes the kernel process filter but not waitid.
    return _kqueue_exited(process.pid)


def _can_signal_group(owned: bool, pid: int, parent_group: int) -> bool:
    return owned and pid > 1 and pid != parent_group


def _kill_process_group(pid: int, sig: int) -> None:
    """Signal a process group. Named here so a platform without one still imports."""
    os.killpg(pid, sig)


def run_json(argv: list[str], environ: Mapping[str, str], timeout_seconds: float,
             max_bytes: int, kill_group: Callable[..., None] | None = None) -> Any:
    """Read one JSON answer within the command's time and stdout limits.

    `kill_group` is the seam a test drives where the machine cannot produce the
    refusal: signalling a process group is the one step no fixture can arrange to
    fail on demand."""
    deadline = time.monotonic() + timeout_seconds
    if os.name == "posix" and signal.getsignal(signal.SIGCHLD) == signal.SIG_IGN:
        raise ReaderFailure("cannot retain child process identity with SIGCHLD ignored")
    windows = None
    try:
        if os.name == "nt":
            windows = _WindowsCommandJob()
        process = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   stdin=subprocess.DEVNULL, env=dict(environ),
                                   start_new_session=os.name == "posix",
                                   creationflags=4 if windows else 0)  # CREATE_SUSPENDED
    except OSError as caught:
        if windows:
            windows.close()
        raise ReaderFailure(str(caught.strerror or caught)) from None

    output: Queue[bytes | OSError] = Queue(maxsize=1)
    stream = process.stdout
    assert stream is not None

    def read_output() -> None:
        try:
            with stream:
                output.put(stream.read(max_bytes + 1))
        except OSError as caught:
            output.put(caught)

    def receive(seconds: float) -> bytes:
        data = output.get(timeout=seconds)
        if isinstance(data, OSError):
            raise ReaderFailure(str(data.strerror or data))
        if len(data) > max_bytes:
            raise ReaderFailure("output over {0} bytes".format(max_bytes))
        return data

    data = None
    started = False
    owned = True
    try:
        try:
            if windows:
                windows.admit(process)
            Thread(target=read_output, daemon=True).start()
            started = True
            while not _exited(process):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(argv, timeout_seconds)
                interval = min(0.02, remaining)
                if data is None:
                    try:
                        data = receive(interval)
                    except Empty:
                        pass
                else:
                    time.sleep(interval)
        except ChildProcessError:
            # A process outside this reader already consumed the exit status.
            owned = False
            raise
        finally:
            try:
                if windows:
                    windows.stop(process, environ)
                elif _can_signal_group(owned, process.pid, os.getpgrp()):
                    # This is the sole waiter. Signal the session we started
                    # while the PID is still reserved, then reap it exactly once.
                    try:
                        (kill_group or _kill_process_group)(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    except PermissionError:
                        # Darwin returns EPERM when only the zombie leader is left, and a
                        # group that cannot be signalled may still be leaving on its own.
                        # Neither may replace the reason already found: the bounded wait
                        # below is what proves the child gone, and a child that is not
                        # gone refuses as a timeout.
                        pass
            finally:
                if not started:
                    stream.close()
                    process.kill()
                code = process.wait(timeout=_CLEANUP_SECONDS)
        if data is None:
            data = receive(_CLEANUP_SECONDS)
    except (Empty, subprocess.TimeoutExpired):
        raise ReaderFailure("timed out after {0:g}s".format(timeout_seconds)) from None
    except OSError as caught:
        raise ReaderFailure(str(caught.strerror or caught)) from None

    if code != 0:
        raise ReaderFailure("exit {0}".format(code))
    try:
        return json.loads(data.decode("utf-8"))
    except (ValueError, RecursionError):
        raise ReaderFailure("output was not JSON") from None


# The host payload and captured command output share this memory bound.
MAX_STREAM_BYTES = 1024 * 1024


def read_byte_limit(configured: int) -> int:
    """Configuration may reduce the streaming budget, never below zero bytes."""
    return max(0, min(configured, MAX_STREAM_BYTES))


def read_with_sentinel(stream: BinaryIO, limit: int) -> bytearray:
    """Read up to the byte limit and one byte that proves it was exceeded."""
    limit = read_byte_limit(limit)
    data = bytearray()
    while len(data) <= limit:
        chunk = stream.read(min(65536, limit + 1 - len(data)))
        if not chunk:
            break
        data.extend(chunk)
    return data


def read_bounded_json(path: Path, max_bytes: int) -> Any:
    """A small regular file, parsed; None for anything else.

    The job's own model can write the folder this reads, so a link, a pipe, or a
    large file must not stall or swell a snapshot that every session waits on.
    """
    if os.path.islink(path):
        return None
    try:
        handle = os.open(path, READ_FLAGS)
    except OSError:
        return None
    return read_json_handle(handle, max_bytes)


#: How a file read through a descriptor is opened: not through a link, never waiting.
READ_FLAGS = os.O_RDONLY | _BINARY | _NO_FOLLOW | _NON_BLOCKING


def read_json_handle(handle: int, max_bytes: int) -> Any:
    """A file already opened, read within `max_bytes` and parsed; the handle is closed.

    None for anything that is not a regular file, is larger than the bound, or is
    not JSON.
    """
    try:
        info = os.fstat(handle)
        if not stat.S_ISREG(info.st_mode) or info.st_size > max_bytes:
            return None
        data = os.read(handle, max_bytes + 1)
    except OSError:
        return None
    finally:
        os.close(handle)
    if len(data) > max_bytes:
        return None
    try:
        return json.loads(data)
    except (ValueError, RecursionError):
        return None


#: The most a reader's own cache under the state directory may hold before it is ignored.
CACHE_BYTES = 8 * 1024 * 1024


def write_private_json(path: Path, value: Any) -> None:
    """Write a document under the state directory, for this user alone, atomically.

    A folder made for it is this user's alone, the file is made the same way,
    and the replace swaps the name itself, so a reader never sees half a file and
    a link planted at the name is replaced rather than written through. Raises
    OSError when it cannot.
    """
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=path.name, suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as out:
            json.dump(value, out)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


def read_bounded_text(path: Path, max_bytes: int, tail: bool = False) -> str | None:
    """A small regular file read as text, bounded; None for anything else.

    An append-only file, such as a log of notices, keeps its newest lines at the
    end, so `tail` reads the last bytes and drops the partial first line rather
    than discarding the part that matters. Anything that is not a regular file is
    refused: a pipe would block a snapshot that every session waits on.
    """
    if os.path.islink(path):
        return None
    try:
        handle = os.open(path, os.O_RDONLY | _BINARY | _NO_FOLLOW | _NON_BLOCKING)
    except OSError:
        return None
    try:
        info = os.fstat(handle)
        if not stat.S_ISREG(info.st_mode):
            return None
        oversize = info.st_size > max_bytes
        if oversize and not tail:
            return None
        if oversize:
            os.lseek(handle, info.st_size - max_bytes, os.SEEK_SET)
        data = os.read(handle, max_bytes)
    except OSError:
        return None
    finally:
        os.close(handle)
    text = data.decode("utf-8", "replace")
    return text.split("\n", 1)[-1] if oversize else text


def printable(value: Any) -> str:
    """Text fit for a terminal row: no control characters, no unpaired halves."""
    if not isinstance(value, str):
        return ""
    # Spacing becomes a space, so a line break between two words leaves them
    # two words; every other control character is dropped.
    text = "".join(" " if character.isspace() else character for character in value
                   if character.isprintable() or character.isspace())
    return " ".join(text.split())


# Rules inspect the same two readings. Their spans refer to the display text,
# never to text that a previous rule has rewritten.
_NAME_MASK = "[masked]"
_NAME_LOOKAHEAD = 16384
# Default-ignorables outside categories Cc, Cf, Cs, Co and Cn.
_NAME_IGNORABLE = re.compile(
    r"[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u3164\ufe00-\ufe0f"
    r"\uffa0\U000e0100-\U000e01ef]"
)


class _MaskRule(NamedTuple):
    name: str
    pattern: re.Pattern[str]
    kind: str = "whole"
    value: re.Pattern[str] | None = None

    @property
    def patterns(self) -> tuple[re.Pattern[str], ...]:
        return (self.pattern, self.value) if self.value is not None else (self.pattern,)


_ASCII_I = re.ASCII | re.IGNORECASE
# Built on first use: loading this module only defines things.
@lru_cache(maxsize=None)
def mask_rules() -> tuple[_MaskRule, ...]:
    return (
        _MaskRule("private key", re.compile(r"-----(BEGIN|END) ([A-Z ]{0,29}PRIVATE KEY)-----"), "pem"),
        _MaskRule("credentialed url", re.compile(r"://([^ /:]+:[^ /@]+)@"), "captured"),
        _MaskRule("key prefix", re.compile(r"\bsk-(?:proj-|ant-|live_)[A-Za-z0-9_-]{8,}", re.ASCII)),
        _MaskRule("github token", re.compile(r"(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{20,}")),
        _MaskRule("aws key", re.compile(r"\bAKIA[0-9A-Z]{16}\b", re.ASCII)),
        _MaskRule("organization", re.compile(r"\borg_[a-z0-9]+\b", _ASCII_I)),
        _MaskRule("location", re.compile(r"\bloc_[a-z0-9]+\b", _ASCII_I)),
        _MaskRule("merchant identifier", re.compile(r"\bMID\b[ :=#-]*[0-9]{4,}", re.ASCII)),
        _MaskRule("account number", re.compile(r"\b(?:account|acct|card|pan)\b[ :=#-]*[0-9]{6,}", _ASCII_I)),
        _MaskRule("sign-in", re.compile(r"\b(?:login|username|password|passwd|pwd|passcode)\b *[:=] *", _ASCII_I),
                  "assigned", re.compile(r"[^ ]+")),
        _MaskRule("sign-in", re.compile(r"\b(?:login|password|passwd|pwd) +", _ASCII_I),
                  "bare", re.compile(r"[A-Za-z0-9._@+-]{6,}")),
        _MaskRule("key material", re.compile(
            r"""\b(?:token|secret|api[_-]?key|access[_-]?key|secure[_-]?key|key)\b *[:=] *["'({\[]?""", _ASCII_I),
                  "material", re.compile(r"[A-Za-z0-9+/_=.\-]+")),
    )


def _readings(raw: str) -> tuple[str, str, list[int]]:
    joined: list[str] = []
    split: list[str] = []
    # Boundary i in the split reading maps to this boundary in the joined one.
    boundaries = [0]
    removed = False
    for char in raw:
        if char.isspace():
            char = " "
        elif not char.isprintable() or _NAME_IGNORABLE.fullmatch(char):
            removed = True
            continue
        if removed and joined and joined[-1] != " " and char != " ":
            split.append(" ")
            boundaries.append(len(joined))
        removed = False
        joined.append(char)
        split.append(char)
        boundaries.append(len(joined))
    return "".join(joined), "".join(split), boundaries


def _pem_spans(text: str, pattern: re.Pattern[str]) -> Iterator[tuple[int, int]]:
    # A nested header can have a different footer. Walking backwards pairs
    # each header with its next footer without searching the suffix again.
    footers: dict[str, int] = {}
    for marker in reversed(list(pattern.finditer(text))):
        if marker[1] == "END":
            footers[marker[2]] = marker.end()
        else:
            yield marker.start(), footers.get(marker[2], len(text))


def _rule_spans(text: str, rule: _MaskRule) -> Iterator[tuple[int, int]]:
    if rule.kind == "pem":
        yield from _pem_spans(text, rule.pattern)
        return

    covered_end = 0
    for label in rule.pattern.finditer(text):
        if rule.value is None:
            yield label.span(1 if rule.kind == "captured" else 0)
            continue
        # A suffix starting inside this rule's last accepted value ends at
        # the same delimiter. Repeated nested labels cost one value scan.
        if label.end() < covered_end:
            continue
        value = rule.value.match(text, label.end())
        if value is None:
            continue
        start = label.start()
        if rule.kind == "bare":
            if not any(char.isdigit() for char in value[0]):
                continue
            start = value.start()
        elif rule.kind == "material":
            material = value[0]
            if len(material) < 8 or material.isalpha() and (material.islower() or material.isupper()):
                continue
        covered_end = value.end()
        yield start, covered_end


class _Candidate(NamedTuple):
    label: int
    start: int
    shortest: int
    end: int
    left: bool
    right: bool
    name: str


def _word(char: str) -> bool:
    return char.isascii() and (char.isalnum() or char == "_")


def _candidates(text: str, rule: _MaskRule, offsets: Sequence[int]) -> Iterator[_Candidate]:
    """Index even overlapping labels; inspect a shared value suffix only once."""
    if rule.kind in ("captured", "pem"):
        return
    source = rule.pattern.pattern
    github = source.startswith("(?<!")
    source = source.removeprefix(r"\b").removeprefix("(?<![A-Za-z0-9])")
    trailing = source.endswith(r"\b")
    if trailing:
        source = source[:-2]
    alphabet = rule.value
    minimum = 1
    variable_id = rule.name in ("organization", "location")
    if variable_id or rule.name in ("github token", "key prefix"):
        # The prefix identifies a candidate. Several such prefixes can share
        # a maximal suffix, including a prefix embedded in a longer word.
        prefix, tail = source.rsplit("[", 1)
        alphabet = re.compile("[" + tail, rule.pattern.flags)
        source = prefix
        minimum = 20 if github else 8 if rule.name == "key prefix" else 1
    prefix_pattern = re.compile("(?=(" + source + "))", rule.pattern.flags)
    last_end = -1
    last_digit = last_lower = last_upper = last_symbol = -1
    for match in prefix_pattern.finditer(text):
        label, after = match.span(1)
        end = after
        if alphabet is not None:
            if after >= last_end:
                value = alphabet.match(text, after)
                if value is None:
                    continue
                last_end = value.end()
                if rule.kind in ("material", "bare"):
                    for pos in range(after, last_end):
                        char = text[pos]
                        if char.isdigit():
                            last_digit = pos
                        elif char.islower():
                            last_lower = pos
                        elif char.isupper():
                            last_upper = pos
                        else:
                            last_symbol = pos
            end = last_end
            if end - after < minimum:
                continue
            if rule.kind == "bare" and (end - after < 6 or last_digit < after):
                continue
            if rule.kind == "material" and (end - after < 8 or
                    max(last_symbol, last_digit, min(last_lower, last_upper)) < after):
                continue
        previous = text[label - 1] if label else ""
        left = not _word(previous) or github and previous == "_"
        right = not trailing or end == len(text) or not _word(text[end])
        start = after if rule.kind == "bare" else label
        shortest = after + 1 if variable_id else end
        yield _Candidate(offsets[label], offsets[start], offsets[shortest], offsets[end],
                         left, right, rule.name)


def _close_edges(candidates: list[_Candidate], ends: list[int], fired: set[str],
                 display_edge: int | None = None) -> None:
    # A complete chain can be entered from the left and finished on the
    # right. Prove suffixes first so mutually dependent IDs need no retries.
    if not candidates:
        return
    size = len(ends)
    starts = bytearray(size + 1)
    left_edges = bytearray(size + 1)
    for start, end in enumerate(ends):
        if end:
            starts[start] = left_edges[end] = 1
    if display_edge is not None:
        starts[display_edge] = 1
    labels: dict[int, list[_Candidate]] = {}
    for candidate in candidates:
        labels.setdefault(candidate.label, []).append(candidate)

    nearest = [size + 1] * (size + 2)
    viable: dict[int, list[_Candidate]] = {}
    for pos in range(size, -1, -1):
        for c in labels.get(pos, ()):
            if c.right or nearest[c.shortest] <= c.end:
                viable.setdefault(pos, []).append(c)
                if c.start == pos:
                    starts[pos] = 1
        nearest[pos] = pos if starts[pos] else nearest[pos + 1]

    previous = [-1] * (size + 1)
    for pos in range(size + 1):
        previous[pos] = pos if starts[pos] else previous[pos - 1]
    ranges = [-1] * (size + 1)
    through = -1
    for pos in range(size + 1):
        through = max(through, ranges[pos])
        for c in viable.get(pos, ()):
            if not (c.left or left_edges[pos] or pos <= through and c.start == pos):
                continue
            end = c.end if c.right else previous[c.end]
            ends[c.start] = max(ends[c.start], end)
            left_edges[end] = 1
            if c.shortest < c.end:
                ranges[c.shortest] = max(ranges[c.shortest], end)
            fired.add(c.name)


def _visible(text: str, ends: list[int]) -> Iterator[tuple[int, int, bool]]:
    cursor = 0
    for start, end in enumerate(ends):
        if end and start >= cursor:
            if cursor < start:
                yield cursor, start, False
            cursor = end
            for index in range(start + 1, len(ends)):
                if index > cursor:
                    break
                cursor = max(cursor, ends[index])
            yield start, cursor, True
    if cursor < len(text):
        yield cursor, len(text), False


def _url_edges(text: str, ends: list[int], fired: set[str], url: _MaskRule) -> None:
    # An opaque field counts as one username or password atom. Its printed
    # spelling never enters a rule. Keep the offsets of original characters.
    atoms: list[str] = []
    offsets = [0]
    for start, end, hidden in _visible(text, ends):
        if hidden:
            atoms.append("\0")
            offsets.append(end)
        else:
            atoms.append(text[start:end])
            offsets.extend(range(start + 1, end + 1))
    view = "".join(atoms)
    extension = re.compile(r"[^ /:]*:[^ /@]+@")
    for match in url.pattern.finditer(view):
        start, end = match.span(1)
        while extra := extension.match(view, end):
            end = extra.end() - 1
        start, end = offsets[start], offsets[end]
        ends[start] = max(ends[start], end)
        fired.add(url.name)


def mask_name(value: Any, limit: int,
              rules: Sequence[_MaskRule] | None = None) -> tuple[str, list[str]]:
    """Mask a bounded display name and report each matching rule once."""
    if not isinstance(value, str) or not value or limit <= 0:
        return "", []
    rules = mask_rules() if rules is None else rules
    raw = value[:limit + _NAME_LOOKAHEAD]
    joined, split, boundaries = _readings(raw)
    # The window bounds all indices, so collecting the farthest end at each
    # start orders the spans in linear time, even for heavily overlapping rules.
    ends = [0] * len(joined)
    fired: set[str] = set()
    candidates: list[_Candidate] = []
    for rule in rules:
        candidates.extend(_candidates(joined, rule, range(len(joined) + 1)))
        for start, end in _rule_spans(joined, rule):
            fired.add(rule.name)
            ends[start] = max(ends[start], end)
        if split != joined:
            candidates.extend(_candidates(split, rule, boundaries))
            for start, end in _rule_spans(split, rule):
                fired.add(rule.name)
                start, end = boundaries[start], boundaries[end]
                ends[start] = max(ends[start], end)

    if len(raw) < len(value) and joined and joined[-1] != " ":
        ends[joined.rfind(" ") + 1] = len(joined)

    _close_edges(candidates, ends, fired)
    url = next((rule for rule in rules if rule.kind == "captured"), None)
    if url and "://" in joined:
        _url_edges(joined, ends, fired, url)

    remaining = limit
    for start, end, hidden in _visible(joined, ends):
        width = len(_NAME_MASK) if hidden else end - start
        if width > remaining:
            if not hidden:
                # The display edge can certify a whole chain to its left.
                # Keep original offsets so it merges with an earlier span.
                edge = start + remaining
                _close_edges(candidates, ends, fired, edge)
                if url and "://" in joined:
                    _url_edges(joined, ends, fired, url)
                joined = joined[:edge]
                ends = ends[:edge]
            break
        remaining -= width

    pieces = [_NAME_MASK if hidden else joined[start:end]
              for start, end, hidden in _visible(joined, ends)]
    identifiers = tuple(dict.fromkeys(rule.name for rule in mask_rules()))
    return "".join(pieces)[:limit], [name for name in identifiers if name in fired]


def clean_name(value: Any, limit: int) -> str:
    """The masked display text, cut in code points."""
    return mask_name(value, limit)[0]


def cut(value: Any, limit: int) -> str | None:
    """A masked display field at its configured limit, or None for a blank field."""
    text = clean_name(value, limit)
    return text if text.strip() else None


# The prefixes a copied command leaves for the person's shell to expand. The
# configuration keeps argv literal, so `$HOME/bin/tool` arrives here as written,
# and quoting it whole would hand the shell a path that names no file.
_EXPANDED_PREFIXES = ("$HOME/", "~/")


def shell_word(value: Any) -> str:
    """One argument as a POSIX shell reads it back: quoted unless it is plain.

    A leading `$HOME/` or `~/` is left outside the quotes so the shell that runs
    the copied line expands it; everything after it is quoted like any word, so
    a space or a quote in a path cannot split the argument or end the command.
    """
    text = str(value)
    for prefix in _EXPANDED_PREFIXES:
        if text.startswith(prefix) and len(text) > len(prefix):
            lead = '"$HOME"/' if prefix == "$HOME/" else prefix
            return lead + shlex.quote(text[len(prefix):])
    return shlex.quote(text)


def shell_command(argv: list[Any], *, environment: Mapping[str, str] | None = None) -> str:
    """A command line a person can paste: each word quoted, assignments first."""
    words = ["{0}={1}".format(name, shell_word(value))
             for name, value in (environment or {}).items()]
    words.extend(shell_word(part) for part in argv)
    return " ".join(words)


def valid_job_id(job_id: Any) -> bool:
    """Whether an identifier may name a job folder."""
    return isinstance(job_id, str) and bool(JOB_ID.fullmatch(job_id))


def switch_state(source: Mapping[str, Any],
                 governance: Mapping[str, Any] | None = None,
                 scope: str | None = None) -> str | None:
    """Whether a scope's machine switch is on: the document first, the marker after.

    The governor and the change controller share one switch, and the tool that
    owns it writes a document holding a boolean per scope. A machine set up
    before that document existed switched both by touching a marker file, and a
    source that still names one is read on those terms. The document is asked
    first: the marker is the older answer to the same question, and the tool
    that writes the document does not keep it in step.
    """
    if governance:
        declared = governance.get("switchPath")
        if isinstance(declared, str) and declared:
            path = Path(declared).expanduser()
            if (path.parent / "governor-controller.off").exists():
                return "off"
            try:
                raw = path.read_text(encoding="utf-8")
            except FileNotFoundError:
                # The tool says a missing switch means both on, and saying so is
                # the difference between "gates are on" and "nobody knows".
                return "on"
            except OSError:
                return None
            try:
                document = json.loads(raw)
            except ValueError:
                return None
            if not isinstance(document, dict):
                return None
            fallback = document.get("enabled")
            fallback = True if fallback is None else fallback
            if scope is None:
                answers = [document.get(key, fallback) for key in ("governor", "controller")]
                if not all(isinstance(answer, bool) for answer in answers):
                    return None
                return ("on" if all(answers) else "off" if not any(answers) else None)
            answer = document.get(scope, fallback)
            return "on" if answer is True else "off" if answer is False else None
    declared = source.get("offSwitch")
    if not declared:
        return None
    try:
        return "off" if Path(str(declared)).exists() else "on"
    except OSError:
        return None
