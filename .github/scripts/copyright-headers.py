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
PERL_HEREDOC_EXTS = {".pl"}
POWERSHELL_HERE_STRING_EXTS = {".ps1", ".psm1"}
BACKTICK_STRING_EXTS = {".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".go", ".rb", ".pl"}
XML_LITERAL_EXTS = {".jsx", ".tsx", ".scala", ".sc"}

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

    `linguist-generated` is a boolean attribute. Accept Git's `set` value for
    a bare name and the truthy values `true`, `1`, and `yes`.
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
        if ext in {".py", ".rb"} and len(lines) > 1 and CODING_RE.match(lines[1]):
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


def shell_heredoc_word(candidate, cursor, strip_tabs=False):
    """Parse a shell here-document delimiter word after quote removal."""
    while cursor < len(candidate) and candidate[cursor] in " \t":
        cursor += 1
    delimiter = []
    while cursor < len(candidate):
        char = candidate[cursor]
        if char in " \t;&|<>()":
            break
        if char == "'":
            end = candidate.find("'", cursor + 1)
            if end < 0:
                return None
            delimiter.append(candidate[cursor + 1:end])
            cursor = end + 1
            continue
        if char == '"':
            cursor += 1
            while cursor < len(candidate) and candidate[cursor] != '"':
                if (candidate[cursor] == chr(92) and cursor + 1 < len(candidate)
                        and candidate[cursor + 1] in '$`"\\'):
                    delimiter.append(candidate[cursor + 1])
                    cursor += 2
                else:
                    delimiter.append(candidate[cursor])
                    cursor += 1
            if cursor >= len(candidate):
                return None
            cursor += 1
            continue
        if char == chr(92):
            if cursor + 1 >= len(candidate):
                return None
            delimiter.append(candidate[cursor + 1])
            cursor += 2
            continue
        delimiter.append(char)
        cursor += 1

    word = "".join(delimiter)
    if not word:
        return None
    return word, strip_tabs, cursor


def shell_heredoc(candidate, index):
    """Return (delimiter, strip_tabs, end_index) after shell quote removal.

    Shell delimiter words can concatenate quoted and unquoted fragments, as in
    `<<E"OF"`. Parse those fragments rather than treating quote characters as
    part of the delimiter; parameter expansion is not performed in this word.
    """
    if candidate.startswith("<<<", index):
        return None
    opening = re.match(r"<<(-)?[ \t]*", candidate[index:])
    if not opening:
        return None
    return shell_heredoc_word(
        candidate, index + opening.end(), bool(opening.group(1))
    )


def consume_delimited(candidate, index, opening, closing, depth=1):
    """Consume one possibly nested, backslash-escaped delimited literal."""
    while index < len(candidate):
        char = candidate[index]
        if char == chr(92):
            index += 2
            continue
        if opening != closing and char == opening:
            depth += 1
        elif char == closing:
            depth -= 1
            if depth == 0:
                return None, index + 1
        index += 1
    return (opening, closing, depth), len(candidate)


def consume_delimited_segments(candidate, index, segments):
    """Consume one or more adjacent Perl quote-like operator segments."""
    pending = list(segments)
    while pending:
        opening, closing, depth, expect_opening = pending[0]
        if expect_opening:
            if opening != closing:
                # Perl allows whitespace between paired delimiters, as in
                # `s (foo) (bar)` and `s{foo} {bar}`.
                while index < len(candidate) and candidate[index] in " 	":
                    index += 1
            if index >= len(candidate) or candidate[index] != opening:
                return pending, index
            index += 1
        state, end = consume_delimited(candidate, index, opening, closing, depth)
        if state is not None:
            pending[0] = (*state, False)
            return pending, end
        pending.pop(0)
        index = end
    return None, index


def consume_ruby_regex(candidate, index, state=None):
    """Consume a Ruby /.../ literal without closing inside classes or #{...}."""
    if state is None:
        class_depth = 0
        class_first = False
        interpolation_depth = 0
        interpolation_quote = None
        interpolation_escaped = False
    else:
        (class_depth, class_first, interpolation_depth,
         interpolation_quote, interpolation_escaped) = state

    while index < len(candidate):
        char = candidate[index]
        following = candidate[index + 1] if index + 1 < len(candidate) else ""

        if interpolation_depth:
            if interpolation_quote is not None:
                if interpolation_escaped:
                    interpolation_escaped = False
                elif char == chr(92):
                    interpolation_escaped = True
                elif char == interpolation_quote:
                    interpolation_quote = None
            elif char in "'\"`":
                interpolation_quote = char
            elif char == "#":
                # A Ruby comment inside interpolation runs to the line end.
                break
            elif char == "{":
                interpolation_depth += 1
            elif char == "}":
                interpolation_depth -= 1
            index += 1
            continue

        if char == chr(92):
            index += 2
            continue
        if char == "#" and following == "{":
            interpolation_depth = 1
            index += 2
            continue
        if class_depth:
            if char == "[" and (
                following in ":.=" or (index > 0 and candidate[index - 1] == "&")
            ):
                class_depth += 1
                class_first = True
            elif char == "]":
                if class_first:
                    class_first = False
                else:
                    class_depth -= 1
            elif char == "^" and class_first:
                pass
            else:
                class_first = False
            index += 1
            continue
        if char == "[":
            class_depth = 1
            class_first = True
            index += 1
            continue
        if char == "/":
            return None, index + 1
        index += 1

    return (
        class_depth, class_first, interpolation_depth,
        interpolation_quote, interpolation_escaped,
    ), index


def xml_tag_end(candidate, start):
    """Find a tag's closing > while respecting quoted attributes and braces."""
    quote = None
    brace_depth = 0
    index = start + 1
    while index < len(candidate):
        char = candidate[index]
        if quote is not None:
            if char == quote:
                quote = None
        elif char in "'\"" and brace_depth == 0:
            quote = char
        elif char == "{":
            brace_depth += 1
        elif char == "}" and brace_depth:
            brace_depth -= 1
        elif char == ">" and brace_depth == 0:
            return index
        index += 1
    return None


def tsx_top_level_arrow_positions(source):
    """Return top-level arrows, colons and question marks in a TSX type tail."""
    positions = []
    colons = []
    questions = []
    paren_depth = bracket_depth = brace_depth = angle_depth = 0
    quote = None
    escaped = False
    line_comment = False
    block_comment = False
    index = 0
    while index < len(source):
        char = source[index]
        following = source[index + 1] if index + 1 < len(source) else ""
        if line_comment:
            if char == "\n":
                line_comment = False
            index += 1
            continue
        if block_comment:
            if char == "*" and following == "/":
                block_comment = False
                index += 2
            else:
                index += 1
            continue
        if quote is not None:
            if escaped:
                escaped = False
            elif char == chr(92):
                escaped = True
            elif char == quote:
                quote = None
            index += 1
            continue
        if source.startswith("//", index):
            line_comment = True
            index += 2
            continue
        if source.startswith("/*", index):
            block_comment = True
            index += 2
            continue
        if source.startswith("=>", index):
            if not (paren_depth or bracket_depth or brace_depth or angle_depth):
                positions.append(index)
            index += 2
            continue
        if not (paren_depth or bracket_depth or brace_depth or angle_depth):
            if char == ":":
                colons.append(index)
            elif char == "?":
                questions.append(index)
        if char in "'\"`":
            quote = char
        elif char == "(":
            paren_depth += 1
        elif char == ")":
            paren_depth = max(0, paren_depth - 1)
        elif char == "[":
            bracket_depth += 1
        elif char == "]":
            bracket_depth = max(0, bracket_depth - 1)
        elif char == "{":
            brace_depth += 1
        elif char == "}":
            brace_depth = max(0, brace_depth - 1)
        elif char == "<":
            angle_depth += 1
        elif char == ">" and angle_depth:
            angle_depth -= 1
        index += 1
    return positions, colons, questions


def tsx_skip_trivia(source):
    """Skip whitespace and comments between TSX generic parameters and `(`."""
    index = 0
    while index < len(source):
        if source[index].isspace():
            index += 1
            continue
        if source.startswith("//", index):
            newline = source.find("\n", index + 2)
            return "" if newline < 0 else tsx_skip_trivia(source[newline + 1:])
        if source.startswith("/*", index):
            close = source.find("*/", index + 2)
            if close < 0:
                return ""
            index = close + 2
            continue
        break
    return source[index:]


def tsx_generic_arrow(lines, line_number, tag_end, raw_tag):
    """Recognize common TSX generic-arrow parameter lists, not JSX tags."""
    tag = raw_tag.strip()
    if not re.match(r"^[A-Za-z_$][\w$]*(?:\s+extends\b|[=,])", tag):
        return False

    remainder = lines[line_number][tag_end + 1:] + "\n" + "\n".join(
        lines[line_number + 1:]
    )
    # xml_tag_end stops at the first >, which can close a nested generic type.
    while remainder.lstrip().startswith(">"):
        remainder = remainder.lstrip()[1:]
    remainder = tsx_skip_trivia(remainder)
    if not remainder.startswith("("):
        return False

    depth = 0
    quote = None
    escaped = False
    line_comment = False
    block_comment = False
    index = 0
    while index < len(remainder):
        char = remainder[index]
        following = remainder[index + 1] if index + 1 < len(remainder) else ""
        if line_comment:
            if char == "\n":
                line_comment = False
            index += 1
            continue
        if block_comment:
            if char == "*" and following == "/":
                block_comment = False
                index += 2
            else:
                index += 1
            continue
        if quote is not None:
            if escaped:
                escaped = False
            elif char == chr(92):
                escaped = True
            elif char == quote:
                quote = None
            index += 1
            continue
        if char == "/" and following == "/":
            line_comment = True
            index += 2
            continue
        if char == "/" and following == "*":
            block_comment = True
            index += 2
            continue
        if char in "'\"`":
            quote = char
        elif char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                suffix = remainder[index + 1:].lstrip()
                while suffix.startswith("//"):
                    newline = suffix.find("\n")
                    suffix = "" if newline < 0 else suffix[newline + 1:].lstrip()
                while suffix.startswith("/*"):
                    close = suffix.find("*/", 2)
                    if close < 0:
                        return False
                    suffix = suffix[close + 2:].lstrip()
                if suffix.startswith("=>"):
                    return True
                if not suffix.startswith(":"):
                    return False

                return_type = suffix[1:].lstrip()
                arrows, colons, questions = tsx_top_level_arrow_positions(return_type)
                if not arrows:
                    return False
                if (len(arrows) == 1
                        and any(colon > arrows[0] for colon in colons)
                        and not any(question > arrows[0] for question in questions)):
                    # In a conditional type, `=>` can be part of the true branch;
                    # the following top-level colon closes that conditional.
                    return False
                if return_type.startswith("("):
                    type_depth = 0
                    type_quote = None
                    type_escaped = False
                    for type_index, type_char in enumerate(return_type):
                        if type_quote is not None:
                            if type_escaped:
                                type_escaped = False
                            elif type_char == chr(92):
                                type_escaped = True
                            elif type_char == type_quote:
                                type_quote = None
                            continue
                        if type_char in "'\"`":
                            type_quote = type_char
                        elif type_char == "(":
                            type_depth += 1
                        elif type_char == ")":
                            type_depth -= 1
                            if type_depth == 0:
                                type_group = return_type[1:type_index]
                                after_type_group = return_type[type_index + 1:].lstrip()
                                if after_type_group.startswith("=>"):
                                    return "=>" in type_group or len(arrows) > 1
                                break

                conditional_colons = [
                    colon for colon in colons
                    if any(question < colon for question in questions)
                ]
                if conditional_colons and not any(
                    arrow < colon for arrow in arrows for colon in conditional_colons
                ):
                    tag_name = re.match(r"[A-Za-z_$][\w$]*", tag)
                    body = return_type[arrows[-1] + 2:].lstrip()
                    if (tag_name and body and body[0] not in "<{"
                            and re.search(
                                rf"</\s*{re.escape(tag_name.group(0))}\s*>", body
                            )):
                        # A closing tag after a plain-text conditional false
                        # branch means this is JSX child text, not an arrow.
                        return False
                return True
        index += 1
    return False


def ruby_multiline_command_regex(
    lines, line_number, prefix, candidate, index, scope_ids,
    scope_lines_by_scope, top_level_scope_lines, block_paths, assignment_cache,
):
    """Recognize a command-style Ruby regex after a bare method/local token."""
    identifier = re.search(r"\b([A-Za-z_][\w!?]*)\s*$", prefix)
    if not identifier or index == 0 or not candidate[index - 1].isspace():
        return False
    name = identifier.group(1)
    scope_id = scope_ids[line_number]
    scope_lines = (
        scope_lines_by_scope.get(scope_id, [])
        if scope_id is not None else top_level_scope_lines
    )
    block_path = block_paths[line_number]
    cache_key = (scope_id, block_path, name)
    if cache_key not in assignment_cache:
        assignment_cache[cache_key] = any(
            ruby_line_assigns_name(line, name)
            for line, candidate_path in scope_lines
            if (len(candidate_path) <= len(block_path)
                and block_path[:len(candidate_path)] == candidate_path)
        )
    if assignment_cache[cache_key]:
        return False

    escaped = False
    in_character_class = False
    for line_index in range(line_number, len(lines)):
        line = lines[line_index]
        start = index + 1 if line_index == line_number else 0
        for char_index in range(start, len(line)):
            char = line[char_index]
            if escaped:
                escaped = False
                continue
            if char == chr(92):
                escaped = True
                continue
            if char == "[" and not in_character_class:
                in_character_class = True
                continue
            if char == "]" and in_character_class:
                in_character_class = False
                continue
            if char == "/" and not in_character_class:
                suffix = line[char_index + 1:]
                flags = re.match(r"[imxounes]*", suffix)
                suffix = suffix[flags.end():]
                suffix = suffix.lstrip()
                if not suffix or suffix[0] in ".,;)]}":
                    return True
    return False


def ruby_line_assigns_name(line, name):
    """Detect local bindings without matching strings, comments or hash rockets."""
    definition = re.match(
        r"^\s*def\s+(?:self\.)?[A-Za-z_][\w!?=]*\s*(?:\((.*)\)|(.*))",
        line,
    )
    if definition:
        parameters = (
            definition.group(1)
            if definition.group(1) is not None
            else definition.group(2)
        )
        if re.search(
            rf"(?:^|,)\s*(?:\*\*?|&)?{re.escape(name)}(?=\s*(?:=|:|,|\)|$))",
            parameters,
        ):
            return True

    assignment = re.compile(
        rf"^\s*{re.escape(name)}\s*(?:\|\|=|&&=|<<=|>>=|\+=|-=|\*=|/=|%=|\*\*=|=(?!=|>))"
    )
    destructuring = re.compile(
        rf"^\s*[^=]*\b{re.escape(name)}\b[^=]*(?<![=!<>])=(?![=>~])"
    )
    parameter = re.compile(
        rf"(?:^|,|;|\(|\[)\s*(?:\*\*?|&)?{re.escape(name)}"
        rf"(?=\s*(?:=|:|,|;|\||\)|\]|$))"
    )
    segments = []
    current = []
    quote = None
    escaped = False
    for index, char in enumerate(line):
        if quote is not None:
            current.append(" ")
            if escaped:
                escaped = False
            elif char == chr(92):
                escaped = True
            elif char == quote:
                quote = None
            continue
        if char in "'\"`":
            quote = char
            current.append(" ")
        elif char == "#":
            break
        elif char == ";":
            segments.append("".join(current))
            current = []
        else:
            current.append(char)
    segments.append("".join(current))

    for segment in segments:
        if assignment.search(segment) or destructuring.search(segment):
            return True
        for block_parameters in re.findall(r"\bdo\s*\|([^|]*)\|", segment):
            if parameter.search(block_parameters):
                return True
        for block_parameters in re.findall(r"\{\s*\|([^|]*)\|", segment):
            if parameter.search(block_parameters):
                return True
        for lambda_parameters in re.findall(r"->\s*\(([^)]*)\)", segment):
            if parameter.search(lambda_parameters):
                return True
        for_loop = re.search(r"^\s*for\s+(.+?)\s+in\b", segment)
        if for_loop and re.search(
            rf"(?:^|,|\(|\[)\s*{re.escape(name)}\b", for_loop.group(1)
        ):
            return True
    return False


def ruby_structure_code(line):
    """Remove quoted strings and comments before tracking Ruby block keywords."""
    result = []
    quote = None
    escaped = False
    for char in line:
        if quote is not None:
            result.append(" ")
            if escaped:
                escaped = False
            elif char == chr(92):
                escaped = True
            elif char == quote:
                quote = None
        elif char in "'\"`":
            quote = char
            result.append(" ")
        elif char == "#":
            break
        else:
            result.append(char)
    return "".join(result)


def ruby_scope_context(lines):
    """Precompute Ruby method scopes and nested do/brace block scopes."""
    active = []
    end_stack = []
    scope_ids = []
    scope_lines_by_scope = {}
    top_level_scope_lines = []
    block_paths = []
    next_block_id = 0
    for index, line in enumerate(lines):
        opener = re.match(r"^([ \t]*)(?:def|class|module)\b", line)
        if opener:
            active.append((index, opener.group(1)))
        code = ruby_structure_code(line)
        tokens = list(re.finditer(
            r"\b(?:do|end|def|class|module|if|unless|case|begin|while|until|for)\b|[{};]",
            code,
        ))
        loop_opener = any(
            token.group(0) in ("for", "while", "until")
            and not code[:token.start()].strip()
            for token in tokens
        )
        line_block_path = tuple(
            block_id for _, block_id in end_stack if block_id is not None
        )
        for token in tokens:
            word = token.group(0)
            before = code[:token.start()]
            statement_start = not before.strip() or before.rstrip().endswith(";")
            if word == "{":
                next_block_id += 1
                end_stack.append(("brace", next_block_id))
            elif word == "}":
                for position in range(len(end_stack) - 1, -1, -1):
                    if end_stack[position][0] == "brace":
                        end_stack.pop(position)
                        break
            elif word == "end":
                for position in range(len(end_stack) - 1, -1, -1):
                    if end_stack[position][0] == "end":
                        end_stack.pop(position)
                        break
            elif word == "do":
                if not loop_opener:
                    next_block_id += 1
                    end_stack.append(("end", next_block_id))
            elif word in ("def", "class", "module", "if", "unless", "case",
                          "begin", "while", "until", "for") and statement_start:
                end_stack.append(("end", None))
            current_block_path = tuple(
                block_id for _, block_id in end_stack if block_id is not None
            )
            if len(current_block_path) > len(line_block_path):
                line_block_path = current_block_path

        scope_id = active[-1] if active else None
        block_path = line_block_path
        scope_ids.append(scope_id)
        if scope_id is None:
            top_level_scope_lines.append((line, block_path))
        else:
            scope_lines_by_scope.setdefault(scope_id, []).append((line, block_path))
        block_paths.append(block_path)
        closer = re.match(r"^([ \t]*)end\b", line)
        if closer:
            for position in range(len(active) - 1, -1, -1):
                if active[position][1] == closer.group(1):
                    active = active[:position]
                    break
    return scope_ids, scope_lines_by_scope, top_level_scope_lines, block_paths


def consume_xml_tags(candidate, index, depth):
    """Update a shallow JSX/Scala-XML element depth from the remaining line."""
    brace_depth = 0
    while index < len(candidate):
        if candidate[index] == "{":
            brace_depth += 1
            index += 1
            continue
        if candidate[index] == "}" and brace_depth:
            brace_depth -= 1
            index += 1
            continue
        if brace_depth:
            index += 1
            continue
        if candidate.startswith("<!--", index):
            end = candidate.find("-->", index + 4)
            if end < 0:
                return depth, len(candidate)
            index = end + 3
            continue
        if candidate[index] != "<":
            index += 1
            continue
        end = xml_tag_end(candidate, index)
        if end is None:
            return depth, len(candidate)
        tag = candidate[index + 1:end].strip()
        if tag.startswith("/"):
            depth = max(0, depth - 1)
        elif tag and not tag.startswith(("!", "?")) and not tag.endswith("/"):
            depth += 1
        index = end + 1
    return depth, index



def line_contexts(lines, ext):
    """Yield source lines with incoming string, heredoc and block-comment state.

    This is deliberately a small lexical pass, not a language parser. It handles
    multiline constructs that can make a comment-looking line literal: triple
    strings, C++/Rust/Swift raw strings, Go raw strings, Ruby percent strings and
    heredocs, Perl heredocs/POD/quote operators, PowerShell here-strings and block
    comments, shell heredocs, and JSX/Scala XML text. It also distinguishes shell
    arithmetic shifts from here-document operators.
    """
    quote = None
    block_comment = False
    heredocs = []
    ruby_heredocs = []
    perl_heredocs = []
    perl_pod = False
    perl_quote_state = None
    ruby_percent_state = None
    ruby_regex_state = None
    shell_heredoc_pending_word = None
    shell_heredoc_pending_strip_tabs = False
    powershell_here_string_end = None
    powershell_block_comment_depth = 0
    raw_string_end = None
    xml_depth = 0
    shell_arithmetic_depth = 0
    embedded_data = False
    ruby_block_comment = False
    triple_single = chr(39) * 3
    triple_double = chr(34) * 3
    template_delimiter = chr(96)
    ruby_scope_ids = None
    ruby_scope_lines_by_scope = {}
    ruby_top_level_scope_lines = []
    ruby_block_paths = []
    ruby_assignment_cache = {}
    if ext in RUBY_HEREDOC_EXTS:
        (
            ruby_scope_ids,
            ruby_scope_lines_by_scope,
            ruby_top_level_scope_lines,
            ruby_block_paths,
        ) = ruby_scope_context(lines)

    for line_number, candidate in enumerate(lines):
        if embedded_data:
            # Everything after a column-0 __END__/__DATA__ marker is data, not
            # code: a copyright-looking line there is not a comment.
            yield candidate, True, False
            continue

        if ruby_block_comment:
            # Ruby's =begin/=end region is a comment, so a __END__ inside it
            # is not a data marker and a notice inside it is still a comment.
            yield candidate, False, False
            if re.match(r"^=end(?:\s|$)", candidate):
                ruby_block_comment = False
            continue

        continued_heredoc_delimiter = False
        continued_heredoc_end = 0
        if shell_heredoc_pending_word is not None:
            trailing_backslashes = (
                len(candidate) - len(candidate.rstrip(chr(92)))
            )
            if trailing_backslashes % 2 == 1:
                shell_heredoc_pending_word += candidate[:-1]
                yield candidate, False, False
                continue

            pending_length = len(shell_heredoc_pending_word)
            continued = shell_heredoc_word(
                shell_heredoc_pending_word + candidate,
                0,
                shell_heredoc_pending_strip_tabs,
            )
            if continued:
                delimiter, strip_tabs, continued_heredoc_end = continued
                heredocs.append((delimiter, strip_tabs))
                continued_heredoc_delimiter = True
                continued_heredoc_end = max(0, continued_heredoc_end - pending_length)
                shell_heredoc_pending_word = None
            else:
                shell_heredoc_pending_word = None

        if powershell_here_string_end is not None:
            yield candidate, True, False
            if candidate.rstrip() == powershell_here_string_end:
                powershell_here_string_end = None
            continue

        if perl_pod:
            yield candidate, False, True
            if re.match(r"^=cut\b", candidate):
                perl_pod = False
            continue

        if heredocs and not continued_heredoc_delimiter:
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

        if perl_heredocs:
            delimiter, allow_indent = perl_heredocs[0]
            yield candidate, True, False
            terminator = candidate.lstrip() if allow_indent else candidate
            if terminator == delimiter:
                perl_heredocs.pop(0)
            continue

        if perl_quote_state is not None:
            # Perl skips a comment between a substitution's paired parts.
            if (
                perl_quote_state
                and perl_quote_state[0][3]
                and candidate.lstrip().startswith("#")
            ):
                yield candidate, False, False
                continue
            yield candidate, True, False
            perl_quote_state, _ = consume_delimited_segments(candidate, 0, perl_quote_state)
            continue

        if ruby_percent_state is not None:
            yield candidate, True, False
            ruby_percent_state, _ = consume_delimited(candidate, 0, *ruby_percent_state)
            continue

        if ruby_regex_state is not None:
            yield candidate, True, False
            ruby_regex_state, _ = consume_ruby_regex(candidate, 0, ruby_regex_state)
            continue

        clean_at_start = (quote is None and raw_string_end is None
                          and xml_depth == 0 and not heredocs
                          and not ruby_heredocs and not perl_heredocs
                          and not perl_pod and not ruby_percent_state
                          and not perl_quote_state and ruby_regex_state is None
                          and shell_heredoc_pending_word is None
                          and powershell_here_string_end is None
                          and powershell_block_comment_depth == 0
                          and shell_arithmetic_depth == 0
                          and not ruby_block_comment)
        yield (candidate, quote is not None or raw_string_end is not None or xml_depth > 0,
               block_comment or powershell_block_comment_depth > 0)

        index = continued_heredoc_end
        while index < len(candidate):
            if xml_depth:
                xml_depth, index = consume_xml_tags(candidate, index, xml_depth)
                continue

            if ext in POWERSHELL_HERE_STRING_EXTS and powershell_block_comment_depth:
                if candidate.startswith("<#", index):
                    powershell_block_comment_depth += 1
                    index += 2
                elif candidate.startswith("#>", index):
                    powershell_block_comment_depth -= 1
                    index += 2
                else:
                    index += 1
                continue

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
                    if ext == ".go":
                        # Go raw strings treat backslashes literally; a backtick
                        # always closes the literal, even when preceded by one.
                        if candidate[index] == template_delimiter:
                            quote = None
                        index += 1
                    elif candidate[index] == chr(92):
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

            if ext in POWERSHELL_HERE_STRING_EXTS and candidate.startswith("<#", index):
                powershell_block_comment_depth = 1
                index += 2
                continue

            if ext == ".swift":
                raw = re.match(r"(#+)\"\"\"", candidate[index:])
                if raw:
                    raw_string_end = '"""' + raw.group(1)
                    index += raw.end()
                    close_index = candidate.find(raw_string_end, index)
                    if close_index < 0:
                        index = len(candidate)
                    else:
                        index = close_index + len(raw_string_end)
                        raw_string_end = None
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

            if ext in XML_LITERAL_EXTS and candidate[index] == "<":
                prefix = candidate[:index].rstrip()
                starts_expression = (
                    not prefix or prefix.endswith((
                        "=", "=>", "(", "[", "{", ",", ";", "return", "yield",
                        "case", "&&", "||", "?", ":",
                    ))
                )
                end = xml_tag_end(candidate, index)
                if starts_expression and end is not None:
                    raw_tag = candidate[index + 1:end]
                    tag = raw_tag.strip()
                    generic_arrow = ext == ".tsx" and tsx_generic_arrow(
                        lines, line_number, end, raw_tag
                    )
                    if (not generic_arrow
                            and raw_tag == raw_tag.lstrip()
                            and not tag.startswith(("/", "!", "?"))
                            and (not tag or re.match(r"[A-Za-z_][\w.:-]*(?:\s|/|$)", tag))
                            and not tag.endswith("/")):
                        xml_depth = 1
                        xml_depth, index = consume_xml_tags(candidate, end + 1, xml_depth)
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
                    if (ext not in SHELL_HEREDOC_EXTS or index == 0
                            or candidate[index - 1].isspace()
                            or candidate[index - 1] in ";|&(<>"):
                        break
                if ext in RUBY_HEREDOC_EXTS and candidate[index] == "%":
                    previous = candidate[index - 1] if index else ""
                    # The lettered form keeps Ruby's full delimiter class;
                    # the bare form accepts the same class except `=`, which
                    # is the %= assignment operator.
                    percent_literal = re.match(
                        r"%(?:[qQwWiIxrXsS]([^\w\s])|([^\w\s=]))",
                        candidate[index:],
                    )
                    if percent_literal and (
                        not previous or not (previous.isalnum() or previous in "_$@%")
                    ):
                        opening = percent_literal.group(1) or percent_literal.group(2)
                        closing = {"(": ")", "[": "]", "{": "}", "<": ">"}.get(
                            opening, opening
                        )
                        ruby_percent_state, index = consume_delimited(
                            candidate, index + percent_literal.end(), opening, closing
                        )
                        continue

                if ext in PERL_HEREDOC_EXTS:
                    if index == 0 and re.match(
                        r"^=(?:pod|head\d*|over|item|begin|for|encoding|back)\b", candidate
                    ):
                        perl_pod = True
                        index = len(candidate)
                        continue

                    previous = candidate[index - 1] if index else ""
                    quote_operator = re.match(
                        r"(?:qq|qr|qw|qx|q|m|s|tr|y)([ 	]*)([^\w\s])",
                        candidate[index:],
                    )
                    if (quote_operator
                            and (not previous
                                 or not (previous.isalnum() or previous in "_$@%"))
                            # Whitespace after the operator is valid before
                            # any delimiter, as in `q (hello)` and `q =hi=`;
                            # an `=>` here is the fat comma, not a literal.
                            and not (
                                quote_operator.group(2) == "="
                                and candidate[
                                    index + quote_operator.end():
                                ].startswith(">")
                            )):
                        operator = quote_operator.group(0)[:-1].rstrip(" 	")
                        opening = quote_operator.group(2)
                        closing = {"(": ")", "[": "]", "{": "}", "<": ">"}.get(
                            opening, opening
                        )
                        segments = [(opening, closing, 1, False)]
                        if operator in {"s", "tr", "y"}:
                            segments.append((opening, closing, 1, opening != closing))
                        perl_quote_state, index = consume_delimited_segments(
                            candidate, index + quote_operator.end(), segments
                        )
                        continue

                    if candidate.startswith("<<", index):
                        prefix = candidate[:index].rstrip()
                        last_word = re.search(r"([A-Za-z_]\w*)$", prefix)
                        perl_keywords = {"print", "printf", "say", "return", "die", "warn"}
                        previous_operand = re.search(
                            r"(?:[$@%][A-Za-z_]\w*(?:::\w+)*|[A-Za-z_]\w*|\)|\]|\})$",
                            prefix,
                        )
                        is_keyword = last_word and last_word.group(1) in perl_keywords
                        if not previous_operand or is_keyword:
                            perl_heredoc = re.match(
                                r"<<(~?)[ \t]*(?:'([^']*)'|\"([^\"]*)\"|`([^`]*)`|([A-Za-z_]\w*))",
                                candidate[index:],
                            )
                            if perl_heredoc:
                                delimiter = next(
                                    value for value in perl_heredoc.groups()[1:]
                                    if value is not None
                                )
                                perl_heredocs.append((delimiter, bool(perl_heredoc.group(1))))
                                index += perl_heredoc.end()
                                continue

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

                if ext in RUBY_HEREDOC_EXTS and candidate[index] == "/":
                    prefix = candidate[:index].rstrip()
                    regex_context = (
                        not prefix
                        or prefix.endswith((
                            "=", "=>", "(", "[", "{", ",", ";", ":", "!",
                            "&&", "||", "==", "=~", "!~", "+", "-", "*",
                            "%", "?", "|", "&", "^", "~",
                        ))
                        or re.search(
                            r"\b(?:puts|print|p|pp|warn|raise|fail|abort|require|load|eval|exec|system)\s*$",
                            prefix,
                        ) is not None
                        or ruby_multiline_command_regex(
                            lines, line_number, prefix, candidate, index,
                            ruby_scope_ids, ruby_scope_lines_by_scope,
                            ruby_top_level_scope_lines, ruby_block_paths,
                            ruby_assignment_cache,
                        )
                        or re.search(
                            r"\b(?:return|yield|when|if|unless|while|until|case|and|or|not)\s*$",
                            prefix,
                        ) is not None
                    )
                    if regex_context:
                        ruby_regex_state, index = consume_ruby_regex(
                            candidate, index + 1
                        )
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

                    if candidate.startswith("<<", index):
                        heredoc = shell_heredoc(candidate, index)
                        if heredoc:
                            delimiter, strip_tabs, end_index = heredoc
                            heredocs.append((delimiter, strip_tabs))
                            index = end_index
                            continue
                        trailing_backslashes = (
                            len(candidate) - len(candidate.rstrip(chr(92)))
                        )
                        if trailing_backslashes % 2 == 1:
                            continued_opening = re.match(
                                r"<<(-)?[ \t]*", candidate[index:]
                            )
                            if continued_opening:
                                word_start = index + continued_opening.end()
                                shell_heredoc_pending_word = candidate[word_start:-1]
                                shell_heredoc_pending_strip_tabs = bool(
                                    continued_opening.group(1)
                                )
                                index = len(candidate)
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

        if ext in RUBY_HEREDOC_EXTS and clean_at_start:
            # Ruby recognizes only an exact __END__ line; __DATA__ is Perl's.
            if candidate == "__END__":
                embedded_data = True
            elif re.match(r"^=begin(?:\s|$)", candidate):
                ruby_block_comment = True
        elif ext in PERL_HEREDOC_EXTS and clean_at_start:
            # Perl accepts trailing whitespace after either marker.
            if candidate.rstrip() in ("__END__", "__DATA__"):
                embedded_data = True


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
            if not in_string and (
                (COPYRIGHT_RE.search(candidate) and (
                    not in_block_comment
                    or (ext in SLASH and candidate.lstrip().startswith("*"))
                    or (ext in POWERSHELL_HERE_STRING_EXTS and candidate.lstrip().startswith("#"))
                ))
                or (in_block_comment and ext in SLASH and re.match(
                    r"^\s*(?:Copyright\b|SPDX-FileCopyrightText\s*:)", candidate, re.I
                ))
                or (in_block_comment and ext in POWERSHELL_HERE_STRING_EXTS and re.match(
                    r"^\s*(?:#\s*)?(?:Copyright\b|SPDX-FileCopyrightText\s*:)",
                    candidate, re.I,
                ))
                or (in_block_comment and ext in PERL_HEREDOC_EXTS and re.match(
                    r"^\s*(?:#\s*)?(?:Copyright\b|SPDX-FileCopyrightText\s*:)",
                    candidate, re.I,
                ))
            )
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
