#!/usr/bin/env python3
"""Session Context reader: realtime breakdown of what sits in active context.

Reads strictly read-only from the active session's transcript (Claude Code
JSONL + statusline payload, OpenCode SQLite + config + optional Antigravity
transcript, or Codex rollout JSONL), resets active attention scoring at the
most recent compaction boundary while preserving lifetime `total_turns`,
`compactions`, `transcript_bytes`, and `session_age_severity` /
`session_age_reason` advisories (via bounded tail reads plus streaming prefix
scans on large JSONL transcripts), and maps every component onto the three LLM
attention zones (Liu et al., Lost in the Middle):

- Primacy (0-20%): high-attention prefix (system prompt, startup instructions).
- Valley  (20-80%): low-attention trough where mid-session rules, skills, and
  hooks sink as later turns accumulate (context rot).
- Recency (80-100%): high-attention tail (recent turns, fresh tool outputs,
  newly injected hooks/rules/skills).

Honesty contract:
- Total active tokens come verbatim from the provider's latest reported usage
  when available (`tokens_exact: true`).
- Per-component token shares and 0-100% timeline positions are byte-weighted
  across the active post-compaction stream and normalized to that exact total
  (or estimated at 4 chars/token when no provider usage exists yet).
- Nothing is fabricated when no session transcript is available (`state: empty`
  or `unavailable`).
"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import time
from typing import Any, Callable, Mapping, Sequence

if __package__ in (None, ""):
    import plugin_root  # noqa: F401

from readers.codex_usage import rollout_files
from readers.jobs import short_path
from readers.runtime import cut, printable, read_bounded_json, write_private_json
from readers.session import SESSION_PLACEHOLDER, payload_path
from readers.session_usage import SESSION_ID

_GUIDANCE_READ_TOOLS = frozenset({"read", "read_file", "view_file", "cat", "skill"})

STATE_READY = "ready"
STATE_EMPTY = "empty"
STATE_UNAVAILABLE = "unavailable"
STATE_DISABLED = "disabled"
STATE_FAILED = "failed"

# Attention zone boundaries (percentage of active post-compaction context).
PRIMACY_END_PCT = 20
VALLEY_END_PCT = 80

# Canonical dynamic-percentage ROT / Attention-Zone constants (exact match to statusline_core).
PRIMACY_FALLBACK_PCT = 5
PRIMACY_HARD_CAP_PCT = 15
PRIMACY_SANITY_PCT = 70
RECENCY_PCT = 5
SAFE_ABS_PCT = 10
DRIFT_ABS_PCT = 30
DECAY_ABS_PCT = 60
PCT_THRESHOLDS = (40, 60, 80)
ZONE_LABELS = ("SAFE", "DRIFT", "DECAY", "CRIT")
ZONE_SAFE, ZONE_DRIFT, ZONE_DECAY, ZONE_CRIT = 0, 1, 2, 3
ZONE_Q_BANDS = (
    (99, 85),  # SAFE
    (84, 70),  # DRIFT
    (69, 50),  # DECAY
    (49, 20),  # CRIT
)
_PCT_BAND_UPPERS = (40, 60, 80, 100)
TINY_CTX_GUARD = 1000
WARM_WINDOW_SEC = 300.0

# Rot thresholds.
ROT_WARN_THRESHOLD = 30
ROT_ERROR_THRESHOLD = 60
HIGH_FILL_WARN_PCT = 80

# Session transcript-age advisory thresholds.
SESSION_AGE_WARN_COMPACTIONS = 8
SESSION_AGE_CRIT_COMPACTIONS = 12
SESSION_AGE_WARN_TURNS = 100
SESSION_AGE_CRIT_TURNS = 150
SESSION_AGE_WARN_BYTES = 25 * 1024 * 1024
SESSION_AGE_CRIT_BYTES = 50 * 1024 * 1024

# Session IDs that represent an unset or placeholder identity and must never match another session.
_PLACEHOLDER_SESSION_IDS = frozenset({
    "",
    "{session}",
    "placeholder",
    "unknown",
    "none",
    "null",
    "undefined",
})

# Maximum bytes read per transcript tail window to keep latency < 5ms.
MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024
MAX_ITEMS_PER_CATEGORY = 24

CATEGORY_ORDER: tuple[tuple[str, str], ...] = (
    ("system", "System & Instructions"),
    ("rules", "Rules"),
    ("skills", "Skills"),
    ("hooks", "Hooks & Autoload"),
    ("tools", "Tools & MCP"),
    ("chat", "Chat & Tool I/O"),
)

_RULE_PATH_RE = re.compile(
    r"(?:^|/)(?:rules|instructions)/[^/]+\.md$|(?:^|/)(?:AGENTS|CLAUDE|GEMINI)\.md$",
    re.IGNORECASE,
)
_SKILL_PATH_RE = re.compile(
    r"(?:^|/)skills/([^/]+)/(?:SKILL\.md|[^/]+\.md)$",
    re.IGNORECASE,
)
_HOOK_TAG_RE = re.compile(
    r"<(context-autoload|system-update|user-btw|session-relay-[a-z0-9_-]*|shared-guard-[a-z0-9_-]*|system-reminder)\b",
    re.IGNORECASE,
)
_SYNTHETIC_USER_TAG_RE = re.compile(
    r"^\s*<(?:task-notification|local-command-caveat|local-command-stdout|command-name)\b",
    re.IGNORECASE,
)
_COMPACT_MARKER_RE = re.compile(r"\[COMPACT:DONE\]|<CONTEXT_SUMMARY>", re.IGNORECASE)
_JSONC_COMMENT_RE = re.compile(r"(?m)^\s*//.*$")
_TRAILING_COMMA_RE = re.compile(r",\s*([}\]])")

# L1 in-process incremental parse cache keyed by (harness, path_str, st_ino, st_mtime_ns, st_size, max_bytes).
_PARSE_CACHE: dict[tuple[str, str, int, int, int, int], dict[str, Any]] = {}
_CACHE_MAX_ENTRIES = 16

# L2 cross-process disk prefix-scan checkpoint cache for large truncated transcripts.
_PREFIX_CACHE_VERSION = 2
_PREFIX_CACHE_MAX_BYTES = 256 * 1024
_PREFIX_CACHE_MAX_ENTRIES = 64
_PREFIX_SIG_HEAD_BYTES = 256
_PREFIX_SIG_TAIL_BYTES = 64


def _prefix_cache_path(home: Path | None = None) -> Path:
    """Resolve the atomic prefix-checkpoint cache file path, honoring test isolation."""
    env_override = os.environ.get("LLM_FLEET_PREFIX_CACHE", "").strip()
    if env_override:
        return Path(env_override).expanduser()
    default_home = Path.home()
    if home is not None and home != default_home:
        try:
            same_home = home.expanduser().resolve() == default_home.resolve()
        except OSError:
            same_home = False
        if not same_home:
            return home / ".cache" / "llm-fleet" / "prefix-cache.json"
    xdg_cache = os.environ.get("XDG_CACHE_HOME", "").strip()
    if xdg_cache:
        return Path(xdg_cache).expanduser() / "llm-fleet" / "prefix-cache.json"
    if os.name == "nt":
        local_app = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app:
            return Path(local_app) / "llm-fleet" / "prefix-cache.json"
    return default_home / ".cache" / "llm-fleet" / "prefix-cache.json"


def _prefix_signatures(path: Path, offset: int) -> tuple[str, str] | None:
    """Compute compact head + boundary digests for `[0, offset)` to verify append-only continuity."""
    if offset <= 0:
        return None
    try:
        with path.open("rb") as fh:
            head = fh.read(min(_PREFIX_SIG_HEAD_BYTES, offset))
            tail_start = max(0, offset - _PREFIX_SIG_TAIL_BYTES)
            fh.seek(tail_start)
            tail = fh.read(offset - tail_start)
    except OSError:
        return None
    if len(head) < min(_PREFIX_SIG_HEAD_BYTES, offset) or len(tail) < (offset - tail_start):
        return None
    return (
        hashlib.sha256(head).hexdigest()[:16],
        hashlib.sha256(tail).hexdigest()[:16],
    )


def _prefix_cache_key(harness: str, transcript_path: Path) -> str:
    try:
        resolved = str(transcript_path.resolve())
    except OSError:
        resolved = str(transcript_path)
    return f"{harness}:{resolved}"


def _load_prefix_checkpoint(
    harness: str,
    transcript_path: Path,
    read_st: os.stat_result,
    prefix_end: int,
    *,
    home: Path | None = None,
) -> dict[str, Any] | None:
    """Load a verified L2 disk prefix checkpoint for `[0, cached_offset)` when valid."""
    if prefix_end <= 0:
        return None
    cache_path = _prefix_cache_path(home)
    doc = read_bounded_json(cache_path, _PREFIX_CACHE_MAX_BYTES)
    if not isinstance(doc, dict) or doc.get("v") != _PREFIX_CACHE_VERSION:
        return None
    entries = doc.get("entries")
    if not isinstance(entries, dict):
        return None
    entry = entries.get(_prefix_cache_key(harness, transcript_path))
    if not isinstance(entry, dict):
        return None
    if entry.get("v") != _PREFIX_CACHE_VERSION:
        return None
    cached_ino = _safe_int(entry.get("ino"))
    cached_dev = _safe_int(entry.get("dev"))
    cached_offset = _safe_int(entry.get("prefix_end"))
    if cached_ino is None or cached_dev is None or cached_offset is None:
        return None
    if cached_ino != int(read_st.st_ino) or cached_dev != int(read_st.st_dev):
        return None
    if cached_offset <= 0 or cached_offset > prefix_end:
        return None
    sigs = _prefix_signatures(transcript_path, cached_offset)
    if sigs is None:
        return None
    if entry.get("head_sig") != sigs[0] or entry.get("tail_sig") != sigs[1]:
        return None
    return entry


def _save_prefix_checkpoint(
    harness: str,
    transcript_path: Path,
    read_st: os.stat_result,
    prefix_end: int,
    payload: Mapping[str, Any],
    *,
    home: Path | None = None,
) -> None:
    """Persist an L2 prefix-scan checkpoint atomically; fail silently if cache is unwritable."""
    if prefix_end <= 0:
        return
    sigs = _prefix_signatures(transcript_path, prefix_end)
    if sigs is None:
        return
    cache_path = _prefix_cache_path(home)
    existing = read_bounded_json(cache_path, _PREFIX_CACHE_MAX_BYTES)
    entries: dict[str, Any] = {}
    if isinstance(existing, dict) and existing.get("v") == _PREFIX_CACHE_VERSION:
        raw_entries = existing.get("entries")
        if isinstance(raw_entries, dict):
            entries = dict(raw_entries)
    key = _prefix_cache_key(harness, transcript_path)
    entries[key] = {
        "v": _PREFIX_CACHE_VERSION,
        "ino": int(read_st.st_ino),
        "dev": int(read_st.st_dev),
        "prefix_end": int(prefix_end),
        "head_sig": sigs[0],
        "tail_sig": sigs[1],
        "updated_at": int(time.time()),
        **dict(payload),
    }
    if len(entries) > _PREFIX_CACHE_MAX_ENTRIES:
        ordered = sorted(
            entries.items(),
            key=lambda kv: _safe_int(kv[1].get("updated_at")) or 0 if isinstance(kv[1], dict) else 0,
            reverse=True,
        )
        entries = dict(ordered[:_PREFIX_CACHE_MAX_ENTRIES])
    try:
        write_private_json(cache_path, {"v": _PREFIX_CACHE_VERSION, "entries": entries})
    except OSError:
        return


def _cache_lookup(
    harness: str,
    transcript_path: Path,
    st: os.stat_result,
    max_bytes: int,
) -> dict[str, Any] | None:
    key = (harness, str(transcript_path), st.st_ino, st.st_mtime_ns, st.st_size, max_bytes)
    return _PARSE_CACHE.get(key)


def _cache_store(
    harness: str,
    transcript_path: Path,
    st: os.stat_result,
    max_bytes: int,
    parsed: dict[str, Any],
) -> None:
    if len(_PARSE_CACHE) >= _CACHE_MAX_ENTRIES:
        _PARSE_CACHE.clear()
    key = (harness, str(transcript_path), st.st_ino, st.st_mtime_ns, st.st_size, max_bytes)
    _PARSE_CACHE[key] = parsed


def _home_path(home: Path | None) -> Path:
    return home if home is not None else Path.home()


def _is_placeholder_session_id(session_id: str) -> bool:
    sid = (session_id or "").strip()
    return sid.lower() in _PLACEHOLDER_SESSION_IDS


def _is_valid_session_id(session_id: str) -> bool:
    sid = (session_id or "").strip()
    if not sid or sid.lower() in _PLACEHOLDER_SESSION_IDS:
        return False
    return bool(SESSION_ID.fullmatch(sid))


def _parse_epoch_seconds(value: Any) -> float | None:
    """Parse an ISO-8601 string or real Unix epoch (seconds or ms) into epoch seconds."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        try:
            num = float(value)
            if not math.isfinite(num) or num <= 0:
                return None
        except (ValueError, OverflowError, TypeError):
            return None
        if num >= 1_000_000_000_000.0:
            num /= 1000.0
        # Reject small synthetic counter timestamps (e.g., 10, 20 in fixtures).
        return num if num >= 1_000_000_000.0 else None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            iso = text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            ts = dt.timestamp()
            return ts if math.isfinite(ts) and ts >= 1_000_000_000.0 else None
        except (ValueError, OverflowError, OSError):
            pass
        try:
            return _parse_epoch_seconds(float(text))
        except (ValueError, OverflowError, TypeError):
            return None
    return None


def recency_buffer(max_ctx: int) -> int:
    """Recency tail size in tokens (5% of max_ctx)."""
    if max_ctx <= 0:
        return 0
    return max_ctx * RECENCY_PCT // 100


def abs_thresholds(max_ctx: int) -> tuple[int, int, int]:
    """Zone severity thresholds in absolute tokens, keyed to max_ctx."""
    if max_ctx <= 0:
        return (0, 0, 0)
    return (
        max_ctx * SAFE_ABS_PCT // 100,
        max_ctx * DRIFT_ABS_PCT // 100,
        max_ctx * DECAY_ABS_PCT // 100,
    )


def abs_band_uppers(max_ctx: int) -> tuple[int, int, int, int]:
    """Upper bounds for position interpolation within each zone band."""
    if max_ctx <= 0:
        return (0, 0, 0, 0)
    safe_u, drift_u, decay_u = abs_thresholds(max_ctx)
    return (safe_u, drift_u, decay_u, max_ctx)


def primacy_fallback(max_ctx: int) -> int:
    """Fallback when no measured primacy baseline exists (5% of max_ctx)."""
    if max_ctx <= 0:
        return 0
    return max_ctx * PRIMACY_FALLBACK_PCT // 100


def cap_primacy(primacy: int, total_ctx: int, max_ctx: int) -> int:
    """Apply sanity (70% of used ctx) and hard (15% of max_ctx) caps to primacy."""
    if max_ctx <= 0:
        return 0
    max_p = total_ctx * PRIMACY_SANITY_PCT // 100
    hard = max_ctx * PRIMACY_HARD_CAP_PCT // 100
    if primacy > max_p and max_p > 0:
        primacy = max_p
    if primacy > hard:
        primacy = hard
    return max(0, primacy)


def compute_valley(total_ctx: int, primacy: int, max_ctx: int) -> int:
    """Valley = middle context between primacy block and recency tail."""
    return max(0, total_ctx - primacy - recency_buffer(max_ctx))


def vp100(valley: int, primacy: int) -> int:
    """Valley expressed as 100ths relative to primacy (0 if primacy is 0)."""
    return valley * 100 // primacy if primacy > 0 else 0


def _severity_from_thresholds(value: int, thresholds: Sequence[int]) -> int:
    """Return severity level (0-3) by walking threshold tuple."""
    for i, t in enumerate(thresholds):
        if value < t:
            return i
    return len(thresholds)


def _position_in_band(severity: int, valley_frac: int, valley_abs: int, max_ctx: int) -> float:
    """Return 0.0-1.0 position within the severity band."""
    abs_uppers = abs_band_uppers(max_ctx)

    pct_lower = 0 if severity == ZONE_SAFE else _PCT_BAND_UPPERS[severity - 1]
    pct_upper = _PCT_BAND_UPPERS[severity]
    abs_lower = 0 if severity == ZONE_SAFE else abs_uppers[severity - 1]
    abs_upper = abs_uppers[severity]

    pct_width = pct_upper - pct_lower
    abs_width = abs_upper - abs_lower

    pct_pos = (valley_frac - pct_lower) / pct_width if pct_width > 0 else 0.0
    abs_pos = (valley_abs - abs_lower) / abs_width if abs_width > 0 else 0.0

    return max(0.0, min(1.0, max(pct_pos, abs_pos)))


def compute_zone_and_q(valley: int, total_ctx: int, max_ctx: int) -> tuple[str, int]:
    """Unified zone + recall quality score derivation (exact statusline_core math)."""
    if total_ctx <= TINY_CTX_GUARD or max_ctx <= 0:
        return ZONE_LABELS[ZONE_SAFE], 99
    valley_frac = valley * 100 // total_ctx
    pct_sev = _severity_from_thresholds(valley_frac, PCT_THRESHOLDS)
    abs_sev = _severity_from_thresholds(valley, abs_thresholds(max_ctx))
    severity = max(pct_sev, abs_sev)
    q_best, q_worst = ZONE_Q_BANDS[severity]
    pos = _position_in_band(severity, valley_frac, valley, max_ctx)
    q = int(q_best - pos * (q_best - q_worst))
    return ZONE_LABELS[severity], q


def classify_zone(valley: int, total_ctx: int, max_ctx: int) -> str:
    """Zone label only (thin wrapper around compute_zone_and_q)."""
    zone, _ = compute_zone_and_q(valley, total_ctx, max_ctx)
    return zone


def distance_to_next_zone(valley: int, total_ctx: int, max_ctx: int) -> tuple[str | None, int | None]:
    """Tokens of valley growth until the next zone flip (None, None when CRIT or invalid)."""
    if total_ctx <= 0 or max_ctx <= 0:
        return (None, None)

    zone, _ = compute_zone_and_q(valley, total_ctx, max_ctx)
    severity = ZONE_LABELS.index(zone)
    if severity >= ZONE_CRIT:
        return (None, None)

    abs_upper = abs_band_uppers(max_ctx)[severity]
    pct_upper = _PCT_BAND_UPPERS[severity]

    abs_delta = abs_upper - valley
    pct_target = pct_upper * total_ctx // 100
    pct_delta = pct_target - valley

    delta = max(0, min(abs_delta, pct_delta))
    return (ZONE_LABELS[severity + 1], delta)


def _safe_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, float) and math.isfinite(value) and value >= 0:
        return int(value)
    return None


def _sqlite_ro_uri(path: Path) -> str:
    return f"{path.resolve().as_uri()}?mode=ro"


def _is_completed_oc_compaction(row_type: str, mobj: Mapping[str, Any]) -> bool:
    status = str(mobj.get("status") or "").lower()
    if status in ("failed", "pending", "running", "in_progress"):
        return False
    mtype = str(row_type or mobj.get("type") or "").lower()
    if mtype == "compaction":
        return status in ("completed", "done")
    if mobj.get("summary") is True:
        return True
    if str(mobj.get("mode") or "").lower() == "compaction":
        return status in ("completed", "done", "")
    return False


def _short_label(path_str: str, home: Path | None = None) -> str:
    if not path_str:
        return "unknown"
    text = path_str.strip()
    skill_match = _SKILL_PATH_RE.search(text.replace("\\", "/"))
    if skill_match:
        return skill_match.group(1)
    name = Path(text).name
    return name or short_path(text, _home_path(home), 96)


def _classify_path(path_str: str) -> str | None:
    norm = path_str.replace("\\", "/")
    if _SKILL_PATH_RE.search(norm):
        return "skills"
    if _RULE_PATH_RE.search(norm):
        return "rules"
    return None


def _json_byte_len(obj: Any) -> int:
    if obj is None:
        return 0
    if isinstance(obj, str):
        return len(obj.encode("utf-8", errors="ignore"))
    if isinstance(obj, (bytes, bytearray)):
        return len(obj)
    try:
        return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8", errors="ignore"))
    except (TypeError, ValueError):
        return len(str(obj).encode("utf-8", errors="ignore"))


def _zone_for_pct(pos_pct: int) -> str:
    if pos_pct < PRIMACY_END_PCT:
        return "P"
    if pos_pct <= VALLEY_END_PCT:
        return "V"
    return "R"


def _strip_jsonc(raw: str) -> str:
    no_line_comments = _JSONC_COMMENT_RE.sub("", raw)
    return _TRAILING_COMMA_RE.sub(r"\1", no_line_comments)


def _load_jsonc(path: Path) -> dict[str, Any]:
    try:
        raw = path.read_text(encoding="utf-8", errors="ignore")
        parsed = json.loads(_strip_jsonc(raw))
        return parsed if isinstance(parsed, dict) else {}
    except (OSError, ValueError):
        return {}


def _stat_bytes(path: Path) -> int:
    try:
        st = path.stat()
        return int(st.st_size) if st.st_size > 0 else 0
    except OSError:
        return 0


def _format_transcript_size(num_bytes: int) -> str:
    """Format a byte count concisely (e.g. '36 MB', '1.5 MB', '512 KB', '400 B')."""
    if num_bytes >= 1024 * 1024:
        mb = num_bytes / (1024 * 1024)
        return f"{round(mb)} MB" if mb >= 10 else f"{mb:.1f} MB"
    if num_bytes >= 1024:
        return f"{round(num_bytes / 1024)} KB"
    return f"{num_bytes} B"


def classify_session_age(
    compactions: int,
    total_turns: int,
    transcript_bytes: int,
) -> tuple[str, str]:
    """Classify session transcript age into ('ok' | 'warn' | 'critical', reason)."""
    comps = max(0, int(compactions))
    turns_total = max(0, int(total_turns))
    size_bytes = max(0, int(transcript_bytes))

    if (
        comps >= SESSION_AGE_CRIT_COMPACTIONS
        or turns_total >= SESSION_AGE_CRIT_TURNS
        or size_bytes >= SESSION_AGE_CRIT_BYTES
    ):
        severity = "critical"
    elif (
        comps >= SESSION_AGE_WARN_COMPACTIONS
        or turns_total >= SESSION_AGE_WARN_TURNS
        or size_bytes >= SESSION_AGE_WARN_BYTES
    ):
        severity = "warn"
    else:
        return "ok", ""

    parts: list[str] = []
    if comps > 0:
        parts.append(f"{comps} compaction" + ("" if comps == 1 else "s"))
    if turns_total > 0:
        parts.append(f"{turns_total} turn" + ("" if turns_total == 1 else "s"))
    if size_bytes > 0:
        parts.append(_format_transcript_size(size_bytes))
    suffix = (
        "recommend /handoff + new session"
        if severity == "critical"
        else "consider /handoff + new session"
    )
    sep = " \u00b7 "
    return severity, f"{sep.join(parts)} - {suffix}"


def _read_tail_window(path: Path, max_bytes: int) -> tuple[bytes, int, os.stat_result]:
    """Read up to the last `max_bytes` of a JSONL file from a single fstat snapshot.

    Returns `(tail_bytes, prefix_end, stat_result)` where `prefix_end` is the exact
    byte offset at which `tail_bytes` starts (0 when not truncated). Any line
    straddling `file_size - max_bytes` belongs to `[0, prefix_end)` so a streaming
    prefix scan counts every record exactly once.
    """
    with path.open("rb") as fh:
        st = os.fstat(fh.fileno())
        file_size = max(0, int(st.st_size))
        if file_size > max_bytes:
            seek_pos = file_size - max_bytes
            fh.seek(seek_pos)
            raw = fh.read(max_bytes)
            nl_idx = raw.find(b"\n")
            if nl_idx >= 0:
                return raw[nl_idx + 1:], seek_pos + nl_idx + 1, st
            return b"", file_size, st
        return fh.read(file_size), 0, st


def _scan_jsonl_prefix(
    path: Path,
    prefix_end: int,
    *,
    hint_tokens: tuple[bytes, ...],
    classify_record: Callable[[dict[str, Any]], tuple[int, int]],
    case_insensitive: bool = False,
    start_offset: int = 0,
    initial_counts: tuple[int, int, int] = (0, 0, 0),
) -> tuple[int, int, int, int, tuple[int, int, int]]:
    """Stream lines in `[start_offset, prefix_end)` to count `(total_turns, compactions, post_compact_turns)`.

    Also returns `(checkpoint_offset, checkpoint_counts)` advanced only at
    complete `\\n`-terminated line boundaries so checkpoints never land mid-record.
    """
    turns, compactions, post_compact_turns = initial_counts
    ckpt_offset = start_offset
    ckpt_counts = initial_counts
    if prefix_end <= 0 or start_offset >= prefix_end:
        return turns, compactions, post_compact_turns, ckpt_offset, ckpt_counts
    with path.open("rb") as fh:
        if start_offset > 0:
            fh.seek(start_offset)
        while fh.tell() < prefix_end:
            line = fh.readline(prefix_end - fh.tell())
            if not line:
                break
            complete_line = line.endswith(b"\n")
            haystack = line.upper() if case_insensitive else line
            if any(tok in haystack for tok in hint_tokens):
                try:
                    obj = json.loads(line)
                except ValueError:
                    obj = None
                if isinstance(obj, dict):
                    add_turns, add_compactions = classify_record(obj)
                    if add_compactions:
                        compactions += add_compactions
                        post_compact_turns = 0
                    if add_turns:
                        turns += add_turns
                        post_compact_turns += add_turns
            if complete_line:
                ckpt_offset = fh.tell()
                ckpt_counts = (turns, compactions, post_compact_turns)
    return turns, compactions, post_compact_turns, ckpt_offset, ckpt_counts


def _empty_result(
    *,
    state: str = STATE_EMPTY,
    harness: str = "claude",
    reason: str | None = None,
    session_id: str = "",
    turns: int = 0,
    total_turns: int | None = None,
    compactions: int = 0,
    transcript_bytes: int = 0,
    just_compacted: bool = False,
    pre_compact_tokens: int = 0,
) -> dict[str, Any]:
    errors = [{"source": "context", "reason": reason}] if (state == STATE_FAILED and reason) else []
    safe_turns = max(0, int(turns))
    safe_total_turns = max(safe_turns, int(total_turns)) if total_turns is not None else safe_turns
    safe_compactions = max(0, int(compactions))
    safe_transcript_bytes = max(0, int(transcript_bytes))
    age_severity, age_reason = classify_session_age(
        safe_compactions, safe_total_turns, safe_transcript_bytes
    )
    return {
        "state": state,
        "harness": harness,
        "session_id": session_id,
        "active_tokens": None,
        "window_size": None,
        "used_percent": None,
        "tokens_exact": False,
        "turns": safe_turns,
        "total_turns": safe_total_turns,
        "compactions": safe_compactions,
        "transcript_bytes": safe_transcript_bytes,
        "session_age_severity": age_severity,
        "session_age_reason": age_reason,
        "overhead_tokens": 0,
        "overhead_percent": 0,
        "chat_tokens": 0,
        "chat_percent": 0,
        "rot_score": 0,
        "rot_level": "ok",
        "rot_zone": None,
        "recall_pct": None,
        "primacy_tokens": 0,
        "valley_tokens": 0,
        "recency_tokens": 0,
        "next_zone": None,
        "next_delta": None,
        "valley_growth": 0,
        "turns_to_next": None,
        "cache_hit_pct": None,
        "warm": None,
        "just_compacted": bool(just_compacted),
        "pre_compact_tokens": max(0, int(pre_compact_tokens)) if just_compacted else 0,
        "zones": {
            "primacy": {"tokens": 0, "percent": 0, "items": 0, "codes": []},
            "valley": {
                "tokens": 0,
                "percent": 0,
                "items": 0,
                "drifted_rules": 0,
                "drifted_skills": 0,
                "drifted_hooks": 0,
            },
            "recency": {"tokens": 0, "percent": 0, "items": 0, "codes": []},
        },
        "drifted": [],
        "categories": [
            {
                "id": cid,
                "label": label,
                "count": 0,
                "count_label": "0",
                "tokens": 0,
                "percent": 0,
                "zones": [],
                "drifted_count": 0,
                "items": [],
            }
            for cid, label in CATEGORY_ORDER
        ],
        "errors": errors,
    }


def summarize_context(
    events: Sequence[Mapping[str, Any]],
    *,
    harness: str,
    session_id: str = "",
    active_tokens: int | None = None,
    window_size: int | None = None,
    turns: int = 0,
    total_turns: int | None = None,
    compactions: int = 0,
    transcript_bytes: int = 0,
    skill_index_count: int = 0,
    home: Path | None = None,
    primacy_tokens: int | None = None,
    cache_hit_pct: int | None = None,
    warm: bool | None = None,
    just_compacted: bool = False,
    pre_compact_tokens: int = 0,
) -> dict[str, Any]:
    """Compute attention zones, per-category breakdown, Valley drift, and rot score.

    Each event mapping has:
      category: system | rules | skills | hooks | tools | chat
      name: human-readable label
      bytes: positive byte count
      turn: int turn index (0 = startup/primacy)
      path: optional file path
      startup: bool (True for startup instructions / skill index anchored in Primacy)
      guidance: bool (True for dynamically loaded rules/skills/hooks tracked for Valley drift)
      item_key: optional dedup key for re-read / refresh tracking
    """
    valid = [e for e in events if isinstance(e, Mapping) and int(e.get("bytes") or 0) > 0]
    if not valid and not active_tokens:
        return _empty_result(
            state=STATE_EMPTY,
            harness=harness,
            session_id=session_id,
            turns=turns,
            total_turns=total_turns,
            compactions=compactions,
            transcript_bytes=transcript_bytes,
            just_compacted=just_compacted,
            pre_compact_tokens=pre_compact_tokens,
        )

    total_bytes = sum(int(e["bytes"]) for e in valid)
    tokens_exact = active_tokens is not None and active_tokens > 0
    resolved_active = active_tokens if tokens_exact else max(0, round(total_bytes / 4))
    used_percent: int | None = None
    if window_size and window_size > 0 and resolved_active >= 0:
        used_percent = min(100, max(0, round(100 * resolved_active / window_size)))

    # Walk chronologically to place every chunk on the 0-100% active timeline.
    cursor = 0
    placed: list[dict[str, Any]] = []
    latest_by_key: dict[str, dict[str, Any]] = {}
    home_dir = _home_path(home)

    for ev in valid:
        size = int(ev["bytes"])
        start = cursor
        end = cursor + size
        cursor = end
        mid = (start + end) / 2.0
        pos_pct = min(100, max(0, round(100.0 * mid / total_bytes))) if total_bytes > 0 else 0
        is_startup = bool(ev.get("startup", False))
        zone = "P" if is_startup else _zone_for_pct(pos_pct)
        est_tokens = (
            round(resolved_active * size / total_bytes)
            if total_bytes > 0 and resolved_active > 0
            else round(size / 4)
        )
        cat = str(ev.get("category") or "chat")
        if cat not in {c for c, _ in CATEGORY_ORDER}:
            cat = "chat"
        raw_path = ev.get("path")
        display_path = short_path(str(raw_path), home_dir, 120) if raw_path else None
        name = printable(str(ev.get("name") or "item")) or "item"
        item_key = str(ev.get("item_key") or f"{cat}:{display_path or name}")
        entry = {
            "category": cat,
            "name": cut(name, 48) or name,
            "path": display_path,
            "bytes": size,
            "tokens": max(0, est_tokens),
            "pos_pct": pos_pct,
            "zone": zone,
            "turn": int(ev.get("turn") or 0),
            "startup": bool(ev.get("startup", False)),
            "guidance": bool(ev.get("guidance", False)),
            "item_key": item_key,
        }
        placed.append(entry)
        # Keep the latest occurrence per unique item key so re-reading a drifted
        # rule or skill moves it back to Recency and clears its drift warning.
        latest_by_key[item_key] = entry

    # Zone totals.
    zone_bytes = {"P": 0, "V": 0, "R": 0}
    zone_items = {"P": 0, "V": 0, "R": 0}
    zone_cats: dict[str, set[str]] = {"P": set(), "V": set(), "R": set()}
    for entry in placed:
        z = entry["zone"]
        zone_bytes[z] += entry["bytes"]
        zone_items[z] += 1
        zone_cats[z].add(entry["category"])

    # Identify guidance items whose LATEST position sits in the Valley (20-80%).
    drifted: list[dict[str, Any]] = []
    guidance_total_bytes = 0
    guidance_valley_bytes = 0
    for entry in latest_by_key.values():
        if not entry["guidance"] or entry["startup"]:
            continue
        guidance_total_bytes += entry["bytes"]
        if entry["zone"] == "V":
            guidance_valley_bytes += entry["bytes"]
            drifted.append({
                "category": entry["category"],
                "name": entry["name"],
                "path": entry["path"],
                "pos_pct": entry["pos_pct"],
                "turn": entry["turn"],
                "tokens": entry["tokens"],
            })
    drifted.sort(key=lambda d: (-int(d["tokens"]), int(d["pos_pct"])))

    drifted_rules = sum(1 for d in drifted if d["category"] == "rules")
    drifted_skills = sum(1 for d in drifted if d["category"] == "skills")
    drifted_hooks = sum(1 for d in drifted if d["category"] == "hooks")

    # Canonical dynamic-percentage ROT / Attention-Zone engine (statusline_core math).
    max_ctx = window_size if (window_size is not None and window_size > 0) else 0
    if max_ctx > 0:
        raw_primacy = (
            int(primacy_tokens)
            if (primacy_tokens is not None and primacy_tokens > 0)
            else primacy_fallback(max_ctx)
        )
        eff_primacy = cap_primacy(raw_primacy, resolved_active, max_ctx)
        eff_recency = recency_buffer(max_ctx)
        eff_valley = compute_valley(resolved_active, eff_primacy, max_ctx)
        rot_zone, recall_pct = compute_zone_and_q(eff_valley, resolved_active, max_ctx)
        next_zone, next_delta = distance_to_next_zone(eff_valley, resolved_active, max_ctx)
    else:
        eff_primacy = max(0, int(primacy_tokens)) if (primacy_tokens is not None and primacy_tokens > 0) else 0
        eff_recency = 0
        eff_valley = 0
        rot_zone, recall_pct = ZONE_LABELS[ZONE_SAFE], 99
        next_zone, next_delta = None, None

    valley_growth = eff_valley // turns if turns > 1 else 0
    if valley_growth > 0 and next_delta is not None and (next_delta / valley_growth) >= 1:
        turns_to_next: int | None = round(next_delta / valley_growth)
    else:
        turns_to_next = None

    # Compute Drift Rot Score (0-100): Valley guidance drift (65%) + window fill pressure >50% (35%).
    valley_guidance_ratio = (
        guidance_valley_bytes / guidance_total_bytes if guidance_total_bytes > 0 else 0.0
    )
    fill_pressure = (
        max(0.0, (used_percent - 50.0) / 50.0) if used_percent is not None else 0.0
    )
    if turns < 2 and not drifted and fill_pressure <= 0.0:
        drift_rot_score = 0
    else:
        drift_rot_score = min(100, max(0, round(100.0 * (0.65 * valley_guidance_ratio + 0.35 * fill_pressure))))

    if resolved_active > TINY_CTX_GUARD and max_ctx > 0:
        rot_score = max(100 - recall_pct, drift_rot_score)
    else:
        rot_score = drift_rot_score

    zone_sev = 0 if rot_zone == "SAFE" else (1 if rot_zone == "DRIFT" else 2)
    drift_sev = 2 if drift_rot_score >= ROT_ERROR_THRESHOLD else (1 if drift_rot_score >= ROT_WARN_THRESHOLD else 0)
    combined_sev = max(zone_sev, drift_sev)
    if combined_sev >= 2:
        rot_level = "error"
    elif combined_sev == 1:
        rot_level = "warning"
    else:
        rot_level = "ok"

    resolved_cache_hit = (
        min(100, max(0, int(cache_hit_pct)))
        if (cache_hit_pct is not None and not isinstance(cache_hit_pct, bool))
        else None
    )
    resolved_pre_compact = max(0, int(pre_compact_tokens)) if pre_compact_tokens else 0

    # Aggregate categories & child items.
    cat_entries: dict[str, list[dict[str, Any]]] = {cid: [] for cid, _ in CATEGORY_ORDER}
    for entry in placed:
        cat_entries[entry["category"]].append(entry)

    categories_out: list[dict[str, Any]] = []
    overhead_bytes = 0
    chat_bytes = 0

    for cid, label in CATEGORY_ORDER:
        entries = cat_entries[cid]
        c_bytes = sum(e["bytes"] for e in entries)
        if cid == "chat":
            chat_bytes += c_bytes
        else:
            overhead_bytes += c_bytes
        c_tokens = (
            round(resolved_active * c_bytes / total_bytes)
            if total_bytes > 0 and resolved_active > 0
            else round(c_bytes / 4)
        )
        c_pct = round(100.0 * c_bytes / total_bytes) if total_bytes > 0 else 0

        # Merge repeated occurrences by item_key, using the latest zone/position
        # and summed bytes so users see one clean row per file/skill/hook.
        merged: dict[str, dict[str, Any]] = {}
        for e in entries:
            key = e["item_key"]
            if key not in merged:
                merged[key] = {
                    "key": key,
                    "name": e["name"],
                    "path": e["path"],
                    "bytes": e["bytes"],
                    "zone": e["zone"],
                    "pos_pct": e["pos_pct"],
                    "turn": e["turn"],
                    "startup": e["startup"],
                    "guidance": e["guidance"],
                    "hits": 1,
                }
            else:
                m = merged[key]
                m["bytes"] += e["bytes"]
                m["zone"] = e["zone"]
                m["pos_pct"] = e["pos_pct"]
                m["turn"] = e["turn"]
                m["hits"] += 1

        merged_items = list(merged.values())
        zones_present = [z for z in ("P", "V", "R") if any(m["zone"] == z for m in merged_items)]
        c_drifted = sum(1 for d in drifted if d["category"] == cid)

        # Sort children: Valley-drifted guidance items first, then largest token share.
        merged_items.sort(
            key=lambda m: (
                0 if (m["guidance"] and not m["startup"] and m["zone"] == "V") else 1,
                -m["bytes"],
                m["name"],
            )
        )
        items_out = []
        for m in merged_items[:MAX_ITEMS_PER_CATEGORY]:
            m_tok = (
                round(resolved_active * m["bytes"] / total_bytes)
                if total_bytes > 0 and resolved_active > 0
                else round(m["bytes"] / 4)
            )
            m_pct = round(100.0 * m["bytes"] / total_bytes) if total_bytes > 0 else 0
            items_out.append({
                "key": m["key"],
                "name": m["name"],
                "path": m["path"],
                "tokens": max(0, m_tok),
                "percent": m_pct,
                "zone": m["zone"],
                "pos_pct": m["pos_pct"],
                "turn": m["turn"],
                "drifted": bool(m["guidance"] and not m["startup"] and m["zone"] == "V"),
                "hits": m["hits"],
            })

        item_count = len(merged_items)
        if cid == "skills" and skill_index_count > 0:
            loaded_skills = sum(1 for m in merged_items if not m["startup"])
            count_label = f"{skill_index_count}+{loaded_skills}" if loaded_skills > 0 else str(skill_index_count)
        else:
            count_label = str(item_count)

        categories_out.append({
            "id": cid,
            "label": label,
            "count": item_count,
            "count_label": count_label,
            "tokens": max(0, c_tokens),
            "percent": c_pct,
            "zones": zones_present,
            "drifted_count": c_drifted,
            "items": items_out,
            "more": max(0, len(merged_items) - len(items_out)),
        })

    overhead_tokens = (
        round(resolved_active * overhead_bytes / total_bytes)
        if total_bytes > 0 and resolved_active > 0
        else round(overhead_bytes / 4)
    )
    chat_tokens = max(0, resolved_active - overhead_tokens) if resolved_active > 0 else 0
    overhead_pct = round(100.0 * overhead_bytes / total_bytes) if total_bytes > 0 else 0
    chat_pct = max(0, 100 - overhead_pct) if total_bytes > 0 else 0

    def _zone_summary(code: str) -> dict[str, Any]:
        zb = zone_bytes[code]
        ztok = (
            round(resolved_active * zb / total_bytes)
            if total_bytes > 0 and resolved_active > 0
            else round(zb / 4)
        )
        zpct = round(100.0 * zb / total_bytes) if total_bytes > 0 else 0
        short_codes = []
        for cat_id, badge in (("system", "SYS"), ("rules", "R"), ("skills", "S"), ("hooks", "H"), ("tools", "T")):
            if cat_id in zone_cats[code]:
                short_codes.append(badge)
        if code == "R":
            short_codes.append("NOW")
        out: dict[str, Any] = {
            "tokens": max(0, ztok),
            "percent": zpct,
            "items": zone_items[code],
            "codes": short_codes,
        }
        if code == "V":
            out["drifted_rules"] = drifted_rules
            out["drifted_skills"] = drifted_skills
            out["drifted_hooks"] = drifted_hooks
        return out

    resolved_turns = max(0, int(turns))
    resolved_total_turns = max(
        resolved_turns,
        int(total_turns) if (total_turns is not None and not isinstance(total_turns, bool)) else resolved_turns,
    )
    resolved_compactions = max(0, int(compactions))
    resolved_transcript_bytes = max(0, int(transcript_bytes)) if transcript_bytes else 0
    session_age_severity, session_age_reason = classify_session_age(
        resolved_compactions,
        resolved_total_turns,
        resolved_transcript_bytes,
    )

    return {
        "state": STATE_READY,
        "harness": harness,
        "session_id": session_id,
        "active_tokens": resolved_active,
        "window_size": window_size,
        "used_percent": used_percent,
        "tokens_exact": tokens_exact,
        "turns": resolved_turns,
        "total_turns": resolved_total_turns,
        "compactions": resolved_compactions,
        "transcript_bytes": resolved_transcript_bytes,
        "session_age_severity": session_age_severity,
        "session_age_reason": session_age_reason,
        "overhead_tokens": overhead_tokens,
        "overhead_percent": overhead_pct,
        "chat_tokens": chat_tokens,
        "chat_percent": chat_pct,
        "rot_score": rot_score,
        "rot_level": rot_level,
        "rot_zone": rot_zone,
        "recall_pct": recall_pct,
        "primacy_tokens": eff_primacy,
        "valley_tokens": eff_valley,
        "recency_tokens": eff_recency,
        "next_zone": next_zone,
        "next_delta": next_delta,
        "valley_growth": valley_growth,
        "turns_to_next": turns_to_next,
        "cache_hit_pct": resolved_cache_hit,
        "warm": warm if isinstance(warm, bool) else None,
        "just_compacted": bool(just_compacted),
        "pre_compact_tokens": resolved_pre_compact,
        "zones": {
            "primacy": _zone_summary("P"),
            "valley": _zone_summary("V"),
            "recency": _zone_summary("R"),
        },
        "drifted": drifted[:12],
        "categories": categories_out,
        "errors": [],
    }


def _find_claude_transcript(
    config: Mapping[str, Any],
    *,
    session_id: str = "",
    home: Path | None = None,
    allow_latest_fallback: bool = False,
) -> tuple[Path | None, dict[str, Any], str | None]:
    """Locate active Claude Code transcript path, statusline metadata, and any discovery error."""
    home_dir = _home_path(home)
    sid = (session_id or "").strip()
    if sid and not _is_valid_session_id(sid):
        # Never strip or rewrite invalid/placeholder session IDs into another session's filename.
        return None, {}, None

    sources = config.get("sources") if isinstance(config, Mapping) else {}
    statusline = sources.get("statusline") if isinstance(sources, Mapping) else {}
    payload_path_raw = statusline.get("payload") if isinstance(statusline, Mapping) else None
    resolved_payload: Path | None = None
    if isinstance(payload_path_raw, str) and payload_path_raw:
        declared = str(Path(payload_path_raw).expanduser())
        if SESSION_PLACEHOLDER in declared:
            resolved_payload, _ = payload_path(declared, sid)
        else:
            resolved_payload = Path(declared)
    else:
        resolved_payload = home_dir / ".claude/statusline-last-stdin.json"

    meta: dict[str, Any] = {}
    payload = (
        read_bounded_json(resolved_payload, 512 * 1024)
        if resolved_payload is not None and resolved_payload.is_file()
        else None
    )
    if isinstance(payload, dict):
        payload_sid = str(payload.get("session_id") or "").strip()
        # Strict session isolation:
        # - When a specific session_id is requested, only accept a payload belonging to that exact session.
        # - When session_id is empty, only adopt a shared statusline payload if allow_latest_fallback=True
        #   and the payload itself declares a valid non-placeholder session_id.
        if (sid and payload_sid and payload_sid == sid) or (
            not sid and allow_latest_fallback and payload_sid and _is_valid_session_id(payload_sid)
        ):
            meta = payload
            tp = payload.get("transcript_path")
            if isinstance(tp, str) and tp:
                expected_sid = sid or payload_sid
                if expected_sid and _is_valid_session_id(expected_sid):
                    try:
                        cand = Path(tp).expanduser()
                        if cand.suffix == ".jsonl" and cand.stem == expected_sid and cand.is_file():
                            return cand, meta, None
                    except OSError as exc:
                        return None, meta, f"cannot inspect transcript: {exc}"

    # Fallback: locate by session_id inside configured Claude provider homes.
    providers = config.get("providers") if isinstance(config, Mapping) else []
    claude_homes: list[Path] = []
    if isinstance(providers, list):
        for p in providers:
            if isinstance(p, Mapping) and str(p.get("kind") or p.get("name") or "").lower() == "claude":
                h = p.get("home")
                if isinstance(h, str) and h:
                    claude_homes.append(Path(h).expanduser())
    if not claude_homes:
        claude_homes.append(home_dir / ".claude")

    discovery_error: str | None = None
    if sid:
        for ch in claude_homes:
            projects_dir = ch / "projects"
            try:
                if not projects_dir.is_dir():
                    continue
                for proj in projects_dir.iterdir():
                    cand = proj / f"{sid}.jsonl"
                    if cand.is_file():
                        return cand, meta, None
            except OSError as exc:
                if discovery_error is None:
                    discovery_error = f"cannot scan transcripts: {exc}"
                continue
        # Explicit session_id requested and no matching transcript exists: never substitute another session.
        return None, meta, discovery_error

    if not allow_latest_fallback:
        # Strict session isolation: never steal another project's or active session's JSONL.
        return None, meta, discovery_error

    # Optional opt-in fallback: most recently modified JSONL transcript under projects/.
    newest: tuple[float, Path] | None = None
    for ch in claude_homes:
        projects_dir = ch / "projects"
        try:
            if not projects_dir.is_dir():
                continue
            for proj in projects_dir.iterdir():
                if not proj.is_dir():
                    continue
                for f in proj.iterdir():
                    if f.suffix == ".jsonl" and f.is_file():
                        try:
                            mt = f.stat().st_mtime
                        except OSError as exc:
                            if discovery_error is None:
                                discovery_error = f"cannot stat transcript: {exc}"
                            continue
                        if newest is None or mt > newest[0]:
                            newest = (mt, f)
        except OSError as exc:
            if discovery_error is None:
                discovery_error = f"cannot scan transcripts: {exc}"
            continue
    return (newest[1] if newest else None), meta, discovery_error


def _is_claude_user_turn(rec: Mapping[str, Any]) -> bool:
    """Return True when a Claude JSONL record represents a real user prompt turn.

    Excludes compaction summaries (`isCompactSummary`), metadata/system injections
    (`isMeta`), hook/synthetic XML-tagged messages (`<task-notification>`,
    `<session-relay-*>`, `<shared-guard-*>`, `<context-autoload>`, etc.), and
    tool-result-only user records.
    """
    if str(rec.get("type") or "") != "user":
        return False
    if rec.get("isCompactSummary") is True or rec.get("isMeta") is True:
        return False
    msg = rec.get("message")
    content = msg.get("content") if isinstance(msg, dict) else rec.get("content")
    if isinstance(content, str):
        stripped = content.strip()
        if not stripped:
            return False
        if _HOOK_TAG_RE.search(stripped) or _SYNTHETIC_USER_TAG_RE.match(stripped):
            return False
        return True
    if isinstance(content, list):
        for block in content:
            if not isinstance(block, dict):
                continue
            if str(block.get("type") or "") == "text":
                txt = str(block.get("text") or "").strip()
                if txt and not _HOOK_TAG_RE.search(txt) and not _SYNTHETIC_USER_TAG_RE.match(txt):
                    return True
    return False


def _classify_claude_record(rec: Mapping[str, Any]) -> tuple[int, int]:
    """Return `(user_turns, compactions)` contributed by one Claude JSONL record."""
    rtype = str(rec.get("type") or "")
    sub = str(rec.get("subtype") or "")
    if rtype == "system" and sub in ("compact_boundary", "microcompact_boundary"):
        return 0, 1
    if _is_claude_user_turn(rec):
        return 1, 0
    return 0, 0


def _parse_claude_jsonl(
    transcript_path: Path,
    *,
    home: Path | None = None,
) -> dict[str, Any]:
    """Parse a Claude Code JSONL transcript from its last compaction boundary."""
    try:
        st = transcript_path.stat()
    except OSError as exc:
        return {"events": [], "turns": 0, "total_turns": 0, "compactions": 0, "transcript_bytes": 0, "active_tokens": None, "skill_index_count": 0, "error": f"cannot stat transcript: {exc}"}

    max_bytes = MAX_TRANSCRIPT_BYTES
    cached = _cache_lookup("claude", transcript_path, st, max_bytes)
    if cached is not None:
        return cached

    try:
        raw_bytes, prefix_end, read_st = _read_tail_window(transcript_path, max_bytes)
        file_size = max(0, int(read_st.st_size))
        ckpt = _load_prefix_checkpoint("claude", transcript_path, read_st, prefix_end, home=home)
        if ckpt is not None:
            start_offset = int(ckpt["prefix_end"])
            initial_counts = (
                int(ckpt.get("total_turns") or 0),
                int(ckpt.get("compactions") or 0),
                int(ckpt.get("prefix_post_turns") or 0),
            )
        else:
            start_offset = 0
            initial_counts = (0, 0, 0)
        prefix_turns, prefix_compactions, prefix_post_turns, ckpt_offset, ckpt_counts = _scan_jsonl_prefix(
            transcript_path,
            prefix_end,
            hint_tokens=(b"compact_boundary", b'"user"'),
            classify_record=_classify_claude_record,
            start_offset=start_offset,
            initial_counts=initial_counts,
        )
        if ckpt_offset > 0 and (ckpt is None or start_offset < ckpt_offset):
            _save_prefix_checkpoint(
                "claude",
                transcript_path,
                read_st,
                ckpt_offset,
                {
                    "total_turns": ckpt_counts[0],
                    "compactions": ckpt_counts[1],
                    "prefix_post_turns": ckpt_counts[2],
                },
                home=home,
            )
    except OSError as exc:
        return {"events": [], "turns": 0, "total_turns": 0, "compactions": 0, "transcript_bytes": 0, "active_tokens": None, "skill_index_count": 0, "error": f"cannot read transcript: {exc}"}

    records: list[dict[str, Any]] = []
    for line in raw_bytes.splitlines():
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if isinstance(obj, dict):
            records.append(obj)

    # Locate the last compaction boundary so only active post-compact context is scored.
    last_compact_idx = -1
    tail_compactions = 0
    tail_total_turns = 0
    running_usage = 0
    pre_compact_usage = 0
    for idx, rec in enumerate(records):
        rtype = str(rec.get("type") or "")
        sub = str(rec.get("subtype") or "")
        if rtype == "system" and sub in ("compact_boundary", "microcompact_boundary"):
            last_compact_idx = idx
            tail_compactions += 1
            meta_compact = rec.get("compactMetadata")
            meta_pre = (
                _safe_int(meta_compact.get("preTokens"))
                if isinstance(meta_compact, Mapping)
                else None
            )
            pre_compact_usage = meta_pre if (meta_pre and meta_pre > 0) else running_usage
        elif rtype == "assistant":
            msg = rec.get("message")
            usage = msg.get("usage") if isinstance(msg, dict) else None
            if isinstance(usage, dict):
                inp = _safe_int(usage.get("input_tokens")) or 0
                cr = _safe_int(usage.get("cache_read_input_tokens")) or 0
                cc = _safe_int(usage.get("cache_creation_input_tokens")) or 0
                if inp + cr + cc > 0:
                    running_usage = inp + cr + cc
        elif _is_claude_user_turn(rec):
            tail_total_turns += 1

    compactions = prefix_compactions + tail_compactions

    active_records = records[last_compact_idx + 1:] if last_compact_idx >= 0 else records
    events: list[dict[str, Any]] = []
    tool_id_info: dict[str, tuple[str, str]] = {}  # tool_use_id -> (tool_name, target_path_or_skill)
    turns = prefix_post_turns if last_compact_idx < 0 else 0
    latest_tokens: int | None = None
    latest_cache_hit_pct: int | None = None
    latest_usage_ts: float | None = None
    skill_index_count = 0

    for rec in active_records:
        rtype = str(rec.get("type") or "")
        if rtype == "attachment":
            att = rec.get("attachment")
            if not isinstance(att, dict):
                continue
            atype = str(att.get("type") or "")
            if atype == "prompt_snapshot":
                sp = att.get("systemPrompt")
                size = _json_byte_len(sp) or _json_byte_len(att)
                events.append({
                    "category": "system",
                    "name": "System prompt",
                    "bytes": max(size, 512),
                    "turn": 0,
                    "startup": True,
                    "guidance": False,
                    "item_key": "system:prompt_snapshot",
                })
            elif atype == "instructions":
                files = att.get("files")
                if isinstance(files, list) and files:
                    for item in files:
                        fpath = item.get("path") if isinstance(item, dict) else (item if isinstance(item, str) else "")
                        fsize = _json_byte_len(item.get("content") if isinstance(item, dict) else item)
                        if fsize < 64 and fpath:
                            fsize = max(fsize, _stat_bytes(Path(fpath).expanduser()))
                        name = _short_label(str(fpath), home) if fpath else "instructions"
                        events.append({
                            "category": "rules",
                            "name": name,
                            "path": str(fpath) if fpath else None,
                            "bytes": max(fsize, 256),
                            "turn": 0,
                            "startup": True,
                            "guidance": False,
                            "item_key": f"rules:{fpath or name}",
                        })
                else:
                    events.append({
                        "category": "system",
                        "name": "Instructions",
                        "bytes": max(_json_byte_len(att), 256),
                        "turn": 0,
                        "startup": True,
                        "guidance": False,
                        "item_key": "system:instructions",
                    })
            elif atype == "skill_listing":
                skills_list = att.get("skills") or att.get("items") or []
                if isinstance(skills_list, list):
                    skill_index_count = max(skill_index_count, len(skills_list))
                events.append({
                    "category": "skills",
                    "name": f"skill index ({skill_index_count or 'all'})",
                    "bytes": max(_json_byte_len(att), 256),
                    "turn": 0,
                    "startup": True,
                    "guidance": False,
                    "item_key": "skills:__index__",
                })
            elif atype in ("deferred_tools_delta", "agent_listing_delta"):
                label = "Deferred tools" if atype == "deferred_tools_delta" else "Subagent catalog"
                events.append({
                    "category": "tools",
                    "name": label,
                    "bytes": max(_json_byte_len(att), 256),
                    "turn": turns,
                    "startup": turns == 0,
                    "guidance": False,
                    "item_key": f"tools:{atype}",
                })
            elif atype == "hook_success":
                hname = str(att.get("hookName") or "hook")
                hbytes = max(_json_byte_len(att), 128)
                events.append({
                    "category": "hooks",
                    "name": hname,
                    "bytes": hbytes,
                    "turn": turns,
                    "startup": turns == 0 and hname.startswith("SessionStart"),
                    "guidance": turns > 0,
                    "item_key": f"hooks:{hname}",
                })
            elif atype in ("environment", "model", "output_style", "output_style_instructions", "session_context", "date"):
                events.append({
                    "category": "system",
                    "name": atype.replace("_", " "),
                    "bytes": max(_json_byte_len(att), 64),
                    "turn": 0,
                    "startup": True,
                    "guidance": False,
                    "item_key": f"system:{atype}",
                })
        elif rtype == "user":
            is_user_turn = _is_claude_user_turn(rec)
            msg = rec.get("message")
            content = msg.get("content") if isinstance(msg, dict) else rec.get("content")
            if isinstance(content, str):
                if is_user_turn:
                    turns += 1
                if content.strip():
                    content_bytes = len(content.encode("utf-8", errors="ignore"))
                    if rec.get("isCompactSummary") is True:
                        events.append({
                            "category": "system",
                            "name": "Compaction summary",
                            "bytes": max(content_bytes, 64),
                            "turn": 0,
                            "startup": True,
                            "guidance": False,
                            "item_key": "system:compact_summary",
                        })
                    else:
                        m = _HOOK_TAG_RE.search(content)
                        if m:
                            tag = m.group(1)
                            events.append({
                                "category": "hooks",
                                "name": f"<{tag}>",
                                "bytes": max(content_bytes, 64),
                                "turn": turns,
                                "startup": False,
                                "guidance": True,
                                "item_key": f"hooks:<{tag}>:{turns}",
                            })
                        elif rec.get("isMeta") is True or _SYNTHETIC_USER_TAG_RE.match(content):
                            events.append({
                                "category": "chat",
                                "name": "Meta & system notes",
                                "bytes": max(content_bytes, 32),
                                "turn": turns,
                                "startup": False,
                                "guidance": False,
                                "item_key": "chat:synthetic_user",
                            })
                        else:
                            events.append({
                                "category": "chat",
                                "name": "User messages",
                                "bytes": max(content_bytes, 32),
                                "turn": turns,
                                "startup": False,
                                "guidance": False,
                                "item_key": "chat:user_turns",
                            })
            elif isinstance(content, list):
                user_turn_num = turns + 1 if is_user_turn else turns
                for block in content:
                    if not isinstance(block, dict):
                        continue
                    btype = str(block.get("type") or "")
                    if btype == "tool_result":
                        tid = str(block.get("tool_use_id") or "")
                        bsize = max(_json_byte_len(block.get("content")), 64)
                        tname, target = tool_id_info.get(tid, ("tool", ""))
                        is_err = bool(block.get("is_error"))
                        cat = _classify_path(target) if (target and not is_err) else None
                        if not is_err and tname.lower() == "skill":
                            sname = target or "skill"
                            events.append({
                                "category": "skills",
                                "name": _short_label(sname, home),
                                "path": target or None,
                                "bytes": bsize,
                                "turn": turns,
                                "startup": False,
                                "guidance": True,
                                "item_key": f"skills:{sname}",
                            })
                        elif not is_err and tname.lower() in _GUIDANCE_READ_TOOLS and cat in ("rules", "skills"):
                            events.append({
                                "category": cat,
                                "name": _short_label(target, home),
                                "path": target,
                                "bytes": bsize,
                                "turn": turns,
                                "startup": False,
                                "guidance": True,
                                "item_key": f"{cat}:{target}",
                            })
                        elif tname.lower() in ("toolsearch", "mcp-broker_broker_search_tools"):
                            events.append({
                                "category": "tools",
                                "name": target or tname,
                                "bytes": bsize,
                                "turn": turns,
                                "startup": False,
                                "guidance": False,
                                "item_key": f"tools:{target or tname}",
                            })
                        else:
                            events.append({
                                "category": "chat",
                                "name": "Tool outputs & file reads",
                                "bytes": bsize,
                                "turn": turns,
                                "startup": False,
                                "guidance": False,
                                "item_key": "chat:tool_outputs",
                            })
                    elif btype == "text":
                        txt = str(block.get("text") or "")
                        if txt.strip():
                            txt_bytes = len(txt.encode("utf-8", errors="ignore"))
                            if rec.get("isCompactSummary") is True:
                                events.append({
                                    "category": "system",
                                    "name": "Compaction summary",
                                    "bytes": max(txt_bytes, 64),
                                    "turn": 0,
                                    "startup": True,
                                    "guidance": False,
                                    "item_key": "system:compact_summary",
                                })
                            else:
                                m = _HOOK_TAG_RE.search(txt)
                                if m:
                                    tag = m.group(1)
                                    events.append({
                                        "category": "hooks",
                                        "name": f"<{tag}>",
                                        "bytes": max(txt_bytes, 64),
                                        "turn": turns,
                                        "startup": False,
                                        "guidance": True,
                                        "item_key": f"hooks:<{tag}>:{turns}",
                                    })
                                elif rec.get("isMeta") is True or _SYNTHETIC_USER_TAG_RE.match(txt):
                                    events.append({
                                        "category": "chat",
                                        "name": "Meta & system notes",
                                        "bytes": max(txt_bytes, 32),
                                        "turn": turns,
                                        "startup": False,
                                        "guidance": False,
                                        "item_key": "chat:synthetic_user",
                                    })
                                else:
                                    events.append({
                                        "category": "chat",
                                        "name": "User messages",
                                        "bytes": max(txt_bytes, 32),
                                        "turn": user_turn_num,
                                        "startup": False,
                                        "guidance": False,
                                        "item_key": "chat:user_turns",
                                    })
                if is_user_turn:
                    turns += 1
        elif rtype == "assistant":
            msg = rec.get("message")
            if not isinstance(msg, dict):
                continue
            usage = msg.get("usage")
            if isinstance(usage, dict):
                inp = _safe_int(usage.get("input_tokens")) or 0
                cr = _safe_int(usage.get("cache_read_input_tokens")) or 0
                cc = _safe_int(usage.get("cache_creation_input_tokens")) or 0
                total_u = inp + cr + cc
                if total_u > 0:
                    latest_tokens = total_u
                    latest_cache_hit_pct = round(cr * 100 / total_u)
                    ts = _parse_epoch_seconds(rec.get("timestamp") or rec.get("created_at"))
                    if ts is not None:
                        latest_usage_ts = ts
            content = msg.get("content")
            if isinstance(content, list):
                asst_bytes = 0
                for block in content:
                    if not isinstance(block, dict):
                        continue
                    btype = str(block.get("type") or "")
                    if btype == "tool_use":
                        tid = str(block.get("id") or "")
                        tname = str(block.get("name") or "")
                        inp_obj = block.get("input") if isinstance(block.get("input"), dict) else {}
                        target = str(
                            inp_obj.get("file_path")
                            or inp_obj.get("path")
                            or inp_obj.get("Path")
                            or inp_obj.get("skill")
                            or (inp_obj.get("name") if tname.lower() == "skill" else None)
                            or (inp_obj.get("id") if tname.lower() == "skill" else None)
                            or (inp_obj.get("skill_name") if tname.lower() == "skill" else None)
                            or (inp_obj.get("skillName") if tname.lower() == "skill" else None)
                            or inp_obj.get("query")
                            or ""
                        )
                        if tid:
                            tool_id_info[tid] = (tname, target)
                    asst_bytes += _json_byte_len(block)
                if asst_bytes > 0:
                    events.append({
                        "category": "chat",
                        "name": "Assistant replies & reasoning",
                        "bytes": asst_bytes,
                        "turn": turns,
                        "startup": False,
                        "guidance": False,
                        "item_key": "chat:assistant",
                    })

    just_compacted = compactions > 0 and latest_tokens is None
    total_turns = max(turns, prefix_turns + tail_total_turns)
    parsed = {
        "events": events,
        "turns": turns,
        "total_turns": total_turns,
        "compactions": compactions,
        "transcript_bytes": file_size,
        "active_tokens": latest_tokens,
        "cache_hit_pct": latest_cache_hit_pct,
        "latest_usage_ts": latest_usage_ts,
        "just_compacted": just_compacted,
        "pre_compact_tokens": pre_compact_usage if just_compacted else 0,
        "skill_index_count": skill_index_count,
    }
    _cache_store("claude", transcript_path, read_st, max_bytes, parsed)
    return parsed


def read_context(
    config: Mapping[str, Any],
    *,
    now: float | None = None,
    home: Path | None = None,
    session_id: str = "",
    transcript_path: Path | None = None,
    allow_latest_fallback: bool = False,
    primacy_tokens: int | None = None,
) -> dict[str, Any]:
    """Read live Claude Code session context breakdown and attention-zone map."""
    clock = float(now) if now is not None else time.time()
    home_dir = _home_path(home)
    raw_sid = (session_id or "").strip()
    sources = config.get("sources") if isinstance(config, Mapping) else {}
    ctx_cfg = sources.get("context") if isinstance(sources, Mapping) else None
    if isinstance(ctx_cfg, Mapping) and ctx_cfg.get("enabled") is False:
        return _empty_result(state=STATE_DISABLED, harness="claude", session_id=raw_sid)

    tpath = transcript_path
    meta: dict[str, Any] = {}
    discovery_error: str | None = None
    if tpath is None:
        if raw_sid and _is_placeholder_session_id(raw_sid):
            return _empty_result(state=STATE_EMPTY, harness="claude", session_id="")
        tpath, meta, discovery_error = _find_claude_transcript(
            config,
            session_id=raw_sid,
            home=home_dir,
            allow_latest_fallback=allow_latest_fallback,
        )
    if tpath is None or not tpath.is_file():
        if discovery_error:
            return _empty_result(
                state=STATE_FAILED,
                harness="claude",
                reason=discovery_error,
                session_id=raw_sid,
            )
        return _empty_result(
            state=STATE_UNAVAILABLE if raw_sid else STATE_EMPTY,
            harness="claude",
            session_id=raw_sid,
        )

    parsed = _parse_claude_jsonl(tpath, home=home_dir)
    if parsed.get("error"):
        return _empty_result(
            state=STATE_FAILED,
            harness="claude",
            reason=str(parsed["error"]),
            session_id=raw_sid or tpath.stem,
        )
    cw = meta.get("context_window") if isinstance(meta.get("context_window"), dict) else {}
    cur = cw.get("current_usage") if isinstance(cw.get("current_usage"), dict) else {}
    payload_active: int | None = None
    payload_cache_hit: int | None = None
    if cur:
        inp = _safe_int(cur.get("input_tokens")) or 0
        cr = _safe_int(cur.get("cache_read_input_tokens")) or 0
        cc = _safe_int(cur.get("cache_creation_input_tokens")) or 0
        if inp + cr + cc > 0:
            payload_active = inp + cr + cc
            payload_cache_hit = round(cr * 100 / payload_active)
    active_tokens = parsed["active_tokens"] or payload_active
    cache_hit_pct = parsed.get("cache_hit_pct")
    if cache_hit_pct is None and payload_cache_hit is not None:
        cache_hit_pct = payload_cache_hit
    latest_usage_ts = parsed.get("latest_usage_ts")
    prompt_cache = meta.get("prompt_cache") if isinstance(meta.get("prompt_cache"), dict) else {}
    warm: bool | None
    if isinstance(latest_usage_ts, (int, float)):
        warm = (clock - float(latest_usage_ts)) < WARM_WINDOW_SEC
    elif isinstance(prompt_cache.get("warm"), bool):
        warm = bool(prompt_cache["warm"])
    else:
        warm = None
    window_size = _safe_int(cw.get("context_window_size"))
    resolved_sid = raw_sid or str(meta.get("session_id") or tpath.stem)

    return summarize_context(
        parsed["events"],
        harness="claude",
        session_id=resolved_sid,
        active_tokens=active_tokens,
        window_size=window_size,
        turns=parsed["turns"],
        total_turns=parsed["total_turns"],
        compactions=parsed["compactions"],
        transcript_bytes=parsed["transcript_bytes"],
        skill_index_count=parsed["skill_index_count"],
        home=home_dir,
        primacy_tokens=primacy_tokens,
        cache_hit_pct=cache_hit_pct,
        warm=warm,
        just_compacted=bool(parsed.get("just_compacted", False)),
        pre_compact_tokens=int(parsed.get("pre_compact_tokens") or 0),
    )


def _count_skill_descriptors(skill_dirs: Sequence[Path]) -> tuple[int, int]:
    """Count SKILL.md entries across configured skill directories and estimate index bytes."""
    count = 0
    for root in skill_dirs:
        if not root.is_dir():
            continue
        try:
            for child in root.iterdir():
                if child.is_dir() and (child / "SKILL.md").is_file():
                    count += 1
        except OSError:
            continue
    # Each skill descriptor in the system prompt averages ~240 bytes.
    return count, count * 240


def _collect_opencode_startup_events(
    opencode_config: Path | None,
    cwd: Path | None,
    home_dir: Path,
) -> tuple[list[dict[str, Any]], int]:
    """Collect Primacy (turn 0) context components from opencode.jsonc and workspace rules."""
    events: list[dict[str, Any]] = []
    cfg = _load_jsonc(opencode_config) if (opencode_config and opencode_config.is_file()) else {}

    # Base system prompt footprint (conservative baseline when not directly logged).
    events.append({
        "category": "system",
        "name": "OpenCode system prompt",
        "bytes": 14000,
        "turn": 0,
        "startup": True,
        "guidance": False,
        "item_key": "system:opencode_base",
    })

    # Configured always-loaded instructions.
    seen_paths: set[str] = set()
    instructions = cfg.get("instructions") if isinstance(cfg.get("instructions"), list) else []
    for raw in instructions:
        if not isinstance(raw, str) or not raw.strip():
            continue
        p = Path(raw).expanduser()
        key = str(p)
        if key in seen_paths:
            continue
        seen_paths.add(key)
        size = _stat_bytes(p)
        if size <= 0:
            continue
        cat = "rules" if _classify_path(key) == "rules" or "policy" in p.name.lower() else "system"
        events.append({
            "category": cat,
            "name": _short_label(key, home_dir),
            "path": key,
            "bytes": size,
            "turn": 0,
            "startup": True,
            "guidance": False,
            "item_key": f"{cat}:{key}",
        })

    # Project-root AGENTS.md / CLAUDE.md.
    if cwd and cwd.is_dir():
        for fname in ("AGENTS.md", "CLAUDE.md"):
            p = cwd / fname
            if p.is_file() and str(p) not in seen_paths:
                size = _stat_bytes(p)
                if size > 0:
                    seen_paths.add(str(p))
                    events.append({
                        "category": "rules",
                        "name": fname,
                        "path": str(p),
                        "bytes": size,
                        "turn": 0,
                        "startup": True,
                        "guidance": False,
                        "item_key": f"rules:{p}",
                    })

    # Skill catalog index.
    skill_dirs: list[Path] = []
    skills_cfg = cfg.get("skills")
    if isinstance(skills_cfg, dict) and isinstance(skills_cfg.get("paths"), list):
        for s in skills_cfg["paths"]:
            if isinstance(s, str):
                skill_dirs.append(Path(s).expanduser())
    elif isinstance(skills_cfg, list):
        for s in skills_cfg:
            if isinstance(s, str):
                skill_dirs.append(Path(s).expanduser())
    if not skill_dirs:
        default_skills = home_dir / ".claude/skills"
        if default_skills.is_dir():
            skill_dirs.append(default_skills)
    skill_count, skill_bytes = _count_skill_descriptors(skill_dirs)
    if skill_count > 0:
        events.append({
            "category": "skills",
            "name": f"skill index ({skill_count})",
            "bytes": skill_bytes,
            "turn": 0,
            "startup": True,
            "guidance": False,
            "item_key": "skills:__index__",
        })

    # MCP servers & built-in tool catalog.
    mcp_cfg = cfg.get("mcp") if isinstance(cfg.get("mcp"), dict) else {}
    mcp_servers = mcp_cfg.get("servers") if isinstance(mcp_cfg.get("servers"), dict) else mcp_cfg
    server_count = sum(1 for k, v in mcp_servers.items() if k != "servers" and isinstance(v, dict))
    events.append({
        "category": "tools",
        "name": f"Built-in + MCP schemas ({max(1, server_count)})",
        "bytes": 16000 + server_count * 1200,
        "turn": 0,
        "startup": True,
        "guidance": False,
        "item_key": "tools:__catalog__",
    })

    # Active plugins (server hooks).
    plugins = cfg.get("plugins") if isinstance(cfg.get("plugins"), list) else (cfg.get("plugin") if isinstance(cfg.get("plugin"), list) else [])
    if plugins:
        events.append({
            "category": "hooks",
            "name": f"Active plugins ({len(plugins)})",
            "bytes": len(plugins) * 400,
            "turn": 0,
            "startup": True,
            "guidance": False,
            "item_key": "hooks:__plugins__",
        })

    return events, skill_count


def _extract_agy_planner_usage(obj: Mapping[str, Any]) -> tuple[int | None, int | None]:
    """Extract (total_tokens, cache_hit_pct) from an Antigravity PLANNER_RESPONSE record."""
    usage_obj = obj.get("usage") if isinstance(obj.get("usage"), Mapping) else {}
    inp = _safe_int(obj.get("input_tokens"))
    if inp is None:
        inp = _safe_int(usage_obj.get("input_tokens"))
    cr = _safe_int(obj.get("cache_read_tokens"))
    if cr is None:
        cr = _safe_int(usage_obj.get("cache_read_tokens"))
    if cr is None:
        cr = _safe_int(usage_obj.get("cache_read_input_tokens"))
    cw = _safe_int(obj.get("cache_creation_tokens"))
    if cw is None:
        cw = _safe_int(obj.get("cache_write_tokens"))
    if cw is None:
        cw = _safe_int(usage_obj.get("cache_creation_input_tokens"))
    if cw is None:
        cw = _safe_int(usage_obj.get("cache_write_tokens"))
    total_u = (inp or 0) + (cr or 0) + (cw or 0)
    if total_u <= 0:
        return None, None
    return total_u, round((cr or 0) * 100 / total_u)


def _is_agy_compaction(rec: Mapping[str, Any]) -> bool:
    kind_u = str(rec.get("type") or rec.get("stepType") or "").upper()
    return kind_u in ("USER_INPUT", "COMPACT", "CHECKPOINT") and bool(
        _COMPACT_MARKER_RE.search(json.dumps(rec, ensure_ascii=False))
    )


def _classify_agy_record(rec: Mapping[str, Any]) -> tuple[int, int]:
    if _is_agy_compaction(rec):
        return 0, 1
    kind_u = str(rec.get("type") or rec.get("stepType") or "").upper()
    if kind_u == "USER_INPUT":
        return 1, 0
    return 0, 0


def _parse_agy_transcript_events(
    transcript_path: Path,
    *,
    home_dir: Path,
) -> dict[str, Any]:
    """Parse Antigravity native transcript.jsonl after the latest compaction."""
    empty_parsed: dict[str, Any] = {
        "events": [],
        "turns": 0,
        "total_turns": 0,
        "compactions": 0,
        "transcript_bytes": 0,
        "active_tokens": None,
        "cache_hit_pct": None,
        "latest_usage_ts": None,
        "just_compacted": False,
        "pre_compact_tokens": 0,
    }
    try:
        st = transcript_path.stat()
    except OSError:
        return empty_parsed

    max_bytes = MAX_TRANSCRIPT_BYTES
    cached = _cache_lookup("antigravity", transcript_path, st, max_bytes)
    if cached is not None:
        return cached

    try:
        raw, prefix_end, read_st = _read_tail_window(transcript_path, max_bytes)
        file_size = max(0, int(read_st.st_size))
        ckpt = _load_prefix_checkpoint("antigravity", transcript_path, read_st, prefix_end, home=home_dir)
        if ckpt is not None:
            start_offset = int(ckpt["prefix_end"])
            initial_counts = (
                int(ckpt.get("total_turns") or 0),
                int(ckpt.get("compactions") or 0),
                int(ckpt.get("prefix_post_turns") or 0),
            )
        else:
            start_offset = 0
            initial_counts = (0, 0, 0)
        prefix_turns, prefix_compactions, prefix_post_turns, ckpt_offset, ckpt_counts = _scan_jsonl_prefix(
            transcript_path,
            prefix_end,
            hint_tokens=(b"USER_INPUT", b"COMPACT", b"CHECKPOINT", b"CONTEXT_SUMMARY"),
            classify_record=_classify_agy_record,
            case_insensitive=True,
            start_offset=start_offset,
            initial_counts=initial_counts,
        )
        if ckpt_offset > 0 and (ckpt is None or start_offset < ckpt_offset):
            _save_prefix_checkpoint(
                "antigravity",
                transcript_path,
                read_st,
                ckpt_offset,
                {
                    "total_turns": ckpt_counts[0],
                    "compactions": ckpt_counts[1],
                    "prefix_post_turns": ckpt_counts[2],
                },
                home=home_dir,
            )
    except OSError:
        return empty_parsed

    lines = raw.splitlines()
    last_compact = -1
    tail_compactions = 0
    tail_total_turns = 0
    running_usage = 0
    pre_compact_usage = 0
    decoded: list[dict[str, Any]] = []
    for line in lines:
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        idx = len(decoded)
        decoded.append(obj)
        kind_u = str(obj.get("type") or obj.get("stepType") or "").upper()
        if _is_agy_compaction(obj):
            last_compact = idx
            tail_compactions += 1
            pre_compact_usage = running_usage
        elif kind_u == "USER_INPUT":
            tail_total_turns += 1
        elif kind_u == "PLANNER_RESPONSE":
            tot, _ = _extract_agy_planner_usage(obj)
            if tot and tot > 0:
                running_usage = tot

    compactions = prefix_compactions + tail_compactions

    active = decoded[last_compact + 1:] if last_compact >= 0 else decoded
    events: list[dict[str, Any]] = []
    turns = prefix_post_turns if last_compact < 0 else 0
    latest_tokens: int | None = None
    latest_cache_hit_pct: int | None = None
    latest_usage_ts: float | None = None
    path_re = re.compile(r'"(?:Path|path|file_path|AbsolutePath)"\s*:\s*"([^"]+)"')
    for obj in active:
        kind = str(obj.get("type") or obj.get("stepType") or "").upper()
        bsize = max(_json_byte_len(obj), 64)
        if kind == "USER_INPUT":
            turns += 1
            text_blob = json.dumps(obj, ensure_ascii=False)
            m = _HOOK_TAG_RE.search(text_blob)
            if m:
                tag = m.group(1)
                events.append({
                    "category": "hooks",
                    "name": f"<{tag}>",
                    "bytes": bsize,
                    "turn": turns,
                    "startup": False,
                    "guidance": True,
                    "item_key": f"hooks:<{tag}>:{turns}",
                })
            else:
                events.append({
                    "category": "chat",
                    "name": "User messages",
                    "bytes": bsize,
                    "turn": turns,
                    "startup": False,
                    "guidance": False,
                    "item_key": "chat:user_turns",
                })
        elif kind == "SYSTEM_MESSAGE":
            text_blob = json.dumps(obj, ensure_ascii=False)
            m = _HOOK_TAG_RE.search(text_blob)
            if m:
                tag = f"<{m.group(1)}>"
                events.append({
                    "category": "hooks",
                    "name": tag,
                    "bytes": bsize,
                    "turn": turns,
                    "startup": False,
                    "guidance": True,
                    "item_key": f"hooks:{tag}",
                })
            else:
                events.append({
                    "category": "hooks",
                    "name": "system-notice",
                    "bytes": bsize,
                    "turn": turns,
                    "startup": False,
                    "guidance": False,
                    "item_key": "hooks:system-notice",
                })
        elif kind == "PLANNER_RESPONSE":
            tot, hit_pct = _extract_agy_planner_usage(obj)
            if tot and tot > 0:
                latest_tokens = tot
                latest_cache_hit_pct = hit_pct
                ts = _parse_epoch_seconds(obj.get("created_at") or obj.get("timestamp"))
                if ts is not None:
                    latest_usage_ts = ts
            blob = json.dumps(obj, ensure_ascii=False)
            for pm in path_re.finditer(blob):
                fpath = pm.group(1)
                cat = _classify_path(fpath)
                if cat in ("rules", "skills"):
                    events.append({
                        "category": cat,
                        "name": _short_label(fpath, home_dir),
                        "path": fpath,
                        "bytes": max(_stat_bytes(Path(fpath).expanduser()), 512),
                        "turn": turns,
                        "startup": False,
                        "guidance": True,
                        "item_key": f"{cat}:{fpath}",
                    })
            events.append({
                "category": "chat",
                "name": "Assistant replies & reasoning",
                "bytes": bsize,
                "turn": turns,
                "startup": False,
                "guidance": False,
                "item_key": "chat:assistant",
            })
        else:
            # Tool calls / read_file steps: check if a rule or skill file was read.
            blob = json.dumps(obj, ensure_ascii=False)
            path_match = path_re.search(blob)
            if path_match:
                fpath = path_match.group(1)
                cat = _classify_path(fpath)
                if cat in ("rules", "skills"):
                    file_bytes = max(_stat_bytes(Path(fpath).expanduser()), bsize)
                    events.append({
                        "category": cat,
                        "name": _short_label(fpath, home_dir),
                        "path": fpath,
                        "bytes": file_bytes,
                        "turn": turns,
                        "startup": False,
                        "guidance": True,
                        "item_key": f"{cat}:{fpath}",
                    })
                    continue
            events.append({
                "category": "chat",
                "name": "Tool outputs & file reads",
                "bytes": bsize,
                "turn": turns,
                "startup": False,
                "guidance": False,
                "item_key": "chat:tool_outputs",
            })
    just_compacted = compactions > 0 and latest_tokens is None
    total_turns = max(turns, prefix_turns + tail_total_turns)
    parsed = {
        "events": events,
        "turns": turns,
        "total_turns": total_turns,
        "compactions": compactions,
        "transcript_bytes": file_size,
        "active_tokens": latest_tokens,
        "cache_hit_pct": latest_cache_hit_pct,
        "latest_usage_ts": latest_usage_ts,
        "just_compacted": just_compacted,
        "pre_compact_tokens": pre_compact_usage if just_compacted else 0,
    }
    _cache_store("antigravity", transcript_path, read_st, max_bytes, parsed)
    return parsed


def _read_opencode_db_session(
    opencode_db: Path,
    session_id: str,
    *,
    home_dir: Path,
    include_parts: bool = True,
) -> dict[str, Any]:
    """Read strictly session-scoped turns, lifetime total_turns, compactions, payload bytes, usage, and optional parts from opencode.db."""
    events: list[dict[str, Any]] = []
    turns = 0
    total_turns = 0
    compactions = 0
    msg_bytes = 0
    part_bytes = 0
    db_tokens: int | None = None
    db_cache_hit_pct: int | None = None
    db_usage_ts: float | None = None
    pre_compact_usage = 0
    running_usage = 0

    con = sqlite3.connect(_sqlite_ro_uri(opencode_db), uri=True, timeout=0.5)
    try:
        cols = {str(r[1]) for r in con.execute("PRAGMA table_info(session_message)").fetchall()}
        has_type = "type" in cols
        has_updated = "time_updated" in cols
        select_cols = [
            "type" if has_type else "''",
            "data",
            "time_created",
            "time_updated" if has_updated else "time_created",
        ]
        msgs = con.execute(
            f"SELECT {', '.join(select_cols)} FROM session_message WHERE session_id = ? ORDER BY time_created ASC",
            (session_id,),
        ).fetchall()
        parsed_msgs: list[tuple[str, dict[str, Any], int, int]] = []
        last_compact_ts = 0
        for row_type, raw_data, ts_c, ts_u in msgs:
            if isinstance(raw_data, (bytes, bytearray)):
                msg_bytes += len(raw_data)
            elif isinstance(raw_data, str):
                msg_bytes += len(raw_data.encode("utf-8", errors="ignore"))
            try:
                mobj = json.loads(raw_data)
            except (ValueError, TypeError):
                continue
            if not isinstance(mobj, dict):
                continue
            ts_created = int(ts_c or 0)
            ts_updated = int(ts_u or ts_created)
            rt_str = str(row_type or "")
            parsed_msgs.append((rt_str, mobj, ts_created, ts_updated))
            if _is_completed_oc_compaction(rt_str, mobj):
                compactions += 1
                if ts_created >= last_compact_ts:
                    last_compact_ts = ts_created
                    pre_compact_usage = running_usage
            else:
                role = str(mobj.get("role") or rt_str or "").lower()
                if role == "user":
                    total_turns += 1
                tok = mobj.get("tokens")
                if isinstance(tok, dict):
                    inp = _safe_int(tok.get("input")) or 0
                    cache = tok.get("cache") if isinstance(tok.get("cache"), dict) else {}
                    cr = _safe_int(cache.get("read")) or 0
                    cw_tok = _safe_int(cache.get("write")) or 0
                    if inp + cr + cw_tok > 0:
                        running_usage = inp + cr + cw_tok

        for rt_str, mobj, ts_created, ts_updated in parsed_msgs:
            if ts_created < last_compact_ts or _is_completed_oc_compaction(rt_str, mobj):
                continue
            tok = mobj.get("tokens")
            if isinstance(tok, dict):
                inp = _safe_int(tok.get("input")) or 0
                cache = tok.get("cache") if isinstance(tok.get("cache"), dict) else {}
                cr = _safe_int(cache.get("read")) or 0
                cw_tok = _safe_int(cache.get("write")) or 0
                total_u = inp + cr + cw_tok
                if total_u > 0:
                    db_tokens = total_u
                    db_cache_hit_pct = round(cr * 100 / total_u)
                    ts = _parse_epoch_seconds(ts_updated or ts_created)
                    if ts is not None:
                        db_usage_ts = ts
            role = str(mobj.get("role") or rt_str or "").lower()
            if role == "user":
                turns += 1

        if include_parts:
            tables = {
                str(r[0])
                for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            if "session_part" in tables:
                size_row = con.execute(
                    "SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) FROM session_part WHERE session_id = ?",
                    (session_id,),
                ).fetchone()
                part_bytes = int(size_row[0] or 0) if size_row else 0
                parts = con.execute(
                    "SELECT data, time_created FROM session_part WHERE session_id = ? AND time_created >= ? ORDER BY time_created ASC",
                    (session_id, last_compact_ts),
                ).fetchall()
            else:
                parts = []
            part_turn = 0
            for raw_part, _pts in parts:
                try:
                    pobj = json.loads(raw_part)
                except (ValueError, TypeError):
                    continue
                if not isinstance(pobj, dict):
                    continue
                ptype = str(pobj.get("type") or "")
                psize = max(_json_byte_len(pobj), 64)
                if ptype == "tool":
                    tname = str(pobj.get("tool") or pobj.get("name") or "")
                    state = pobj.get("state") if isinstance(pobj.get("state"), dict) else {}
                    inp_obj = state.get("input") if isinstance(state.get("input"), dict) else {}
                    meta_obj = state.get("metadata") if isinstance(state.get("metadata"), dict) else {}
                    target = str(
                        inp_obj.get("Path")
                        or inp_obj.get("path")
                        or inp_obj.get("file_path")
                        or inp_obj.get("filePath")
                        or ""
                    )
                    cat = _classify_path(target) if target else None
                    if tname.lower() == "skill" or cat == "skills":
                        skill_name = str(
                            meta_obj.get("name")
                            or inp_obj.get("skill")
                            or inp_obj.get("name")
                            or inp_obj.get("id")
                            or inp_obj.get("skill_name")
                            or inp_obj.get("skillName")
                            or ""
                        ).strip()
                        skill_dir = str(meta_obj.get("directory") or meta_obj.get("path") or "").strip()
                        resolved_md = None
                        if skill_dir:
                            cand_md = Path(skill_dir).expanduser() / "SKILL.md"
                            if cand_md.is_file():
                                resolved_md = str(cand_md)
                        skill_path = target or resolved_md or skill_dir or None
                        label = skill_name or _short_label(target or skill_dir or tname, home_dir)
                        canonical_key = resolved_md or (target if cat == "skills" else "") or label
                        events.append({
                            "category": "skills",
                            "name": label,
                            "path": skill_path,
                            "bytes": psize,
                            "turn": max(1, part_turn),
                            "startup": False,
                            "guidance": True,
                            "item_key": f"skills:{canonical_key}",
                        })
                    elif cat == "rules":
                        events.append({
                            "category": "rules",
                            "name": _short_label(target, home_dir),
                            "path": target,
                            "bytes": psize,
                            "turn": max(1, part_turn),
                            "startup": False,
                            "guidance": True,
                            "item_key": f"rules:{target}",
                        })
                    elif "broker_search_tools" in tname or "toolsearch" in tname.lower():
                        events.append({
                            "category": "tools",
                            "name": tname,
                            "bytes": psize,
                            "turn": max(1, part_turn),
                            "startup": False,
                            "guidance": False,
                            "item_key": f"tools:{tname}",
                        })
                    else:
                        events.append({
                            "category": "chat",
                            "name": "Tool outputs & file reads",
                            "bytes": psize,
                            "turn": max(1, part_turn),
                            "startup": False,
                            "guidance": False,
                            "item_key": "chat:tool_outputs",
                        })
                elif ptype in ("text", "reasoning"):
                    txt = str(pobj.get("text") or "")
                    if ptype == "text":
                        part_turn += 1
                    m = _HOOK_TAG_RE.search(txt)
                    if m:
                        tag = m.group(1)
                        events.append({
                            "category": "hooks",
                            "name": f"<{tag}>",
                            "bytes": psize,
                            "turn": max(1, part_turn),
                            "startup": False,
                            "guidance": True,
                            "item_key": f"hooks:<{tag}>:{part_turn}",
                        })
                    else:
                        events.append({
                            "category": "chat",
                            "name": "Assistant replies & reasoning" if ptype == "reasoning" else "Chat messages",
                            "bytes": psize,
                            "turn": max(1, part_turn),
                            "startup": False,
                            "guidance": False,
                            "item_key": f"chat:{ptype}",
                        })
    finally:
        con.close()

    just_compacted = compactions > 0 and db_tokens is None
    return {
        "events": events,
        "turns": turns,
        "total_turns": max(turns, total_turns),
        "compactions": compactions,
        "transcript_bytes": msg_bytes + part_bytes,
        "db_tokens": db_tokens,
        "cache_hit_pct": db_cache_hit_pct,
        "latest_usage_ts": db_usage_ts,
        "just_compacted": just_compacted,
        "pre_compact_tokens": pre_compact_usage if just_compacted else 0,
    }


def read_opencode_context(
    *,
    opencode_db: Path | None = None,
    opencode_config: Path | None = None,
    agy_transcript: Path | None = None,
    session_id: str = "",
    cwd: Path | None = None,
    active_tokens: int | None = None,
    window_size: int | None = None,
    home: Path | None = None,
    now: float | None = None,
    primacy_tokens: int | None = None,
) -> dict[str, Any]:
    """Read live OpenCode (and native Antigravity) session context breakdown."""
    harness = "antigravity" if (agy_transcript and agy_transcript.is_file()) else "opencode"
    resolved_sid = (session_id or "").strip()
    if not _is_valid_session_id(resolved_sid):
        # Strict session isolation: never guess another session from cwd or session_v2.
        return _empty_result(state=STATE_EMPTY, harness=harness, session_id="")

    clock = float(now) if now is not None else time.time()
    home_dir = _home_path(home)
    events, skill_count = _collect_opencode_startup_events(opencode_config, cwd, home_dir)

    turns = 0
    total_turns = 0
    compactions = 0
    transcript_bytes = 0
    resolved_tokens: int | None = None
    cache_hit_pct: int | None = None
    latest_usage_ts: float | None = None
    just_compacted = False
    pre_compact_tokens = 0

    if harness == "antigravity" and agy_transcript and agy_transcript.is_file():
        agy_parsed = _parse_agy_transcript_events(agy_transcript, home_dir=home_dir)
        events.extend(agy_parsed["events"])
        turns = agy_parsed["turns"]
        total_turns = agy_parsed["total_turns"]
        compactions = agy_parsed["compactions"]
        transcript_bytes = agy_parsed["transcript_bytes"]
        just_compacted = bool(agy_parsed["just_compacted"])
        pre_compact_tokens = int(agy_parsed["pre_compact_tokens"] or 0)
        agy_tok = agy_parsed["active_tokens"]
        if agy_tok is not None and agy_tok > 0:
            # Prefer live AGY transcript.jsonl tokens (and cache hit + timestamp) over stale end-of-turn db_tokens.
            resolved_tokens = agy_tok
            cache_hit_pct = agy_parsed["cache_hit_pct"]
            latest_usage_ts = agy_parsed["latest_usage_ts"]
        elif active_tokens is not None and active_tokens > 0:
            # Caller supplied active_tokens without AGY usage telemetry: never mix DB cache/timestamp from another reading.
            resolved_tokens = active_tokens
        elif opencode_db and opencode_db.is_file():
            try:
                db_fallback = _read_opencode_db_session(
                    opencode_db,
                    resolved_sid,
                    home_dir=home_dir,
                    include_parts=False,
                )
                resolved_tokens = db_fallback["db_tokens"]
                if resolved_tokens is not None and resolved_tokens > 0:
                    cache_hit_pct = db_fallback["cache_hit_pct"]
                    latest_usage_ts = db_fallback["latest_usage_ts"]
            except sqlite3.Error:
                # AGY transcript already loaded; degrade optional DB token fallback cleanly.
                resolved_tokens = None
        else:
            resolved_tokens = None
    elif opencode_db and opencode_db.is_file():
        try:
            db_parsed = _read_opencode_db_session(
                opencode_db,
                resolved_sid,
                home_dir=home_dir,
                include_parts=True,
            )
        except sqlite3.Error as exc:
            return _empty_result(
                state=STATE_FAILED,
                harness=harness,
                reason=f"opencode.db read failed: {exc}",
                session_id=resolved_sid,
            )
        events.extend(db_parsed["events"])
        turns = db_parsed["turns"]
        total_turns = db_parsed["total_turns"]
        compactions = db_parsed["compactions"]
        transcript_bytes = db_parsed["transcript_bytes"]
        just_compacted = bool(db_parsed["just_compacted"])
        pre_compact_tokens = int(db_parsed["pre_compact_tokens"] or 0)
        cache_hit_pct = db_parsed["cache_hit_pct"]
        latest_usage_ts = db_parsed["latest_usage_ts"]
        db_tok = db_parsed["db_tokens"]
        resolved_tokens = (
            active_tokens
            if (active_tokens is not None and active_tokens > 0)
            else db_tok
        )
    else:
        resolved_tokens = active_tokens if (active_tokens is not None and active_tokens > 0) else None

    warm: bool | None = (clock - latest_usage_ts) < WARM_WINDOW_SEC if latest_usage_ts is not None else None

    return summarize_context(
        events,
        harness=harness,
        session_id=resolved_sid,
        active_tokens=resolved_tokens,
        window_size=window_size,
        turns=turns,
        total_turns=total_turns,
        compactions=compactions,
        transcript_bytes=transcript_bytes,
        skill_index_count=skill_count,
        home=home_dir,
        primacy_tokens=primacy_tokens,
        cache_hit_pct=cache_hit_pct,
        warm=warm,
        just_compacted=just_compacted,
        pre_compact_tokens=pre_compact_tokens,
    )


_CODEX_BOOTSTRAP_PREFIXES = (
    "<environment_context>",
    "# agents.md",
    "<instructions>",
    "<user_instructions>",
    "<permissions instructions>",
    "<collaboration_mode>",
)
_CODEX_HEADER_MAX_BYTES = 512 * 1024


def _codex_compaction_kind(rec: Mapping[str, Any]) -> str | None:
    rtype = str(rec.get("type") or "").lower()
    if rtype == "compacted":
        return "compacted"
    if rtype == "event_msg":
        payload = rec.get("payload")
        if isinstance(payload, Mapping) and str(payload.get("type") or "").lower() == "context_compacted":
            return "context_compacted"
    return None


def _extract_codex_context_window(value: Any) -> int | None:
    """Extract a positive context window token count from an int or metadata dict."""
    direct = _safe_int(value)
    if direct and direct > 0:
        return direct
    if isinstance(value, Mapping):
        for key in ("model_context_window", "context_window_size", "max_tokens", "size"):
            cand = _safe_int(value.get(key))
            if cand and cand > 0:
                return cand
    return None


def _codex_response_user_text(payload: Mapping[str, Any]) -> str:
    content = payload.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, Mapping):
                txt = block.get("text")
                if isinstance(txt, str) and txt:
                    parts.append(txt)
            elif isinstance(block, str) and block:
                parts.append(block)
        return "\n".join(parts)
    return ""


def _is_codex_bootstrap_user_text(text: str) -> bool:
    stripped = text.lstrip().lower()
    return bool(stripped) and stripped.startswith(_CODEX_BOOTSTRAP_PREFIXES)


def _is_codex_event_user_message(rec: Mapping[str, Any]) -> bool:
    if str(rec.get("type") or "").lower() != "event_msg":
        return False
    payload = rec.get("payload")
    return isinstance(payload, Mapping) and str(payload.get("type") or "").lower() == "user_message"


def _is_codex_response_user_message(rec: Mapping[str, Any]) -> bool:
    if str(rec.get("type") or "").lower() != "response_item":
        return False
    payload = rec.get("payload")
    if not isinstance(payload, Mapping):
        return False
    if str(payload.get("type") or "").lower() != "message":
        return False
    if str(payload.get("role") or "").lower() != "user":
        return False
    txt = _codex_response_user_text(payload)
    return bool(txt.strip()) and not _is_codex_bootstrap_user_text(txt)


def _scan_codex_prefix(
    path: Path,
    prefix_end: int,
    *,
    start_offset: int = 0,
    initial_state: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Stream Codex rollout prefix `[start_offset, prefix_end)` with paired-event dedup and header metadata."""
    seed = initial_state if isinstance(initial_state, Mapping) else {}
    event_turns = int(seed.get("event_turns") or 0)
    event_post_turns = int(seed.get("event_post_turns") or 0)
    resp_turns = int(seed.get("resp_turns") or 0)
    resp_post_turns = int(seed.get("resp_post_turns") or 0)
    compactions = int(seed.get("compactions") or 0)
    raw_pending = seed.get("pending_compact_kind")
    pending_compact: str | None = str(raw_pending) if isinstance(raw_pending, str) and raw_pending else None
    result: dict[str, Any] = {
        "event_turns": event_turns,
        "event_post_turns": event_post_turns,
        "resp_turns": resp_turns,
        "resp_post_turns": resp_post_turns,
        "compactions": compactions,
        "pending_compact_kind": pending_compact,
        "session_id": str(seed.get("session_id") or ""),
        "window_size": _safe_int(seed.get("window_size")),
    }
    def _snapshot_state() -> dict[str, Any]:
        return {
            "event_turns": event_turns,
            "event_post_turns": event_post_turns,
            "resp_turns": resp_turns,
            "resp_post_turns": resp_post_turns,
            "compactions": compactions,
            "pending_compact_kind": pending_compact,
            "session_id": result["session_id"],
            "window_size": result["window_size"],
        }

    ckpt_offset = start_offset
    ckpt_state = _snapshot_state()
    result["checkpoint_offset"] = ckpt_offset
    result["checkpoint_state"] = ckpt_state
    if prefix_end <= 0 or start_offset >= prefix_end:
        return result

    hint_tokens = (b"COMPACT", b"USER_MESSAGE", b'"USER"', b"SESSION_META", b"TASK_STARTED")
    checked_header = start_offset > 0

    with path.open("rb") as fh:
        if start_offset > 0:
            fh.seek(start_offset)
        while fh.tell() < prefix_end:
            remaining = prefix_end - fh.tell()
            if not checked_header:
                line = fh.readline(min(remaining, _CODEX_HEADER_MAX_BYTES + 1))
                if not line:
                    break
                if not line.endswith(b"\n") and fh.tell() < prefix_end:
                    saw_nl = False
                    while fh.tell() < prefix_end:
                        chunk = fh.readline(min(prefix_end - fh.tell(), 65536))
                        if not chunk:
                            break
                        if chunk.endswith(b"\n"):
                            saw_nl = True
                            break
                    checked_header = True
                    if saw_nl:
                        ckpt_offset = fh.tell()
                        ckpt_state = _snapshot_state()
                    continue
                if not line.strip():
                    if line.endswith(b"\n"):
                        ckpt_offset = fh.tell()
                        ckpt_state = _snapshot_state()
                    continue
                checked_header = True
            else:
                line = fh.readline(remaining)
                if not line:
                    break

            complete_line = line.endswith(b"\n")
            haystack = line.upper()
            if any(tok in haystack for tok in hint_tokens):
                try:
                    obj = json.loads(line)
                except ValueError:
                    obj = None
                if isinstance(obj, dict):
                    rtype = str(obj.get("type") or "").lower()
                    payload = obj.get("payload") if isinstance(obj.get("payload"), Mapping) else None
                    if rtype == "session_meta" and payload is not None:
                        sid = str(payload.get("id") or "").strip()
                        if sid:
                            result["session_id"] = sid
                        win = _extract_codex_context_window(payload.get("context_window"))
                        if win and win > 0:
                            result["window_size"] = win
                    elif rtype == "event_msg" and payload is not None and str(payload.get("type") or "").lower() == "task_started":
                        win = _safe_int(payload.get("model_context_window"))
                        if win and win > 0:
                            result["window_size"] = win
                    else:
                        ckind = _codex_compaction_kind(obj)
                        if ckind is not None:
                            if pending_compact is not None and pending_compact != ckind:
                                pending_compact = None
                            else:
                                compactions += 1
                                event_post_turns = 0
                                resp_post_turns = 0
                                pending_compact = ckind
                        elif _is_codex_event_user_message(obj):
                            event_turns += 1
                            event_post_turns += 1
                            pending_compact = None
                        elif _is_codex_response_user_message(obj):
                            resp_turns += 1
                            resp_post_turns += 1
                            pending_compact = None

            if complete_line:
                ckpt_offset = fh.tell()
                ckpt_state = _snapshot_state()

    result["event_turns"] = event_turns
    result["event_post_turns"] = event_post_turns
    result["resp_turns"] = resp_turns
    result["resp_post_turns"] = resp_post_turns
    result["compactions"] = compactions
    result["pending_compact_kind"] = pending_compact
    result["checkpoint_offset"] = ckpt_offset
    result["checkpoint_state"] = ckpt_state
    return result


def _extract_codex_usage(rec: Mapping[str, Any]) -> tuple[int | None, int | None, int | None]:
    """Extract `(active_tokens, cache_hit_pct, window_size)` from a Codex JSONL record."""
    rtype = str(rec.get("type") or "").lower()
    payload = rec.get("payload")
    if not isinstance(payload, Mapping):
        return None, None, None
    ptype = str(payload.get("type") or "").lower()
    if rtype == "event_msg" and ptype == "task_started":
        window = _safe_int(payload.get("model_context_window"))
        return None, None, (window if window and window > 0 else None)
    if rtype == "event_msg" and ptype == "token_count":
        info = payload.get("info")
        if not isinstance(info, Mapping):
            return None, None, None
        window = _safe_int(info.get("model_context_window"))
        last = info.get("last_token_usage")
        if not isinstance(last, Mapping):
            return None, None, window
        inp = _safe_int(last.get("input_tokens"))
        if inp is None or inp <= 0:
            return None, None, window
        cached = _safe_int(last.get("cached_input_tokens")) or 0
        return inp, min(100, round(cached * 100 / inp)), window
    if rtype == "token_usage_record":
        usage = payload.get("usage")
        if not isinstance(usage, Mapping):
            return None, None, None
        inp = _safe_int(usage.get("input_tokens"))
        if inp is None or inp <= 0:
            return None, None, None
        cached = _safe_int(usage.get("cached_input_tokens")) or 0
        return inp, min(100, round(cached * 100 / inp)), None
    return None, None, None


def _parse_codex_jsonl(
    transcript_path: Path,
    *,
    home: Path | None = None,
) -> dict[str, Any]:
    """Parse a Codex rollout JSONL transcript from its last compaction boundary."""
    error_template = {
        "events": [],
        "turns": 0,
        "total_turns": 0,
        "compactions": 0,
        "transcript_bytes": 0,
        "active_tokens": None,
        "window_size": None,
        "session_id": "",
        "cache_hit_pct": None,
        "latest_usage_ts": None,
        "just_compacted": False,
        "pre_compact_tokens": 0,
    }
    try:
        st = transcript_path.stat()
    except OSError as exc:
        return {**error_template, "error": f"cannot stat transcript: {exc}"}

    max_bytes = MAX_TRANSCRIPT_BYTES
    cached = _cache_lookup("codex", transcript_path, st, max_bytes)
    if cached is not None:
        return cached

    try:
        raw_bytes, prefix_end, read_st = _read_tail_window(transcript_path, max_bytes)
        file_size = max(0, int(read_st.st_size))
        ckpt = _load_prefix_checkpoint("codex", transcript_path, read_st, prefix_end, home=home)
        start_offset = int(ckpt["prefix_end"]) if ckpt is not None else 0
        prefix = _scan_codex_prefix(
            transcript_path,
            prefix_end,
            start_offset=start_offset,
            initial_state=ckpt,
        )
        ckpt_offset = int(prefix["checkpoint_offset"])
        if ckpt_offset > 0 and (ckpt is None or start_offset < ckpt_offset):
            cs = prefix["checkpoint_state"]
            use_event = int(cs["event_turns"]) > 0
            _save_prefix_checkpoint(
                "codex",
                transcript_path,
                read_st,
                ckpt_offset,
                {
                    "total_turns": int(cs["event_turns"] if use_event else cs["resp_turns"]),
                    "prefix_post_turns": int(cs["event_post_turns"] if use_event else cs["resp_post_turns"]),
                    "compactions": int(cs["compactions"]),
                    "event_turns": int(cs["event_turns"]),
                    "event_post_turns": int(cs["event_post_turns"]),
                    "resp_turns": int(cs["resp_turns"]),
                    "resp_post_turns": int(cs["resp_post_turns"]),
                    "pending_compact_kind": cs["pending_compact_kind"],
                    "session_id": str(cs["session_id"] or ""),
                    "window_size": cs["window_size"],
                },
                home=home,
            )
    except OSError as exc:
        return {**error_template, "error": f"cannot read transcript: {exc}"}

    records: list[dict[str, Any]] = []
    for line in raw_bytes.splitlines():
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if isinstance(obj, dict):
            records.append(obj)

    # Prefer canonical event_msg/user_message whenever present; fall back to non-bootstrap
    # response_item(role=user) only when no event_msg/user_message exists in the rollout.
    has_event_user_msg = prefix["event_turns"] > 0 or any(_is_codex_event_user_message(r) for r in records)
    is_codex_turn = _is_codex_event_user_message if has_event_user_msg else _is_codex_response_user_message
    prefix_turns = int(prefix["event_turns"] if has_event_user_msg else prefix["resp_turns"])
    prefix_post_turns = int(prefix["event_post_turns"] if has_event_user_msg else prefix["resp_post_turns"])
    prefix_compactions = int(prefix["compactions"])

    last_compact_idx = -1
    tail_compactions = 0
    tail_total_turns = 0
    running_usage = 0
    pre_compact_usage = 0
    detected_sid = str(prefix["session_id"] or "")
    detected_window: int | None = prefix["window_size"]
    pending_compact: str | None = prefix["pending_compact_kind"]
    for idx, rec in enumerate(records):
        rtype = str(rec.get("type") or "").lower()
        payload = rec.get("payload") if isinstance(rec.get("payload"), Mapping) else {}
        if rtype == "session_meta":
            sid = str(payload.get("id") or "").strip()
            if sid:
                detected_sid = sid
            win = _extract_codex_context_window(payload.get("context_window"))
            if win and win > 0:
                detected_window = win
        ckind = _codex_compaction_kind(rec)
        if ckind is not None:
            last_compact_idx = idx
            meta_pre = _safe_int(payload.get("pre_tokens")) or _safe_int(payload.get("preTokens"))
            if pending_compact is not None and pending_compact != ckind:
                pending_compact = None
                if meta_pre and meta_pre > 0:
                    pre_compact_usage = meta_pre
            else:
                tail_compactions += 1
                pending_compact = ckind
                pre_compact_usage = meta_pre if (meta_pre and meta_pre > 0) else running_usage
        elif is_codex_turn(rec):
            tail_total_turns += 1
            pending_compact = None
        else:
            tot, _, win = _extract_codex_usage(rec)
            if win and win > 0:
                detected_window = win
            if tot and tot > 0:
                running_usage = tot

    compactions = prefix_compactions + tail_compactions
    active_records = records[last_compact_idx + 1:] if last_compact_idx >= 0 else records
    events: list[dict[str, Any]] = []
    turns = prefix_post_turns if last_compact_idx < 0 else 0
    latest_tokens: int | None = None
    latest_cache_hit_pct: int | None = None
    latest_usage_ts: float | None = None

    for rec in active_records:
        rtype = str(rec.get("type") or "").lower()
        payload = rec.get("payload") if isinstance(rec.get("payload"), Mapping) else {}
        ptype = str(payload.get("type") or "").lower()
        bsize = max(_json_byte_len(payload or rec), 64)
        if rtype == "session_meta":
            base = payload.get("base_instructions")
            if base:
                events.append({
                    "category": "system",
                    "name": "System prompt",
                    "bytes": max(_json_byte_len(base), 256),
                    "turn": 0,
                    "startup": True,
                    "guidance": False,
                    "item_key": "system:base_instructions",
                })
        elif is_codex_turn(rec):
            turns += 1
            events.append({
                "category": "chat",
                "name": "User messages",
                "bytes": bsize,
                "turn": turns,
                "startup": False,
                "guidance": False,
                "item_key": "chat:user_turns",
            })
        elif rtype == "response_item":
            role = str(payload.get("role") or "").lower()
            if role in ("developer", "system"):
                events.append({
                    "category": "system",
                    "name": "Developer instructions",
                    "bytes": bsize,
                    "turn": 0,
                    "startup": True,
                    "guidance": False,
                    "item_key": "system:developer",
                })
            elif role == "user":
                if ptype == "message" and _is_codex_bootstrap_user_text(_codex_response_user_text(payload)):
                    events.append({
                        "category": "system",
                        "name": "Bootstrap context",
                        "bytes": bsize,
                        "turn": 0,
                        "startup": True,
                        "guidance": False,
                        "item_key": "system:bootstrap",
                    })
            elif role == "assistant" or ptype == "reasoning":
                events.append({
                    "category": "chat",
                    "name": "Assistant replies & reasoning",
                    "bytes": bsize,
                    "turn": turns,
                    "startup": False,
                    "guidance": False,
                    "item_key": "chat:assistant",
                })
            elif ptype in ("function_call_output", "custom_tool_call_output"):
                events.append({
                    "category": "chat",
                    "name": "Tool outputs & file reads",
                    "bytes": bsize,
                    "turn": turns,
                    "startup": False,
                    "guidance": False,
                    "item_key": "chat:tool_outputs",
                })
        else:
            tot, hit_pct, win = _extract_codex_usage(rec)
            if win and win > 0:
                detected_window = win
            if tot and tot > 0:
                latest_tokens = tot
                latest_cache_hit_pct = hit_pct
                ts = _parse_epoch_seconds(rec.get("timestamp") or payload.get("timestamp"))
                if ts is not None:
                    latest_usage_ts = ts

    just_compacted = compactions > 0 and latest_tokens is None
    total_turns = max(turns, prefix_turns + tail_total_turns)
    parsed = {
        "events": events,
        "turns": turns,
        "total_turns": total_turns,
        "compactions": compactions,
        "transcript_bytes": file_size,
        "active_tokens": latest_tokens,
        "window_size": detected_window,
        "session_id": detected_sid,
        "cache_hit_pct": latest_cache_hit_pct,
        "latest_usage_ts": latest_usage_ts,
        "just_compacted": just_compacted,
        "pre_compact_tokens": pre_compact_usage if just_compacted else 0,
    }
    _cache_store("codex", transcript_path, read_st, max_bytes, parsed)
    return parsed


def find_codex_rollout(
    config: Mapping[str, Any],
    *,
    session_id: str = "",
) -> Path | None:
    """Locate the Codex rollout JSONL matching `session_id` under `sources.statusline.codexSessions`."""
    sid = (session_id or "").strip()
    if not _is_valid_session_id(sid):
        return None
    sources = config.get("sources") if isinstance(config, Mapping) else {}
    statusline = sources.get("statusline") if isinstance(sources, Mapping) else {}
    raw_dir = statusline.get("codexSessions") if isinstance(statusline, Mapping) else None
    if not isinstance(raw_dir, str) or not raw_dir.strip():
        return None
    try:
        root = Path(raw_dir).expanduser().resolve(strict=True)
    except OSError:
        return None
    if not root.is_dir():
        return None
    problems: set[str] = set()
    suffix = f"-{sid}"
    for cand in rollout_files(root, 256, problems):
        stem = cand.stem
        if stem != sid and not stem.endswith(suffix):
            continue
        try:
            with cand.open("rb") as fh:
                line = fh.readline(_CODEX_HEADER_MAX_BYTES + 1)
            if len(line) <= _CODEX_HEADER_MAX_BYTES and line.strip():
                hdr = json.loads(line)
                if isinstance(hdr, dict) and str(hdr.get("type") or "").lower() == "session_meta":
                    pl = hdr.get("payload")
                    if isinstance(pl, Mapping):
                        hdr_sid = str(pl.get("id") or "").strip()
                        if hdr_sid and hdr_sid != sid:
                            continue
        except (OSError, ValueError):
            pass
        return cand
    return None


def read_codex_context(
    *,
    transcript_path: Path | None = None,
    session_id: str = "",
    active_tokens: int | None = None,
    window_size: int | None = None,
    home: Path | None = None,
    now: float | None = None,
    primacy_tokens: int | None = None,
) -> dict[str, Any]:
    """Read live Codex rollout JSONL session context breakdown and age advisory."""
    clock = float(now) if now is not None else time.time()
    home_dir = _home_path(home)
    raw_sid = (session_id or "").strip()
    if transcript_path is None or not transcript_path.is_file():
        return _empty_result(
            state=STATE_UNAVAILABLE if raw_sid else STATE_EMPTY,
            harness="codex",
            session_id=raw_sid,
        )
    parsed = _parse_codex_jsonl(transcript_path, home=home_dir)
    if parsed.get("error"):
        return _empty_result(
            state=STATE_FAILED,
            harness="codex",
            reason=str(parsed["error"]),
            session_id=raw_sid or transcript_path.stem,
        )
    resolved_tokens = (
        parsed["active_tokens"]
        if (parsed["active_tokens"] is not None and parsed["active_tokens"] > 0)
        else (active_tokens if (active_tokens is not None and active_tokens > 0) else None)
    )
    resolved_window = (
        window_size
        if (window_size is not None and window_size > 0)
        else parsed.get("window_size")
    )
    latest_usage_ts = parsed.get("latest_usage_ts")
    warm: bool | None = (
        (clock - float(latest_usage_ts)) < WARM_WINDOW_SEC
        if isinstance(latest_usage_ts, (int, float))
        else None
    )
    resolved_sid = raw_sid or str(parsed.get("session_id") or transcript_path.stem)
    return summarize_context(
        parsed["events"],
        harness="codex",
        session_id=resolved_sid,
        active_tokens=resolved_tokens,
        window_size=resolved_window,
        turns=parsed["turns"],
        total_turns=parsed["total_turns"],
        compactions=parsed["compactions"],
        transcript_bytes=parsed["transcript_bytes"],
        home=home_dir,
        primacy_tokens=primacy_tokens,
        cache_hit_pct=parsed.get("cache_hit_pct"),
        warm=warm,
        just_compacted=bool(parsed.get("just_compacted", False)),
        pre_compact_tokens=int(parsed.get("pre_compact_tokens") or 0),
    )


def build_actionable_warnings(
    *,
    errors: Sequence[Mapping[str, Any]] = (),
    context: Mapping[str, Any] | None = None,
    skills: Mapping[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Build unified actionable health alerts for the Warnings section (CC & OC parity).

    Includes:
    1. Context rot / Valley-drifted rules & skills (-> Refresh drifted) and high fill / DECAY / CRIT (-> /compact).
    2. Collector / source faults (-> Retry / Ask).
    3. Own skill security alerts only (scope == 'own', flagged/HIGH/CRITICAL; ignores built-in noise).
    """
    alerts: list[dict[str, Any]] = []

    if isinstance(context, Mapping) and context.get("state") == STATE_READY:
        drifted = context.get("drifted")
        rot_score = int(context.get("rot_score") or 0)
        used_pct = context.get("used_percent")
        rot_zone = str(context.get("rot_zone") or "").upper()
        recall_pct = _safe_int(context.get("recall_pct"))
        is_severe_zone = rot_zone in ("DECAY", "CRIT")
        is_drift_zone = rot_zone == "DRIFT"
        if isinstance(drifted, list) and drifted and (rot_score >= ROT_WARN_THRESHOLD or is_drift_zone or is_severe_zone):
            names = list(dict.fromkeys(str(d.get("name") or "") for d in drifted if isinstance(d, Mapping) and d.get("name")))[:4]
            paths = list(dict.fromkeys(str(d.get("path") or d.get("name") or "") for d in drifted if isinstance(d, Mapping) and (d.get("path") or d.get("name"))))[:6]
            rules_n = sum(1 for d in drifted if isinstance(d, Mapping) and d.get("category") == "rules")
            skills_n = sum(1 for d in drifted if isinstance(d, Mapping) and d.get("category") == "skills")
            parts = []
            if rules_n:
                parts.append(f"{rules_n} rule" + ("s" if rules_n != 1 else ""))
            if skills_n:
                parts.append(f"{skills_n} skill" + ("s" if skills_n != 1 else ""))
            if not parts:
                parts.append(f"{len(drifted)} guidance item" + ("s" if len(drifted) != 1 else ""))
            badge = f"{rot_zone} ~{recall_pct}%" if (rot_zone in ZONE_LABELS and recall_pct is not None) else f"ROT {rot_score}%"
            alerts.append({
                "id": "context:drift",
                "source": "Context",
                "level": "error" if (rot_score >= ROT_ERROR_THRESHOLD or is_severe_zone) else "warning",
                "title": f"{', '.join(parts)} in Valley ({badge})",
                "detail": ", ".join(n for n in names if n),
                "action_kind": "refresh_drifted",
                "action_label": "Refresh",
                "action_prompt": (
                    "Re-read these drifted context rules/skills to bring them back into Recency: "
                    + ", ".join(p for p in paths if p)
                ),
            })
        high_fill = isinstance(used_pct, (int, float)) and used_pct >= HIGH_FILL_WARN_PCT
        if high_fill or is_severe_zone or rot_score >= ROT_ERROR_THRESHOLD:
            if high_fill:
                title = f"Context window {int(used_pct)}% full -- compact recommended"
            elif is_severe_zone:
                zone_label = f"{rot_zone} ~{recall_pct}%" if recall_pct is not None else rot_zone
                if isinstance(used_pct, (int, float)):
                    title = f"Context {zone_label} ({int(used_pct)}% full) -- compact recommended"
                else:
                    title = f"Context {zone_label} -- compact recommended"
            elif isinstance(used_pct, (int, float)):
                title = f"Context rot {rot_score}% ({int(used_pct)}% full) -- compact recommended"
            else:
                title = f"Context rot {rot_score}% -- compact recommended"
            alerts.append({
                "id": "context:compact",
                "source": "Context",
                "level": "error" if ((isinstance(used_pct, (int, float)) and used_pct >= 90) or is_severe_zone) else "warning",
                "title": title,
                "detail": "Flush old tool outputs to restore Primacy/Recency sharpness",
                "action_kind": "compact",
                "action_label": "/compact",
                "action_prompt": "/compact",
            })

    if isinstance(context, Mapping) and context.get("state") in (STATE_READY, STATE_EMPTY):
        age_severity = str(context.get("session_age_severity") or "").lower()
        if age_severity in ("warn", "critical"):
            age_reason = str(context.get("session_age_reason") or "").strip()
            alerts.append({
                "id": "context:age",
                "source": "Context",
                "level": "error" if age_severity == "critical" else "warning",
                "title": (
                    "Session aging (critical)"
                    if age_severity == "critical"
                    else "Session aging"
                ),
                "detail": cut(age_reason, 96) or "Start a fresh session via /handoff to keep responses crisp",
                "action_kind": "handoff",
                "action_label": "/handoff",
                "action_prompt": "/handoff",
            })

    # Own skill security findings only (skip .system / synced / installed noise).
    if isinstance(skills, Mapping) and isinstance(skills.get("items"), list):
        for item in skills["items"]:
            if not isinstance(item, Mapping):
                continue
            scope = str(item.get("scope") or "own")
            if scope != "own":
                continue
            verdict = str(item.get("verdict") or "").lower()
            issue = str(item.get("issue") or "")
            if verdict != "flagged" and not re.search(r"\b(?:HIGH|CRITICAL)\b", issue, re.IGNORECASE):
                continue
            name = str(item.get("name") or item.get("target") or "skill")
            target = str(item.get("target") or name)
            alerts.append({
                "id": f"skill:{name}",
                "source": "Skill",
                "level": "error" if verdict == "flagged" else "warning",
                "title": f"{name}: {verdict or 'flagged'}",
                "detail": cut(issue, 72) or target,
                "action_kind": "ask",
                "action_label": "Ask",
                "action_prompt": f"Audit security finding in my skill {target}: {issue or verdict}",
            })

    # Collector / source faults (content-hashed IDs so index shifts never spoof recovery).
    for err in errors:
        if not isinstance(err, Mapping):
            continue
        src = str(err.get("source") or "fleet")
        reason = str(err.get("reason") or "failed")
        digest = hashlib.sha256(f"{src}:{reason}".encode("utf-8", errors="ignore")).hexdigest()[:10]
        alerts.append({
            "id": f"source:{src}:{digest}",
            "source": src.capitalize(),
            "level": "warning",
            "title": cut(reason, 64) or f"{src} failed",
            "detail": f"Source '{src}' reported an error",
            "action_kind": "retry",
            "action_label": "Retry",
            "action_prompt": f"Investigate why fleet source '{src}' failed: {reason}",
        })

    return alerts
