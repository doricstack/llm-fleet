#!/usr/bin/env python3
"""Load, validate, and resolve the versioned llm-fleet configuration.

`schema.json`, beside this module, is the single source of truth read by it.
This module and the schema sit in the plugin folder because an install copies
that folder alone. The loader carries no per-key policy, and it reads no legacy
environment override: the override names are recorded in the schema for the
migration row, and this loader ignores them by design.

Resolution is pure apart from one injected path probe and the platform name.
Nothing here starts a process, reads a provider home, or contacts a network. A
resolved source or mod is described by one of the declared states, and an
unavailable group is never reported as an empty one.
"""

from __future__ import annotations

from collections.abc import Mapping
from copy import deepcopy
from datetime import date
from functools import lru_cache
import json
import math
import ntpath
import os
from pathlib import Path
import posixpath
import re
import sys
import tempfile
from typing import Any, Callable


SCHEMA_NAME = "schema.json"
ROOT_PATH = ""

PROVIDER_STATES = ("disabled", "unavailable", "ready")
SOURCE_STATES = ("disabled", "unconfigured", "unavailable", "ready")
MOD_STATES = ("disabled", "unavailable", "ready")

CODE_VERSION = "E_CONFIG_VERSION"
CODE_FILE_NOT_FOUND = "E_CONFIG_FILE_NOT_FOUND"
CODE_FILE_NOT_REGULAR = "E_CONFIG_FILE_NOT_REGULAR"
CODE_UNREADABLE = "E_CONFIG_UNREADABLE"
CODE_MALFORMED = "E_CONFIG_MALFORMED"
CODE_ROOT_TYPE = "E_CONFIG_ROOT_TYPE"
CODE_UNKNOWN_KEY = "E_CONFIG_UNKNOWN_KEY"
CODE_TYPE = "E_CONFIG_TYPE"
CODE_VALUE = "E_CONFIG_VALUE"
CODE_REQUIRED = "E_CONFIG_REQUIRED"
CODE_UNRESOLVED_VAR = "E_CONFIG_UNRESOLVED_VAR"
CODE_RULE = "E_CONFIG_RULE"

INVALID = object()
SKIP = object()
Probe = Callable[[str], str]
_VARIABLE = re.compile(r"\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))")
# A percent-delimited name is another platform's expansion form. It is refused
# rather than passed through as a literal directory name.
_PERCENT_VARIABLE = re.compile(r"%[A-Za-z_][A-Za-z0-9_]*%")


class ConfigError(ValueError):
    """The configuration cannot be trusted to describe this machine.

    `errors` holds every refusal in a canonical order: sorted by field path,
    then by code. Message text is not part of the cross-language contract.
    """

    def __init__(self, errors: list[dict[str, str]]) -> None:
        self.errors = sorted(errors, key=lambda entry: (entry["path"], entry["code"]))
        detail = "; ".join(
            "{0}: {1}".format(entry["path"] or "(root)", entry["code"]) for entry in self.errors
        )
        super().__init__("configuration refused: " + detail)


def error(code: str, path: str, detail: str | None = None) -> dict[str, str]:
    """Build one refusal entry.

    `detail` names which of a code's causes this failure was, where the code
    stands for more than one: a malformed file can be bytes that are not UTF-8
    or text that is not JSON, and the two call for different repairs.
    """
    if detail is None:
        return {"code": code, "path": path}
    return {"code": code, "path": path, "detail": detail}


def schema_path() -> Path:
    """Location of the packaged schema beside this module."""
    return Path(__file__).resolve().parent / SCHEMA_NAME


def _path_module(platform: str) -> Any:
    """The path rules of the platform a value is read for."""
    return ntpath if platform.startswith("win") else posixpath


def is_absolute_path(value: str, platform: str | None = None) -> bool:
    """Whether a path is absolute, by the one rule the loader implements.

    Python 3.13 changed `ntpath.isabs` so a rooted path with no drive, such as
    `/fleet/config.json`, no longer counts. The loader states the rule itself so
    the answer does not move with the interpreter: a path that begins with a
    separator, or a drive with its root, is absolute; a drive-relative path such
    as `D:state` is not.
    """
    system = sys.platform if platform is None else platform
    if not system.startswith("win"):
        return posixpath.isabs(value)
    if value[:1] in ("\\", "/"):
        return True
    drive, rest = ntpath.splitdrive(value)
    if drive:
        return rest[:1] in ("\\", "/")
    return False


def normalize_path(value: str, platform: str | None = None) -> str:
    """Fold a path the way the platform's own module does."""
    system = sys.platform if platform is None else platform
    return _path_module(system).normpath(value)


def join_path(base: str, value: str, platform: str | None = None) -> str:
    """Join and fold a relative value, matching Python's path module on both."""
    system = sys.platform if platform is None else platform
    module = _path_module(system)
    return module.normpath(module.join(base, value))


def _integer_valued(value: Any) -> bool:
    """Whether a JSON number holds no fractional part, finite or not."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return True if isinstance(value, int) else value.is_integer()


def _key_forbidden(value: str, schema: dict[str, Any]) -> bool:
    """Whether a key binding carries a character the schema refuses."""
    for character in value:
        code = ord(character)
        for start, end in schema["keyForbiddenRanges"]:
            if start <= code <= end:
                return True
    return False


@lru_cache(maxsize=4)
def load_schema(path: str = "") -> dict[str, Any]:
    """Read the schema. A broken schema is a packaging defect, not user error."""
    location = Path(path) if path else schema_path()
    try:
        data = json.loads(location.read_text(encoding="utf-8-sig"))
    except OSError as caught:
        raise ConfigError([error(CODE_UNREADABLE, "schema")]) from caught
    except UnicodeDecodeError as caught:
        raise ConfigError([error(CODE_MALFORMED, "schema")]) from caught
    except json.JSONDecodeError as caught:
        raise ConfigError([error(CODE_MALFORMED, "schema")]) from caught
    if not isinstance(data, dict):
        raise ConfigError([error(CODE_ROOT_TYPE, "schema")])
    return data


class _NonJsonConstant(ValueError):
    """A JSON document carried NaN or Infinity, which JSON does not have."""


def _reject_constant(name: str) -> Any:
    raise _NonJsonConstant(name)


def _parse_int(text: str) -> Any:
    """An integer literal, or the float it overflows to past the digit limit.

    Python refuses to convert an integer literal longer than its configured
    digit limit, which the TypeScript parser reads as an infinity. Reading the
    same literal as the infinity it overflows to lets the validator refuse both
    the same way, at the field, instead of raising out of the parse.
    """
    try:
        return int(text)
    except ValueError:
        return float(text)


def _document_json(text: str) -> Any:
    """Parse a document as strict JSON.

    Python's parser accepts the JavaScript constants NaN and Infinity, which no
    JSON document may carry and which the TypeScript parser refuses. Reading
    one here would let a document resolve in one language and fail in the other.
    """
    return json.loads(text, parse_constant=_reject_constant, parse_int=_parse_int)


def filesystem_probe(path: str) -> str:
    """Report what a path is, without raising on permission or absence."""
    try:
        if os.path.isdir(path):
            return "directory"
        if os.path.exists(path):
            return "file"
    except OSError:
        return "missing"
    return "missing"


def _environment(environ: dict[str, str] | None,
                 schema: dict[str, Any]) -> dict[str, str]:
    source = os.environ if environ is None else environ
    resolved = {key: value for key, value in source.items() if isinstance(value, str)}
    for name, alias in schema["environment"].get("aliases", {}).items():
        if not resolved.get(name) and resolved.get(alias):
            resolved[name] = resolved[alias]
    return resolved


def resolved_environment(environ: dict[str, str] | None = None,
                         schema: dict[str, Any] | None = None) -> dict[str, str]:
    """The environment a load reads: every absent variable taken from its alias.

    A caller that reports on a machine rather than reading a document, such as
    the doctor, asks for this so its view of `HOME` is the one the loader used.
    """
    return _environment(environ, load_schema("") if schema is None else schema)


def _expand(value: str, environ: dict[str, str],
            variables: tuple[str, ...]) -> tuple[str | None, str | None]:
    """Expand declared variables only. Returns (text, None) or (None, code)."""
    if value.startswith("~") or _PERCENT_VARIABLE.search(value):
        return None, CODE_VALUE
    parts: list[str] = []
    index = 0
    for match in _VARIABLE.finditer(value):
        gap = value[index:match.start()]
        if "$" in gap:
            return None, CODE_VALUE
        name = match.group(1) or match.group(2)
        replacement = environ.get(name)
        if name not in variables or not replacement:
            return None, CODE_UNRESOLVED_VAR
        parts.append(gap)
        parts.append(replacement)
        index = match.end()
    tail = value[index:]
    if "$" in tail:
        return None, CODE_VALUE
    parts.append(tail)
    return "".join(parts), None


def _resolve_path(value: str, config_directory: str | None, environ: dict[str, str],
                  variables: tuple[str, ...]) -> tuple[str | None, str | None]:
    expanded, failure = _expand(value, environ, variables)
    if failure is not None or expanded is None:
        return None, failure or CODE_VALUE
    if not expanded:
        return None, CODE_VALUE
    if is_absolute_path(expanded):
        return normalize_path(expanded), None
    if config_directory is None:
        return None, CODE_VALUE
    return join_path(config_directory, expanded), None


class _Context:
    """Shared resolution inputs for one load."""

    def __init__(self, schema: dict[str, Any], environ: dict[str, str],
                 config_directory: str | None, platform: str) -> None:
        self.schema = schema
        self.environ = environ
        self.variables = tuple(schema["environment"]["variables"])
        self.config_directory = config_directory
        self.platform = platform
        self.state_dir: str | None = None


def _default_value(field: dict[str, Any], context: _Context) -> tuple[Any, str | None]:
    """The declared default, (None, code) when unresolvable, or (SKIP, None).

    A default that depends on a value that already failed is skipped: the cause
    is reported once, at the field that owns it.
    """
    default = field.get("default")
    if isinstance(default, dict) and "firstResolvable" in default:
        for candidate in default["firstResolvable"]:
            if _expand(candidate, context.environ, context.variables)[1] is None:
                return candidate, None
        return None, CODE_UNRESOLVED_VAR
    if isinstance(default, dict) and "resolvedBy" in default:
        if default["resolvedBy"] == "systemTemp":
            return normalize_path(tempfile.gettempdir()), None
        if default["resolvedBy"] == "underStateDir":
            if context.state_dir is None:
                return SKIP, None
            return join_path(context.state_dir, default["relative"]), None
        return None, CODE_VALUE
    return default, None


def _carried_default(field: dict[str, Any]) -> bool:
    """Whether a default is a path this loader already computed for the machine.

    Such a value is environment data, not document text: expanding it a second
    time would read a `$` inside a profile path as the start of a variable and
    refuse the default the schema declares.
    """
    default = field.get("default")
    return field.get("type") == "path" \
        and isinstance(default, dict) and "resolvedBy" in default


def _valid_price_periods(value: Any, rate_keys: list[str], safe_integer: int) -> bool:
    """Inclusive UTC day ranges may leave gaps but must never overlap."""
    if not isinstance(value, list) or not value:
        return False
    ranges: list[tuple[date, date]] = []
    for period in value:
        if not isinstance(period, dict) or period.keys() != {"from", "through", "rates"}:
            return False
        bounds = []
        for key, unbounded in (("from", date.min), ("through", date.max)):
            stamp = period[key]
            if stamp is None:
                bounds.append(unbounded)
                continue
            if not isinstance(stamp, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", stamp):
                return False
            try:
                bounds.append(date.fromisoformat(stamp))
            except ValueError:
                return False
        start, end = bounds
        if start > end:
            return False
        ranges.append((start, end))
        rates = period["rates"]
        if not isinstance(rates, dict) or rates.keys() != set(rate_keys):
            return False
        for price in rates.values():
            if isinstance(price, bool) or not isinstance(price, (float, int)):
                return False
            if not 0 <= price <= safe_integer:
                return False
    ranges.sort()
    return all(left[1] < right[0] for left, right in zip(ranges, ranges[1:]))


def _scalar(field: dict[str, Any], value: Any, context: _Context, path: str,
            errors: list[dict[str, str]]) -> Any:
    kind = field["type"]
    if kind == "pricePeriods":
        if _valid_price_periods(value, field["values"], context.schema["numberLimits"]["safeInteger"]):
            return value
        errors.append(error(CODE_VALUE, path))
        return INVALID
    if value is None:
        if field.get("nullable"):
            return None
        errors.append(error(CODE_TYPE, path))
        return INVALID
    if kind == "boolean":
        if not isinstance(value, bool):
            errors.append(error(CODE_TYPE, path))
            return INVALID
        return value
    if kind == "integer":
        # JSON Schema counts a number with no fractional part as an integer,
        # and the TypeScript parser cannot tell 1.0 from 1 after parsing. Read
        # the two the same way here, and refuse a real fraction.
        if isinstance(value, float) and not math.isfinite(value):
            errors.append(error(CODE_VALUE, path))
            return INVALID
        integral = _integral(value)
        if integral is None:
            errors.append(error(CODE_TYPE, path))
            return INVALID
        # An integer both parsers cannot carry exactly is refused rather than
        # rounded: the TypeScript parser has already lost the literal's last
        # digits, so accepting it would resolve a number the document never
        # wrote. The bound is declared once, in the schema.
        if abs(integral) > context.schema["numberLimits"]["safeInteger"]:
            errors.append(error(CODE_VALUE, path))
            return INVALID
        value = integral
        if "minimum" in field and value < field["minimum"]:
            errors.append(error(CODE_VALUE, path))
            return INVALID
        if "maximum" in field and value > field["maximum"]:
            errors.append(error(CODE_VALUE, path))
            return INVALID
        if field.get("version") and value not in context.schema["supportedSchemaVersions"]:
            errors.append(error(CODE_VERSION, path))
            return INVALID
        return value
    if kind == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            errors.append(error(CODE_TYPE, path))
            return INVALID
        if isinstance(value, float) and not math.isfinite(value):
            errors.append(error(CODE_VALUE, path))
            return INVALID
        if _integer_valued(value) \
                and abs(value) > context.schema["numberLimits"]["safeInteger"]:
            errors.append(error(CODE_VALUE, path))
            return INVALID
        if "minimum" in field and value < field["minimum"]:
            errors.append(error(CODE_VALUE, path))
            return INVALID
        if "maximum" in field and value > field["maximum"]:
            errors.append(error(CODE_VALUE, path))
            return INVALID
        return value
    if kind == "string":
        if not isinstance(value, str):
            errors.append(error(CODE_TYPE, path))
            return INVALID
        if field.get("nonEmpty") and not value:
            errors.append(error(CODE_VALUE, path))
            return INVALID
        if "values" in field and value not in field["values"]:
            errors.append(error(CODE_VALUE, path))
            return INVALID
        return value
    if kind == "key":
        if not isinstance(value, str):
            errors.append(error(CODE_TYPE, path))
            return INVALID
        # One keystroke: a character the schema refuses cannot be bound, and no
        # second reader can accept a binding this one drops.
        if not value or _key_forbidden(value, context.schema):
            errors.append(error(CODE_VALUE, path))
            return INVALID
        return value
    if kind == "path":
        if not isinstance(value, str):
            errors.append(error(CODE_TYPE, path))
            return INVALID
        if field.get("expandHome") and (value == "~" or value.startswith("~/")
                or (os.name == "nt" and value.startswith("~\\"))):
            value = "$HOME" + value[1:]
        resolved, failure = _resolve_path(value, context.config_directory,
                                          context.environ, context.variables)
        if failure is not None:
            errors.append(error(failure, path))
            return INVALID
        return resolved
    if kind == "argv":
        if not isinstance(value, list):
            errors.append(error(CODE_TYPE, path))
            return INVALID
        if not value:
            errors.append(error(CODE_VALUE, path))
            return INVALID
        for index, item in enumerate(value):
            if not isinstance(item, str) or not item:
                errors.append(error(CODE_VALUE, "{0}[{1}]".format(path, index)))
                return INVALID
        if field.get("resolveExecutable"):
            executable, failure = _resolve_executable(value[0], context)
            if failure is not None:
                errors.append(error(failure, path + "[0]"))
                return INVALID
            return [executable, *value[1:]]
        return list(value)
    errors.append(error(CODE_VALUE, path))
    return INVALID


def _resolve_executable(value: str, context: _Context) -> tuple[str | None, str | None]:
    """Resolve an executable path while preserving bare program names for PATH lookup."""
    expanded, failure = _expand(value, context.environ, context.variables)
    if failure is not None or not expanded:
        return None, failure or CODE_VALUE
    windows = sys.platform.startswith("win")
    if not ("/" in expanded or (windows and ("\\" in expanded or ntpath.splitdrive(expanded)[0]))):
        return expanded, None
    if context.config_directory is not None:
        expanded = join_path(context.config_directory, expanded)
    if not is_absolute_path(expanded) or (windows and not ntpath.splitdrive(expanded)[0]):
        return None, CODE_VALUE
    return normalize_path(expanded), None


def _integral(value: Any) -> int | None:
    """A JSON number with no fractional part, as the TypeScript parser reads it.

    JSON Schema counts 1.0 as an integer, and after parsing the TypeScript
    loader cannot tell 1.0 from 1 at all. Every place this loader reads an
    integer reads it here, so a document one loader accepts is accepted by the
    other. Found by review, 2026-11-23.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float):
        return int(value) if value.is_integer() else None
    return value


def _array(field: dict[str, Any], value: Any, context: _Context, path: str,
           errors: list[dict[str, str]]) -> Any:
    kind = field["type"]
    if not isinstance(value, list):
        errors.append(error(CODE_TYPE, path))
        return INVALID
    if kind == "rgb":
        if len(value) != 3:
            errors.append(error(CODE_VALUE, path))
            return INVALID
        triple: list[int] = []
        for index, item in enumerate(value):
            integral = _integral(item)
            if integral is None or not 0 <= integral <= 255:
                errors.append(error(CODE_VALUE, "{0}[{1}]".format(path, index)))
                return INVALID
            triple.append(integral)
        return triple
    if kind == "sectionArray":
        resolved: list[str] = []
        for index, item in enumerate(value):
            item_path = "{0}[{1}]".format(path, index)
            if not isinstance(item, str):
                errors.append(error(CODE_TYPE, item_path))
                continue
            # A custom section is named by its prefix here and checked against
            # the sections the document declares by a rule, which can see both.
            opened = field.get("openPrefix")
            if item not in context.schema["sections"] \
                    and not (opened and item.startswith(opened)):
                errors.append(error(CODE_VALUE, item_path))
                continue
            resolved.append(item)
        return resolved
    resolved = []
    for index, item in enumerate(value):
        item_path = "{0}[{1}]".format(path, index)
        if not isinstance(item, str):
            errors.append(error(CODE_TYPE, item_path))
            continue
        if kind == "stringArray":
            if not item:
                errors.append(error(CODE_VALUE, item_path))
                continue
            resolved.append(item)
            continue
        expanded, failure = _resolve_path(item, context.config_directory,
                                          context.environ, context.variables)
        if failure is not None or expanded is None:
            errors.append(error(failure or CODE_VALUE, item_path))
            continue
        resolved.append(expanded)
    required = field.get("mustInclude")
    if isinstance(required, list) and any(item not in resolved for item in required):
        errors.append(error(CODE_RULE, path))
    return resolved


def _map_field(field: dict[str, Any], value: Any, context: _Context, path: str,
               errors: list[dict[str, str]]) -> Any:
    if value is None and field.get("nullable"):
        return None
    if not isinstance(value, dict):
        errors.append(error(CODE_TYPE, path))
        return INVALID
    inner = {"type": field["valueType"]}
    if "valueValues" in field:
        inner["values"] = field["valueValues"]
    resolved: dict[str, Any] = {}
    for key, item in value.items():
        key_path = path + "." + key
        # A closed map names every key it may hold, so a key outside the list is
        # a typo and is refused. An open map lists the keys it ships a default
        # for and takes any other: a document adds what the packaged list cannot
        # name ahead of time, such as the family of another vendor's model.
        if "keyValues" in field and key not in field["keyValues"] and not field.get("openKeys"):
            errors.append(error(CODE_UNKNOWN_KEY, key_path))
            continue
        checked = _scalar(inner, item, context, key_path, errors)
        if checked is not INVALID:
            resolved[key] = checked
    fallback = field.get("default")
    if isinstance(fallback, dict):
        for key, item in fallback.items():
            resolved.setdefault(key, item)
    return deepcopy(resolved) if inner["type"] == "pricePeriods" else resolved


def _inherited(fallback: dict[str, Any], key: str, item: Any) -> Any:
    """A record's own document, over the one the schema ships for that key.

    An object whose records are declared by descriptor also ships one of them per
    key, and that shipped record is the answer for every field the document does
    not name: a person who sets one field of a section means to change that field
    and not to blank the rest. Resolving a named record against the descriptor's
    own default instead made every unnamed field the schema's generic stand-in,
    so hiding one section renamed it "Section".
    """
    shipped = fallback.get(key)
    if not isinstance(shipped, dict) or not isinstance(item, dict):
        return item
    return {**shipped, **item}


def _record(fields: list[dict[str, Any]], value: Any, context: _Context, path: str,
            errors: list[dict[str, str]]) -> dict[str, Any]:
    """One record whose keys are declared by descriptor, not by the document."""
    if not isinstance(value, dict):
        errors.append(error(CODE_TYPE, path))
        return {}
    declared = {entry["name"]: entry for entry in fields}
    resolved: dict[str, Any] = {}
    for key, item in value.items():
        key_path = path + "." + key
        if key not in declared:
            errors.append(error(CODE_UNKNOWN_KEY, key_path))
            continue
        resolved[key] = _scalar(declared[key], item, context, key_path, errors)
    for name, field in declared.items():
        if name in resolved:
            continue
        if "default" in field:
            resolved[name] = field["default"]
        else:
            errors.append(error(CODE_REQUIRED, path + "." + name))
    return resolved


def _object_field(field: dict[str, Any], value: Any, context: _Context, path: str,
                  errors: list[dict[str, str]]) -> Any:
    if value is None and field.get("nullable"):
        return None
    if not isinstance(value, dict):
        errors.append(error(CODE_TYPE, path))
        return INVALID
    declared = {entry["name"]: entry for entry in field.get("valueFields", [])}
    fallback: dict[str, Any] = {}
    if isinstance(field.get("default"), dict):
        fallback = field["default"]
    resolved: dict[str, Any] = {}
    for key, item in value.items():
        key_path = path + "." + key
        if "keyValues" in field and key not in field["keyValues"]:
            errors.append(error(CODE_UNKNOWN_KEY, key_path))
            continue
        if "recordFields" in field:
            resolved[key] = _record(field["recordFields"], _inherited(fallback, key, item),
                                    context, key_path, errors)
            continue
        if "valueFields" in field:
            if key not in declared:
                continue
            resolved[key] = _scalar(declared[key], item, context, key_path, errors)
            continue
        inner = {"type": field["valueType"]}
        if field["valueType"] in ("stringArray", "pathArray"):
            resolved[key] = _array(inner, item, context, key_path, errors)
        else:
            resolved[key] = _scalar(inner, item, context, key_path, errors)
    for key in field.get("keyValues", []):
        if key in resolved:
            continue
        key_path = path + "." + key
        if key in fallback:
            resolved[key] = fallback[key]
            continue
        if "recordFields" in field:
            resolved[key] = _record(field["recordFields"], {}, context, key_path, errors)
            continue
        if "valueFields" in field and key in declared:
            if "default" in declared[key]:
                resolved[key] = declared[key]["default"]
            else:
                errors.append(error(CODE_REQUIRED, key_path))
            continue
        errors.append(error(CODE_REQUIRED, key_path))
    return resolved


def _field_value(field: dict[str, Any], value: Any, context: _Context, path: str,
                 errors: list[dict[str, str]], probe: Probe) -> Any:
    kind = field["type"]
    if kind == "providerArray":
        return _providers(value, context, path, errors, probe)
    if kind in ("stringArray", "pathArray", "sectionArray", "rgb"):
        return _array(field, value, context, path, errors)
    if kind == "map":
        return _map_field(field, value, context, path, errors)
    if kind == "object":
        return _object_field(field, value, context, path, errors)
    return _scalar(field, value, context, path, errors)


def _providers(value: Any, context: _Context, path: str, errors: list[dict[str, str]],
               probe: Probe) -> Any:
    if not isinstance(value, list):
        errors.append(error(CODE_TYPE, path))
        return INVALID
    declared = {field["name"]: field for field in context.schema["providerFields"]}
    entries: list[dict[str, Any]] = []
    seen: set[str] = set()
    for index, item in enumerate(value):
        item_path = "{0}[{1}]".format(path, index)
        if not isinstance(item, dict):
            errors.append(error(CODE_TYPE, item_path))
            continue
        for key in item:
            if key not in declared:
                errors.append(error(CODE_UNKNOWN_KEY, item_path + "." + key))
        resolved: dict[str, Any] = {}
        for name, field in declared.items():
            key_path = item_path + "." + name
            if name not in item:
                resolved[name] = field.get("default")
                if field.get("required"):
                    errors.append(error(CODE_REQUIRED, key_path))
                continue
            resolved[name] = _scalar(field, item[name], context, key_path, errors)
        for name, field in declared.items():
            if field.get("requiredWhenEnabled") and name not in item and resolved.get("enabled") is True:
                errors.append(error(CODE_REQUIRED, item_path + "." + name))
        # A field the schema declares derived takes its value from another
        # field's declared map when nothing set it, so neither loader decides
        # what a missing usage provider means.
        for name, field in declared.items():
            derivation = field.get("derivesFrom")
            if derivation is None or resolved.get(name) is not None:
                continue
            source = resolved.get(derivation["field"])
            if isinstance(source, str) and source in derivation["map"]:
                resolved[name] = derivation["map"][source]
        identifier = resolved.get("id")
        if not isinstance(identifier, str):
            continue
        if identifier in seen:
            errors.append(error(CODE_VALUE, item_path + ".id"))
            continue
        seen.add(identifier)
        if not isinstance(resolved.get("label"), str):
            resolved["label"] = identifier
        home = resolved.get("home")
        if resolved.get("enabled") is not True:
            resolved["state"] = "disabled"
        elif isinstance(home, str) and probe(home) == "directory":
            resolved["state"] = "ready"
        else:
            resolved["state"] = "unavailable"
        entries.append(resolved)
    return entries


def _lookup(source: dict[str, Any], path: str) -> tuple[bool, Any]:
    current: Any = source
    for part in path.split("."):
        if not isinstance(current, dict) or part not in current:
            return False, None
        current = current[part]
    return True, current


def _unknown_keys(source: dict[str, Any], known: frozenset[str], prefix: str,
                  errors: list[dict[str, str]]) -> None:
    for key, value in source.items():
        path = prefix + "." + key if prefix else key
        if "." in key:
            # A key that spells a path is not a nested object. The document
            # looks like it sets a declared field, resolves to nothing, and
            # would leave the setting silently unapplied.
            errors.append(error(CODE_UNKNOWN_KEY, path))
            continue
        if path in known:
            continue
        if any(candidate.startswith(path + ".") for candidate in known):
            if isinstance(value, dict):
                _unknown_keys(value, known, path, errors)
            else:
                errors.append(error(CODE_TYPE, path))
            continue
        errors.append(error(CODE_UNKNOWN_KEY, path))


def _group_state(group: dict[str, Any], values: dict[str, Any],
                 providers: list[dict[str, Any]], probe: Probe, platform: str,
                 errors: list[dict[str, str]]) -> str | None:
    if values.get("enabled") is not True:
        return "disabled"
    incomplete = False
    for rule in group.get("requires", []):
        if "anyPresent" in rule:
            names = rule["anyPresent"]
            if all(values.get(name) is None for name in names):
                if "missingState" in rule:
                    return rule["missingState"]
                incomplete = True
                errors.append(error(CODE_REQUIRED, group["path"]))
            continue
        name = rule["field"]
        value = values.get(name)
        empty = value is None or value == "" or (isinstance(value, list) and not value)
        unmet = empty if rule.get("nonEmpty") else value is None
        if unmet:
            incomplete = True
            errors.append(error(CODE_REQUIRED, "{0}.{1}".format(group["path"], name)))
    if incomplete:
        return None
    if group.get("requiresReadyProvider") and not any(
            entry.get("state") == "ready" for entry in providers):
        if group.get("providerMapping") and providers:
            return "unavailable"
        return "unconfigured"
    platform_rule = group.get("platform")
    if platform_rule and values.get(platform_rule["field"]) in platform_rule["requires"] \
            and platform not in platform_rule["supported"]:
        return "unavailable"
    for target in group.get("targets", []):
        candidates = values.get(target["field"])
        if target.get("array"):
            paths = candidates if isinstance(candidates, list) else []
        else:
            paths = [candidates]
        for candidate in paths:
            # A target nobody configured is not a target to check: a source with
            # two ways in, one of them set, is satisfied by the one it has.
            if candidate is None:
                continue
            kind = target["kind"]
            template = target.get("template")
            if isinstance(candidate, str) and template and template in candidate:
                # The configured directory before the first session component
                # can be checked even when doctor has no active session.
                prefix = candidate.split(template, 1)[0]
                candidate = os.path.dirname(prefix + "_")
                kind = "directory"
            if not candidate or probe(candidate) != kind:
                return "unavailable"
    return "ready"


def base_generation(key: str) -> str:
    """The generation a price key names, with a numeric long-tier suffix removed."""
    return re.sub(r"-over-[0-9]+\Z", "", key)


def card_parser(spec: str) -> str:
    """The first word of a rate card specification, or empty for a blank card."""
    words = spec.split(None, 1)
    return words[0] if words else ""


def required_prompt_threshold(rule: Mapping[str, Any], cards: Mapping[str, str],
                              generation: str) -> int | None:
    """The threshold required by a generation's base or published long-tier card."""
    for parser, required in rule["thresholdsByParser"].items():
        for key in (generation, f"{generation}-over-{required}"):
            if card_parser(cards.get(key, "")) == parser:
                return required
    return None


def _apply_rules(schema: dict[str, Any], flat: dict[str, Any],
                 document: dict[str, Any], errors: list[dict[str, str]]) -> None:
    """Cross-field checks the schema declares, so neither loader hardcodes them."""
    for rule in schema["rules"]:
        name = rule["rule"]
        if name == "cardPromptThreshold":
            field = rule["field"]
            thresholds = flat.get(field)
            cards = flat.get(rule["container"])
            if not isinstance(thresholds, dict) or not isinstance(cards, dict):
                continue
            reported = {entry["path"] for entry in errors}
            generations = {base_generation(key) for key in cards}
            for generation in generations:
                required = required_prompt_threshold(rule, cards, generation)
                path = f"{field}.{generation}"
                if required is not None and thresholds.get(generation) != required and path not in reported:
                    errors.append(error(CODE_RULE, path))
            continue
        if name == "memberOf":
            value = flat.get(rule["field"])
            container = flat.get(rule["container"])
            group = flat.get(rule["by"])
            if value is None or not isinstance(container, dict):
                continue
            allowed = container.get(group)
            if isinstance(allowed, list) and value not in allowed:
                errors.append(error(CODE_RULE, rule["field"]))
            continue
        if name == "distinct":
            seen: set[Any] = set()
            for path in rule["fields"]:
                value = flat.get(path)
                if value is None:
                    continue
                if value in seen:
                    errors.append(error(CODE_RULE, path))
                seen.add(value)
            continue
        if name == "reserved":
            # Values another part of the system already binds, such as the
            # digits the pane folds its sections with: a field holding one
            # loads as a control that never fires.
            for path in rule["fields"]:
                if flat.get(path) in rule["values"]:
                    errors.append(error(CODE_RULE, path))
            continue
        if name == "distinctValues":
            value = flat.get(rule["field"])
            if isinstance(value, list) and len(set(value)) != len(value):
                errors.append(error(CODE_RULE, rule["field"]))
            continue
        if name == "sectionsDeclared":
            # Each declared section's name is plain enough to address, and each
            # one the order names is declared.
            container = flat.get(rule["container"])
            names = list(container) if isinstance(container, dict) else []
            pattern = re.compile(rule["keyPattern"])
            for key in names:
                if not pattern.fullmatch(key):
                    errors.append(error(CODE_RULE, rule["container"] + "." + key))
            order = flat.get(rule["field"])
            # The position is the document's, not the list's after an invalid
            # entry was dropped: a person repairs the entry the document wrote.
            present, declared_order = _lookup(document, rule["field"])
            if present and isinstance(declared_order, list):
                order = declared_order
            if isinstance(order, list):
                for index, item in enumerate(order):
                    if isinstance(item, str) and item.startswith(rule["prefix"]) \
                            and item[len(rule["prefix"]):] not in names:
                        errors.append(error(CODE_RULE, "{0}[{1}]".format(rule["field"], index)))
    return None


ORIGIN_ARGUMENT = "argument"
ORIGIN_ENVIRONMENT = "environment"
ORIGIN_DEFAULT = "default"
ORIGIN_NONE = "none"


def _default_place(environment: dict[str, str], schema: dict[str, Any]) -> str | None:
    """The first default place whose variables resolve here: where a file is looked for."""
    variables = tuple(schema["environment"]["variables"])
    for candidate in schema["configFile"]["firstResolvable"]:
        expanded, failure = _expand(candidate, environment, variables)
        if failure is None and expanded:
            return expanded
    return None


def _select_config(selector_path: str | None, environment: dict[str, str],
                   schema: dict[str, Any],
                   errors: list[dict[str, str]]) -> tuple[str | None, str]:
    """Return (the file to read, why that one). None with no refusal means defaults."""
    selector = schema["environment"]["selector"]
    variables = tuple(schema["environment"]["variables"])
    if selector_path is not None:
        return selector_path, ORIGIN_ARGUMENT
    if selector in environment:
        expanded, failure = _expand(environment[selector], environment, variables)
        if failure is not None:
            errors.append(error(failure, "$" + selector))
            return None, ORIGIN_ENVIRONMENT
        if expanded is None or not is_absolute_path(expanded):
            errors.append(error(CODE_VALUE, "$" + selector))
            return None, ORIGIN_ENVIRONMENT
        return expanded, ORIGIN_ENVIRONMENT
    place = _default_place(environment, schema)
    if place is not None and os.path.isfile(place):
        return place, ORIGIN_DEFAULT
    return None, ORIGIN_NONE


def config_location(config_path: str | None = None, environ: dict[str, str] | None = None,
                    schema_file: str | None = None) -> dict[str, Any]:
    """Where the configuration is read from, and why, without reading it.

    `path` is the file a load reads, or with origin `none` the default place a
    file would be looked for, which is where a starter file belongs. `errors` holds
    a refusal of the selector itself, such as a relative path in it.
    """
    schema = load_schema(schema_file or "")
    environment = _environment(environ, schema)
    errors: list[dict[str, str]] = []
    selected, origin = _select_config(config_path, environment, schema, errors)
    if selected is None and origin == ORIGIN_NONE:
        selected = _default_place(environment, schema)
    if selected is not None and origin in (ORIGIN_DEFAULT, ORIGIN_NONE):
        # The schema writes its default places with forward slashes; on Windows
        # that leaves a mixed path, shown to a person and written to by setup.
        selected = normalize_path(selected)
    return {"path": selected, "origin": origin, "errors": errors}


def _read_config(selector_path: str | None, environment: dict[str, str],
                 schema: dict[str, Any],
                 errors: list[dict[str, str]]) -> tuple[str | None, dict[str, Any]]:
    """Return (config directory, raw document). An absent file means defaults."""
    selector = schema["environment"]["selector"]
    selected, _ = _select_config(selector_path, environment, schema, errors)
    if selected is None:
        return None, {}
    location = Path(selected)
    if not location.exists():
        errors.append(error(CODE_FILE_NOT_FOUND, "$" + selector))
        return None, {}
    if not location.is_file():
        errors.append(error(CODE_FILE_NOT_REGULAR, "$" + selector))
        return None, {}
    try:
        # The file is read as bytes and decoded once: text mode would translate
        # line endings before the document is parsed, so the loader would see a
        # different byte stream from the one Windows wrote. A Windows editor
        # may write a byte order mark, which `utf-8-sig` reads as no part of
        # the document and strips once, at the start.
        data = location.read_bytes()
    except OSError:
        errors.append(error(CODE_UNREADABLE, "$" + selector))
        return None, {}
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        # Bytes that are not UTF-8 are not a document this loader can read, and
        # that is a malformed file rather than an unreadable one.
        errors.append(error(CODE_MALFORMED, ROOT_PATH, "bytes"))
        return None, {}
    try:
        document = _document_json(text)
    except (json.JSONDecodeError, _NonJsonConstant, RecursionError):
        errors.append(error(CODE_MALFORMED, ROOT_PATH, "json"))
        return None, {}
    if not isinstance(document, dict):
        errors.append(error(CODE_ROOT_TYPE, ROOT_PATH))
        return None, {}
    return os.path.dirname(os.path.abspath(selected)), document


def _assemble(schema: dict[str, Any], flat: dict[str, Any], probe: Probe, platform: str,
              errors: list[dict[str, str]]) -> dict[str, Any]:
    """Build the resolved tree and annotate every enabled group with its state."""
    resolved: dict[str, Any] = {}
    for path, value in flat.items():
        node = resolved
        parts = path.split(".")
        for part in parts[:-1]:
            node = node.setdefault(part, {})
        node[parts[-1]] = value
    providers = flat.get("providers", [])
    for group in schema["sources"] + schema["mods"]:
        node = resolved
        for part in group["path"].split("."):
            node = node[part]
        values = dict(node)
        eligible = providers
        mapping = group.get("providerMapping")
        if mapping is not None:
            eligible = [entry for entry in providers
                        if values["enabled"] and entry["enabled"] and entry[mapping] is not None]
        annotated: dict[str, Any] = {"enabled": values.get("enabled")}
        annotated["state"] = _group_state(group, values, eligible, probe, platform, errors)
        for name in group["fields"]:
            if name != "enabled":
                annotated[name] = values.get(name)
        if group.get("requiresReadyProvider"):
            annotated["providers"] = [entry["id"] for entry in eligible
                                      if entry.get("state") == "ready"]
        node.clear()
        node.update(annotated)
    return resolved


def load_config(config_path: str | None = None, environ: dict[str, str] | None = None,
                probe: Probe | None = None, schema_file: str | None = None,
                platform: str | None = None) -> dict[str, Any]:
    """Resolve the configuration, or raise ConfigError carrying every refusal.

    `schema_file` and `platform` exist so a test can prove the loader follows the
    contract it is given, and resolve a platform rule, without editing this module.
    """
    schema = load_schema(schema_file or "")
    environment = _environment(environ, schema)
    path_probe = filesystem_probe if probe is None else probe
    errors: list[dict[str, str]] = []
    config_directory, document = _read_config(config_path, environment, schema, errors)
    context = _Context(schema, environment, config_directory,
                       sys.platform if platform is None else platform)
    known = frozenset(field["path"] for field in schema["fields"])
    _unknown_keys(document, known, ROOT_PATH, errors)
    flat: dict[str, Any] = {}
    for field in schema["fields"]:
        path = field["path"]
        present, raw = _lookup(document, path)
        if not present:
            raw, failure = _default_value(field, context)
            if raw is SKIP:
                continue
            if failure is not None:
                errors.append(error(failure, path))
                continue
            if _carried_default(field):
                # Already resolved from the machine; expanding it again would
                # read a `$` in an environment value as a variable.
                flat[path] = raw
                if path == "stateDir" and isinstance(raw, str):
                    context.state_dir = raw
                continue
        value = _field_value(field, raw, context, path, errors, path_probe)
        if value is not INVALID:
            flat[path] = value
        if path == "stateDir" and isinstance(value, str):
            context.state_dir = value
    _apply_rules(schema, flat, document, errors)
    if errors:
        raise ConfigError(errors)
    resolved = _assemble(schema, flat, path_probe, context.platform, errors)
    if errors:
        raise ConfigError(errors)
    return resolved
