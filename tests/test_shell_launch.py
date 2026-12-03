"""Exercise the shared shell grammar at both transcript-reader entry points."""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from test_agy_usage import invocation as agy_call, reading as agy_read
from test_codex_usage import LIMITS, invocation as codex_call, read_codex_usage
from readers.shell_launch import recognize


class ShellLaunchTests(unittest.TestCase):
    def check_launch(self, template, observed, incomplete_scan=False, tool="Bash"):
        with TemporaryDirectory() as directory:
            for name, launch in (("codex", "codex exec"), ("agy", "agy --output-format json")):
                command = template.replace("LAUNCH", launch)
                with self.subTest(provider=name, command=command):
                    if name == "codex":
                        records = [codex_call(tool, command=command)]
                        document = read_codex_usage(records, Path(directory), LIMITS)
                    else:
                        document = agy_read(agy_call(command=command, tool=tool))
                    expected = "ready" if observed else "unavailable" if incomplete_scan else "empty"
                    self.assertEqual(document["state"], expected)
                    self.assertEqual(len(document["runs"]), int(observed))
                    self.assertEqual(bool(document["incomplete"]), observed or incomplete_scan)
                    if incomplete_scan:
                        self.assertIn("shell nesting limit reached", document["incomplete"])

    def assert_reading(self, command, arguments, owns_stdout=False, provider="codex", powershell=False):
        reading = recognize(command, provider, powershell)
        self.assertEqual(reading.arguments, arguments)
        self.assertEqual(reading.owns_stdout, owns_stdout)
        self.assertIsNone(reading.incomplete)

    def test_list_boundaries(self):
        for separator in ("\n", ";", "&&", "&", "|", "||", "|&"):
            with self.subTest(separator=separator):
                self.assert_reading(f"codex exec first {separator} codex exec second",
                                    [["exec", "first"], ["exec", "second"]])

    def test_groups_open_command_positions(self):
        for template in ("{ LAUNCH; }", "(LAUNCH)", "{ (LAUNCH); }", "(:); LAUNCH"):
            self.check_launch(template, True)
        self.assert_reading("&( {codex exec x} )", [["exec", "x"]], powershell=True)
        self.assert_reading("echo '{ codex exec x; }'", [])

    def test_case_header_and_patterns_are_data(self):
        for provider in ("codex", "agy"):
            with self.subTest(provider=provider):
                self.assert_reading(f"case {provider} in\n (other|{provider}) :;;\n esac", [],
                                    provider=provider)
        self.check_launch("case $(LAUNCH) in (sample) :;; esac", True)
        self.check_launch("case word in ($(LAUNCH)) :;; esac", True)
        self.check_launch("case word in (other|sample) :;; esac; LAUNCH", True)

    def test_case_arms_open_command_positions(self):
        self.check_launch("case $1 in run) LAUNCH x;; esac", True)
        self.check_launch("echo $(case x in (x) LAUNCH x;; esac)", True)
        self.assert_reading("case a in a) case b in b) codex exec first;; esac;;& "
                            "c) codex exec second;& d) codex exec third;; esac",
                            [["exec", "first"], ["exec", "second"], ["exec", "third"]])
        self.assert_reading("case a in (a) codex exec x; esac", [["exec", "x"]])

    def test_function_headers_are_definitions(self):
        # A definition stores a body. Nothing in it runs until something calls
        # the function, so no launch is observed for the body.
        for header in ("run()", "run ( )", "function run", "function run()", "run()\n"):
            with self.subTest(header=header):
                reading = recognize(header + " { agy --output-format json; }", "agy")
                self.assertEqual(reading.arguments, [])
                self.assertFalse(reading.owns_stdout)
                self.assertTrue(reading.definition)
        reading = recognize("run() (agy --output-format json)", "agy")
        self.assertEqual(reading.arguments, [])
        self.assertTrue(reading.definition)
        self.assert_reading("function codex { echo codex; }", [])
        reading = recognize("function run{agy --output-format json}", "agy", powershell=True)
        self.assertEqual(reading.arguments, [])
        self.assertTrue(reading.definition)

    def test_a_definition_does_not_hide_a_later_call(self):
        reading = recognize("f() { agy --output-format json; }; agy -p real", "agy")
        self.assertEqual(reading.arguments, [["-p", "real"]])
        self.assertTrue(reading.definition)
        self.assertFalse(recognize("agy -p real", "agy").definition)
        nested = recognize("bash -c 'f() { agy --output-format json; }'", "agy")
        self.assertEqual(nested.arguments, [])
        self.assertTrue(nested.definition)

    def test_powershell_conditions_open_command_positions(self):
        self.check_launch("if ($x) { LAUNCH x }", True, tool="PowerShell")
        self.check_launch("IF ($x){LAUNCH x}", True, tool="PowerShell")
        self.assert_reading("if (codex exec cond) {codex exec yes} "
                            "elseif ($y) {codex exec more} ELSE{codex exec no}",
                            [["exec", "cond"], ["exec", "yes"], ["exec", "more"], ["exec", "no"]],
                            powershell=True)

    def test_assignments_keep_command_position(self):
        self.check_launch("PATH+=:/opt/bin LAUNCH x", True)
        self.assert_reading("X='codex exec nope' PATH+=:/opt/bin codex exec x", [["exec", "x"]], True)
        self.assert_reading("env PATH+=:/opt/bin codex exec x", [["exec", "x"]])
        self.assert_reading("'PATH'+=:/opt/bin codex exec x", [])

    def test_arithmetic_is_data_except_for_substitutions(self):
        self.assert_reading("((codex + 1)); echo \"$((codex + 1))\"", [])
        self.check_launch('echo "$((1 + $(LAUNCH)))"', True)

    def test_powershell_call_prefix(self):
        self.assert_reading("& '.\\CODEX.exe' exec x", [["exec", "x"]], True, powershell=True)
        self.assert_reading("& echo codex exec x", [], powershell=True)
        self.assert_reading("echo x & codex exec y", [["exec", "y"]], powershell=True)

    def test_powershell_nested_grouping_runs_the_command_inside(self):
        # PowerShell's nested parentheses and its $() subexpression group a
        # command, where sh reads the same spelling as arithmetic data.
        self.assert_reading("((codex exec hi))", [["exec", "hi"]], powershell=True)
        self.assert_reading("$((codex exec hi))", [["exec", "hi"]], powershell=True)
        # The subexpression's own closing parenthesis is consumed with the
        # grouping's, so exactly one placeholder reaches the next operand.
        self.assert_reading("codex exec $((echo hi)) --model gpt-5-codex",
                            [["exec", "\0", "--model", "gpt-5-codex"]], powershell=True)
        self.assert_reading("($((codex exec a)); codex exec b)",
                            [["exec", "a"], ["exec", "b"]], powershell=True)

    def test_posix_plus_options_after_the_script_flag(self):
        # A plus option is still an option the shell consumes, so the script
        # is the first operand after it.
        for command in ("sh -c +e 'codex exec x'", "bash -c +o pipefail 'codex exec x'"):
            with self.subTest(command=command):
                self.assert_reading(command, [["exec", "x"]])

    def test_env_options(self):
        for option in ("-u codex", "--unset codex", "--unset=codex", "-i", "--ignore-environment"):
            with self.subTest(option=option):
                self.assert_reading(f"env {option} -- X=1 codex exec x", [["exec", "x"]])
        self.assert_reading("env -u codex echo x", [])
        self.assert_reading("env --unknown codex exec x", [])

    def test_timeout_options(self):
        for option in ("-s TERM", "-k 2", "--signal TERM", "--kill-after 2", "--signal=TERM",
                       "--kill-after=2", "--foreground", "--preserve-status", "--verbose"):
            with self.subTest(option=option):
                self.assert_reading(f"timeout {option} -- 5 codex exec x", [["exec", "x"]])
        self.assert_reading("timeout -s codex 5 echo x", [])
        self.assert_reading("timeout --unknown 5 codex exec x", [])

    def test_simple_wrappers(self):
        for wrapper in ("nohup", "command", "exec"):
            with self.subTest(wrapper=wrapper):
                self.assert_reading(f"{wrapper} codex exec x", [["exec", "x"]])
                self.assert_reading(f"{wrapper} -- codex exec x", [["exec", "x"]])
                self.assert_reading(f"{wrapper} --unknown codex exec x", [])

    def test_shell_script_operand(self):
        for shell in ("sh", "bash", "dash", "zsh", "ksh"):
            with self.subTest(shell=shell):
                self.assert_reading(f"{shell} -euc 'codex exec x' 'codex exec y'", [["exec", "x"]])
                self.assert_reading(f"{shell} script -c 'codex exec x'", [])
                # Options may follow -c, and -- may stand between it and the
                # script: neither is the script the shell runs.
                self.assert_reading(f"{shell} -c -- 'codex exec x'", [["exec", "x"]])
                self.assert_reading(f"{shell} -c -l 'codex exec x'", [["exec", "x"]])

    def test_shell_options_consume_values(self):
        for options in ("-o pipefail", "-euo pipefail", "-O extglob", "--rcfile f", "--init-file f",
                        "--noprofile --rcfile f -o pipefail"):
            self.check_launch(f'bash {options} -c "LAUNCH x"', True)
        for option in ("-o", "-O", "--rcfile", "--init-file"):
            with self.subTest(option=option):
                self.assert_reading(f"bash {option} -c 'codex exec x'", [])

    def test_torn_quotes(self):
        command = "echo 'unfinished\ncodex exec x"
        self.assert_reading(command, [["exec", "x"]])
        self.assert_reading(command.replace("codex", "agy"), [], provider="agy")

    def test_line_comments(self):
        self.assert_reading("# codex exec fake\ncodex exec real # codex exec fake",
                            [["exec", "real"]], True)
        self.assert_reading("codex exec value#suffix '# more'", [["exec", "value#suffix", "# more"]], True)

    def test_powershell_block_comments(self):
        self.check_launch("<#\nLAUNCH x\n#>", False, tool="PowerShell")
        self.check_launch("<#\nLAUNCH x", False, tool="PowerShell")
        self.check_launch("<# ignored #> LAUNCH x", True, tool="PowerShell")
        self.assert_reading("<# inline #> codex exec x", [["exec", "x"]], True, powershell=True)
        self.assert_reading("codex exec '<# #>'; <#\ncodex exec hidden\n#>\ncodex exec visible",
                            [["exec", "<# #>"], ["exec", "visible"]], powershell=True)

    def test_redirections_keep_command_position(self):
        self.assert_reading(">codex echo x; >out codex exec x", [["exec", "x"]])
        self.assert_reading("codex exec x 2>>err.log", [["exec", "x"]], True)
        self.assert_reading("codex exec x >out", [["exec", "x"]])
        self.assert_reading("echo x >$(codex exec y)", [["exec", "y"]])

    def test_literal_program_names_and_arguments(self):
        self.assert_reading("'/some path/CODEX.CMD' exec 'two words'", [["exec", "two words"]], True)
        self.assert_reading("/tool/agy.bat --output-format json", [["--output-format", "json"]], True,
                            provider="agy")
        self.assert_reading("$program exec codex", [])
        self.assert_reading("AGY exec x", [], provider="agy")

    def test_stdout_ownership(self):
        self.assert_reading("cd some-dir && codex exec x", [["exec", "x"]], True)
        for command in ("echo x; codex exec x", "codex exec x | cat", "(codex exec x)",
                        "echo $(codex exec x)", "if codex exec x; then :; fi", "env codex exec x"):
            with self.subTest(command=command):
                self.assert_reading(command, [["exec", "x"]])

    def test_non_string_input(self):
        self.assert_reading(None, [])

    def test_heredoc_bodies_are_data(self):
        for redirect, end in (("<<EOF", "EOF"), ("<<'EOF'", "EOF"), ('<<"EOF"', "EOF"),
                              ("<<-EOF", "\tEOF")):
            self.check_launch(f"cat {redirect}\n\tLAUNCH\n{end}\necho done", False)
            self.check_launch(f"cat {redirect}\nignored\n{end}\nLAUNCH", True)

    def test_crlf_heredoc_resumes_at_next_command(self):
        template = "cat <<'END'\r\nLAUNCH\r\nEND\r\n"
        self.check_launch(template + "echo done", False)
        self.check_launch(template + "LAUNCH", True)

    def test_several_heredocs_are_consumed_in_order(self):
        template = "cat <<A <<-'B'\nLAUNCH\nA\n\tLAUNCH\n\tB\n"
        self.check_launch(template + "echo done", False)
        self.check_launch(template + "LAUNCH", True)

    def test_ordinary_subshell_newline_drains_pending_heredoc(self):
        template = "cat <<EOF; (\nLAUNCH\nEOF\necho done\n)"
        self.check_launch(template, False)
        self.check_launch(template + "; LAUNCH", True)

    def test_command_substitution_keeps_outer_heredoc_pending(self):
        self.check_launch('cat <<EOF; echo "$(\nLAUNCH\n)"\nignored\nEOF', True)
        self.check_launch('cat <<EOF; echo "$(\necho done\n)"\nLAUNCH\nEOF', False)

    def test_unterminated_heredoc_consumes_rest(self):
        self.check_launch("cat <<EOF\nEOF with suffix\nLAUNCH\n", False)
        self.check_launch("cat <<A <<B\na\nA\nLAUNCH", False)

    def test_array_literals_contain_words(self):
        self.check_launch("a=(LAUNCH)", False)
        self.check_launch("args+=(LAUNCH)", False)
        self.check_launch("a=(\nLAUNCH\n)\necho done", False)
        self.check_launch("a=(LAUNCH); LAUNCH", True)
        self.check_launch("args+=(\nLAUNCH\n); LAUNCH", True)
        self.check_launch("args+=($(LAUNCH))", True)

    def test_env_and_timeout_consume_their_option_operands(self):
        for unset in ("-u SECRET", "--unset=SECRET", "--unset SECRET"):
            for options in ("-k 1 -s TERM", "--kill-after=1 --signal=TERM"):
                prefix = f"env -i {unset} -- NAME=value timeout {options} 5 nohup -- bash -c "
                self.check_launch(prefix + "'LAUNCH'", True)
                self.check_launch(prefix + "'echo LAUNCH'", False)

    def test_substitutions_and_subshells_contain_commands(self):
        for template in ("echo `LAUNCH`", 'echo "`LAUNCH`"', "v=$(LAUNCH)",
                         'echo "$(LAUNCH)"', "(LAUNCH)", "echo $(echo $(LAUNCH))"):
            self.check_launch(template, True)

    def test_reserved_words_open_command_positions(self):
        for template in ("{ LAUNCH; }", "! LAUNCH", "if LAUNCH; then :; fi",
                         "if true; then LAUNCH; fi", "if false; then :; else LAUNCH; fi",
                         "if false; then :; elif LAUNCH; then :; fi",
                         "for x in a; do LAUNCH; done", "while LAUNCH; do :; done",
                         "until LAUNCH; do :; done"):
            self.check_launch(template, True)

    def test_arguments_quotes_and_comments_are_data(self):
        for template in ("echo 'LAUNCH'", "grep LAUNCH file", "# LAUNCH", "echo '# LAUNCH'",
                         "echo '$(LAUNCH)'", "echo '`LAUNCH`'", "'if' LAUNCH",
                         'echo "\\`LAUNCH\\`"', "for x in LAUNCH; do :; done"):
            self.check_launch(template, False)

    def test_comment_after_line_continuation_stays_data(self):
        self.check_launch("echo ok; \\\n# data; LAUNCH", False)

    def test_end_of_shell_options_does_not_execute_a_script_argument(self):
        self.check_launch("bash -- -c 'LAUNCH'", False)

    def test_deep_arithmetic_does_not_abort_either_reader(self):
        deep = "echo " + "$((" * 600 + "0" + "))" * 600
        self.check_launch(deep + "; LAUNCH", False, incomplete_scan=True)
        self.check_launch("LAUNCH; " + deep, True, incomplete_scan=True)
        self.check_launch("bash -c 'LAUNCH; " + deep + "'", True, incomplete_scan=True)

    def test_unresolved_launcher_policy(self):
        for template in ("./launcher.sh LAUNCH", "time LAUNCH", "sudo LAUNCH"):
            self.check_launch(template, False)

    def test_xargs_reports_unattributable_invocation_count(self):
        for provider in ("agy", "codex"):
            with self.subTest(provider=provider):
                document = recognize(f"xargs -n 1 {provider} -p hi", provider)
                self.assertEqual(document.arguments, [])
                self.assertIn("xargs", document.incomplete or "")
                self.assertFalse(document.owns_stdout)
                plain = recognize(f"xargs {provider} -p hi", provider)
                self.assertEqual(plain.arguments, [])
                self.assertEqual(plain.incomplete, document.incomplete)

    def test_xargs_accepts_long_option_with_inline_value(self):
        for provider in ("agy", "codex", "deepseek"):
            with self.subTest(provider=provider):
                reading = recognize(f"printf x | xargs --max-args=1 {provider} -p hi", provider)
                self.assertEqual(reading.arguments, [])
                self.assertIn("xargs", reading.incomplete or "")
                self.assertFalse(reading.owns_stdout)
                self.assert_reading(f"xargs --arg-file={provider} echo ready", [], provider=provider)

    def test_literal_env_split_command(self):
        self.assert_reading("env -S 'agy -p hi'", [["-p", "hi"]], provider="agy")
        self.assert_reading("env --split-string='echo agy -p hi'", [], provider="agy")
        self.assert_reading("""env -S 'agy -p "two words"'""", [["-p", "two words"]], provider="agy")
        self.assert_reading("env -- -S 'agy -p never'", [], provider="agy")
        reading = recognize("env -S '$PROGRAM -p hi'", "agy")
        self.assertEqual(reading.arguments, [])
        self.assertIn("split-string", reading.incomplete or "")

    def test_xargs_nested_wrapper_and_data_operands(self):
        reading = recognize("xargs -I{} env agy -p {}", "agy")
        self.assertEqual(reading.arguments, [])
        self.assertIn("xargs", reading.incomplete or "")
        self.assert_reading("xargs -I agy echo agy", [], provider="agy")

    def test_env_split_follows_directory_option(self):
        for option in ("-C ./example", "--chdir ./example", "--chdir=./example"):
            with self.subTest(option=option):
                self.assert_reading(f"env {option} -S 'agy -p hi'", [["-p", "hi"]], provider="agy")
        self.assert_reading("env --chdir=agy -S 'echo ready'", [], provider="agy")

    def test_deepseek_program_names(self):
        for provider in ("dsk", "deepseek"):
            for name in ("dsk", "deepseek"):
                with self.subTest(provider=provider, name=name):
                    self.assert_reading(f"{name} -p review", [["-p", "review"]], True,
                                        provider=provider)
                    self.assert_reading(f"echo {name} -p review", [], provider=provider)

    def test_heredoc_shell_reads_stdin_script(self):
        self.check_launch("bash <<'EOF'\nLAUNCH hi\nEOF", True)
        self.check_launch("bash -s <<-EOF\n\tLAUNCH hi\n\tEOF", True)
        self.check_launch("bash script.sh <<'EOF'\nLAUNCH hi\nEOF", False)
        self.check_launch("bash 3<<'EOF'\nLAUNCH hi\nEOF", False)
        self.check_launch("bash <<'EOF' 0>sink\nLAUNCH fake\nEOF", False)
        self.check_launch("bash <<'FIRST' <<'LAST'\nLAUNCH fake\nFIRST\necho ok\nLAST", False)

    def test_heredoc_substitutions_only_expand_unquoted_input(self):
        self.check_launch("cat <<EOF\n'$(LAUNCH hi)'\nEOF", True)
        self.check_launch("cat <<EOF\n\\$(LAUNCH hi)\nEOF", False)
        self.check_launch("cat <<'EOF'\n$(LAUNCH hi)\nEOF", False)
        self.assert_reading("bash <<EOF\necho $(codex exec once)\nEOF", [["exec", "once"]])

    def test_heredoc_shell_reads_stdin_with_startup_options(self):
        for options in ("--noprofile", "--norc", "-es", "--"):
            self.check_launch(f"bash {options} <<'EOF'\nLAUNCH\nEOF", True)
        self.check_launch("bash --noprofile ./sample.sh <<'EOF'\nLAUNCH\nEOF", False)
        self.check_launch("bash -s -n <<'EOF'\nLAUNCH\nEOF", False)

    def test_powershell_parameterized_function_is_a_definition(self):
        # Calling the function later does not make its stored body an observed
        # launch either: the body runs under the name the call names, and that
        # name is not the program the reading is looking for.
        for command in ("function Review($t) { agy hi }",
                        "function Review($t) { agy hi }; Review hi"):
            with self.subTest(command=command):
                reading = recognize(command, "agy", powershell=True)
                self.assertEqual(reading.arguments, [])
                self.assertTrue(reading.definition)

    def test_powershell_cmdlet_script_block(self):
        self.check_launch("1 | ForEach-Object { LAUNCH hi }", True, tool="PowerShell")
        self.check_launch("Write-Output { LAUNCH hi }", False, tool="PowerShell")
        self.check_launch("1 | ForEach-Object -MemberName M -ArgumentList { LAUNCH hi }",
                          False, tool="PowerShell")
        reading = recognize("Custom-Cmdlet { agy hi }", "agy", powershell=True)
        self.assertEqual(reading.arguments, [])
        self.assertIn("script block", reading.incomplete or "")

    def test_powershell_expandable_here_string_runs_only_subexpressions(self):
        self.assert_reading('Write-Output @"\nagy -p never\n$(agy -p real)\n"@',
                            [["-p", "real"]], provider="agy", powershell=True)
        self.assert_reading('Write-Output @"\n`$(agy -p never)\n"@', [], provider="agy", powershell=True)

    def test_apostrophe_in_powershell_here_string_is_data(self):
        self.check_launch("Write-Output @'\nHere's an example:\nLAUNCH never\n'@", False,
                          tool="PowerShell")

    def test_apostrophe_in_bash_ansi_quote_is_data(self):
        self.check_launch("printf '%s' $'Here\\'s an example:\nLAUNCH never'", False)

    def test_powershell_continuation_preserves_json_argument(self):
        for newline in ("\n", "\r\n"):
            self.assert_reading("agy --output-format `" + newline + "json",
                                [["--output-format", "json"]], True, "agy", powershell=True)

    def test_leading_file_descriptor_preserves_command(self):
        self.assert_reading("2>&1 agy -p ok", [["-p", "ok"]], provider="agy")

    def test_assignment_with_line_continuation(self):
        self.assert_reading("A\\\n=1 agy -p ok", [["-p", "ok"]], True, provider="agy")
        self.assert_reading("'A'\\\n=1 agy -p ok", [], provider="agy")


if __name__ == "__main__":
    unittest.main()
