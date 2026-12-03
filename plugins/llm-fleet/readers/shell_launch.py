"""Identify literal shell launches in transcript text without executing or expanding it."""

from __future__ import annotations

from dataclasses import dataclass
import re
import shlex


_CONTROL = {"!", "if", "then", "else", "elif", "while", "until", "do"}
_ASSIGN = re.compile(r"[a-zA-Z_][a-zA-Z_0-9]*\+?=")
_OPERATOR = re.compile(r";;&|;;|;&|<<-|<<<|<<|>>|[<>]&|<>|>\||&>>?|&&|\|[|&]|[;&|<>\n]")
_ARM_END = {";;", ";&", ";;&"}
_SHELL_OPTION = re.compile(r"-[a-zA-Z]+")
# A plus option is still an option the shell consumes (`-c +e 'script'`).
_SHELL_PLUS_OPTION = re.compile(r"\+[a-zA-Z]+")
_FUNCTION_NAME = r"[a-zA-Z_][a-zA-Z_0-9-]*"
_EMPTY_PARAMETERS = r"[ \t]*\([ \t]*\)"
_FUNCTION_SIGNATURE = re.compile(_FUNCTION_NAME + _EMPTY_PARAMETERS)
_FUNCTION_KEYWORD = re.compile(rf"function[ \t]+{_FUNCTION_NAME}(?:{_EMPTY_PARAMETERS})?"
                               r"(?=[\s;&|<>()]|$)")
_PS_FUNCTION = re.compile(rf"function[ \t]+{_FUNCTION_NAME}" r"(?=[\s{(]|$)", re.IGNORECASE)
_PS_SCRIPT_CMDLETS = {"foreach-object", "%", "where-object", "?", "invoke-command",
                      "measure-command", "start-job", "start-threadjob"}
_PS_OUTPUT = {"write-output", "echo", "write-host", "out-string"}
_PS_CONTINUATION = re.compile("`\r?\n")
_PS_HERE_START = re.compile(r"""@(['"])[ \t]*\r?\n""")
_PS_CONDITION = re.compile(r"(?:if|elseif)\s*\(", re.IGNORECASE)
_PS_ELSE = re.compile(r"else(?=\s|\{|$)", re.IGNORECASE)
_STDERR_FILE = re.compile(r">>?[ \t]*[A-Za-z0-9_./:\\-]+(?=\s|$|[;&|])")
_XARGS_LONG_VALUE_OPTIONS = {"--max-args", "--replace", "--max-lines", "--max-procs",
                             "--max-chars", "--delimiter", "--arg-file", "--eof"}
_BASH_STARTUP_OPTIONS = {"--noprofile", "--norc"}
_PROGRAMS = {"codex": {"codex", "codex.exe", "codex.cmd"},
             "agy": {"agy", "agy.exe", "agy.cmd", "agy.bat"},
             "deepseek": {name + suffix for name in ("dsk", "deepseek")
                         for suffix in ("", ".exe", ".cmd", ".bat")}}
_MAX_DEPTH = 48


@dataclass
class _Word:
    raw: str
    value: str


@dataclass
class _Heredoc:
    delimiter: str
    strip_tabs: bool
    expand: bool
    execute: bool = False


class _DeepShell(ValueError):
    """A nested expression exceeded the parser's stack budget."""


def _option_end(words: list[_Word], i: int, program: str) -> int:
    """Consume only known wrapper options and their operands."""
    while i < len(words):
        arg = words[i].value
        if arg == "--":
            return i if program == "env" else i + 1
        if not arg.startswith("-"):
            break
        if program == "env":
            if arg in ("-u", "--unset", "-C", "--chdir"):
                i += 2
            elif arg.startswith(("--unset=", "--chdir=")) or arg in ("-i", "--ignore-environment"):
                i += 1
            elif arg.startswith(("-S", "--split-string=")) or arg == "--split-string":
                break
            else:
                return len(words)
        elif program == "xargs":
            option, inline, _ = arg.partition("=")
            if arg in ("-n", "-I", "-L", "-P", "-s", "-d", "-a", "-E") or arg in _XARGS_LONG_VALUE_OPTIONS:
                i += 2
            elif (inline and option in _XARGS_LONG_VALUE_OPTIONS) or arg in (
                    "-0", "-r", "-t", "-x", "--null", "--no-run-if-empty") or (
                    re.fullmatch(r"-(?:n|L|P|s)\d+|-I.+", arg)):
                i += 1
            else:
                return len(words)
        elif program == "timeout":
            if arg in ("-k", "-s", "--kill-after", "--signal"):
                i += 2
            elif arg.startswith(("--kill-after=", "--signal=")) or arg in (
                    "--foreground", "--preserve-status", "--verbose"):
                i += 1
            else:
                return len(words)
        else:
            return len(words)
    return i


def _script_operand(words: list[_Word], i: int) -> str | None:
    """Read the script selected by -c after consuming shell option values.

    Options may follow -c (`sh -c -l 'code'`) and `--` may stand between it and
    the script (`sh -c -- 'code'`), so the script is the first operand after
    every option is consumed, and only when a -c selected one.
    """
    command = False
    while i < len(words):
        option = words[i].value
        if option == "--":
            i += 1
            break
        if not option.startswith(("-", "+")):
            break
        i += 1
        if option in ("--rcfile", "--init-file"):
            i += 1
        elif _SHELL_OPTION.fullmatch(option) or _SHELL_PLUS_OPTION.fullmatch(option):
            if option.endswith(("o", "O")):
                i += 1
            if "c" in option:
                command = True
    if not command or i >= len(words):
        return None
    return words[i].value


class _Shell:
    def __init__(self, text: str, provider: str, powershell: bool):
        self.text = text
        self.provider = "deepseek" if provider == "dsk" else provider
        self.powershell = powershell
        self.pos = 0
        self.launches: list[list[str]] = []
        self.mixed = False
        self.definition = False
        self.incomplete: str | None = None

    def _command(self, words: list[_Word], depth: int, stdin: _Heredoc | None = None) -> None:
        if depth > _MAX_DEPTH:
            raise _DeepShell
        i = 0
        while i < len(words) and _ASSIGN.match(words[i].raw.replace("\\\n", "")):
            i += 1
        while i < len(words):
            word = words[i].value
            program = re.split(r"[/\\]", word)[-1]
            if self.powershell or self.provider == "codex":
                program = program.lower()
            i += 1
            if program in _PROGRAMS[self.provider]:
                self.launches.append([arg.value for arg in words[i:]])
                return
            if word == "cd" and not self.launches:
                return
            self.mixed = True
            if program == "timeout":
                i = _option_end(words, i, program) + 1  # duration
            elif program == "env":
                i = _option_end(words, i, program)
                if i < len(words) and words[i].value == "--":
                    i += 1
                elif i < len(words) and words[i].value.startswith(("-S", "--split-string")):
                    option = words[i].value
                    i += 1
                    if option in ("-S", "--split-string"):
                        if i == len(words):
                            return
                        split = words[i].value
                        i += 1
                    else:
                        split = option.removeprefix("-S").removeprefix("--split-string=")
                    # For literal words, env uses shell quoting; its comments, variable
                    # expansion and backslash escapes instead have their own rules.
                    try:
                        if any(ch in split for ch in "\\#$\0"):
                            raise ValueError
                        parts = shlex.split(split)
                    except ValueError:
                        self.incomplete = "env split-string command could not be attributed"
                        return
                    words = [_Word("env", "env")] + [_Word(part, part) for part in parts] + words[i:]
                    i = 0
                    continue
                while i < len(words) and _ASSIGN.match(words[i].value):
                    i += 1
            elif program == "xargs":
                i = _option_end(words, i, program)
                # xargs chooses whether and how often to invoke the utility at runtime.
                # Inspect its executable through the same wrapper rules, apart from this run.
                candidate = _Shell("", self.provider, self.powershell)
                candidate._command(words[i:], depth + 1)
                if candidate.launches or candidate.incomplete:
                    self.incomplete = "xargs invocation count depends on its input"
                return
            elif program == "nohup":
                i = _option_end(words, i, program)
            elif program in ("command", "exec"):
                i = _option_end(words, i, program)
            elif program in ("sh", "bash", "dash", "zsh", "ksh"):
                if (script := _script_operand(words, i)) is not None:
                    child = _Shell(script, self.provider, False)
                    try:
                        child.script("", depth + 1)
                    finally:
                        self.launches.extend(child.launches)
                        self.incomplete = child.incomplete or self.incomplete
                        self.definition = child.definition or self.definition
                elif stdin and self._reads_stdin(program, words[i:]):
                    stdin.execute = True
                return
            else:
                return

    @staticmethod
    def _reads_stdin(program: str, words: list[_Word]) -> bool:
        explicit = False
        for index, word in enumerate(words):
            option = word.value
            if option == "--":
                return explicit or index == len(words) - 1
            if program == "bash" and option in _BASH_STARTUP_OPTIONS:
                continue
            if not option.startswith("-"):
                return explicit
            if not re.fullmatch(r"-[neuxs]+", option) or "n" in option:
                return False
            explicit |= "s" in option
        return True

    def _expanded_input(self, depth: int) -> str:
        """Expand only observable command substitutions. Literal here-doc quotes are data."""
        parts = []
        while self.pos < len(self.text):
            ch = self.text[self.pos]
            self.pos += 1
            if self.powershell and ch == "`" and self.pos < len(self.text):
                parts.append(self.text[self.pos])
                self.pos += 1
            elif not self.powershell and ch == "\\" and self.text[self.pos:self.pos + 1] in ("\\", "$", "`", "\n"):
                following = self.text[self.pos]
                self.pos += 1
                if following != "\n":
                    parts.append(following)
            elif ch == "$" and self.text.startswith("(", self.pos):
                self.pos += 1
                if not self.powershell and self.text.startswith("(", self.pos):
                    self._data_group(depth + 1)
                else:
                    self.script(")", depth + 1)
                parts.append("\0")
            elif ch == "`":
                self.script("`", depth + 1)
                parts.append("\0")
            else:
                parts.append(ch)
        return "".join(parts)

    def _bodies(self, heredocs: list[_Heredoc], depth: int) -> None:
        for doc in heredocs:
            lines = []
            while self.pos < len(self.text):
                end = self.text.find("\n", self.pos)
                if end < 0:
                    end = len(self.text)
                line = self.text[self.pos:end]
                self.pos = min(end + 1, len(self.text))
                if doc.strip_tabs:
                    line = line.lstrip("\t")
                if line.removesuffix("\r") == doc.delimiter:
                    break
                lines.append(line)
            body = "\n".join(lines)
            child = _Shell(body, self.provider, False)
            try:
                if doc.expand:
                    child.text = child._expanded_input(depth)
                    child.pos = 0
                if doc.execute:
                    child.script("", depth + 1)
            finally:
                self.launches.extend(child.launches)
                self.incomplete = child.incomplete or self.incomplete
                self.definition = child.definition or self.definition

    def _word(self, stop: str, depth: int, delimiter: bool = False) -> _Word:
        start = self.pos
        if self.powershell and (opening := _PS_HERE_START.match(self.text, start)):
            marker = opening[1] + "@"
            closing = re.compile("^" + marker, re.MULTILINE).search(self.text, opening.end())
            end = closing.start() if closing else len(self.text)
            self.pos = closing.end() if closing else end
            body = self.text[opening.end():end].removesuffix("\n").removesuffix("\r")
            if opening[1] == '"':
                content = _Shell(body, self.provider, True)
                try:
                    body = content._expanded_input(depth)
                finally:
                    self.launches.extend(content.launches)
                    self.incomplete = content.incomplete or self.incomplete
            return _Word(self.text[start:self.pos], body)
        chars = []
        quote = ""
        while self.pos < len(self.text):
            ch = self.text[self.pos]
            if not quote and (ch.isspace() or ch in ";&|<>()" or ch == stop):
                break
            self.pos += 1
            if ch == quote:
                quote = ""
            elif not self.powershell and not quote and ch == "$" and self.text.startswith("'", self.pos):
                self.pos += 1
                while self.pos < len(self.text):
                    literal = self.text[self.pos]
                    self.pos += 1
                    if literal == "'":
                        break
                    if literal == "\\" and self.pos < len(self.text):
                        following = self.text[self.pos]
                        self.pos += 1
                        literal = {"'": "'", "\\": "\\", "n": "\n", "t": "\t"}.get(
                            following, "\\" + following)
                    chars.append(literal)
            elif ch == "'" and not quote:
                end = self.text.find("'", self.pos)
                if end < 0:
                    # A torn transcript can still carry a complete subsequent line.
                    self.mixed = True
                    end = self.text.find("\n", self.pos) if self.provider == "codex" else -1
                    self.pos = len(self.text) if end < 0 else end
                    break
                chars.append(self.text[self.pos:end])
                self.pos = end + 1
            elif ch == '"' and not quote:
                quote = ch
            elif ch == "`" and self.powershell and self.pos < len(self.text):
                following = self.text[self.pos]
                self.pos += 1
                if following == "\r" and self.text.startswith("\n", self.pos):
                    self.pos += 1
                elif following != "\n":
                    chars.append(following)
            elif ch == "\\" and not self.powershell and self.pos < len(self.text):
                following = self.text[self.pos]
                if quote and following not in '`$"\\\n':
                    chars.append(ch)
                else:
                    self.pos += 1
                    if following != "\n":
                        chars.append(following)
            elif (self.powershell and not delimiter and ch == "$"
                  and self.text.startswith("((", self.pos)):
                # PowerShell has no arithmetic expansion: $(( )) is a
                # subexpression that opens a nested grouping, and the command
                # inside it still runs. Only the $ is consumed here; the
                # grouping's own parentheses are balanced by the script below,
                # which leaves none of them to trail into the next word.
                self.pos += 1
                self.mixed = True
                self.script(")", depth + 1)
                chars.append("\0")
            elif not delimiter and ch == "$" and self.text.startswith("(", self.pos):
                self.pos += 1
                self.mixed = True
                if self.text.startswith("(", self.pos):
                    self._data_group(depth + 1)
                else:
                    self.script(")", depth + 1)
                chars.append("\0")  # Expansion is an operand, never a literal program or option.
            elif not delimiter and ch == "`" and not self.powershell:
                self.mixed = True
                self.script("`", depth + 1)
                chars.append("\0")
            else:
                chars.append(ch)
        if quote:
            self.mixed = True
        return _Word(self.text[start:self.pos], "".join(chars))

    def _data_group(self, depth: int) -> None:
        """Skip array or arithmetic words while visiting their command substitutions."""
        if depth > _MAX_DEPTH:
            raise _DeepShell
        level = 1
        while level and self.pos < len(self.text):
            ch = self.text[self.pos]
            if ch == "#":
                end = self.text.find("\n", self.pos)
                self.pos = len(self.text) if end < 0 else end
            elif ch == "(":
                level += 1
                self.pos += 1
            elif ch == ")":
                level -= 1
                self.pos += 1
            elif ch.isspace() or ch in ";&|<>":
                self.pos += 1
            else:
                self._word("", depth)

    def _trivia(self) -> bool:
        """Skip whitespace other than list newlines, continuations, and comments."""
        ch = self.text[self.pos]
        if ch.isspace() and ch != "\n":
            self.pos += 1
        elif not self.powershell and self.text.startswith("\\\n", self.pos):
            self.pos += 2
        elif self.powershell and (continued := _PS_CONTINUATION.match(self.text, self.pos)):
            self.pos = continued.end()
        elif self.powershell and self.text.startswith("<#", self.pos):
            end = self.text.find("#>", self.pos + 2)
            self.pos = len(self.text) if end < 0 else end + 2
        elif ch == "#":
            end = self.text.find("\n", self.pos)
            self.pos = len(self.text) if end < 0 else end
        else:
            return False
        return True

    def _list_newline(self, heredocs: list[_Heredoc], depth: int) -> None:
        if heredocs:
            self._bodies(heredocs, depth)
            heredocs.clear()

    def _list_space(self, heredocs: list[_Heredoc], depth: int) -> None:
        while self.pos < len(self.text):
            if self.text[self.pos] == "\n":
                self.pos += 1
                self._list_newline(heredocs, depth)
            elif not self._trivia():
                break

    def _case_pattern(self, depth: int, heredocs: list[_Heredoc]) -> bool:
        """Consume an arm's patterns and return whether its body starts here."""
        self._list_space(heredocs, depth)
        if self.text.startswith("(", self.pos):
            self.pos += 1
        elif self._word("", depth).raw == "esac":
            return False
        nested = 0
        while self.pos < len(self.text):
            self._list_space(heredocs, depth)
            if self.pos >= len(self.text):
                break
            ch = self.text[self.pos]
            if ch == ")":
                self.pos += 1
                if nested == 0:
                    return True
                nested -= 1
            elif ch == "(":
                nested += 1
                self.pos += 1
            elif ch == "|":
                self.pos += 1
            elif ch in ";&<>":
                break
            else:
                self._word("", depth)
        return False

    def _case(self, depth: int, heredocs: list[_Heredoc]) -> None:
        if depth > _MAX_DEPTH:
            raise _DeepShell
        self._list_space(heredocs, depth)
        if not self._word("", depth).raw:
            return
        self._list_space(heredocs, depth)
        if self._word("", depth).raw != "in":
            return
        while self._case_pattern(depth, heredocs):
            if self.script("", depth, heredocs, case_arm=True) not in _ARM_END:
                return

    def _function_header(self) -> re.Match[str] | None:
        if self.powershell:
            return _PS_FUNCTION.match(self.text, self.pos)
        return (_FUNCTION_SIGNATURE.match(self.text, self.pos) or
                _FUNCTION_KEYWORD.match(self.text, self.pos))

    def _skip_body(self, heredocs: list[_Heredoc], depth: int) -> None:
        """Consume a definition's stored body without observing anything in it.

        A body runs when its function is called, never when it is written, so
        the launches inside it are conditional on a call this text may not make.
        Skipping it whole keeps a stored definition from reading as a run, and a
        later call is still parsed as the command it is.
        """
        self._list_space(heredocs, depth)
        if self.pos >= len(self.text) or self.text[self.pos] not in "{(":
            return
        body = _Shell(self.text, self.provider, self.powershell)
        body.pos = self.pos + 1
        try:
            body.script("}" if self.text[self.pos] == "{" else ")", depth + 1)
        finally:
            self.pos = body.pos

    def script(self, stop: str, depth: int, heredocs: list[_Heredoc] | None = None,
               *, case_arm: bool = False) -> str:
        if depth > _MAX_DEPTH:
            raise _DeepShell
        words: list[_Word] = []
        if heredocs is None:
            heredocs = []
        # In POSIX-style text a closing brace must be a whole reserved word.
        stop_char = "" if stop == "}" and not self.powershell else stop
        redirect = ""
        descriptor = ""
        stdin: _Heredoc | None = None
        while self.pos < len(self.text):
            ch = self.text[self.pos]
            if ch == stop_char:
                self.pos += 1
                break
            if self._trivia():
                continue
            if operator := _OPERATOR.match(self.text, self.pos):
                self.pos = operator.end()
                op = operator[0]
                if op[0] in "<>" or op.startswith("&>"):
                    redirect = op
                    self.mixed = True
                    continue
                if op == "&" and self.powershell and not words:
                    continue
                self._command(words, depth, stdin)
                stdin = None
                if case_arm and op in _ARM_END:
                    return op
                words.clear()
                redirect = ""
                if op == "\n":
                    self._list_newline(heredocs, depth)
                self.mixed |= op not in ("&&", "||", ";", "\n")
                continue
            if not words and not redirect:
                if header := self._function_header():
                    self.pos = header.end()
                    self.mixed = True
                    self.definition = True
                    if self.powershell:
                        self._list_space(heredocs, depth)
                        if self.text.startswith("(", self.pos):
                            parameters = _Shell(self.text, self.provider, True)
                            parameters.pos = self.pos + 1
                            parameters._data_group(depth + 1)
                            self.pos = parameters.pos
                    self._skip_body(heredocs, depth)
                    continue
                if self.powershell and (condition := _PS_CONDITION.match(self.text, self.pos)):
                    self.pos = condition.end()
                    self.mixed = True
                    self.script(")", depth + 1, heredocs)
                    self._list_space(heredocs, depth)
                    if not self.text.startswith("{", self.pos):
                        words.append(_Word("", "\0"))
                    continue
                if self.powershell and (otherwise := _PS_ELSE.match(self.text, self.pos)):
                    self.pos = otherwise.end()
                    self.mixed = True
                    continue
                if self.powershell and ch == "{":
                    self.pos += 1
                    self.mixed = True
                    self.script("}", depth + 1, heredocs)
                    continue
            if self.powershell and ch == "{" and words and not redirect:
                self.pos += 1
                cmdlet = words[0].value.lower()
                data_operand = words[-1].value.lower() in ("-argumentlist", "-inputobject")
                if cmdlet in _PS_SCRIPT_CMDLETS and not data_operand:
                    self.mixed = True
                    self.script("}", depth + 1, heredocs)
                else:
                    # A block passed as data, for example to Write-Output.
                    block = _Shell(self.text, self.provider, True)
                    block.pos = self.pos
                    block.script("}", depth + 1)
                    self.pos = block.pos
                    if block.launches and cmdlet not in _PS_OUTPUT and not data_operand:
                        self.incomplete = "PowerShell script block execution could not be attributed"
                words.append(_Word("", "\0"))
                continue
            if ch in "()":
                self.mixed = True
                self.pos += 1
                if ch == "(":
                    if not self.powershell and self.text.startswith("(", self.pos):
                        self._data_group(depth + 1)
                    else:
                        # A subshell shares the enclosing shell's pending input lines,
                        # and PowerShell's nested grouping runs the command inside.
                        self.script(")", depth + 1, heredocs)
                words.append(_Word("", "\0"))
                continue
            word = self._word(stop_char, depth, delimiter=redirect in ("<<", "<<-"))
            if redirect:
                if redirect in ("<<", "<<-"):
                    doc = _Heredoc(word.value, redirect == "<<-", word.raw == word.value)
                    heredocs.append(doc)
                    if descriptor in ("", "0"):
                        stdin = doc
                elif descriptor == "0" or (not descriptor and redirect.startswith("<")):
                    stdin = None
                redirect = ""
                descriptor = ""
            elif word.raw == "2" and (stderr := _STDERR_FILE.match(self.text, self.pos)):
                self.pos = stderr.end()
            elif word.raw.isascii() and word.raw.isdigit() and self.text.startswith(("<", ">"), self.pos):
                descriptor = word.raw
            elif _ASSIGN.fullmatch(word.raw) and self.text.startswith("(", self.pos):
                self.pos += 1
                self._data_group(depth + 1)
                words.append(word)
            elif not words and word.raw == "case" and not self.powershell:
                self.mixed = True
                self._case(depth + 1, heredocs)
            elif not words and word.raw == "esac" and case_arm:
                return "esac"
            elif not words and word.raw == "}" and stop == "}":
                break
            elif not words and word.raw == "{" and not self.powershell:
                self.mixed = True
                self.script("}", depth + 1, heredocs)
            elif not words and word.raw in _CONTROL:
                self.mixed = True
            elif word.raw != "\\\n":
                words.append(word)
        self._command(words, depth, stdin)
        return ""


@dataclass
class LaunchReading:
    arguments: list[list[str]]
    owns_stdout: bool
    incomplete: str | None = None
    definition: bool = False


def recognize(command: object, provider: str, powershell: bool = False) -> LaunchReading:
    """Return matching argv tails, stdout ownership and any limit on observation."""
    if not isinstance(command, str):
        return LaunchReading([], False)
    shell = _Shell(command, provider, powershell)
    try:
        shell.script("", 0)
    except _DeepShell:
        return LaunchReading(shell.launches, False, "shell nesting limit reached",
                             shell.definition)
    return LaunchReading(shell.launches, len(shell.launches) == 1 and not shell.mixed,
                         shell.incomplete, shell.definition)
