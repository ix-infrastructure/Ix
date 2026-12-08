# Copyright 2026 Ix Infrastructure Inc.

"""Enforce the Ix Infrastructure copyright header on every source file.

    python3 .github/scripts/copyright-headers.py           # check, exit 1 on misses
    python3 .github/scripts/copyright-headers.py --fix      # insert the missing ones

On Windows, use `python` when `python3` is not on PATH.

CI runs the check; contributors run --fix.
The check's own tests are in `.github/scripts/test_copyright_headers.py`.

Deliberately NOT covered, because a header there is wrong rather than missing:
  * test fixtures — parser tests snapshot their output including line numbers,
    so a header shifts every symbol down a line and breaks them;
  * anything the repo marks linguist-generated in .gitattributes — regenerated
    by tooling (the header would be clobbered) or vendored from upstream, whose
    copyright is not ours to claim;
  * committed build output and dependencies (dist/, node_modules/, ...).

A file type absent from the tables below is not checked. Adding a language to
the repo means adding its comment syntax here.

Safety guarantees (each has a test):
  * a check run never modifies a file;
  * --fix is idempotent and preserves BOMs, CRLF line endings and bytes after
    the inserted lines;
  * a file without the Ix header but with an existing copyright notice is
    reported rather than auto-fixed; notices alongside the Ix header survive;
  * header-looking text inside multiline strings, C++/Rust raw strings, shell
    and Ruby heredocs, and PowerShell here-strings is not treated as a comment;
  * a scan that finds no candidate file is an error, not a pass: a wrong
    working directory must not turn the gate green.
"""

import os
import re
import subprocess
import sys

HEADER = "Copyright 2026 Ix Infrastructure Inc."

SLASH = {".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx", ".scala", ".sc",
         ".java", ".go", ".rs", ".c", ".h", ".cc", ".cpp", ".hpp", ".swift", ".kt"}
HASH = {".sh", ".bash", ".zsh", ".ps1", ".psm1", ".py", ".rb", ".pl"}
CMD = {".cmd", ".bat"}
SHELL_HEREDOC_EXTS = {".sh", ".bash", ".zsh"}
CPP_RAW_STRING_EXTS = {".h", ".hpp", ".cc", ".cpp"}
RUST_RAW_STRING_EXTS = {".rs"}
RUBY_HEREDOC_EXTS = {".rb"}
POWERSHELL_HERE_STRING_EXTS = {".ps1", ".psm1"}
BACKTICK_STRING_EXTS = {".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".go", ".rb", ".pl"}

EXCLUDE_RE = re.compile(
    r"(^|/)(node_modules|dist|build|out|target|vendor|third_party|\.yarn|coverage)(/|$)"
    r"|(^|/)(test-)?fixtures?(/|$)"
    r"|(^|/)__fixtures__(/|$)"
    r"|\.min\.(js|mjs|cjs)$"
    r"|\.d\.ts$"
)

SHEBANG_RE = re.compile(r"^#!")
CODING_RE = re.compile(r"^#.*coding[:=]")
ECHOOFF_RE = re.compile(r"^\s*@echo\s+off", re.I)
# A notice, not merely the word in prose. Recognize the line-comment forms used
# by the covered languages plus block-comment and SPDX copyright notices.
COPYRIGHT_RE = re.compile(
    r"^\s*(?:(?://+\s*(?:\(c\)\s*)?)|(?:/\*+\s*)|(?:\*+\s*)|"
    r"(?:#+\s*(?:\(c\)\s*)?)|(?:@?REM\b\s+))"
    r"(?:Copyright\b|SPDX-FileCopyrightText\s*:)",
    re.I,
)

BOM = b"\xef\xbb\xbf"


def comment(ext):
    if ext in SLASH:
        return "// " + HEADER
    if ext in HASH:
        return "# " + HEADER
    if ext in CMD:
        return "@REM " + HEADER
    return None


def tracked_files():
    """Tracked paths, NUL-separated so spaces and unicode are preserved."""
    out = subprocess.run(["git", "ls-files", "-z"], capture_output=True, check=True).stdout
    paths = [p for p in out.decode("utf-8", "surrogateescape").split("\0") if p]
    return list(dict.fromkeys(paths))


def linguist_generated(paths):
    """Files the repo itself declares generated. Let git do the glob matching.

    `linguist-generated` is a boolean attribute, so git reports `set` for a bare
    name and the literal value for `linguist-generated=true`.
    """
    if not paths:
        return set()
    # -z keeps every path intact. Text mode would translate "\n" to "\r\n" on
    # Windows, so Git would see a trailing CR in every path except the last and
    # silently classify those files as unspecified.
    payload = b"\0".join(p.encode("utf-8", "surrogateescape") for p in paths) + b"\0"
    proc = subprocess.run(["git", "check-attr", "-z", "--stdin", "linguist-generated"],
                          input=payload, capture_output=True)
    if proc.returncode != 0:
        detail = proc.stderr.decode("utf-8", "replace").strip()
        raise RuntimeError(
            f"git check-attr failed with exit code {proc.returncode}: "
            f"{detail or 'no diagnostic was returned'}"
        )
    fields = proc.stdout.split(b"\0")
    result = set()
    for i in range(0, len(fields) - 2, 3):
        path = fields[i].decode("utf-8", "surrogateescape")
        value = fields[i + 2].decode("utf-8", "surrogateescape").strip().lower()
        if value in ("set", "true", "1", "yes"):
            result.add(path)
    return result


def insert_at(lines, ext):
    """Index the header goes at, keeping order-sensitive first lines in place."""
    if not lines:
        return 0
    if ext in CMD:
        # `@echo off` must stay first or the REM echoes to the console
        return 1 if ECHOOFF_RE.match(lines[0]) else 0
    if SHEBANG_RE.match(lines[0]):
        if ext == ".py" and len(lines) > 1 and CODING_RE.match(lines[1]):
            return 2
        return 1
    if ext in HASH and CODING_RE.match(lines[0]):
        # A coding declaration is only honoured on line 1 or 2; it must stay.
        return 1
    return 0


def read_text(rel):
    """Return (text, had_bom) or None when the bytes are not valid UTF-8.

    Decoding with utf-8-sig removes a leading BOM from the text so line numbers
    and the first line are what a reader sees; the BOM is restored on write.
    """
    with open(rel, "rb") as fh:
        raw = fh.read()
    had_bom = raw.startswith(BOM)
    try:
        text = raw[len(BOM):].decode("utf-8") if had_bom else raw.decode("utf-8")
    except UnicodeDecodeError:
        return None
    return text, had_bom


def write_text(rel, text, had_bom):
    data = text.encode("utf-8")
    if had_bom:
        data = BOM + data
    with open(rel, "wb") as fh:
        fh.write(data)



def line_contexts(lines, ext):
    """Yield source lines with incoming string, heredoc and block-comment state.

    This is deliberately a small lexical pass, not a language parser. It handles
    multiline constructs that can make a comment-looking line literal: triple
    strings, backtick-delimited strings, C++ and Rust raw strings, shell and Ruby
    heredocs, and PowerShell here-strings. It also distinguishes shell arithmetic
    shifts from here-document operators.
    """
    quote = None
    block_comment = False
    heredocs = []
    ruby_heredocs = []
    powershell_here_string_end = None
    raw_string_end = None
    shell_arithmetic_depth = 0
    triple_single = chr(39) * 3
    triple_double = chr(34) * 3
    template_delimiter = chr(96)

    for candidate in lines:
        if powershell_here_string_end is not None:
            yield candidate, True, False
            if candidate.rstrip() == powershell_here_string_end:
                powershell_here_string_end = None
            continue

        if heredocs:
            delimiter, strip_tabs = heredocs[0]
            yield candidate, True, False
            terminator = candidate.lstrip("\t") if strip_tabs else candidate
            if terminator == delimiter:
                heredocs.pop(0)
            continue

        if ruby_heredocs:
            delimiter, allow_indent = ruby_heredocs[0]
            yield candidate, True, False
            terminator = candidate.lstrip() if allow_indent else candidate
            if terminator == delimiter:
                ruby_heredocs.pop(0)
            continue

        yield candidate, quote is not None or raw_string_end is not None, block_comment

        index = 0
        while index < len(candidate):
            if raw_string_end is not None:
                close_index = candidate.find(raw_string_end, index)
                if close_index < 0:
                    index = len(candidate)
                else:
                    index = close_index + len(raw_string_end)
                    raw_string_end = None
                continue

            if quote is not None:
                if quote in (triple_single, triple_double):
                    if candidate.startswith(quote, index):
                        quote = None
                        index += 3
                    elif candidate[index] == chr(92):
                        index += 2
                    else:
                        index += 1
                elif quote == template_delimiter:
                    if candidate[index] == chr(92):
                        index += 2
                    elif candidate[index] == template_delimiter:
                        quote = None
                        index += 1
                    else:
                        index += 1
                elif ext in POWERSHELL_HERE_STRING_EXTS and quote == chr(34):
                    # PowerShell uses the backtick, not backslash, to escape a
                    # double quote inside a double-quoted string.
                    if candidate[index] == chr(96):
                        index += 2
                    elif candidate[index] == quote:
                        quote = None
                        index += 1
                    else:
                        index += 1
                elif ext in POWERSHELL_HERE_STRING_EXTS and quote == chr(39):
                    # PowerShell single quotes are escaped by doubling them;
                    # backslash is an ordinary literal character.
                    if candidate.startswith("''", index):
                        index += 2
                    elif candidate[index] == quote:
                        quote = None
                        index += 1
                    else:
                        index += 1
                elif ext in SHELL_HEREDOC_EXTS and quote == chr(39):
                    # In shell single quotes, backslash is literal and cannot
                    # escape the closing single quote.
                    if candidate[index] == quote:
                        quote = None
                    index += 1
                else:
                    if candidate[index] == chr(92):
                        index += 2
                    elif candidate[index] == quote:
                        quote = None
                        index += 1
                    else:
                        index += 1
                continue

            if block_comment:
                if candidate.startswith("*/", index):
                    block_comment = False
                    index += 2
                else:
                    index += 1
                continue

            if ext in CPP_RAW_STRING_EXTS:
                raw = re.match(r'(?:u8|u|U|L)?R"([^ ()\\\t)]{0,16})\(', candidate[index:])
                if raw:
                    raw_string_end = ")" + raw.group(1) + '"'
                    index += raw.end()
                    close_index = candidate.find(raw_string_end, index)
                    if close_index < 0:
                        index = len(candidate)
                    else:
                        index = close_index + len(raw_string_end)
                        raw_string_end = None
                    continue

            if ext in RUST_RAW_STRING_EXTS:
                previous = candidate[index - 1] if index else ""
                if not previous or not (previous.isalnum() or previous == "_"):
                    raw = re.match(r'(?:br|cr|r)(#{0,255})"', candidate[index:])
                    if raw:
                        raw_string_end = '"' + raw.group(1)
                        index += raw.end()
                        close_index = candidate.find(raw_string_end, index)
                        if close_index < 0:
                            index = len(candidate)
                        else:
                            index = close_index + len(raw_string_end)
                            raw_string_end = None
                        continue

            if ext in POWERSHELL_HERE_STRING_EXTS and candidate[index] == "@":
                here_string = re.match(r'@(["\'])\s*$', candidate[index:])
                if here_string:
                    powershell_here_string_end = here_string.group(1) + "@"
                    index = len(candidate)
                    continue

            if ext in SLASH:
                if candidate.startswith("//", index):
                    break
                if candidate.startswith("/*", index):
                    block_comment = True
                    index += 2
                    continue

            if ext in HASH:
                if candidate[index] == "#":
                    break
                if ext in RUBY_HEREDOC_EXTS and candidate.startswith("<<", index):
                    previous = candidate[index - 1] if index else ""
                    # A bare <<IDENT is ambiguous with Ruby's shift operator;
                    # require a token boundary unless -/~ makes it explicit.
                    ruby_heredoc = re.match(
                        r"<<([~-]?)(?:'([^']*)'|\"([^\"]*)\"|`([^`]*)`|([A-Za-z_]\w*))",
                        candidate[index:],
                    )
                    if ruby_heredoc and (
                        ruby_heredoc.group(1)
                        or not previous
                        or previous.isspace()
                        or previous in "=([{,;"
                    ):
                        delimiter = next(
                            value for value in ruby_heredoc.groups()[1:] if value is not None
                        )
                        ruby_heredocs.append((delimiter, bool(ruby_heredoc.group(1))))
                        index += ruby_heredoc.end()
                        continue
                if ext in SHELL_HEREDOC_EXTS:
                    if shell_arithmetic_depth:
                        if candidate[index] == chr(92):
                            index += 2
                        elif candidate[index] == "(":
                            shell_arithmetic_depth += 1
                            index += 1
                        elif candidate[index] == ")":
                            shell_arithmetic_depth -= 1
                            index += 1
                        else:
                            index += 1
                        continue

                    if candidate.startswith("((", index):
                        previous = candidate[index - 1] if index else ""
                        if not previous or previous.isspace() or previous in "$;|&!{":
                            # Bash-style arithmetic commands and POSIX
                            # arithmetic expansions use `(( ... ))` / `$((
                            # ... ))`; `<<` inside them is a shift operator.
                            shell_arithmetic_depth = 2
                            index += 2
                            continue

                    if candidate.startswith("<<", index) and not candidate.startswith("<<<", index):
                        heredoc = re.match(
                            r"""<<(-)?[ \t]*(?:'([^']*)'|"([^"]*)"|((?:\\.|[^ \t;&|<>])+))""",
                            candidate[index:],
                        )
                        if heredoc:
                            delimiter = next(
                                value for value in heredoc.groups()[1:] if value is not None
                            )
                            if heredoc.group(4) is not None:
                                # Shell quote removal strips backslashes from an
                                # unquoted here-document delimiter (for example,
                                # `<<\\EOF` terminates on `EOF`, not `\\EOF`).
                                delimiter = re.sub(r"\\(.)", r"\1", delimiter)
                            if delimiter:
                                heredocs.append((delimiter, bool(heredoc.group(1))))
                            index += heredoc.end()
                            continue

            if ext in CMD and index == len(candidate) - len(candidate.lstrip()):
                if re.match(r"@?REM\b", candidate[index:], re.I):
                    break

            if candidate.startswith(triple_single, index):
                quote = triple_single
                index += 3
            elif candidate.startswith(triple_double, index):
                quote = triple_double
                index += 3
            elif candidate[index] in (chr(39), chr(34)) or (
                ext in BACKTICK_STRING_EXTS and candidate[index] == template_delimiter
            ):
                quote = candidate[index]
                index += 1
            else:
                index += 1

        if quote in (chr(39), chr(34)) and ext not in HASH:
            trailing_backslashes = len(candidate) - len(candidate.rstrip(chr(92)))
            if trailing_backslashes % 2 == 0:
                quote = None


def has_exact_comment_line(lines, expected, ext):
    return any(
        candidate.rstrip() == expected and not in_string and not in_block_comment
        for candidate, in_string, in_block_comment in line_contexts(lines, ext)
    )


def scan():
    """Classify every tracked file once.

    Returns (candidates, missing, misplaced, wrong, unreadable).
    candidates counts files the policy covers, so an empty scope is detectable.
    """
    files = tracked_files()
    generated = linguist_generated(files)
    missing, misplaced, wrong, unreadable = [], [], [], []
    candidates = 0

    for rel in files:
        ext = os.path.splitext(rel)[1]
        line = comment(ext)
        if line is None or EXCLUDE_RE.search(rel) or rel in generated:
            continue
        if not os.path.isfile(rel) or os.path.islink(rel):
            continue
        decoded = read_text(rel)
        if decoded is None:
            unreadable.append(rel)
            continue
        text, _ = decoded
        if not text.strip():
            continue
        candidates += 1
        lines = [candidate.rstrip("\r") for candidate in text.split("\n")]
        head = [candidate.rstrip() for candidate in lines[:5]]
        contexts = list(line_contexts(lines, ext))
        notices = [
            candidate for candidate, in_string, in_block_comment in contexts
            if not in_string and COPYRIGHT_RE.search(candidate)
            and (not in_block_comment or (ext in SLASH and candidate.lstrip().startswith("*")))
        ]
        if any(
            candidate.rstrip() == line and not in_string and not in_block_comment
            for candidate, in_string, in_block_comment in contexts[:5]
        ):
            # Additional third-party notices may be legally required. A correct
            # Ix header must not make those notices a failure.
            continue
        # A misplaced header is an exact comment line, not header text embedded
        # in a string literal or ordinary source line.
        if has_exact_comment_line(lines, line, ext):
            misplaced.append(rel)
            continue
        # Preserve the original first-five-lines guard, then use the expanded
        # whole-file notice recognizer for notices that occur later in a file.
        if any("Copyright" in candidate for candidate in head) or notices:
            wrong.append(rel)
            continue
        missing.append(rel)

    return candidates, missing, misplaced, wrong, unreadable


def insert(rel):
    decoded = read_text(rel)
    if decoded is None:
        return False
    text, had_bom = decoded
    ext = os.path.splitext(rel)[1]
    line = comment(ext)
    if line is None:
        return False
    lines = text.split("\n")
    # Detect the file's own line ending from its first line. Mixed-ending files
    # keep their existing lines untouched; only the inserted block is normalised.
    crlf = lines[0].endswith("\r") if lines else False
    block = ["\r" if crlf else "", "\r" if crlf else ""]
    at = insert_at([candidate.rstrip("\r") for candidate in lines], ext)
    lines[at:at] = [line + block[0], block[1]]
    write_text(rel, "\n".join(lines), had_bom)
    return True


def main(argv):
    fix = "--fix" in argv
    unknown = [arg for arg in argv if arg not in ("--fix",)]
    if unknown:
        print(f"unknown argument(s): {' '.join(unknown)}\n"
              "usage: copyright-headers.py [--fix]", file=sys.stderr)
        return 2

    # `git ls-files` is scoped to the current directory unless `--full-name` is
    # used. Resolve the repository root before scanning so invoking this script
    # from a nested directory cannot silently check only part of the tree. The
    # same root also anchors --fix writes to the paths returned by Git.
    try:
        root = subprocess.run(["git", "rev-parse", "--show-toplevel"],
                              capture_output=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError):
        print("::error::could not determine the Git repository root; run from "
              "inside a repository with Git available.", file=sys.stderr)
        return 1
    os.chdir(os.fsdecode(root.rstrip(b"\r\n")))

    try:
        candidates, missing, misplaced, wrong, unreadable = scan()
    except RuntimeError as exc:
        print(f"::error::{exc}", file=sys.stderr)
        return 1

    if candidates == 0 and not missing and not misplaced and not wrong and not unreadable:
        print("::error::no source files found — the scan was empty, so nothing was "
              "checked. Verify the checkout and the configured source-file policy.",
              file=sys.stderr)
        return 1

    if not missing and not misplaced and not wrong and not unreadable:
        print(f"All {candidates} checked source files carry the header: {HEADER}")
        return 0

    if unreadable:
        print(f"{len(unreadable)} source file(s) are not valid UTF-8 and were not "
              "modified. Convert each file to UTF-8 before rerunning the check:\n")
        for path in unreadable:
            print(f"  {ascii(path)}")
        print()

    if wrong:
        print(f"{len(wrong)} source file(s) carry a copyright line that is not"
              f' exactly "{HEADER}" anywhere in the file:\n')
        for path in wrong:
            print(f"  {ascii(path)}")
        print("\nFix these by hand — --fix will not touch them, because inserting a"
              "\nsecond header would leave the file naming two owners.\n")

    if misplaced:
        print(f"{len(misplaced)} source file(s) contain the exact header below the "
              "first five lines:\n")
        for path in misplaced:
            print(f"  {ascii(path)}")
        print("\nMove the existing header to the top (after a shebang or coding"
              "\ndeclaration). --fix will not insert a second one.\n")

    if missing:
        if fix:
            added = [path for path in missing if insert(path)]
            print(f"Added the header to {len(added)} file(s):")
            for path in added:
                print(f"  {ascii(path)}")
            failed = [path for path in missing if path not in added]
            if failed:
                print(f"\n{len(failed)} file(s) could not be fixed:\n")
                for path in failed:
                    print(f"  {ascii(path)}")
                return 1
        else:
            print(f"{len(missing)} source file(s) are missing the copyright header:\n")
            for path in missing:
                print(f"  {ascii(path)}")
            print(f'\nEvery source file must start with "{HEADER}"'
                  " in that language's comment syntax.\nFix them all with:\n"
                  "\n    python3 .github/scripts/copyright-headers.py --fix\n")

    if fix and not wrong and not misplaced and not unreadable:
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
