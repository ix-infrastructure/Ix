# Copyright 2026 Ix Infrastructure Inc.

"""Tests for .github/scripts/copyright-headers.py.

Run directly (stdlib only, no install):

    python3 .github/scripts/test_copyright_headers.py

Each test builds a throwaway git repository, so the suite exercises the real
`git ls-files` / `git check-attr` paths the CI job uses rather than mocks.
"""

import contextlib
import importlib.util
import io
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().with_name("copyright-headers.py")
HEADER = "Copyright 2026 Ix Infrastructure Inc."
TS_HEADER = "// " + HEADER
SH_HEADER = "# " + HEADER
BOM = b"\xef\xbb\xbf"

SPEC = importlib.util.spec_from_file_location("copyright_headers", SCRIPT)
CHECKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CHECKER)


def clean_git_env():
    """Keep inherited repository/index overrides out of test subprocesses."""
    env = os.environ.copy()
    for key in tuple(env):
        if key.startswith("GIT_"):
            env.pop(key)
    return env


class RepoTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="copyright-test-")
        self.root = Path(self._tmp.name)
        self.git("init", "-q")

    def tearDown(self):
        self._tmp.cleanup()

    # -- helpers ---------------------------------------------------------
    def git(self, *args):
        return subprocess.run(
            ["git", "-c", "core.autocrlf=false", "-c", "user.email=test@example.com",
             "-c", "user.name=Test", *args],
            cwd=self.root, capture_output=True, text=True, check=True,
            env=clean_git_env())

    def write(self, rel, content):
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, bytes):
            path.write_bytes(content)
        else:
            path.write_text(content, encoding="utf-8", newline="")
        return path

    def stage(self):
        self.git("add", "-A")

    def run_check(self, *args, cwd=None):
        # The child prints tracked paths, which may be non-ASCII. Pin its stdio
        # to UTF-8 so the assertion sees the path rather than the console
        # encoding (Windows defaults to a legacy code page).
        env = clean_git_env()
        env["PYTHONIOENCODING"] = "utf-8"
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            cwd=cwd or self.root, capture_output=True, text=True, encoding="utf-8",
            errors="replace", env=env)

    def assert_passes(self, *args):
        proc = self.run_check(*args)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return proc

    def assert_fails(self, *args):
        proc = self.run_check(*args)
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        return proc

    def run_main(self, *args):
        # The test harness isolates direct calls just like child processes.
        # This does not claim that CHECKER.main() sanitizes its caller's env.
        with mock.patch.dict(os.environ, clean_git_env(), clear=True):
            return CHECKER.main(list(args))

    def base_file(self, rel="src/a.ts", header=TS_HEADER):
        return self.write(rel, f"{header}\n\nexport const x = 1;\n")

    # -- the positive and negative cases ---------------------------------
    def test_correct_header_passes(self):
        self.base_file()
        self.stage()
        proc = self.assert_passes()
        self.assertIn("All 1 checked source files", proc.stdout)

    def test_missing_header_fails_and_names_the_file(self):
        self.write("src/a.ts", "export const x = 1;\n")
        self.stage()
        proc = self.assert_fails()
        self.assertIn("src/a.ts", proc.stdout)
        self.assertIn("missing the copyright header", proc.stdout)

    def test_check_never_modifies_a_file(self):
        path = self.write("src/a.ts", "export const x = 1;\n")
        self.stage()
        before = path.read_bytes()
        self.assert_fails()
        self.assertEqual(path.read_bytes(), before)

    def test_fix_inserts_and_is_idempotent(self):
        path = self.write("src/a.ts", "export const x = 1;\n")
        self.stage()
        self.assert_passes("--fix")
        fixed = path.read_bytes()
        self.assertEqual(fixed, (TS_HEADER + "\n\nexport const x = 1;\n").encode())
        # Second run changes nothing and passes.
        self.assert_passes("--fix")
        self.assertEqual(path.read_bytes(), fixed)

    def test_new_file_is_caught_after_a_passing_run(self):
        self.base_file()
        self.stage()
        self.assert_passes()
        self.write("src/b.ts", "export const y = 2;\n")
        self.stage()
        self.assert_fails()

    def test_modified_file_losing_its_header_is_caught(self):
        path = self.base_file()
        self.stage()
        self.assert_passes()
        path.write_text("export const x = 2;\n", encoding="utf-8")
        self.stage()
        self.assert_fails()

    # -- file-type policy ------------------------------------------------
    def test_markdown_is_not_required(self):
        self.base_file()
        self.write("README.md", "---\ntitle: Read me\n---\n\n# Hi\n")
        self.stage()
        proc = self.assert_passes()
        self.assertNotIn("README.md", proc.stdout)

    def test_configuration_files_are_not_required(self):
        self.base_file()
        self.write("package.json", '{"name": "x"}\n')
        self.write("ci.yml", "name: CI\n")
        self.stage()
        proc = self.assert_passes()
        self.assertNotIn("package.json", proc.stdout)
        self.assertNotIn("ci.yml", proc.stdout)

    def test_unsupported_extension_is_not_required(self):
        self.base_file()
        self.write("notes.xyz", "hello\n")
        self.stage()
        proc = self.assert_passes()
        self.assertNotIn("notes.xyz", proc.stdout)

    def test_empty_file_is_ignored(self):
        self.base_file()
        self.write("src/empty.ts", "")
        self.stage()
        self.assert_passes()

    def test_unicode_and_space_in_path_is_checked(self):
        self.write("src/über file.ts", "export const x = 1;\n")
        self.stage()
        proc = self.assert_fails()
        self.assertIn(r"src/\xfcber file.ts", proc.stdout)
        self.assertNotIn("über file.ts", proc.stdout)
        self.assert_passes("--fix")

    @unittest.skipIf(os.name == "nt", "Windows rejects newline characters in file names")
    def test_newline_path_is_escaped_in_diagnostics(self):
        self.write("src/line\nbreak.ts", "export const x = 1;\n")
        self.stage()
        proc = self.assert_fails()
        self.assertIn(r"src/line\nbreak.ts", proc.stdout)
        self.assertNotIn("src/line\nbreak.ts".replace(r"\n", "\n"), proc.stdout)

    def test_subdirectory_invocation_scans_and_fixes_the_entire_repository(self):
        missing = self.write("src/missing.ts", "export const missing = true;\n")
        self.base_file("subdir/present.ts")
        self.stage()

        proc = self.run_check(cwd=self.root / "subdir")
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertIn("src/missing.ts", proc.stdout)

        fixed = self.run_check("--fix", cwd=self.root / "subdir")
        self.assertEqual(fixed.returncode, 0, fixed.stdout + fixed.stderr)
        self.assertEqual(
            missing.read_bytes(),
            (TS_HEADER + "\n\nexport const missing = true;\n").encode(),
        )

    # -- order-sensitive first lines -------------------------------------
    def test_shebang_stays_on_line_one(self):
        path = self.write("scripts/run.sh", "#!/usr/bin/env bash\nset -e\n")
        self.stage()
        self.assert_passes("--fix")
        self.assertEqual(path.read_text(encoding="utf-8"),
                         "#!/usr/bin/env bash\n" + SH_HEADER + "\n\nset -e\n")

    def test_python_coding_declaration_stays_within_line_two(self):
        path = self.write("tool.py", "#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\nprint(1)\n")
        self.stage()
        self.assert_passes("--fix")
        self.assertEqual(
            path.read_text(encoding="utf-8"),
            "#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\n" + SH_HEADER + "\n\nprint(1)\n")

    def test_ruby_coding_declaration_stays_within_line_two(self):
        path = self.write("tool.rb", "#!/usr/bin/env ruby\n# coding: UTF-8\nputs 'hello'\n")
        self.stage()
        self.assert_passes("--fix")
        self.assertEqual(
            path.read_text(encoding="utf-8"),
            "#!/usr/bin/env ruby\n# coding: UTF-8\n" + SH_HEADER + "\n\nputs 'hello'\n")

    def test_python_first_line_coding_declaration_uses_hash_rule(self):
        path = self.write("tool.py", "# -*- coding: utf-8 -*-\nprint(1)\n")
        self.stage()
        self.assert_passes("--fix")
        self.assertEqual(
            path.read_text(encoding="utf-8"),
            "# -*- coding: utf-8 -*-\n" + SH_HEADER + "\n\nprint(1)\n")

    def test_batch_echo_off_stays_first(self):
        path = self.write("run.cmd", "@echo off\nrem body\n")
        self.stage()
        self.assert_passes("--fix")
        self.assertTrue(path.read_text(encoding="utf-8").startswith("@echo off\n@REM " + HEADER))

    # -- byte-level preservation ----------------------------------------
    def test_utf8_bom_is_preserved(self):
        path = self.write("src/bom.ts", BOM + b"export const x = 1;\n")
        self.stage()
        self.assert_passes("--fix")
        data = path.read_bytes()
        self.assertTrue(data.startswith(BOM + TS_HEADER.encode() + b"\n\n"))
        self.assert_passes()

    def test_bom_with_shebang_keeps_both(self):
        path = self.write("src/main.ts", BOM + b"#!/usr/bin/env node\nrun();\n")
        self.stage()
        self.assert_passes("--fix")
        data = path.read_bytes()
        self.assertTrue(data.startswith(BOM + b"#!/usr/bin/env node\n" + TS_HEADER.encode()))

    def test_crlf_is_preserved(self):
        path = self.write("src/crlf.ts", b"export const x = 1;\r\n")
        self.stage()
        self.assert_passes("--fix")
        self.assertEqual(path.read_bytes(),
                         (TS_HEADER + "\r\n\r\nexport const x = 1;\r\n").encode())

    def test_invalid_utf8_is_reported_and_not_fixed(self):
        self.base_file()
        path = self.write("src/latin1.ts", b"// caf\xe9\n")
        self.stage()
        before = path.read_bytes()
        proc = self.assert_fails("--fix")
        self.assertIn("not valid UTF-8", proc.stdout)
        self.assertIn("Convert each file to UTF-8", proc.stdout)
        self.assertEqual(path.read_bytes(), before)

    def test_first_five_lines_keep_the_legacy_copyright_guard(self):
        text = "// CopyrightNotice: historical marker\n\nexport const x = 1;\n"
        path = self.write("src/legacy-first-five.ts", text)
        self.stage()
        before = path.read_bytes()
        proc = self.assert_fails("--fix")
        self.assertIn("src/legacy-first-five.ts", proc.stdout)
        self.assertEqual(path.read_bytes(), before)

    # -- existing notices are never duplicated ----------------------------
    def test_wrong_copyright_is_reported_and_not_fixed(self):
        path = self.write("src/old.ts", "// Copyright 2025 Ix Infrastructure LLC\n\nexport const x = 1;\n")
        self.stage()
        before = path.read_bytes()
        proc = self.assert_fails("--fix")
        self.assertIn("src/old.ts", proc.stdout)
        self.assertEqual(path.read_bytes(), before)
        self.assertNotIn("Copyright 2026", path.read_text(encoding="utf-8"))

    def test_header_below_line_five_is_not_duplicated(self):
        text = ("// a note\n// another\n// third\n// fourth\n// fifth\n"
                "// sixth\n" + TS_HEADER + "\n\nexport const x = 1;\n")
        path = self.write("src/low.ts", text)
        self.stage()
        self.assert_fails()
        self.assert_fails("--fix")
        self.assertEqual(path.read_text(encoding="utf-8").count(HEADER), 1)

    def test_wrong_copyright_below_line_five_is_not_fixed(self):
        text = ("// note\n" * 6
                + "// Copyright 2025 Ix Infrastructure LLC\n\nexport const x = 1;\n")
        path = self.write("src/low-wrong.ts", text)
        self.stage()
        before = path.read_bytes()
        proc = self.assert_fails("--fix")
        self.assertIn("src/low-wrong.ts", proc.stdout)
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(path.read_text(encoding="utf-8").count("Copyright"), 1)

    def test_other_notice_styles_below_line_five_are_not_fixed(self):
        notices = {
            "src/block.ts": "/* Copyright 2020 Third Party */",
            "src/block-star.ts": "/* third-party notice\n * Copyright 2020 Third Party\n */",
            "src/paren.ts": "// (c) Copyright 2020 Third Party",
            "src/spdx.ts": "// SPDX-FileCopyrightText: 2020 Third Party",
            "src/legacy.cmd": "REM Copyright 2020 Third Party",
        }
        before = {}
        for rel, notice in notices.items():
            path = self.write(rel, "// note\n" * 6 + notice + "\n")
            before[rel] = path.read_bytes()
        self.stage()

        proc = self.assert_fails("--fix")

        for rel in notices:
            self.assertIn(rel, proc.stdout)
            self.assertEqual((self.root / rel).read_bytes(), before[rel])
            self.assertNotIn(HEADER, (self.root / rel).read_text(encoding="utf-8"))

    def test_duplicate_git_ls_files_entries_are_fixed_once(self):
        path = self.write("src/repeated.ts", "export const x = 1;\n")
        self.stage()
        real_run = subprocess.run

        def duplicate_ls_files(args, *run_args, **run_kwargs):
            result = real_run(args, *run_args, **run_kwargs)
            if args[:3] == ["git", "ls-files", "-z"]:
                return subprocess.CompletedProcess(
                    result.args, result.returncode,
                    stdout=result.stdout * 3, stderr=result.stderr)
            return result

        previous_cwd = os.getcwd()
        try:
            os.chdir(self.root)
            with mock.patch.object(subprocess, "run", side_effect=duplicate_ls_files):
                result = self.run_main("--fix")
        finally:
            os.chdir(previous_cwd)

        self.assertEqual(result, 0)
        self.assertEqual(path.read_text(encoding="utf-8").count(HEADER), 1)

    def test_inherited_git_environment_is_cleared_for_git_and_script_children(self):
        path = self.write("src/isolated.ts", "export const x = 1;\n")
        self.stage()

        with tempfile.TemporaryDirectory(prefix="copyright-foreign-") as foreign_dir:
            foreign = Path(foreign_dir)
            subprocess.run(["git", "init", "-q"], cwd=foreign,
                           env=clean_git_env(), check=True, capture_output=True)
            foreign_file = foreign / "keep.txt"
            foreign_file.write_text("keep\n", encoding="utf-8")
            subprocess.run(["git", "add", "keep.txt"], cwd=foreign,
                           env=clean_git_env(), check=True, capture_output=True)
            foreign_index = foreign / ".git" / "index"
            index_before = foreign_index.read_bytes()

            with mock.patch.dict(os.environ, {
                "GIT_DIR": str(foreign / ".git"),
                "GIT_INDEX_FILE": str(foreign_index),
            }):
                root = self.git("rev-parse", "--show-toplevel").stdout.strip()
                self.assertEqual(Path(root).resolve(), self.root.resolve())
                self.stage()
                proc = self.run_check("--fix")

            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertTrue(path.read_text(encoding="utf-8").startswith(TS_HEADER))
            self.assertEqual(foreign_index.read_bytes(), index_before)

    def test_check_attr_failure_stops_fix_without_modifying_files(self):
        path = self.write("src/generated.ts", "export const x = 1;\n")
        self.stage()
        before = path.read_bytes()
        real_run = subprocess.run

        def fail_check_attr(args, *run_args, **run_kwargs):
            if args[:3] == ["git", "check-attr", "-z"]:
                return subprocess.CompletedProcess(
                    args, 128, stdout=b"", stderr=b"fatal: attribute lookup failed")
            return real_run(args, *run_args, **run_kwargs)

        stdout, stderr = io.StringIO(), io.StringIO()
        previous_cwd = os.getcwd()
        try:
            os.chdir(self.root)
            with mock.patch.object(subprocess, "run", side_effect=fail_check_attr):
                with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    result = self.run_main("--fix")
        finally:
            os.chdir(previous_cwd)

        self.assertEqual(result, 1)
        self.assertIn("git check-attr", stderr.getvalue())
        self.assertEqual(path.read_bytes(), before)

    def test_test_harness_clears_git_environment_before_direct_main_call(self):
        path = self.write("src/direct-main.ts", "export const x = 1;\n")
        self.stage()

        with tempfile.TemporaryDirectory(prefix="copyright-direct-foreign-") as foreign_dir:
            foreign = Path(foreign_dir)
            subprocess.run(["git", "init", "-q"], cwd=foreign,
                           env=clean_git_env(), check=True, capture_output=True)
            (foreign / "keep.txt").write_text("keep\n", encoding="utf-8")
            subprocess.run(["git", "add", "keep.txt"], cwd=foreign,
                           env=clean_git_env(), check=True, capture_output=True)
            foreign_index = foreign / ".git" / "index"
            index_before = foreign_index.read_bytes()

            previous_cwd = os.getcwd()
            try:
                os.chdir(self.root)
                with mock.patch.dict(os.environ, {
                    "GIT_DIR": str(foreign / ".git"),
                    "GIT_INDEX_FILE": str(foreign_index),
                }):
                    result = self.run_main("--fix")
            finally:
                os.chdir(previous_cwd)

            self.assertEqual(result, 0)
            self.assertTrue(path.read_text(encoding="utf-8").startswith(TS_HEADER))
            self.assertEqual(foreign_index.read_bytes(), index_before)

    def test_header_text_inside_first_five_line_shell_heredoc_is_not_accepted(self):
        text = ("#!/bin/sh\n"
                "cat <<'EOF'\n"
                + SH_HEADER + "\n"
                "EOF\n"
                "printf 'done\\n'\n")
        path = self.write("src/first-five-heredoc.sh", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_first_five_line_cpp_raw_string_is_not_accepted(self):
        text = ('const char *value = R"tag(" embedded quote\n'
                + "// " + HEADER + "\n"
                + ')tag";\nint main() { return 0; }\n')
        path = self.write("src/first-five-raw-string.cpp", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_quoted_shell_heredoc_is_not_a_comment(self):
        text = "# note\n" * 6 + "cat <<'EOF'\n" + SH_HEADER + "\nEOF\n"
        path = self.write("src/heredoc.sh", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)
        self.assert_passes("--fix")
        fixed = path.read_text(encoding="utf-8")
        self.assertTrue(fixed.startswith(SH_HEADER))
        self.assertEqual(fixed.count(HEADER), 2)
        self.assertIn("cat <<'EOF'\n" + SH_HEADER + "\nEOF", fixed)

    def test_header_text_inside_tab_stripped_shell_heredoc_is_not_a_comment(self):
        text = "# note\n" * 6 + "cat <<-EOF\n\t" + SH_HEADER + "\n\tEOF\n"
        path = self.write("src/heredoc-tabs.sh", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)
        self.assert_passes("--fix")
        fixed = path.read_text(encoding="utf-8")
        self.assertTrue(fixed.startswith(SH_HEADER))
        self.assertEqual(fixed.count(HEADER), 2)

    def test_header_after_escaped_shell_heredoc_is_detected_as_misplaced(self):
        text = ("# note\n" * 6 + "cat <<\\EOF\n" + SH_HEADER + "\nEOF\n"
                + SH_HEADER + "\n")
        self.write("src/escaped-heredoc.sh", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)
        self.assertIn("src/escaped-heredoc.sh", proc.stdout)

    def test_header_after_mixed_quoted_shell_heredoc_is_detected_as_misplaced(self):
        text = ("# note\n" * 6 + 'cat <<E"OF"\npayload\nEOF\n'
                + SH_HEADER + "\necho done\n")
        path = self.write("src/mixed-quoted-heredoc.sh", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)
        self.assertNotIn("missing the copyright header", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_perl_heredoc_is_not_a_comment(self):
        text = ("my $banner = <<'EOF';\n" + SH_HEADER + "\nEOF\n"
                + "print $banner;\n")
        path = self.write("src/heredoc.pl", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_perl_pod_is_not_a_comment(self):
        text = "=pod\n" + SH_HEADER + "\n=cut\nprint 'done';\n"
        path = self.write("src/pod.pl", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_perl_pod_third_party_notice_below_line_five_is_preserved(self):
        text = ("# note\n" * 6 + "=pod\nCopyright 2020 Third Party\n=cut\n"
                + "print 'done';\n")
        path = self.write("src/pod-notice.pl", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_perl_quote_operator_is_not_a_comment(self):
        text = ("my $banner = q{\n" + SH_HEADER + "\n};\n"
                + "print $banner;\n")
        path = self.write("src/quote-operator.pl", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_unquoted_perl_heredoc_is_not_a_comment(self):
        text = ("my $banner = <<EOF;\n" + SH_HEADER + "\nEOF\n"
                + "print $banner;\n")
        path = self.write("src/unquoted-heredoc.pl", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_perl_shift_operator_does_not_open_a_heredoc(self):
        text = "# note\n" * 6 + "my $value = $mask << 2;\n" + SH_HEADER + "\n"
        self.write("src/shift.pl", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)

    def test_shell_arithmetic_expansion_with_correct_header_is_not_a_heredoc(self):
        text = ("#!/bin/sh\n"
                "mask=$((1 << 2))\n"
                + SH_HEADER + "\n"
                "printf '%s\\n' \"$mask\"\n")
        self.write("src/arithmetic-expansion-positive.sh", text)
        self.stage()

        proc = self.assert_passes()

        self.assertIn("All 1 checked source files", proc.stdout)

    def test_shell_arithmetic_command_shift_is_not_a_heredoc(self):
        cases = (
            ("single-line", "(( mask << 2 ))\n"),
            ("multiline", "(( mask\n  << 2\n))\n"),
        )
        originals = {}
        for name, expression in cases:
            text = "# note\n" * 6 + expression + SH_HEADER + "\n"
            path = self.write(f"src/arithmetic-command-{name}.sh", text)
            originals[path] = path.read_text(encoding="utf-8")
        self.stage()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)
        self.assertNotIn("missing the copyright header", proc.stdout)
        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        for path, before in originals.items():
            self.assertEqual(path.read_text(encoding="utf-8"), before)

    def test_shell_arithmetic_expansion_shift_is_not_a_heredoc(self):
        text = "# note\n" * 6 + "value=$(( mask << 2 ))\n" + SH_HEADER + "\n"
        path = self.write("src/arithmetic-expansion.sh", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)
        self.assertNotIn("missing the copyright header", proc.stdout)
        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_text(encoding="utf-8"), text)

    def test_header_text_inside_cpp_raw_string_is_not_a_comment(self):
        text = ("// note\n" * 6
                + 'const char* banner = R"tag(\n'
                + "// " + HEADER + "\n"
                + 'raw text with "quotes" and // tokens\n'
                + ')tag";\nint main() { return 0; }\n')
        path = self.write("src/raw-string.cpp", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)
        self.assert_passes("--fix")
        fixed = path.read_text(encoding="utf-8")
        self.assertTrue(fixed.startswith(TS_HEADER))
        self.assertEqual(fixed.count(HEADER), 2)

    def test_header_text_inside_single_line_string_is_not_misplaced(self):
        path = self.write("src/string.ts", "// note\n" * 6 +
                          'const banner = "// ' + HEADER + '";\n')
        self.stage()
        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)
        self.assert_passes("--fix")
        self.assertTrue(path.read_text(encoding="utf-8").startswith(TS_HEADER))

    def test_header_text_inside_first_five_line_string_is_not_accepted(self):
        tick = chr(96)
        text = "const banner = " + tick + "\n" + TS_HEADER + "\n" + tick + ";\nexport const x = 1;\n"
        self.write("src/early-template.ts", text)
        self.stage()
        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

    def test_header_text_inside_multiline_string_is_not_misplaced(self):
        path = self.write("src/template.ts", "// note\n" * 6 +
                          "const banner = `\n" + TS_HEADER + "\n`;\n")
        self.stage()
        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)
        self.assert_passes("--fix")
        self.assertTrue(path.read_text(encoding="utf-8").startswith(TS_HEADER))

    def test_header_text_inside_multiline_single_quoted_shell_string_is_not_a_comment(self):
        text = "value='\n" + SH_HEADER + "\n'\nprintf 'done\\n'\n"
        path = self.write("src/multiline-single-quote.sh", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_go_raw_string_backslash_does_not_escape_closing_backtick(self):
        text = ("package main\n"
                "var banner = `literal " + chr(92) + "`\n"
                "var x = 1\n"
                "var y = 2\n"
                "var z = 3\n"
                "var w = 4\n"
                "// " + HEADER + "\n"
                "func main() {}\n")
        path = self.write("src/raw-string.go", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_multiline_double_quoted_shell_string_is_not_a_comment(self):
        text = 'value="\n' + SH_HEADER + '\n"\nprintf \'done\\n\'\n'
        path = self.write("src/multiline-double-quote.sh", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_rust_raw_string_is_not_a_comment(self):
        text = ('const VALUE: &str = r#"embedded " quote\n'
                + "// " + HEADER + "\n"
                + 'still raw text"#;\nfn main() {}\n')
        path = self.write("src/raw-string.rs", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_rust_byte_raw_string_with_multiple_hashes_is_not_a_comment(self):
        text = ('const VALUE: &[u8] = br##"embedded " quote\n'
                + "// " + HEADER + "\n"
                + 'still raw text"##;\nfn main() {}\n')
        path = self.write("src/byte-raw-string.rs", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_swift_raw_multiline_string_is_not_a_comment(self):
        text = ('let banner = #"""\n"""\n// ' + HEADER + '\n"""#\n')
        path = self.write("src/raw-string.swift", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_swift_raw_string_unhashed_triple_quote_does_not_close_literal(self):
        text = ('let banner = #"""\n'
                'first line\n'
                '"""\n'
                'second line\n'
                'third line\n'
                + "// " + HEADER + "\n"
                'more raw text\n'
                '"""#\n'
                'print("ok")\n')
        path = self.write("src/raw-string-unhashed.swift", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 0, fixed.stdout + fixed.stderr)
        fixed_text = path.read_text(encoding="utf-8")
        self.assertTrue(fixed_text.startswith("// " + HEADER + "\n"))
        self.assertIn("\n// " + HEADER + "\nmore raw text", fixed_text)

    def test_header_text_inside_ruby_heredoc_is_not_a_comment(self):
        text = ("banner = <<~TEXT\n# " + HEADER + "\n"
                + 'embedded " quote and # text\nTEXT\nputs "done"\n')
        path = self.write("src/heredoc.rb", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_plain_quoted_ruby_heredoc_is_not_a_comment(self):
        text = ("banner = <<'TEXT'\n# " + HEADER + "\n"
                + 'embedded " quote and # text\nTEXT\nputs "done"\n')
        path = self.write("src/plain-heredoc.rb", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_plain_ruby_heredoc_is_not_a_comment(self):
        text = ("banner = <<TEXT\n# " + HEADER + "\n"
                + 'embedded " quote and # text\nTEXT\nputs "done"\n')
        path = self.write("src/plain-heredoc-unquoted.rb", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_ruby_percent_string_is_not_a_comment(self):
        text = "banner = %q(\n# " + HEADER + "\n)\nputs 'done'\n"
        path = self.write("src/percent-string.rb", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_bare_ruby_percent_string_is_not_a_comment(self):
        text = "banner = %(\n# " + HEADER + "\n)\nputs 'done'\n"
        path = self.write("src/bare-percent-string.rb", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_bang_delimited_ruby_percent_string_is_not_a_comment(self):
        text = "banner = %!\n# " + HEADER + "\n!\nputs 'done'\n"
        path = self.write("src/bang-percent-string.rb", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_other_ruby_percent_delimiters_is_not_a_comment(self):
        cases = (("%q/", "q-slash"), ("%r/", "r-slash"), ("%w/", "w-slash"),
                 ("%i/", "i-slash"), ("%q-", "q-dash"))
        before = {}
        for operator, name in cases:
            text = ("banner = " + operator + "\n# " + HEADER + "\n"
                    + operator[-1] + "\nputs 'done'\n")
            before[name] = self.write("src/" + name + ".rb", text).read_bytes()
        self.stage()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        for name in before:
            path = self.root / "src" / (name + ".rb")
            self.assertEqual(path.read_bytes(), before[name])

    def test_header_text_inside_spaced_perl_quote_operators_is_not_a_comment(self):
        cases = (("q (", "(", "paren"), ("q /", "/", "slash"),
                 ('q "', '"', "double"), ("q '", "'", "single"))
        before = {}
        for opener, closer, name in cases:
            text = ("my $banner = " + opener + "\n" + SH_HEADER + "\n"
                    + closer + ";\nprint $banner;\n")
            before[name] = self.write("src/spaced-" + name + ".pl", text).read_bytes()
        self.stage()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        for name in before:
            path = self.root / "src" / ("spaced-" + name + ".pl")
            self.assertEqual(path.read_bytes(), before[name])

    def test_header_text_after_ruby_end_marker_is_not_a_comment(self):
        text = "__END__\n# " + HEADER + "\n"
        path = self.write("src/end-marker.rb", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_after_perl_data_marker_is_not_a_comment(self):
        text = "__DATA__\n# " + SH_HEADER + "\n"
        path = self.write("src/data-marker.pl", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_ruby_percent_assignment_is_not_a_percent_literal(self):
        text = "value = 1\nvalue %= (limit)\n# " + HEADER + "\n"
        self.write("src/percent-assignment.rb", text)
        self.stage()
        self.assert_passes()

    def test_perl_q_fat_comma_is_not_a_quote_operator(self):
        text = ("my %h = (q=>1);\nmy %g = (q => 2);\n"
                + SH_HEADER + "\n")
        self.write("src/q-fat-comma.pl", text)
        self.stage()
        self.assert_passes()

    def test_perl_spaced_substitution_closes_before_header(self):
        text = ("my $x = 'foo';\n$x =~ s (foo) (bar);\n"
                + SH_HEADER + "\n")
        self.write("src/spaced-substitution.pl", text)
        self.stage()
        self.assert_passes()

    def test_perl_equals_delimited_literal_holds_header_text(self):
        text = "my $x = q=\n" + SH_HEADER + "\n=\nprint $x;\n"
        path = self.write("src/equals-literal.pl", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_ruby_data_marker_is_not_a_data_marker(self):
        text = "__DATA__\n# " + HEADER + "\n"
        self.write("src/data-word.rb", text)
        self.stage()
        self.assert_passes()

    def test_ruby_end_marker_requires_an_exact_line(self):
        text = "__END__   \n# " + HEADER + "\n"
        self.write("src/end-spaces.rb", text)
        self.stage()
        self.assert_passes()

    def test_perl_end_marker_allows_trailing_whitespace(self):
        text = "__END__   \n" + SH_HEADER + "\n"
        path = self.write("src/end-spaces.pl", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_ruby_begin_block_ignores_end_marker(self):
        text = "=begin\n__END__\n=end\n# " + HEADER + "\n"
        self.write("src/begin-block.rb", text)
        self.stage()
        self.assert_passes()

    def test_ruby_begin_block_accepts_a_header_inside(self):
        text = "=begin\n# " + HEADER + "\n=end\n"
        self.write("src/begin-header.rb", text)
        self.stage()
        self.assert_passes()

    def test_perl_substitution_comment_between_parts_is_a_comment(self):
        text = ("my $x = 'foo';\n$x =~ s{foo}\n" + SH_HEADER
                + "\n{bar};\nprint $x;\n")
        self.write("src/substitution-comment.pl", text)
        self.stage()
        self.assert_passes()

    def test_perl_transliteration_comment_between_parts_is_a_comment(self):
        text = ("my $x = 'abc';\n$x =~ tr{a}\n" + SH_HEADER
                + "\n{b};\nprint $x;\n")
        self.write("src/transliteration-comment.pl", text)
        self.stage()
        self.assert_passes()

    def test_header_text_inside_powershell_here_string_is_not_a_comment(self):
        text = ('$banner = @"\nembedded " quote\n# ' + HEADER + '\nstill literal\n"@\n'
                + 'Write-Output "done"\n')
        path = self.write("src/here-string.ps1", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_single_quoted_powershell_here_string_is_not_a_comment(self):
        text = ("$banner = @'\nembedded ' quote\n# " + HEADER + "\nstill literal\n'@\n"
                + "Write-Output 'done'\n")
        path = self.write("src/single-here-string.ps1", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_powershell_block_comment_is_not_a_comment(self):
        text = "<#\n# " + HEADER + "\n#>\nWrite-Output 'done'\n"
        path = self.write("src/block-comment.ps1", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_powershell_block_comment_third_party_notice_below_line_five_is_preserved(self):
        text = ("# note\n" * 6 + "<#\nCopyright 2020 Third Party\n#>\n"
                + "Write-Output 'done'\n")
        path = self.write("src/block-notice.ps1", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_nested_powershell_block_comment_is_not_a_comment(self):
        text = "<# outer\n<# inner #>\n# " + HEADER + "\n#>\nWrite-Output 'done'\n"
        path = self.write("src/nested-block-comment.ps1", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_multiline_powershell_double_quoted_string_is_not_a_comment(self):
        text = ('$banner = "embedded `" quote\n# ' + HEADER + '\nstill literal"\n')
        path = self.write("src/multiline-double-string.ps1", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_after_powershell_single_quote_with_backslash_is_still_a_comment(self):
        prefix = "".join("# preface %d\n" % number for number in range(6))
        text = prefix + "$banner = 'literal \\'\n# " + HEADER + "\nend'\n"
        path = self.write("src/single-quote-backslash.ps1", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_after_shell_single_quote_with_backslash_is_still_a_comment(self):
        prefix = "".join("# preface %d\n" % number for number in range(6))
        text = prefix + "value='literal \\\'\n" + SH_HEADER + "\nprintf 'done\\n'\n"
        path = self.write("src/single-quote-backslash.sh", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_jsx_text_node_is_not_a_comment(self):
        text = "const view = <div>\n// " + HEADER + "\n</div>;\n"
        path = self.write("src/view.tsx", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_jsx_text_node_in_jsx_file_is_not_a_comment(self):
        text = "const view = <div>\n// " + HEADER + "\n</div>;\n"
        path = self.write("src/view.jsx", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_scala_xml_text_node_is_not_a_comment(self):
        text = "val view = <div>\n// " + HEADER + "\n</div>\n"
        path = self.write("src/view.scala", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_prose_mention_of_copyright_is_not_a_notice(self):
        self.write("src/prose.ts", TS_HEADER + "\n\n"
                   "// This copyright policy is documented elsewhere.\n")
        self.stage()
        self.assert_passes()

    def test_extra_third_party_notice_below_a_correct_header_is_preserved(self):
        text = (TS_HEADER + "\n\n" + "// note\n" * 6
                + "// Copyright 2025 Ix Infrastructure LLC\n\nexport const x = 1;\n")
        path = self.write("src/correct-then-wrong.ts", text)
        self.stage()
        before = path.read_bytes()
        proc = self.assert_passes("--fix")
        self.assertNotIn("more than one copyright notice", proc.stdout)
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(path.read_text(encoding="utf-8").count("Copyright"), 2)

    def test_multiple_third_party_notices_after_ix_header_are_preserved(self):
        text = (TS_HEADER + "\n\n// Copyright 2020 First Party\n"
                "// SPDX-FileCopyrightText: 2021 Second Party\n"
                "/* Copyright 2022 Third Party */\nexport const x = 1;\n")
        path = self.write("src/multiple-notices.ts", text)
        self.stage()
        before = path.read_bytes()
        self.assert_passes("--fix")
        self.assertEqual(path.read_bytes(), before)

    def test_unstarred_notice_inside_multiline_block_comment_is_not_fixed(self):
        text = ("/* preface */\n" * 6 + "/*\nCopyright 2020 Third Party\n*/\n"
                + "export const x = 1;\n")
        path = self.write("src/block-notice.ts", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_ordinary_copyright_comment_after_ix_header_is_allowed(self):
        text = TS_HEADER + "\n\n// Copyright policy is explained in CONTRIBUTING.\n"
        path = self.write("src/ordinary-copyright-comment.ts", text)
        self.stage()
        before = path.read_bytes()
        self.assert_passes()
        self.assertEqual(path.read_bytes(), before)

    # -- exclusions ------------------------------------------------------
    def test_license_and_notice_files_are_ignored(self):
        self.base_file()
        self.write("LICENSE", "Apache License\n")
        self.write("NOTICE", "Copyright 2026 Ix Infrastructure Inc.\n")
        self.stage()
        self.assert_passes()

    def test_generated_output_paths_are_ignored(self):
        self.base_file()
        self.write("dist/bundle.js", "console.log(1)\n")
        self.write("build/out.js", "console.log(1)\n")
        self.stage()
        self.assert_passes()

    def test_vendored_paths_are_ignored(self):
        self.base_file()
        self.write("vendor/lib.ts", "export const x = 1;\n")
        self.write("third_party/lib.ts", "export const x = 1;\n")
        self.stage()
        self.assert_passes()

    def test_fixture_paths_are_ignored(self):
        self.base_file()
        self.write("test-fixtures/case.ts", "export const x = 1;\n")
        self.write("src/__tests__/fixtures/case.ts", "export const x = 1;\n")
        self.stage()
        self.assert_passes()

    def test_linguist_generated_attribute_values_are_ignored(self):
        self.base_file()
        self.write(".gitattributes",
                   "*.set.ts linguist-generated\n"
                   "*.true.ts linguist-generated=true\n"
                   "*.one.ts linguist-generated=1\n"
                   "*.yes.ts linguist-generated=yes\n")
        for name in ("set", "true", "one", "yes"):
            self.write(f"src/schema.{name}.ts", "export const x = 1;\n")
        self.stage()
        proc = self.assert_passes()
        self.assertIn("All 1 checked source files", proc.stdout)

    def test_linguist_generated_true_value_is_ignored(self):
        self.base_file()
        self.write(".gitattributes", "*.gen.ts linguist-generated=true\n")
        self.write("src/schema.gen.ts", "export const x = 1;\n")
        self.stage()
        proc = self.assert_passes()
        self.assertIn("All 1 checked source files", proc.stdout)

    def test_generated_attribute_handles_space_and_unicode(self):
        self.base_file()
        self.write(".gitattributes", "*.gen.ts linguist-generated\n")
        self.write("src/über file.gen.ts", "export const x = 1;\n")
        self.stage()
        proc = self.assert_passes()
        self.assertIn("All 1 checked source files", proc.stdout)

    @unittest.skipIf(os.name == "nt", "Windows rejects newline characters in file names")
    def test_generated_attribute_handles_newline(self):
        self.base_file()
        self.write(".gitattributes", "*.gen.ts linguist-generated\n")
        self.write("src/line\nbreak.gen.ts", "export const x = 1;\n")
        self.stage()
        proc = self.assert_passes()
        self.assertIn("All 1 checked source files", proc.stdout)

    # -- the gate must be able to fail loudly ----------------------------
    def test_empty_scope_fails_loudly(self):
        self.write("README.md", "# docs only\n")
        self.stage()
        proc = self.assert_fails()
        self.assertIn("no source files found", proc.stderr)

    def test_unknown_argument_is_rejected(self):
        self.base_file()
        self.stage()
        proc = self.run_check("--fi")
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn("unknown argument", proc.stderr)

    def test_non_git_directory_fails_loudly(self):
        with tempfile.TemporaryDirectory(prefix="copyright-nongit-") as directory:
            proc = self.run_check(cwd=Path(directory))
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertIn("could not determine the Git repository root", proc.stderr)

    def test_header_text_inside_continued_shell_heredoc_is_not_a_comment(self):
        text = ("cat <<\\\n"
                "EOF\n" + SH_HEADER + "\n"
                "EOF\n")
        path = self.write("src/continued-heredoc.sh", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_shell_heredoc_with_continued_delimiter_word_is_not_a_comment(self):
        text = ("cat <<EO\\\n"
                "F\n" + SH_HEADER + "\n"
                "EOF\n")
        path = self.write("src/continued-delimiter-word.sh", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_header_text_after_shell_hash_inside_word_is_not_a_comment(self):
        text = 'value=foo#"bar\n' + SH_HEADER + '\n"\n'
        path = self.write("src/hash-inside-word.sh", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_shell_inline_comment_after_command_separator_stays_a_comment(self):
        text = ("# note\n" * 6 + "echo done; # inline comment\n"
                + SH_HEADER + "\n")
        self.write("src/inline-comment.sh", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)
        self.assertNotIn("missing the copyright header", proc.stdout)

    def test_shell_hash_after_bang_or_command_substitution_is_not_a_comment(self):
        cases = (
            ("bang", 'value=foo!#"bar\n' + SH_HEADER + '\n"\n'),
            ("command-substitution", 'value=$(printf x)#"bar\n' + SH_HEADER + '\n"\n'),
        )
        originals = {}
        for name, text in cases:
            path = self.write(f"src/hash-after-{name}.sh", text)
            originals[path] = path.read_bytes()
        self.stage()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        for path, before in originals.items():
            self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_perl_match_operators_is_not_a_comment(self):
        for name, opening, closing in (("braces", "m{", "}"),
                                       ("slashes", "m/", "/")):
            with self.subTest(delimiter=name):
                text = ("my $pattern = " + opening + "\n" + SH_HEADER + "\n"
                        + closing + ";\n")
                path = self.write(f"src/perl-match-{name}.pl", text)
                self.stage()
                before = path.read_bytes()

                proc = self.assert_fails()
                self.assertIn("copyright line that is not", proc.stdout)
                self.assertNotIn("misplaced", proc.stdout)

                fixed = self.run_check("--fix")
                self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
                self.assertEqual(path.read_bytes(), before)

    def test_header_text_inside_perl_substitution_and_transliteration_is_not_a_comment(self):
        cases = (
            ("substitution-braces", '$value =~ s{x}{\n' + SH_HEADER + '\n};\n'),
            ("substitution-slashes", '$value =~ s/\n' + SH_HEADER + '\n/replacement/;\n'),
            ("transliteration-braces", '$value =~ tr{\n' + SH_HEADER + '\n}{x};\n'),
            ("transliteration-slashes", '$value =~ y/\n' + SH_HEADER + '\n/x/;\n'),
        )
        originals = {}
        for name, expression in cases:
            text = 'my $value = "x";\n' + expression
            path = self.write(f"src/perl-{name}.pl", text)
            originals[path] = path.read_bytes()
        self.stage()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        for path, before in originals.items():
            self.assertEqual(path.read_bytes(), before)

    def test_perl_substitution_does_not_hide_a_following_comment(self):
        text = ("# note\n" * 6 + 'my $value = "x";\n'
                + '$value =~ s{old}{new};\n' + SH_HEADER + "\n")
        self.write("src/perl-following-comment.pl", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)
        self.assertNotIn("missing the copyright header", proc.stdout)

    def test_header_text_inside_ruby_slash_regex_is_not_a_comment(self):
        text = "pattern = /\n" + SH_HEADER + "\n/\n"
        path = self.write("src/slash-regex.rb", text)
        self.stage()
        before = path.read_bytes()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        self.assertEqual(path.read_bytes(), before)

    def test_ruby_division_operators_do_not_open_regex_literals(self):
        text = ("ratio = 8\n"
                "ratio / 2 / 2\n"
                "ratio = ratio / 2 / 2\n"
                "ratio = ratio /\n"
                "  2\n"
                + "# note\n" * 5
                + SH_HEADER + "\n")
        self.write("src/division.rb", text)
        scoped_text = ("def f\n"
                       "  consume = 8\n"
                       "  consume / 2\n"
                       + "  # note\n" * 5
                       + "  " + SH_HEADER + "\n"
                       "  puts /x/;\n"
                       "end\n")
        self.write("src/method-local-division.rb", scoped_text)
        for name, signature in (("default", "def f(consume = 8)"),
                                 ("positional", "def f(consume)")):
            parameter_text = (signature + "\n"
                              "  consume / 2\n"
                              + "  # note\n" * 5
                              + "  " + SH_HEADER + "\n"
                              "  puts /x/;\n"
                              "end\n")
            self.write(f"src/parameter-division-{name}.rb", parameter_text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)
        self.assertNotIn("missing the copyright header", proc.stdout)

    def test_ruby_command_argument_regex_is_not_a_comment(self):
        cases = (
            ("kernel", "puts /\n" + SH_HEADER + "\n/\n"),
            ("custom-method", "consume /\n" + SH_HEADER + "\n/\n"),
            ("custom-pattern-prefix", "consume /pattern\n" + SH_HEADER + "\n/;\n"),
            ("custom-match-suffix", "consume /pattern\n" + SH_HEADER + "\n/.match('text')\n"),
            ("commented-local-name", "# consume = 1\nconsume /pattern\n" + SH_HEADER + "\n/\n"),
            ("quoted-local-name",
             'puts "consume = 1"\nconsume /pattern\n' + SH_HEADER + "\n/\n"),
            ("method-local-scope",
             "def f\n  consume /pattern\n" + SH_HEADER + "\n/\nend\n"
             "def g\n  consume = 1\nend\n"),
            ("top-level-after-method",
             "def g\n  consume = 1\nend\nconsume /pattern\n"
             + SH_HEADER + "\n/\n"),
            ("hash-rocket-key",
             "def f\n  options = { consume => 1 }\n  consume /pattern\n"
             + SH_HEADER + "\n/\nend\n"),
        )
        originals = {}
        for name, text in cases:
            path = self.write(f"src/command-argument-regex-{name}.rb", text)
            originals[path] = path.read_bytes()
        self.stage()

        proc = self.assert_fails()
        self.assertIn("copyright line that is not", proc.stdout)
        self.assertNotIn("misplaced", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        for path, before in originals.items():
            self.assertEqual(path.read_bytes(), before)

    def test_ruby_destructured_and_block_locals_keep_division_context(self):
        cases = (
            ("destructured", "def f\n  value, consume = 1, 8\n  consume / 2\n",
             "  puts /x/;\nend\n"),
            ("block-parameter", "[8].each do |consume|\n  consume / 2\n",
             "  puts /x/;\nend\n"),
            ("lambda-parameter", "operation = ->(consume) do\n  consume / 2\n",
             "  puts /x/;\nend\n"),
            ("block-destructuring", "[[8, 9]].each do |(consume, other)|\n  consume / 2\n",
             "  puts /x/;\nend\n"),
            ("for-variable", "for consume in [8]\n  consume / 2\n",
             "  puts /x/;\nend\n"),
        )
        for name, prefix, suffix in cases:
            text = prefix + "  # note\n" * 5 + SH_HEADER + "\n" + suffix
            self.write(f"src/ruby-local-{name}.rb", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)
        self.assertNotIn("missing the copyright header", proc.stdout)

    def test_ruby_block_local_does_not_change_outer_command_regex_context(self):
        text = ("# note\n" * 5
                + "[1].each do\n"
                "  consume = 8\n"
                "end\n"
                "consume /\n" + SH_HEADER + "\n/\n")
        path = self.write("src/block-local-command-regex.rb", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("exact header below the first five lines", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 0, fixed.stdout + fixed.stderr)
        fixed_text = path.read_text(encoding="utf-8")
        self.assertTrue(fixed_text.startswith("# " + HEADER + "\n"))
        self.assertIn("consume /\n" + SH_HEADER + "\n/\n", fixed_text)

    def test_ruby_assignment_in_sibling_block_does_not_bind_command_regex(self):
        text = ("# note\n" * 5
                + "[1].each do\n"
                "  consume = 8\n"
                "end\n"
                "[2].each do\n"
                "  consume /\n" + SH_HEADER + "\n/\n"
                "end\n")
        path = self.write("src/sibling-block-command-regex.rb", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("exact header below the first five lines", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 0, fixed.stdout + fixed.stderr)
        fixed_text = path.read_text(encoding="utf-8")
        self.assertTrue(fixed_text.startswith("# " + HEADER + "\n"))
        self.assertIn("  consume /\n" + SH_HEADER + "\n/\n", fixed_text)

    def test_ruby_inline_block_local_does_not_bind_outer_command_regex(self):
        text = ("# note\n" * 5
                + "[1].each do; consume = 8; end\n"
                "consume /\n" + SH_HEADER + "\n/\n")
        path = self.write("src/inline-block-command-regex.rb", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("exact header below the first five lines", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 0, fixed.stdout + fixed.stderr)
        fixed_text = path.read_text(encoding="utf-8")
        self.assertTrue(fixed_text.startswith("# " + HEADER + "\n"))
        self.assertIn("consume /\n" + SH_HEADER + "\n/\n", fixed_text)

    def test_ruby_regex_character_class_slash_does_not_end_regex(self):
        text = ("# note\n" * 5
                + "pattern = /[/\n"
                + SH_HEADER + "\n"
                "]/\n")
        path = self.write("src/regex-character-class.rb", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("exact header below the first five lines", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 0, fixed.stdout + fixed.stderr)
        fixed_text = path.read_text(encoding="utf-8")
        self.assertTrue(fixed_text.startswith("# " + HEADER + "\n"))
        self.assertIn(SH_HEADER + "\n]/\n", fixed_text)

    def test_ruby_regex_interpolation_division_does_not_end_regex(self):
        text = ("# note\n" * 5
                + "pattern = /#{\n"
                "  value = 8\n"
                "  value / 2\n"
                "}literal\n"
                + SH_HEADER + "\n"
                "/\n")
        path = self.write("src/regex-interpolation-division.rb", text)
        self.stage()

        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("exact header below the first five lines", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 0, fixed.stdout + fixed.stderr)
        fixed_text = path.read_text(encoding="utf-8")
        self.assertTrue(fixed_text.startswith("# " + HEADER + "\n"))
        self.assertIn("pattern = /#{\n", fixed_text)

    def test_tsx_generic_arrow_does_not_hide_later_header(self):
        cases = (
            ("extends", "const identity = <T extends unknown>(value: T) => value;\n"),
            ("trailing-comma", "const identity = <T,>(value: T) => value;\n"),
            ("nested-constraint",
             "const identity = <T extends Record<string, unknown>>(value: T) => value;\n"),
            ("comment-trivia",
             "const identity = <T extends unknown> /* note */ (value: T) => value;\n"),
            ("return-type", "const identity = <T extends unknown>(value: T): T => value;\n"),
            ("function-return-type",
             "const identity = <T extends unknown>(value: T): () => T => () => value;\n"),
            ("conditional-return-type",
             "const identity = <T extends unknown>(value: T): T extends U ? A => B : C => value;\n"),
            ("conditional-false-branch-return-type",
             "const identity = <T extends unknown>(value: T): T extends U ? A : B => value;\n"),
            ("multiline-parameters",
             "const identity = <T extends unknown>(\n  value: T\n) => value;\n"),
        )
        originals = {}
        for name, declaration in cases:
            text = (declaration
                    + "const result = identity(1);\n"
                    + "const count = 1;\n"
                    + "const ready = true;\n"
                    + "const active = true;\n"
                    + "// " + HEADER + "\n")
            path = self.write(f"src/generic-arrow-{name}.tsx", text)
            originals[path] = path.read_bytes()
        self.stage()

        proc = self.assert_fails()
        self.assertIn("exact header below the first five lines", proc.stdout)
        self.assertNotIn("missing the copyright header", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 1, fixed.stdout + fixed.stderr)
        for path, before in originals.items():
            self.assertEqual(path.read_bytes(), before)

    def test_tsx_jsx_tag_with_parenthesized_text_is_not_a_generic_arrow(self):
        cases = (
            ("function-type", "const view = <T extends unknown>(child: T): () => T /* => */\n"),
            ("comment-arrow", "const view = <T extends unknown>(child: T): T /* => */\n"),
            ("conditional-type",
             "const view = <T extends unknown>(child: T): T extends U ? A => B : C\n"),
            ("conditional-false-branch",
             "const view = <T extends unknown>(child: T): T extends U ? A : B => C\n"),
        )
        originals = {}
        for name, declaration in cases:
            text = (declaration
                    + "  child one\n"
                    + "  child two\n"
                    + "  child three\n"
                    + "  child four\n"
                    + "  // " + HEADER + "\n"
                    + "  child six\n"
                    + "</T>;\n")
            path = self.write(f"src/jsx-parenthesized-text-{name}.tsx", text)
            originals[path] = path.read_bytes()
        self.stage()

        proc = self.assert_fails()
        self.assertIn("missing the copyright header", proc.stdout)
        self.assertNotIn("exact header below the first five lines", proc.stdout)

        fixed = self.run_check("--fix")
        self.assertEqual(fixed.returncode, 0, fixed.stdout + fixed.stderr)
        for path, before in originals.items():
            fixed_text = path.read_text(encoding="utf-8")
            self.assertTrue(fixed_text.startswith("// " + HEADER + "\n"))
            self.assertIn("  // " + HEADER + "\n  child six", fixed_text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
