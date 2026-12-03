#!/usr/bin/env python3
"""Read the bundled contract and collect values for the local hook process."""

from __future__ import annotations

from collections import deque
import configparser
import hashlib
import json
import os
import re
import shlex
import stat
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

PREFIX = "mods.secretShield."
MAX_READ_BYTES = 4 * 1024 * 1024
VARIABLE = re.compile(r"\${([A-Za-z_][A-Za-z0-9_]*)}|\$([A-Za-z_][A-Za-z0-9_]*)")
WINDOWS_VARIABLE = re.compile(r"%[A-Za-z_][A-Za-z0-9_]*%")

SECRET_WORDS = (
    "KEY", "TOKEN", "SECRET", "PASSWORD", "PASS", "PWD", "DSN", "AUTH",
    "CREDENTIAL", "SALT", "COOKIE", "PRIVATE",
)
DESCRIPTOR_SUFFIXES = (
    "_NAME", "_DOMAIN", "_PATH", "_FILE", "_DIR", "_URL", "_URI", "_ENDPOINT",
    "_HOST", "_PORT", "_SAMESITE", "_SECURE", "_HTTPONLY", "_MAX_AGE", "_EXPIRES",
    "_TTL", "_ENABLED", "_HEADER", "_LENGTH", "_TIMEOUT", "_REGION", "_VERSION",
    "_TYPE", "_MODE", "_ALGORITHM", "_PREFIX", "_FORMAT",
)
NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
ASSIGNMENT = re.compile(r"^\s*(?:(?:export|declare|readonly|local)\s+(?:-\w+\s+)*)?[A-Za-z_][A-Za-z0-9_]*=")
SIMPLE_ASSIGNMENT = re.compile(
    r"""^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"\\$`\n]*)"|'([^'\n]*)'|([^\s"'\\$`;]*))"""
    r"""(?:\s+#.*)?\s*$"""
)
DOTENV_LINE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$")
DOTENV_DOUBLE = re.compile(r'^"((?:[^"\\]|\\.)*)"(?:\s*#.*)?\s*$', re.S)
DOTENV_SINGLE = re.compile(r"^'([^']*)'(?:\s*#.*)?\s*$", re.S)
NETRC_COMMENT = re.compile(r"\s*#")
PGPASS_LINE = re.compile(":".join([r"((?:\\.|[^:\\])*)"] * 5))
NETRC_WORD = re.compile(r'\s*(?:"((?:[^"\\]|\\.)*)"|((?:[^\s"\\]|\\.)+))(?=\s|$)')
SURROGATE = re.compile(r"[\ud800-\udfff]")
REFERENCE = re.compile(r"^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$")
URL_PASSWORD = re.compile(r"://[^:/@\s]*:([^@\s/]+)@")
QUERY_CREDENTIAL = re.compile(
    r"[?&](?:access_token|token|api_?key|key|secret|password|passwd|sig|signature|auth|client_secret)"
    r"=([^&\s#\"']+)", re.I,
)
PROJECT_FILES = {".env" + suffix + ".local" for suffix in ("", ".production")}
SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "__pycache__", ".next", ".turbo",
             ".cache", "dist", "build", "target", ".pytest_cache", ".mypy_cache"}


def read_text(path: Path) -> str:
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags), "rb") as source:
        if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
            raise ValueError
        data = source.read(MAX_READ_BYTES + 1)
    if len(data) > MAX_READ_BYTES:
        raise ValueError
    return data.decode("utf-8-sig")


def invalid_constant(_value: str) -> None:
    raise ValueError


def json_number_spellings(spelling: str) -> str | list[str]:
    """Visit both the file spelling and the decoded value under the same key."""
    number = float(spelling) if "." in spelling or "e" in spelling.lower() else int(spelling)
    decoded = str(number)
    return spelling if spelling == decoded else [spelling, decoded]


def read_json(path: Path):
    return json.loads(read_text(path), parse_constant=invalid_constant)


def expand(value: str, environment: dict[str, str]) -> str:
    if not value or value.startswith("~") or WINDOWS_VARIABLE.search(value) or "\x00" in value:
        raise ValueError
    if "$" in VARIABLE.sub("", value):
        raise ValueError
    return VARIABLE.sub(lambda match: environment[match[1] or match[2]], value)


def configuration(contract: dict) -> dict:
    declaration = contract["environment"]
    environment = {key: os.environ[key] for key in declaration["variables"] if os.environ.get(key)}
    for key, alias in declaration["aliases"].items():
        if key not in environment and os.environ.get(alias):
            environment[key] = os.environ[alias]
    selector = declaration["selector"]
    directory = Path.cwd()
    document = {}
    if selector in os.environ:
        path = Path(expand(os.environ[selector], environment))
        if not path.is_absolute():
            raise ValueError
        document = read_json(path)
        directory = path.parent
    else:
        for candidate in contract["configFile"]["firstResolvable"]:
            try:
                path = Path(expand(candidate, environment))
            except KeyError:
                continue
            try:
                document = read_json(path)
                directory = path.absolute().parent
            except FileNotFoundError:
                pass
            break
    if not isinstance(document, dict):
        raise ValueError
    version = document.get("schemaVersion", contract["supportedSchemaVersions"][0])
    if type(version) not in (int, float) or version not in contract["supportedSchemaVersions"]:
        raise ValueError
    mods = document.get("mods", {})
    if not isinstance(mods, dict) or not isinstance(mods.get("secretShield", {}), dict):
        raise ValueError
    supplied = mods.get("secretShield", {})
    settings = {}
    for field in contract["fields"]:
        key = field["path"].removeprefix(PREFIX)
        value = supplied.get(key, field["default"])
        kind = field["type"]
        if kind == "boolean":
            if type(value) is not bool:
                raise ValueError
        elif kind == "integer":
            if (type(value) not in (int, float) or not field["minimum"] <= value <= contract["numberLimits"]["safeInteger"]
                    or int(value) != value):
                raise ValueError
            value = int(value)
        elif kind == "pathArray":
            if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
                raise ValueError
            paths = []
            for item in value:
                location = directory / expand(item, environment)
                if not location.is_absolute():
                    raise ValueError
                paths.append(str(location))
            value = paths
        else:
            raise ValueError
        settings[key] = value
    if supplied.keys() - settings.keys():
        raise ValueError
    return settings


def sensitive_name(name: str) -> bool:
    upper = name.upper()
    if upper in {"PWD", "OLDPWD"} or upper.endswith(DESCRIPTOR_SUFFIXES):
        return False
    return any(word in upper for word in SECRET_WORDS)


class Collector:
    def __init__(self, settings: dict, *, named: bool = False):
        self.named = named
        self.minimum = settings["minimumLengths"]
        self.continuation = settings["continuationLimit"]
        self.values: set[str] = set()

    def add(self, value: str) -> None:
        if SURROGATE.search(value):
            return
        if len(value) >= self.minimum and not REFERENCE.fullmatch(value):
            self.values.add(value)

    def credential(self, value: str) -> None:
        if self.named and value and len(value) < self.minimum and not SURROGATE.search(value):
            raise ValueError
        self.add(value)

    def url_value(self, encoded: str, *, credential: bool = False) -> None:
        try:
            if re.search(r"%(?![a-fA-F0-9]{2})", encoded):
                raise ValueError
            decoded = unquote(encoded, errors="strict")
        except ValueError:
            decoded = encoded
        if credential:
            self.credential(decoded)
        if len(decoded) >= self.minimum:
            self.add(encoded)
            self.add(decoded)

    def assignment(self, value: str, sensitive: bool) -> None:
        for match in URL_PASSWORD.finditer(value):
            self.url_value(match[1], credential=True)
        for match in QUERY_CREDENTIAL.finditer(value):
            encoded = match[1]
            if "+" in encoded:
                self.url_value(encoded.replace("+", " "), credential=True)
            self.url_value(match[1], credential=True)
        if sensitive:
            self.credential(value)

    def json_value(self, node, sensitive: bool = False) -> None:
        if isinstance(node, tuple):
            for key, child in node:
                inherited = sensitive and not key.upper().endswith(DESCRIPTOR_SUFFIXES)
                self.json_value(child, inherited or sensitive_name(key))
        elif isinstance(node, list):
            for child in node:
                self.json_value(child, sensitive)
        elif isinstance(node, str):
            self.assignment(node, sensitive)

    def shell_file(self, text: str) -> None:
        pending: list[str] = []
        for line in text.splitlines():
            if not pending and not ASSIGNMENT.match(line):
                continue
            pending.append(line)
            simple = SIMPLE_ASSIGNMENT.fullmatch(line) if len(pending) == 1 else None
            if simple:
                name = simple[1]
                value = next(group for group in simple.groups()[1:] if group is not None)
                self.assignment(value, sensitive_name(name))
                pending.clear()
                continue
            try:
                # Punctuation splits from the assignment it follows, so a
                # compound line does not attach its trailing ; to the value.
                lexer = shlex.shlex("\n".join(pending), posix=True, punctuation_chars=True)
                lexer.whitespace_split = True
                lexer.commenters = "#"
                words = list(lexer)
            except ValueError:
                if len(pending) >= self.continuation:
                    raise
                continue
            pending.clear()
            for word in words:
                name, separator, value = word.partition("=")
                if separator and NAME.fullmatch(name):
                    self.assignment(value, sensitive_name(name))
        if pending:
            raise ValueError

    def dotenv_file(self, text: str) -> None:
        lines = iter(text.splitlines())
        for line in lines:
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            assignment = DOTENV_LINE.fullmatch(line)
            if not assignment:
                raise ValueError
            name, raw = assignment.groups()
            if raw[:1].isspace() and raw.lstrip().startswith("#"):
                continue
            raw = raw.lstrip()
            if raw.startswith(('"', "'")):
                quote = DOTENV_SINGLE if raw.startswith("'") else DOTENV_DOUBLE
                for count in range(1, self.continuation + 1):
                    quoted = quote.fullmatch(raw)
                    if quoted:
                        break
                    extra = next(lines, None) if count < self.continuation else None
                    if extra is None:
                        raise ValueError
                    raw += "\n" + extra
                value = quoted[1]
                if quote is DOTENV_DOUBLE:
                    self.assignment(value, sensitive_name(name))
                    value = re.sub(r'\\([nrt"\\])', lambda m: {
                        "n": "\n", "r": "\r", "t": "\t",
                    }.get(m[1], m[1]), value)
            else:
                value = re.split(r"(?<=\s)#", raw, maxsplit=1)[0].rstrip()
            self.assignment(value, sensitive_name(name))

    def ini_file(self, text: str) -> None:
        document = configparser.ConfigParser(interpolation=None)
        document.read_string(text)
        for section in document.values():
            for key, value in section.items():
                self.assignment(value, sensitive_name(key))

    def netrc_file(self, text: str) -> None:
        field = ""
        for line in text.splitlines():
            position = 0
            line = line.strip()
            while position < len(line):
                if not field and NETRC_COMMENT.match(line, position):
                    break
                word = NETRC_WORD.match(line, position)
                if not word:
                    raise ValueError
                position = word.end()
                raw = word[1] if word[1] is not None else word[2]
                if field:
                    decoded = re.sub(r"\\(.)", r"\1", raw)
                    self.assignment(decoded, field in {"password", "account"})
                    if field != "machine":
                        self.add(raw)
                        self.add(decoded)
                    field = ""
                elif raw in {"machine", "login", "user", "account", "password"}:
                    field = raw
                elif raw != "default":
                    raise ValueError
        if field:
            raise ValueError


    def npm_file(self, text: str) -> None:
        for line in text.splitlines():
            if not line.strip() or line.lstrip().startswith(("#", ";")):
                continue
            key, separator, raw = line.partition("=")
            if not separator:
                raise ValueError
            value = raw.strip()
            if value.startswith(("'", '"')):
                if len(value) < 2 or value[-1] != value[0]:
                    raise ValueError
                value = value[1:-1]
            self.assignment(value, sensitive_name(key.rsplit(":", 1)[-1].strip()))

    def store(self, path: Path, text: str | None = None) -> str:
        if text is None:
            text = read_text(path)
        name = path.name.lower()
        lines = [line for line in text.splitlines() if line.strip() and not line.lstrip().startswith("#")]
        parent = path.parent.name
        if os.name == "nt":
            parent = parent.lower().rstrip(". ")
            name = name.rstrip(". ")
        suffix = Path(name).suffix
        is_json = suffix == ".json" or (name == "config" and parent == ".kube")
        if not lines and (not is_json or (self.named and not text.strip())):
            return text
        empty_document = False
        if name.startswith(".env") or suffix == ".env":
            self.dotenv_file(text)
        elif name == "." "pypirc" or (name == "credentials" and parent.lower() == ".aws"):
            self.ini_file(text)
        elif name == "." "netrc":
            self.netrc_file(text)
        elif name == "." "npmrc":
            self.npm_file(text)
            empty_document = all(line.lstrip().startswith(";") for line in lines)
        elif name == ".git-credentials":
            for line in lines:
                address = urlsplit(line.strip())
                if not address.scheme or not address.hostname or address.username is None:
                    raise ValueError
                self.assignment(line.strip(), False)
                self.url_value(address.username)
                if address.password is not None:
                    self.url_value(address.password, credential=True)
        elif name == ".pgpass":
            for line in lines:
                parts = PGPASS_LINE.fullmatch(line)
                if not parts:
                    raise ValueError
                self.add(parts[5])
                for index, raw in enumerate(parts.groups()):
                    self.assignment(re.sub(r"\\(.)", r"\1", raw), index == 4)
        elif is_json:
            # Tuples preserve object members in order, including duplicate names.
            # JSON arrays remain lists.
            document = json.loads(text, object_pairs_hook=tuple, parse_constant=invalid_constant,
                                  parse_int=json_number_spellings, parse_float=json_number_spellings)
            self.json_value(document, sensitive_name(Path(name).stem))
            empty_document = document in ((), [])
        else:
            self.shell_file(text)
        if self.named and not self.values and not empty_document:
            raise ValueError
        return text


def project_files(roots: list[Path], max_depth: int):
    pending = deque()
    for root in roots:
        if not root.is_dir():
            raise ValueError
        pending.append((root, 0))
    visited: set[Path] = set()
    while pending:
        folder, depth = pending.popleft()
        try:
            real = folder.resolve(strict=True)
            if real in visited:
                continue
            visited.add(real)
            with os.scandir(real) as children:
                for entry in children:
                    path = Path(entry.path)
                    try:
                        directory = entry.is_dir()
                    except OSError:
                        continue
                    # Windows names compare without case, so a case variant of
                    # a known folder or dotenv name is the same entry there.
                    name = entry.name.casefold() if os.name == "nt" else entry.name
                    if directory:
                        if depth < max_depth and name not in SKIP_DIRS:
                            pending.append((path, depth + 1))
                    elif name in PROJECT_FILES:
                        yield path
        except (OSError, RuntimeError):
            # A configured root is a source. A discovered child can disappear
            # or be inaccessible without invalidating its siblings.
            if depth == 0:
                raise


def main() -> int:
    try:
        action, *arguments = sys.argv[1:]
        if action == "--collect":
            if len(arguments) % 2 or any(flag != "--also" for flag in arguments[::2]):
                raise ValueError
        elif action != "--settings" or arguments:
            raise ValueError
        contract = read_json(Path(__file__).resolve().with_name("contract.json"))
        settings = configuration(contract)
        revision = hashlib.sha256(json.dumps(settings, sort_keys=True).encode()).hexdigest()
        if not settings["enabled"]:
            response = {"enabled": False}
        elif action == "--settings":
            response = {key: settings[key] for key in (
                "enabled", "minimumLengths", "refreshMs", "retryMs", "collectTimeoutMs", "storePaths"
            )}
            response["revision"] = revision
        else:
            collector = Collector(settings)
            for name, value in os.environ.items():
                collector.assignment(value, sensitive_name(name))
            named_paths = [Path(path) for path in arguments[1::2]]
            snapshots: dict[Path, str] = {}
            for location in named_paths:
                if not location.is_absolute():
                    raise ValueError
                if location in snapshots:
                    continue
                source = Collector(settings, named=True)
                snapshots[location] = source.store(location)
                collector.values.update(source.values)
            for path in settings["storePaths"]:
                location = Path(path)
                collector.store(location, snapshots.get(location))
            roots = [Path(root) for root in settings["projectRoots"]]
            for path in project_files(roots, settings["projectDepth"]):
                try:
                    collector.store(path, snapshots.get(path))
                except OSError:
                    continue
            response = {"minimumLengths": collector.minimum, "values": sorted(collector.values),
                        "revision": revision}
            if named_paths:
                response["snapshots"] = [snapshots[path] for path in named_paths]
        sys.stdout.write(json.dumps(response))
        return 0
    except Exception:
        sys.stderr.write("secret shield: collection unavailable\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
