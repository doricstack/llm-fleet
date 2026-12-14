#!/usr/bin/env python3
"""Tests for built-in cross-platform Disk telemetry reader."""

from __future__ import annotations

from collections import namedtuple
import json
from pathlib import Path
import sys
import tempfile
import unittest

PLUGIN_ROOT = Path(__file__).resolve().parents[1] / "plugins" / "llm-fleet"
if str(PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(PLUGIN_ROOT))

from readers.disk import read_disk, wsl_drvfs_mounts  # noqa: E402

_Usage = namedtuple("_Usage", ("total", "used", "free"))
_Stat = namedtuple("_Stat", ("st_dev",))
GIB = 1024 ** 3


class DiskReaderTests(unittest.TestCase):
    def test_wsl_drvfs_mounts_extracts_local_drives_and_skips_network_mounts(self) -> None:
        sample = "\n".join([
            "C:\\ /mnt/c drvfs rw,relatime 0 0",
            "D:\\ /mnt/d 9p rw,aname=drvfs;path=D:\\ 0 0",
            "remote: /mnt/z fuse.rclone rw 0 0",
            "tmpfs /mnt/t tmpfs rw 0 0",
            "overlay / overlay rw 0 0",
        ])
        self.assertEqual(
            wsl_drvfs_mounts(sample),
            [("Windows C:", "/mnt/c"), ("Windows D:", "/mnt/d")],
        )

    def test_read_disk_on_wsl_reports_linux_root_windows_c_and_reclaimable(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            costs = Path(td)
            (costs / "claude-disk.json").write_text(
                json.dumps({"free_gb": 280, "reclaimable_gb": 12, "ts": 1_800_000_000.0}),
                encoding="utf-8",
            )
            cfg = {"sources": {"statusline": {"enabled": True, "sessionCosts": str(costs)}}}
            mounts = "C:\\ /mnt/c drvfs rw 0 0\n"
            usages = {
                "/": _Usage(200 * GIB, 80 * GIB, 120 * GIB),
                "/mnt/c": _Usage(500 * GIB, 410 * GIB, 90 * GIB),
            }
            devs = {"/": _Stat(1), "/mnt/c": _Stat(2)}
            doc = read_disk(
                cfg,
                now=1_800_000_100.0,
                environ={"WSL_DISTRO_NAME": "Ubuntu-24.04"},
                system_name="Linux",
                release="6.6.87-microsoft-standard-WSL2",
                mounts_text=mounts,
                disk_usage_fn=lambda p: usages[p],
                stat_fn=lambda p: devs[p],
            )
            self.assertEqual(doc["state"], "ready")
            titles = [r["title"] for r in doc["rows"]]
            self.assertEqual(titles, ["Linux /", "Windows C:", "Reclaimable"])
            self.assertEqual(doc["rows"][0]["state"], "passed")
            self.assertEqual(doc["rows"][1]["state"], "waiting")
            self.assertIn("120G free (/)", doc["summary"])
            self.assertIn("90G free (C:)", doc["summary"])
            self.assertIn("12G purge", doc["summary"])

    def test_read_disk_on_macos_dedupes_root(self) -> None:
        cfg: dict = {}
        doc = read_disk(
            cfg,
            now=1_800_000_100.0,
            environ={},
            system_name="Darwin",
            release="24.0.0",
            disk_usage_fn=lambda _p: _Usage(1000 * GIB, 700 * GIB, 300 * GIB),
            stat_fn=lambda _p: _Stat(10),
        )
        self.assertEqual(doc["state"], "ready")
        self.assertEqual(len(doc["rows"]), 1)
        self.assertEqual(doc["rows"][0]["title"], "macOS /")
        self.assertEqual(doc["rows"][0]["detail"], "300 GiB free")
        self.assertEqual(doc["rows"][0]["slot"], "70%")


if __name__ == "__main__":
    unittest.main()
