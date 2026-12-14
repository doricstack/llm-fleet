#!/usr/bin/env python3
"""Built-in cross-platform Disk telemetry reader (macOS, Linux, and Windows/WSL).

Read-only and zero-subprocess: uses stdlib ``shutil.disk_usage()`` and
``os.stat()`` to measure local filesystems (<1ms), plus an optional read-only
lookup of the shared statusline ``claude-disk.json`` reclaimable cache when
configured. Never blocks on network or FUSE mounts (e.g. ``fuse.rclone``).
"""

from __future__ import annotations

import os
from pathlib import Path
import platform
import re
import shutil
import time
from typing import Any, Callable, Mapping

from .runtime import read_bounded_json

_DISK_GIB = 1024 ** 3
_DISK_CACHE_STALE_SECONDS = 4 * 3600
_WSL_DRVFS_MOUNT_RE = re.compile(r"^/mnt/([a-zA-Z])$")
_DISK_CACHE_FILE = "claude-disk.json"


def wsl_drvfs_mounts(mounts_text: str | None = None) -> list[tuple[str, str]]:
    """Return sorted ``(label, mount_path)`` pairs for local WSL Windows DrvFs drives."""
    text = mounts_text
    if text is None:
        try:
            text = Path("/proc/mounts").read_text(encoding="utf-8", errors="ignore")
        except OSError:
            return []
    found: dict[str, str] = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 4:
            continue
        target, fstype, opts = parts[1], parts[2].lower(), parts[3].lower()
        match = _WSL_DRVFS_MOUNT_RE.fullmatch(target)
        if not match:
            continue
        if fstype == "drvfs" or (fstype == "9p" and "drvfs" in opts):
            letter = match.group(1).lower()
            found[letter] = target
    return [(f"Windows {letter.upper()}:", found[letter]) for letter in sorted(found)]


def read_disk(
    config: Mapping[str, Any],
    *,
    now: float | None = None,
    environ: Mapping[str, str] | None = None,
    system_name: str | None = None,
    release: str | None = None,
    mounts_text: str | None = None,
    disk_usage_fn: Callable[[str], Any] | None = None,
    stat_fn: Callable[[str], Any] | None = None,
) -> dict[str, Any]:
    """Read local volume free/used space and optional cached reclaimable bytes."""
    pane_sections = (config.get("pane") or {}).get("sections") or {}
    section_cfg = pane_sections.get("disk") or {}
    document: dict[str, Any] = {
        "state": "empty",
        "title": str(section_cfg.get("title") or "Disk"),
        "legend": section_cfg.get("legend") or "Local disk usage and reclaimable caches across OS and WSL volumes.",
        "visible": bool(section_cfg.get("visible", True)),
        "collapsed": bool(section_cfg.get("collapsed", False)),
        "off": bool(section_cfg.get("off", False)),
        "hideWhenEmpty": bool(section_cfg.get("hideWhenEmpty", True)),
        "maxRows": int(section_cfg.get("maxRows") or 8),
        "summary": None,
        "rows": [],
        "printed": 0,
        "errors": [],
    }

    sys_name = system_name if system_name is not None else platform.system()
    rel = release if release is not None else platform.release()
    env = os.environ if environ is None else environ
    usage_fn = shutil.disk_usage if disk_usage_fn is None else disk_usage_fn
    st_fn = os.stat if stat_fn is None else stat_fn
    clock = time.time() if now is None else float(now)

    is_wsl = sys_name == "Linux" and (bool(env.get("WSL_DISTRO_NAME")) or "microsoft" in rel.lower())
    candidates: list[tuple[str, str, str]] = []
    if is_wsl:
        candidates.append(("Linux /", "/", "/"))
        for label, mount_path in wsl_drvfs_mounts(mounts_text):
            drive_tag = label.split()[-1]
            candidates.append((label, drive_tag, mount_path))
    elif sys_name == "Darwin":
        candidates.append(("macOS /", "/", "/"))
    elif sys_name == "Windows":
        system_drive = env.get("SystemDrive") or "C:"
        candidates.append((f"Windows {system_drive}", system_drive, system_drive + "\\"))
    else:
        candidates.append(("Root /", "/", "/"))
        candidates.append(("/home", "/home", "/home"))

    seen_devs: set[int] = set()
    rows: list[dict[str, Any]] = []
    summary_parts: list[tuple[str, int]] = []
    for title, short_tag, mount_path in candidates:
        try:
            dev = int(getattr(st_fn(mount_path), "st_dev", 0))
            if dev and dev in seen_devs:
                continue
            usage = usage_fn(mount_path)
        except OSError:
            continue
        if dev:
            seen_devs.add(dev)
        total_gib = max(0, int(round(usage.total / _DISK_GIB)))
        used_gib = max(0, int(round(usage.used / _DISK_GIB)))
        free_gib = max(0, int(usage.free // _DISK_GIB))
        if total_gib <= 0:
            continue
        denom = usage.used + usage.free
        used_pct = int(round((usage.used * 100.0) / denom)) if denom > 0 else 0
        if used_pct >= 90 or (total_gib >= 20 and free_gib < 20):
            row_state = "failed"
        elif used_pct >= 80 or (total_gib >= 50 and free_gib < 50):
            row_state = "waiting"
        else:
            row_state = "passed"
        rows.append({
            "title": title,
            "state": row_state,
            "detail": f"{free_gib} GiB free",
            "slot": f"{used_pct}%",
            "done": min(used_gib, total_gib),
            "total": total_gib,
            "failed": None,
        })
        summary_parts.append((short_tag, free_gib))

    # Optional read-only reclaimable figure from shared statusline cache (zero walks).
    limit_bytes = int((config.get("limits") or {}).get("jobStateBytes") or 262144)
    cache_candidates: list[Path] = []
    cache_env = str(env.get("CLAUDE_DISK_CACHE") or "").strip()
    if cache_env:
        cache_candidates.append(Path(cache_env).expanduser())
    statusline_cfg = (config.get("sources") or {}).get("statusline") or {}
    costs_dir = statusline_cfg.get("sessionCosts")
    if isinstance(costs_dir, str) and costs_dir.strip():
        cache_candidates.append(Path(costs_dir).expanduser() / _DISK_CACHE_FILE)

    reclaim_summary = ""
    for cache_file in cache_candidates:
        if not cache_file.is_file():
            continue
        cached = read_bounded_json(cache_file, limit_bytes)
        if not isinstance(cached, Mapping):
            continue
        try:
            reclaim_gb = int(cached.get("reclaimable_gb") or 0)
            ts = float(cached.get("ts") or 0)
        except (TypeError, ValueError):
            continue
        if reclaim_gb >= 1:
            stale = "?" if (ts > 0 and (clock - ts) > _DISK_CACHE_STALE_SECONDS) else ""
            rows.append({
                "title": "Reclaimable",
                "state": "waiting" if reclaim_gb >= 20 else "passed",
                "detail": "purgeable caches",
                "slot": f"{reclaim_gb} GiB{stale}",
                "done": None,
                "total": None,
                "failed": None,
            })
            if reclaim_gb >= 5:
                reclaim_summary = f"{reclaim_gb}G{stale} purge"
        break

    if not rows:
        return document
    if len(summary_parts) == 1:
        summary = f"{summary_parts[0][1]}G free"
    elif summary_parts:
        summary = " · ".join(f"{free_gib}G free ({tag})" for tag, free_gib in summary_parts[:3])
    else:
        summary = f"{len(rows)} disk"
    if reclaim_summary:
        summary = f"{summary} · {reclaim_summary}"
    document["state"] = "ready"
    document["rows"] = rows
    document["printed"] = len(rows)
    document["summary"] = summary
    return document
