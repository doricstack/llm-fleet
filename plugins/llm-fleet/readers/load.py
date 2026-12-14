#!/usr/bin/env python3
"""The load reader: which processes are using this machine, and where they run.

One sample of the process table, taken once per read. The rows drawn are the
ones at the top of the CPU list and the ones at the top of the memory list: a
process heavy in either is what a person is looking for, and a single order
would hide the other kind. A process in both lists is drawn once.

Every figure is a measurement this read took: a percentage as the platform
reported it, resident bytes as the platform reported them, and elapsed time
from the process's own start. The project a process works in is asked of the
system in a second pass, one call over every pid; a process whose working
directory nobody could read carries no project rather than a guessed one.

A platform whose process table this reader cannot read says so, and reads as
unavailable rather than as a machine under no load.
"""

from __future__ import annotations

import ctypes
from concurrent.futures import ThreadPoolExecutor
import math
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
from typing import Any, Mapping

from readers.custom import run_bounded_output
from readers.runtime import (ReaderFailure, child_environment, clean_name, read_bounded_text,
                             resolve_command)

# The POSIX listing: pid, CPU percent, resident kilobytes, elapsed, command.
POSIX_ARGV = ["ps", "-Ao", "pid=,pcpu=,rss=,etime=,comm="]
# The POSIX call that names the working directory of each pid it is given.
CWD_ARGV = "lsof"
# How far above a working directory the search for its repository may climb.
PROJECT_DEPTH = 12
# The longest command a row names, as the reader publishes it.
COMMAND_CHARACTERS = 200
# A `.git` file is a line, not a document.
GITFILE_BYTES = 4096
# The most process rows one reading keeps, so a busy machine cannot grow a
# snapshot without bound.
MAX_ROWS = 4096


class MissingCommand(ReaderFailure):
    """The process list cannot be taken here, which is unavailable rather than a failed read."""


def elapsed_seconds(value: str) -> float | None:
    """A process age from `[[dd-]hh:]mm:ss`, in seconds, or None when it does not read."""
    days = 0
    text = value.strip()
    if "-" in text:
        day_text, _, text = text.partition("-")
        if not day_text.isdigit():
            return None
        days = int(day_text)
    parts = text.split(":")
    if not 1 <= len(parts) <= 3 or not all(part.isdigit() for part in parts):
        return None
    numbers = [int(part) for part in parts]
    # ps drops the leading units it does not need: one part is seconds, two are
    # minutes and seconds, three are hours, minutes and seconds.
    if len(numbers) == 1:
        hours, minutes, seconds = 0, 0, numbers[0]
    elif len(numbers) == 2:
        hours, minutes, seconds = 0, numbers[0], numbers[1]
    else:
        hours, minutes, seconds = numbers
    return float(days * 86400 + hours * 3600 + minutes * 60 + seconds)


def process_line(line: str) -> dict[str, Any] | None:
    """One process from one listing line, or None when the line does not read.

    The command is the remainder of the line, because a program's path may hold
    spaces. Everything before it is four fields, and each is checked rather than
    trusted: a percentage that is not a number is not a process at zero.
    """
    fields = line.split(None, 4)
    if len(fields) != 5 or not all(fields[:4]):
        return None
    pid_text, cpu_text, rss_text, age_text, command = fields
    if not pid_text.isdigit():
        return None
    try:
        cpu = float(cpu_text)
        resident = int(rss_text)
    except ValueError:
        return None
    if not math.isfinite(cpu) or cpu < 0 or resident < 0:
        return None
    age = elapsed_seconds(age_text)
    if age is None or not command.strip():
        return None
    return {
        "pid": int(pid_text),
        "command": clean_name(command.strip(), COMMAND_CHARACTERS),
        "cpu_percent": round(cpu, 1),
        "memory_bytes": resident * 1024,
        "elapsed_seconds": age,
    }


def _git_root(candidate: Path) -> Path | None:
    """The repository a folder is in, following a worktree's `.git` file.

    A folder in a linked worktree holds a `.git` file naming the worktree's
    directory under the repository's `.git`, and the project is the repository
    that owns it, not the worktree folder the process happens to run in.
    """
    marker = candidate / ".git"
    try:
        mode = marker.stat().st_mode
    except OSError:
        return None
    if stat.S_ISDIR(mode):
        return candidate
    if not stat.S_ISREG(mode):
        return None
    document = read_bounded_text(marker, GITFILE_BYTES)
    if not document:
        return None
    first = document.strip().splitlines()[0] if document.strip() else ""
    prefix = "gitdir:"
    if not first.startswith(prefix):
        return None
    target = Path(first[len(prefix):].strip())
    if not target.is_absolute():
        target = candidate / target
    try:
        target = target.resolve()
    except OSError:
        return None
    parents = target.parents
    if len(parents) >= 3 and parents[1].name == ".git":
        return parents[2]
    return None


def project_of(directory: Path) -> tuple[str, str] | None:
    """The nearest repository above a working directory, as (project, root).

    The climb is bounded, and stops at the filesystem root: a process running in
    a folder outside any repository has no project, and is not given the name
    of whichever folder it happens to sit in.
    """
    candidate = directory
    for _ in range(PROJECT_DEPTH + 1):
        root = _git_root(candidate)
        if root is not None and root.name:
            return root.name, str(root)
        parent = candidate.parent
        if parent == candidate:
            return None
        candidate = parent
    return None


_SYSTEM_BIN_PREFIXES = ("/usr/sbin/", "/usr/bin/", "/bin/")
_LOCAL_LLM_PROCS = frozenset({"llama-server", "ollama", "mlx_lm.server", "vllm"})
_LLM_CLI_PROCS = frozenset({"claude", "claude.exe", "codex", "agy", "opencode"})
_GENERIC_OWNER_PROCS = frozenset({
    "python", "python3", "find", "sh", "bash", "zsh", "node", "bun", "ruby", "perl",
    "lsof", "top", "du", "rclone", "fswatch", "cloudflared", "tmutil",
})
_SCRIPT_EXTS = (".py", ".mjs", ".js", ".ts", ".sh", ".rb", ".pl")
_SAFE_SUBCMDS = frozenset({
    "pytest", "vitest", "jest", "tsc", "eslint", "ruff", "mypy", "cargo", "rustc",
    "sync", "copy", "bisync", "check", "serve", "build", "test", "install",
})
_AMBIGUOUS_DIR_NAMES = frozenset({
    "main", "master", "src", "lib", "bin", "dist", "build", "out", "tests", "test",
    "scripts", "config", "docs", "tmp", "var", "usr", "opt", "etc", "private",
})
_TMUX_CACHE: tuple[float, dict[int, tuple[str, bool]]] = (0.0, {})
_TMUX_TTL_SECONDS = 15.0
_PROC_PIDVNODEPATHINFO = 9
_VNODE_PATH_BUF_SIZE = 2352
_CWD_PATH_OFFSET = 152
_LIBPROC_HANDLE: Any = None
_LIBPROC_INITIALIZED = False


def _native_cwd_macos(pids: list[int]) -> dict[int, Path] | None:
    """Read process CWDs in-process via macOS libproc proc_pidinfo (zero lsof spawns)."""
    global _LIBPROC_HANDLE, _LIBPROC_INITIALIZED
    if not _LIBPROC_INITIALIZED:
        _LIBPROC_INITIALIZED = True
        try:
            lib = ctypes.CDLL("/usr/lib/libproc.dylib")
            lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
            lib.proc_pidinfo.restype = ctypes.c_int
            _LIBPROC_HANDLE = lib
        except OSError:
            _LIBPROC_HANDLE = None
    if _LIBPROC_HANDLE is None:
        return None
    found: dict[int, Path] = {}
    buf = ctypes.create_string_buffer(_VNODE_PATH_BUF_SIZE)
    for pid in pids:
        try:
            n = _LIBPROC_HANDLE.proc_pidinfo(int(pid), _PROC_PIDVNODEPATHINFO, 0, buf, _VNODE_PATH_BUF_SIZE)
            if n <= _CWD_PATH_OFFSET:
                continue
            raw = buf.raw[_CWD_PATH_OFFSET:n].split(b"\x00", 1)[0]
            if raw:
                found[int(pid)] = Path(raw.decode("utf-8", "replace"))
        except (OSError, ValueError):
            continue
    return found


def _native_cwd_linux(pids: list[int]) -> dict[int, Path] | None:
    """Read process CWDs in-process via /proc/<pid>/cwd (zero lsof spawns)."""
    if not Path("/proc").is_dir():
        return None
    found: dict[int, Path] = {}
    for pid in pids:
        try:
            target = os.readlink(f"/proc/{int(pid)}/cwd")
            if target:
                found[int(pid)] = Path(target)
        except OSError:
            continue
    return found


def _has_system_path(environment: Mapping[str, str]) -> bool:
    raw = environment.get("PATH") or ""
    entries = {part.rstrip("/") for part in raw.split(os.pathsep) if part}
    return bool(entries & {"/usr/bin", "/usr/sbin", "/bin"})


def working_directories(pids: list[int], environment: Mapping[str, str],
                        seconds: float, max_bytes: int) -> dict[int, Path]:
    """The working directory of each pid, preferring zero-subprocess OS APIs
    (macOS libproc / Linux /proc) when running with standard system tools, and
    honoring a custom lsof executable on PATH when present."""
    if not pids:
        return {}
    argv = [CWD_ARGV, "-a", "-d", "cwd", "-Fpn", "-p", ",".join(str(pid) for pid in pids)]
    resolved = resolve_command(argv, environment)
    is_custom_lsof = resolved is not None and not str(resolved[0]).startswith(_SYSTEM_BIN_PREFIXES)
    if not is_custom_lsof and (resolved is not None or _has_system_path(environment)):
        if sys.platform == "darwin":
            native = _native_cwd_macos(pids)
            if native is not None:
                return native
        elif sys.platform.startswith("linux"):
            native = _native_cwd_linux(pids)
            if native is not None:
                return native
    if resolved is None:
        return {}
    # Fallback: bounded lsof call (also used by tests supplying a custom lsof stub on PATH).
    output, _ = run_bounded_output(resolved, environment, seconds, max_bytes, accepted=None)
    if output is None:
        return {}
    found: dict[int, Path] = {}
    pid: int | None = None
    for line in output.decode("utf-8", "replace").splitlines():
        if line.startswith("p") and line[1:].isdigit():
            pid = int(line[1:])
        elif line.startswith("n") and pid is not None and line[1:]:
            found[pid] = Path(line[1:])
    return found


def _sample(config: Mapping[str, Any], environment: Mapping[str, str]
            ) -> tuple[list[dict[str, Any]], int]:
    """One read of the process table: the rows, and how many lines did not read."""
    source = config["sources"]["load"]
    command = source.get("command")
    if command is None:
        if os.name == "nt":
            raise MissingCommand("the process load is not read on this platform")
        command = POSIX_ARGV
    resolved = resolve_command(list(command), environment)
    if resolved is None:
        raise MissingCommand(command[0] + " was not found")
    seconds = float(config["timeouts"]["commandSeconds"])
    try:
        completed = subprocess.run(resolved, capture_output=True, text=True,
                                   env=dict(environment), timeout=seconds,
                                   errors="replace")
    except subprocess.TimeoutExpired:
        raise ReaderFailure("timed out after {0:g}s".format(seconds)) from None
    except OSError as caught:
        raise ReaderFailure(caught.strerror or type(caught).__name__) from None
    if completed.returncode != 0:
        raise ReaderFailure("exit {0}".format(completed.returncode))
    rows: list[dict[str, Any]] = []
    unreadable = 0
    for line in completed.stdout.splitlines()[:MAX_ROWS]:
        if not line.strip():
            continue
        row = process_line(line)
        if row is None:
            unreadable += 1
            continue
        rows.append(row)
    return rows, unreadable


def _ranked(rows: list[dict[str, Any]], top: int) -> list[dict[str, Any]]:
    """The top rows by CPU and by memory, once each, by CPU first."""
    by_cpu = sorted(rows, key=lambda row: (-row["cpu_percent"], -row["memory_bytes"],
                                           row["pid"]))
    by_memory = sorted(rows, key=lambda row: (-row["memory_bytes"], -row["cpu_percent"],
                                              row["pid"]))
    chosen: dict[int, dict[str, Any]] = {}
    for row in [*by_cpu[:top], *by_memory[:top]]:
        chosen.setdefault(row["pid"], row)
    return sorted(chosen.values(), key=lambda row: (-row["cpu_percent"], -row["memory_bytes"],
                                                    row["pid"]))


# The machine's own figures, as the platform states them.
#
# The process table says what each program costs; only the platform can say how
# much of the machine is left, and every platform says it in its own words. The
# parsers are kept apart from the calls so each is proved against text a real
# command printed, and a platform that states nothing answers None rather than a
# nought: an unknown load and an idle machine are different answers.

_SIZE = re.compile(r"^(?P<number>\d+(?:\.\d+)?)\s*(?P<unit>[KMGTP])?B?$", re.IGNORECASE)
_SIZE_STEPS = {"": 1, "K": 1024, "M": 1024 ** 2, "G": 1024 ** 3, "T": 1024 ** 4,
               "P": 1024 ** 5}
# How long the two Linux samples are held apart: one read of /proc/stat counts
# the ticks since boot, so two reads a moment apart are what make a rate.
PROC_SAMPLE_SECONDS = 0.1
# The platform whose reader runs, read at import so a test can stand in for
# another one: the Windows branch is otherwise only exercised on Windows.
PLATFORM = os.name

# What a Windows machine is asked when `wmic` is not there to answer.
_POWERSHELL_SYSTEM = (
    "$os = Get-CimInstance Win32_OperatingSystem; "
    "$c = (Get-CimInstance Win32_Processor | "
    "Measure-Object -Property LoadPercentage -Average).Average; "
    "\"TotalVisibleMemorySize=$($os.TotalVisibleMemorySize)\"; "
    "\"FreePhysicalMemory=$($os.FreePhysicalMemory)\"; "
    # A machine whose processor query answers nothing is drawn with no CPU
    # meter at all: casting the empty answer to a number would publish a
    # measured zero for a figure nobody read.
    "if ($null -ne $c) { \"LoadPercentage=$([int]$c)\" }"
)


def _size_of(text: str) -> int | None:
    """Bytes from a size a platform printed, such as `126G`, `9887M` or `1634MB`."""
    match = _SIZE.match(text.strip())
    if match is None:
        return None
    return int(float(match.group("number")) * _SIZE_STEPS[match.group("unit").upper()
                                                         if match.group("unit") else ""])


def parse_top_system(output: str) -> dict[str, Any] | None:
    """macOS `top -l 1 -n 0`: the load averages, the CPU split and the memory summary."""
    averages: list[float] | None = None
    cpu: float | None = None
    used: int | None = None
    total: int | None = None
    for line in output.splitlines():
        text = line.strip()
        if text.startswith("Load Avg:"):
            numbers = [float(part) for part in
                       re.findall(r"\d+(?:\.\d+)?", text.partition(":")[2])]
            if len(numbers) >= 3:
                averages = numbers[:3]
        elif text.startswith("CPU usage:"):
            # Busy is everything that is not idle, which is one number to trust
            # rather than a sum of the words a platform happened to print.
            for amount, word in re.findall(r"(\d+(?:\.\d+)?)%\s*(\w+)", text):
                if word == "idle":
                    cpu = max(0.0, min(100.0, 100.0 - float(amount)))
        elif text.startswith("PhysMem:"):
            body = text.partition(":")[2]
            used_text = re.search(r"([\d.]+[KMGTP]?)\s+used", body, re.IGNORECASE)
            unused_text = re.search(r"([\d.]+[KMGTP]?)\s+unused", body, re.IGNORECASE)
            if used_text is not None:
                used = _size_of(used_text.group(1))
            if used is not None and unused_text is not None:
                spare = _size_of(unused_text.group(1))
                total = used + spare if spare is not None else None
    if cpu is None and averages is None and used is None:
        return None
    return {"cpuPercent": cpu, "loadAverage": averages,
            "memoryUsedBytes": used, "memoryTotalBytes": total}


def parse_proc_stat(text: str) -> tuple[int, int] | None:
    """The whole machine's ticks since boot, as (total, idle), from /proc/stat."""
    for line in text.splitlines():
        if not line.startswith("cpu "):
            continue
        fields = [int(part) for part in line.split()[1:] if part.isdigit()]
        if len(fields) < 4:
            return None
        # Idle and waiting on input/output are both time the machine spent with
        # nothing to run, which is what a busy figure leaves out.
        #
        # Only the first eight fields count. Guest time is already inside user
        # and nice, so a machine running virtual machines would otherwise have
        # those ticks charged twice and read as twice as busy as it is.
        counted = fields[:8]
        idle = counted[3] + (counted[4] if len(counted) > 4 else 0)
        return sum(counted), idle
    return None


def parse_proc_system(first: str, second: str, loadavg: str, meminfo: str
                      ) -> dict[str, Any] | None:
    """Linux: the busy share between two samples, the load averages and the memory."""
    cpu: float | None = None
    before = parse_proc_stat(first)
    after = parse_proc_stat(second)
    if before is not None and after is not None:
        total = after[0] - before[0]
        idle = after[1] - before[1]
        if total > 0:
            cpu = max(0.0, min(100.0, 100.0 * (total - idle) / total))
    averages: list[float] | None = None
    numbers = [float(part) for part in loadavg.split()[:3] if part.replace(".", "", 1).isdigit()]
    if len(numbers) == 3:
        averages = numbers
    values = {}
    for line in meminfo.splitlines():
        key, _, rest = line.partition(":")
        amount = rest.strip().split(" ")[0]
        if amount.isdigit():
            # Every figure in /proc/meminfo is in kilobytes.
            values[key] = int(amount) * 1024
    used = None
    total = values.get("MemTotal")
    available = values.get("MemAvailable")
    if total is not None and available is not None:
        used = max(0, total - available)
    if cpu is None and averages is None and used is None:
        return None
    return {"cpuPercent": cpu, "loadAverage": averages,
            "memoryUsedBytes": used, "memoryTotalBytes": total}


def parse_wmic_system(os_text: str, cpu_text: str) -> dict[str, Any] | None:
    """Windows: `wmic` prints one `key=value` pair per line, in kilobytes."""
    values = {}
    # wmic prints one block per processor package, so the processor's share is
    # every figure it printed: keeping the last one drew one package's load as
    # the machine's, which on a two-socket box is a reading of the wrong thing.
    processor: list[int] = []
    for line in (os_text + "\n" + cpu_text).splitlines():
        key, separator, rest = line.strip().partition("=")
        if not (separator and rest.strip().isdigit()):
            continue
        if key.strip() == "LoadPercentage":
            processor.append(int(rest.strip()))
        else:
            values[key.strip()] = int(rest.strip())
    total_kb = values.get("TotalVisibleMemorySize")
    free_kb = values.get("FreePhysicalMemory")
    load = sum(processor) / len(processor) if processor else None
    cpu = float(min(100, max(0, load))) if load is not None else None
    total = total_kb * 1024 if total_kb is not None else None
    used = max(0, total - free_kb * 1024) if total is not None and free_kb is not None else None
    if cpu is None and used is None:
        return None
    return {"cpuPercent": cpu, "loadAverage": None,
            "memoryUsedBytes": used, "memoryTotalBytes": total}


def _print(environment: Mapping[str, str], command: list[str], seconds: float) -> str | None:
    """One bounded call whose text answers, or None when it cannot be made."""
    resolved = resolve_command(command, environment)
    if resolved is None:
        return None
    try:
        completed = subprocess.run(resolved, capture_output=True, text=True,
                                   env=dict(environment), timeout=seconds,
                                   errors="replace")
    except (subprocess.TimeoutExpired, OSError):
        return None
    if completed.returncode != 0:
        return None
    return completed.stdout


def _file_text(path: str) -> str:
    try:
        return Path(path).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def windows_cpu_percent(first: tuple[int, int, int],
                        second: tuple[int, int, int]) -> float | None:
    """The busy share between two GetSystemTimes samples, or None without ticks.

    Each sample is (idle, kernel, user), and the kernel total already holds the
    idle ticks, so the machine's whole time between the samples is kernel plus
    user and what it was busy with is that less the idle.
    """
    idle = second[0] - first[0]
    total = (second[1] - first[1]) + (second[2] - first[2])
    if total <= 0:
        return None
    return 100.0 * max(0, total - idle) / total


def windows_system() -> dict[str, Any] | None:
    """Windows' own figures through kernel32, with no command to start.

    `wmic` is gone from Windows 11 24H2, and PowerShell takes tens of seconds to
    start on a cold machine, which is longer than a read may wait: kernel32 is
    already loaded and answers at once.
    """
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes
    except ImportError:
        return None

    class FileTime(ctypes.Structure):
        _fields_ = [("low", wintypes.DWORD), ("high", wintypes.DWORD)]

    class MemoryStatus(ctypes.Structure):
        _fields_ = [("length", wintypes.DWORD), ("load", wintypes.DWORD),
                    ("totalPhysical", ctypes.c_ulonglong),
                    ("availablePhysical", ctypes.c_ulonglong),
                    ("totalPageFile", ctypes.c_ulonglong),
                    ("availablePageFile", ctypes.c_ulonglong),
                    ("totalVirtual", ctypes.c_ulonglong),
                    ("availableVirtual", ctypes.c_ulonglong),
                    ("availableExtendedVirtual", ctypes.c_ulonglong)]

    try:
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]

        def ticks() -> tuple[int, int, int]:
            samples = (FileTime(), FileTime(), FileTime())
            if not kernel.GetSystemTimes(*(ctypes.byref(sample) for sample in samples)):
                raise OSError(ctypes.get_last_error())
            return tuple((sample.high << 32) | sample.low for sample in samples)  # type: ignore[return-value]

        first = ticks()
        time.sleep(PROC_SAMPLE_SECONDS)
        second = ticks()
        memory = MemoryStatus()
        memory.length = ctypes.sizeof(MemoryStatus)
        if not kernel.GlobalMemoryStatusEx(ctypes.byref(memory)):
            raise OSError(ctypes.get_last_error())
    except (OSError, AttributeError):
        return None
    total = int(memory.totalPhysical)
    available = int(memory.availablePhysical)
    return {"cpuPercent": windows_cpu_percent(first, second), "loadAverage": None,
            "memoryUsedBytes": max(0, total - available), "memoryTotalBytes": total}


def darwin_system() -> dict[str, Any] | None:
    """macOS CPU, load average, and working memory via Mach APIs (0.1s, no `top` spawn).

    Uses `host_processor_info(PROCESSOR_CPU_LOAD_INFO)` rather than
    `host_statistics(HOST_CPU_LOAD_INFO)` because macOS Tahoe rate-limits the
    latter to zero-delta snapshots under repeated reads, which would silently
    fall back to spawning `top -l 2`.
    """
    if sys.platform != "darwin":
        return None
    try:
        import ctypes
    except ImportError:
        return None
    PROCESSOR_CPU_LOAD_INFO = 2
    CPU_STATE_MAX = 4
    HOST_VM_INFO64 = 4
    HOST_VM_INFO64_COUNT = 38  # sizeof(vm_statistics64_data_t) / sizeof(natural_t)

    class _VmStat64(ctypes.Structure):
        _fields_ = [
            ("free_count", ctypes.c_uint32),
            ("active_count", ctypes.c_uint32),
            ("inactive_count", ctypes.c_uint32),
            ("wire_count", ctypes.c_uint32),
            ("zero_fill_count", ctypes.c_uint64),
            ("reactivations", ctypes.c_uint64),
            ("pageins", ctypes.c_uint64),
            ("pageouts", ctypes.c_uint64),
            ("faults", ctypes.c_uint64),
            ("cow_faults", ctypes.c_uint64),
            ("lookups", ctypes.c_uint64),
            ("hits", ctypes.c_uint64),
            ("purges", ctypes.c_uint64),
            ("purgeable_count", ctypes.c_uint32),
            ("speculative_count", ctypes.c_uint32),
            ("decompressions", ctypes.c_uint64),
            ("compressions", ctypes.c_uint64),
            ("swapins", ctypes.c_uint64),
            ("swapouts", ctypes.c_uint64),
            ("compressor_page_count", ctypes.c_uint32),
            ("throttled_count", ctypes.c_uint32),
            ("external_page_count", ctypes.c_uint32),
            ("internal_page_count", ctypes.c_uint32),
            ("total_uncompressed_pages_in_compressor", ctypes.c_uint64),
        ]

    try:
        libc = ctypes.CDLL(None)
        libc.mach_host_self.restype = ctypes.c_uint
        libc.mach_task_self.restype = ctypes.c_uint
        libc.host_processor_info.argtypes = [
            ctypes.c_uint,
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_uint),
            ctypes.POINTER(ctypes.POINTER(ctypes.c_uint32)),
            ctypes.POINTER(ctypes.c_uint),
        ]
        libc.host_processor_info.restype = ctypes.c_int
        libc.vm_deallocate.argtypes = [ctypes.c_uint, ctypes.c_void_p, ctypes.c_size_t]
        libc.vm_deallocate.restype = ctypes.c_int
        libc.host_statistics64.argtypes = [
            ctypes.c_uint, ctypes.c_int, ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint),
        ]
        libc.host_statistics64.restype = ctypes.c_int
        host = libc.mach_host_self()
        task = libc.mach_task_self()

        def _cpu_ticks() -> list[tuple[int, int, int, int]] | None:
            ncpu = ctypes.c_uint(0)
            info_ptr = ctypes.POINTER(ctypes.c_uint32)()
            info_cnt = ctypes.c_uint(0)
            rc = libc.host_processor_info(
                host, PROCESSOR_CPU_LOAD_INFO,
                ctypes.byref(ncpu), ctypes.byref(info_ptr), ctypes.byref(info_cnt),
            )
            if rc != 0 or not info_ptr:
                return None
            try:
                count = int(ncpu.value)
                needed = count * CPU_STATE_MAX
                if int(info_cnt.value) < needed or count <= 0:
                    return None
                return [
                    (
                        int(info_ptr[i * CPU_STATE_MAX]),
                        int(info_ptr[i * CPU_STATE_MAX + 1]),
                        int(info_ptr[i * CPU_STATE_MAX + 2]),
                        int(info_ptr[i * CPU_STATE_MAX + 3]),
                    )
                    for i in range(count)
                ]
            finally:
                libc.vm_deallocate(
                    task,
                    ctypes.cast(info_ptr, ctypes.c_void_p),
                    int(info_cnt.value) * ctypes.sizeof(ctypes.c_uint32),
                )

        first = _cpu_ticks()
        time.sleep(PROC_SAMPLE_SECONDS)
        second = _cpu_ticks()
        cpu: float | None = None
        if first is not None and second is not None:
            total_t = 0
            idle_t = 0
            for a, b in zip(first, second):
                du = (b[0] - a[0]) & 0xFFFFFFFF
                ds = (b[1] - a[1]) & 0xFFFFFFFF
                di = (b[2] - a[2]) & 0xFFFFFFFF
                dn = (b[3] - a[3]) & 0xFFFFFFFF
                total_t += du + ds + di + dn
                idle_t += di
            if total_t > 0:
                cpu = max(0.0, min(100.0, 100.0 * (total_t - idle_t) / total_t))

        averages: list[float] | None = None
        try:
            averages = [round(x, 2) for x in os.getloadavg()]
        except OSError:
            pass

        used: int | None = None
        total: int | None = None
        page_size = int(os.sysconf("SC_PAGE_SIZE"))
        phys_pages = int(os.sysconf("SC_PHYS_PAGES"))
        if page_size > 0 and phys_pages > 0:
            total = page_size * phys_pages
            vm = _VmStat64()
            vcount = ctypes.c_uint(HOST_VM_INFO64_COUNT)
            if libc.host_statistics64(host, HOST_VM_INFO64, ctypes.byref(vm), ctypes.byref(vcount)) == 0:
                app_pages = max(0, int(vm.internal_page_count) - int(vm.purgeable_count))
                used_pages = app_pages + int(vm.wire_count) + int(vm.compressor_page_count)
                used = min(total, used_pages * page_size)
        if cpu is None and averages is None and used is None:
            return None
        return {"cpuPercent": cpu, "loadAverage": averages,
                "memoryUsedBytes": used, "memoryTotalBytes": total}
    except (OSError, AttributeError, ValueError):
        return None


def system_load(environment: Mapping[str, str], seconds: float) -> dict[str, Any] | None:
    """What the whole machine is doing, or None where the platform does not say."""
    try:
        if PLATFORM == "nt":
            # The platform's own interface first: on Windows 11 24H2 there is no
            # `wmic` to call, and PowerShell takes longer to start than a read
            # may wait, so a machine that answers kernel32 draws its meters at
            # once and the commands behind it are kept for the machine where
            # that call is refused.
            direct = windows_system()
            if direct is not None and (direct["cpuPercent"] is not None
                                       or direct["memoryUsedBytes"] is not None):
                return direct
            wmic = parse_wmic_system(
                _print(environment, ["wmic", "OS", "get",
                                     "FreePhysicalMemory,TotalVisibleMemorySize", "/value"],
                       seconds) or "",
                _print(environment, ["wmic", "cpu", "get", "LoadPercentage", "/value"],
                       seconds) or "")
            if wmic is not None:
                return wmic
            # Windows 11 24H2 turns `wmic` off by default, so the same three
            # figures come from the interface it points people at, printed in
            # the shape the wmic parser already reads.
            return parse_wmic_system(
                _print(environment, ["powershell", "-NoProfile", "-NonInteractive",
                                     "-Command", _POWERSHELL_SYSTEM], seconds + 4.0) or "",
                "")
        if sys.platform == "darwin":
            direct = darwin_system()
            if direct is not None and direct["cpuPercent"] is not None and direct["memoryUsedBytes"] is not None:
                return direct
            # Fallback to `top -l 2 -n 0 -s 1` if Mach host_statistics is unavailable.
            printed = _print(environment, ["top", "-l", "2", "-n", "0", "-s", "1"],
                             seconds + 1.0)
            return parse_top_system(printed) if printed is not None else None
        first = _file_text("/proc/stat")
        if not first:
            return None
        time.sleep(PROC_SAMPLE_SECONDS)
        return parse_proc_system(first, _file_text("/proc/stat"), _file_text("/proc/loadavg"),
                                 _file_text("/proc/meminfo"))
    except OSError:
        return None


def _proc_basename(raw: str) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    head = text.split()[0].strip("'\"")
    return os.path.basename(head).lower()


def _is_local_llm_proc(cmdline: str, proc_name: str = "") -> bool:
    if _proc_basename(proc_name) in _LOCAL_LLM_PROCS:
        return True
    tokens = str(cmdline or "").strip().split()
    if not tokens:
        return False
    if _proc_basename(tokens[0]) in _LOCAL_LLM_PROCS:
        return True
    for idx in range(len(tokens) - 1):
        if tokens[idx] == "-m":
            mod = tokens[idx + 1].strip("'\"").lower()
            if mod in ("mlx_lm.server", "vllm") or mod.startswith("vllm."):
                return True
    return False


def extract_local_llm_label(cmdline: str) -> str:
    """Return a sanitized model alias or filename stem from a local LLM server command line."""
    tokens = str(cmdline or "").strip().split()
    if not tokens:
        return ""
    alias = ""
    model_path = ""
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if tok == "--alias" and idx + 1 < len(tokens):
            alias = tokens[idx + 1].strip("'\"")
            idx += 2
            continue
        if tok.startswith("--alias="):
            alias = tok.split("=", 1)[1].strip("'\"")
            idx += 1
            continue
        if tok in ("-m", "--model") and idx + 1 < len(tokens):
            model_path = tokens[idx + 1].strip("'\"")
            idx += 2
            continue
        if tok.startswith("--model="):
            model_path = tok.split("=", 1)[1].strip("'\"")
            idx += 1
            continue
        idx += 1
    if alias and re.fullmatch(r"[A-Za-z0-9._:/@-]{2,64}", alias):
        return alias[:48]
    if model_path:
        stem = os.path.basename(model_path.replace("\\", "/"))
        stem = re.sub(r"\.(?:gguf|safetensors|bin|pt|pth|mlx)$", "", stem, flags=re.IGNORECASE)
        stem = re.sub(r"(?:[-._]0\d{4}-of-0\d{4})+$", "", stem, flags=re.IGNORECASE)
        stem = re.sub(
            r"(?:[-._](?:UD-)?(?:I?Q\d+(?:_[A-Z0-9]+)*|F(?:P)?16|BF16|FP8|INT[48]|[48]bit))+$",
            "",
            stem,
            flags=re.IGNORECASE,
        )
        if stem and re.fullmatch(r"[A-Za-z0-9._:/@-]{2,64}", stem):
            return stem[:48]
    return ""


def parse_process_owner(cmdline: str, project: str = "", proc_name: str = "") -> str:
    """Derive a concise, secret-free owner label (model, script/job, or VM) from command text."""
    text = str(cmdline or "").strip()
    pname = _proc_basename(proc_name)
    if pname.startswith("(") and pname.endswith(")") and len(pname) > 2:
        inner = pname[1:-1]
        if re.fullmatch(r"[a-z0-9._-]{2,24}", inner):
            return f"exited {inner}"
    if _is_local_llm_proc(text, proc_name):
        return extract_local_llm_label(text)
    low = text.lower()
    exe = _proc_basename(text) or pname
    if exe.startswith("com.apple.virtualization") or pname.startswith("com.apple.virtualization"):
        if "docker" in low or not text:
            return "Docker Desktop VM"
        return ""
    if exe.startswith("com.docker.back") or pname.startswith("com.docker.back") or exe == "docker-agent":
        return "Docker Desktop"
    if exe == "lsof" and ("-d cwd" in low or "-a -d cwd" in low):
        return "cwd probe"
    if exe in ("mcp-broker-client", "mcp-broker-daemon"):
        return "mcp-broker"
    if exe == "cloudflared":
        return "tunnel" if "tunnel" in low else "cloudflared"
    if exe == "tmutil":
        return "Time Machine"

    repo = str(project or "").strip()
    script = ""
    job = ""
    subcmd = ""
    tokens = text.split() if text else []
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if tok == "--job" and idx + 1 < len(tokens):
            raw_job = re.sub(r"^com\.[^.]+\.", "", tokens[idx + 1].strip())
            if re.fullmatch(r"[A-Za-z0-9._-]{2,48}", raw_job):
                job = raw_job
            idx += 2
            continue
        if tok == "-m" and idx + 1 < len(tokens):
            mod = tokens[idx + 1].strip().split(".")[0]
            if re.fullmatch(r"[A-Za-z0-9_-]{2,32}", mod):
                subcmd = mod
            idx += 2
            continue
        if idx > 0 and not tok.startswith("-"):
            tok_low = tok.lower()
            if not script and any(tok_low.endswith(ext) for ext in _SCRIPT_EXTS):
                base = os.path.basename(tok.replace("\\", "/"))
                if re.fullmatch(r"[A-Za-z0-9._-]{2,48}", base):
                    script = base
            elif not subcmd and tok_low in _SAFE_SUBCMDS:
                subcmd = tok_low
        idx += 1

    parts: list[str] = []
    primary = job or script or subcmd
    if primary:
        parts.append(primary)
    if repo and repo not in primary:
        parts.append(repo)
    return " · ".join(parts)[:48]


def _batch_pid_cmdlines(pids: list[int], environment: Mapping[str, str],
                        seconds: float) -> dict[int, tuple[int, str]]:
    """Read (ppid, cmdline) for a small set of PIDs (procfs on Linux, single ps on macOS)."""
    clean_pids = sorted({int(p) for p in pids if isinstance(p, int) and p > 0
                         and (sys.platform != "darwin" or p <= 99999)})
    if not clean_pids:
        return {}
    out: dict[int, tuple[int, str]] = {}
    if sys.platform.startswith("linux") and Path("/proc").is_dir():
        for pid in clean_pids:
            try:
                raw_cmd = Path(f"/proc/{pid}/cmdline").read_bytes()
                cmd = " ".join(part.decode("utf-8", "replace") for part in raw_cmd.split(b"\x00") if part)
                stat_txt = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
                rparen = stat_txt.rfind(")")
                ppid = int(stat_txt[rparen + 2:].split()[1]) if rparen > 0 else 0
                out[pid] = (ppid, cmd)
            except (OSError, ValueError, IndexError):
                continue
        return out
    if os.name == "nt":
        return out
    resolved = resolve_command(["ps", "-p", ",".join(str(p) for p in clean_pids),
                                "-o", "pid=,ppid=,command="], environment)
    if resolved is None:
        return out
    try:
        completed = subprocess.run(resolved, capture_output=True, text=True,
                                   env=dict(environment), timeout=min(seconds, 1.5),
                                   errors="replace")
    except (subprocess.TimeoutExpired, OSError):
        return out
    # ps exits non-zero if one PID in the batch exited while still writing rows for live ones.
    for line in (completed.stdout or "").splitlines():
        fields = line.strip().split(None, 2)
        if len(fields) >= 2 and fields[0].isdigit() and fields[1].isdigit():
            out[int(fields[0])] = (int(fields[1]), fields[2] if len(fields) > 2 else "")
    return out


def _tmux_pane_map(environment: Mapping[str, str], seconds: float) -> dict[int, tuple[str, bool]]:
    """Cached map of tmux pane_pid -> (session_name, is_attached) for CLI attribution."""
    global _TMUX_CACHE
    now = time.monotonic()
    if now - _TMUX_CACHE[0] < _TMUX_TTL_SECONDS:
        return _TMUX_CACHE[1]
    found: dict[int, tuple[str, bool]] = {}
    resolved = resolve_command(
        ["tmux", "list-panes", "-a", "-F", "#{pane_pid}\t#{session_name}\t#{session_attached}"],
        environment,
    )
    if resolved is not None:
        try:
            completed = subprocess.run(resolved, capture_output=True, text=True,
                                       env=dict(environment), timeout=min(seconds, 1.0),
                                       errors="replace")
            if completed.returncode == 0:
                for line in (completed.stdout or "").splitlines():
                    parts = line.split("\t")
                    if len(parts) >= 3 and parts[0].isdigit():
                        found[int(parts[0])] = (parts[1].strip(), parts[2].strip() not in ("0", ""))
        except (subprocess.TimeoutExpired, OSError):
            pass
    _TMUX_CACHE = (now, found)
    return found


def enrich_process_owners(chosen: list[dict[str, Any]], directories: Mapping[int, Path],
                          environment: Mapping[str, str], seconds: float,
                          name_limit: int) -> None:
    """Attach secret-free owner labels (model alias, ancestor script/job, detached tmux)."""
    if not chosen:
        return
    pids = [int(row["pid"]) for row in chosen if isinstance(row.get("pid"), int)]
    has_sys_path = _has_system_path(environment)
    info = _batch_pid_cmdlines(pids, environment, seconds) if has_sys_path else {}
    # Climb up to 3 ancestor hops for generic tools or LLM CLIs so trigger jobs and tmux panes resolve.
    frontier = [
        info[pid][0] for pid in pids
        if pid in info and info[pid][0] > 1 and info[pid][0] not in info
    ]
    for _ in range(3):
        if not frontier:
            break
        parents = _batch_pid_cmdlines(frontier, environment, seconds)
        info.update(parents)
        frontier = [
            ppid for ppid, _ in parents.values()
            if ppid > 1 and ppid not in info
        ]

    has_cli = has_sys_path and any(_proc_basename(row.get("command", "")) in _LLM_CLI_PROCS for row in chosen)
    tmux_map = _tmux_pane_map(environment, seconds) if has_cli else {}

    for row in chosen:
        pid = int(row["pid"])
        proc_name = str(row.get("command", ""))
        pname = _proc_basename(proc_name)
        ppid, cmdline = info.get(pid, (0, ""))

        if _is_local_llm_proc(cmdline, proc_name):
            label = extract_local_llm_label(cmdline or proc_name)
            if label:
                row["owner"] = clean_name(label, name_limit)
            row.pop("project", None)
            row.pop("project_root", None)
            continue

        if pname in _LLM_CLI_PROCS:
            base_label = str(row.get("project") or "").strip()
            if not base_label:
                cwd = directories.get(pid)
                if cwd is not None and cwd.name and cwd.name.lower() not in _AMBIGUOUS_DIR_NAMES:
                    base_label = cwd.name
            tmux_note = ""
            cur = pid
            for _ in range(5):
                if cur in tmux_map:
                    sess_name, attached = tmux_map[cur]
                    if not attached:
                        tmux_note = f"detached tmux:{sess_name}" if sess_name else "detached tmux"
                    break
                cur = info.get(cur, (0, ""))[0]
                if cur <= 1:
                    break
            parts = [p for p in (base_label, tmux_note) if p]
            if parts:
                row["owner"] = clean_name(" · ".join(parts), name_limit)
            continue

        owner = parse_process_owner(cmdline, str(row.get("project") or ""), proc_name)
        if not owner and pname in _GENERIC_OWNER_PROCS:
            cur = ppid
            for _ in range(4):
                if cur <= 1 or cur not in info:
                    break
                cur_ppid, cur_cmd = info[cur]
                cand = parse_process_owner(cur_cmd, str(row.get("project") or ""), "")
                if cand:
                    owner = f"<- {cand}"
                    break
                cur = cur_ppid
        if owner and owner != row.get("project"):
            row["owner"] = clean_name(owner, name_limit)


def read_load(config: Mapping[str, Any], *, now: float | None = None,
              environ: Mapping[str, str] | None = None) -> dict[str, Any]:
    """The processes under the most load, each with the project it works in."""
    source = config["sources"]["load"]
    clock = float(now) if now is not None else time.time()
    errors: list[dict[str, str]] = []
    result: dict[str, Any] = {"state": "disabled", "sampled_at": clock, "total": 0,
                              "system": None, "processes": [], "errors": errors}
    if not source["enabled"]:
        return result
    inherited = dict(os.environ if environ is None else environ)
    # Both calls are handed the same stripped environment, and every command is
    # resolved on the PATH the child actually receives.
    environment = child_environment(config["runtime"]["childEnvironment"], inherited)
    # Run system meters concurrently with the process table sample so the 0.1s
    # CPU tick window overlaps `ps -Ao` instead of serializing behind it.
    with ThreadPoolExecutor(max_workers=2) as pool:
        sys_future = pool.submit(system_load, environment, float(config["timeouts"]["commandSeconds"]))
        try:
            rows, unreadable = _sample(config, environment)
        except MissingCommand as missing:
            result["system"] = sys_future.result()
            result["state"] = "unavailable"
            errors.append({"source": "load", "reason": str(missing)})
            return result
        except ReaderFailure as failure:
            result["system"] = sys_future.result()
            result["state"] = "failed"
            errors.append({"source": "load", "reason": str(failure)})
            return result
        result["system"] = sys_future.result()
    if not rows:
        result["state"] = "failed" if unreadable else "empty"
        if unreadable:
            errors.append({"source": "load", "reason": "the process list did not read"})
        return result
    top = int(source["top"])
    chosen = _ranked(rows, top)
    directories = working_directories([row["pid"] for row in chosen], environment,
                                      float(config["timeouts"]["commandSeconds"]),
                                      int(config["limits"]["jobStateBytes"]))
    name_limit = int(config["limits"]["nameCharacters"])
    for row in chosen:
        directory = directories.get(row["pid"])
        found = project_of(directory) if directory is not None else None
        if found is not None:
            project, root = found
            row["project_root"] = clean_name(root, len(root))
            row["project"] = clean_name(project, name_limit)
    enrich_process_owners(chosen, directories, environment,
                          float(config["timeouts"]["commandSeconds"]), name_limit)
    result.update(state="ready", total=len(rows), processes=chosen)
    return result


