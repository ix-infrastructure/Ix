// Copyright 2026 Ix Infrastructure Inc.

import { describe, expect, it } from "vitest";
import { classifyClaudeTool, classifyCodexCall, classifyCommand, codexCommands } from "../cost/classify.js";

describe("classifyCommand", () => {
  it.each([
    ["cat a.ts; cat b.ts", "read-whole"],
    ["cat -n src/a.ts", "read-whole"],
    ["sed -n 1,20p x.test.ts", "read-range"],
    ["cat a.ts | head -40", "read-range"],
    ["head -50 README.md && tail -5 README.md", "read-range"],
    ["cd repo && npm test", "test/build"],
    ["timeout 120 cargo test --workspace", "test/build"],
    ["env CI=1 pytest -q tests/", "test/build"],
    ["CI=1 npx vitest run src/a.test.ts 2>&1 | tail -20", "test/build"],
    ["npm run typecheck", "test/build"],
    ["python3 - <<'PY'\nfrom pathlib import Path\nPath('a.txt').write_text('x')\nPY", "edit"],
    ["cat > out.txt <<'EOF'\nhello\nEOF", "edit"],
    ["cat <<'EOF' > out.txt\nhello\nEOF", "edit"],
    ["sed -i 's/a/b/' f.py", "edit"],
    ["*** Begin Patch\n*** Update File: a.ts\n*** End Patch", "edit"],
    ["rg -n foo src", "search"],
    ["rg -n foo src | head -50", "search"],
    ["find . -name '*.ts' | wc -l", "search"],
    ["ls -la", "search"],
    ["git grep -n foo", "search"],
    ["git status && git diff --stat", "git"],
    ["git log --oneline | head -5", "git"],
    ["echo hi", "other"],
    ["cd somewhere", "other"],
  ])("%j is %s", (command, kind) => {
    expect(classifyCommand(command)).toBe(kind);
  });

  it.each([
    // A tee fed by a program is that program's log, not an edit.
    ["npm test 2>&1 | tee /tmp/out.log", "test/build"],
    ["make 2>&1 | tee build.log", "test/build"],
    ["python3 script.py | tee log.txt", "other"],
    // A tee fed literal text, or a heredoc, writes a file.
    ["echo hello | tee notes.txt", "edit"],
    ["cat <<'EOF' | tee out.txt\nx\nEOF", "edit"],
    ["tee out.txt <<'EOF'\nx\nEOF", "edit"],
    // A search's pattern and quoted text are arguments, not writes.
    ['rg -n "guarantee " src', "search"],
    ['grep -rn "\\.write(" src', "search"],
    ["rg -n 'write_text|tee ' src | head -20", "search"],
    ['git log --grep "guarantee " --oneline', "git"],
    ['git commit -m "switch to write_text"', "git"],
    // Separators inside quotes do not split the command.
    ['rg "a|b;c && d" src', "search"],
    // stderr redirects do not make cat a write, nor a partial read.
    ["cat src/a.ts 2>/dev/null", "read-whole"],
  ])("%j is %s (edits are found per segment)", (command, kind) => {
    expect(classifyCommand(command)).toBe(kind);
  });

  it.each([
    ["perl -pi -e 's/a/b/' f.txt", "edit"],
    ["perl -i.bak -pe 's/a/b/' f.txt", "edit"],
    ["perl -pie 's/a/b/' f.txt", "edit"],
    ["perl -lpi -e 's/a/b/' f.txt", "edit"],
    ["perl -Mstrict -e 'print 1'", "other"],
    ["perl -ne 'print if /in/' f.txt", "other"],
    ["perl -I lib -e 'print 1'", "other"],
  ])("%j is %s (a real -i flag)", (command, kind) => {
    expect(classifyCommand(command)).toBe(kind);
  });

  it("never classifies by the files a command names", () => {
    expect(classifyCommand("cat tests/test_api.py")).toBe("read-whole");
    expect(classifyCommand("sed -n 10,30p src/build/make.test.ts")).toBe("read-range");
    expect(classifyCommand("ls tests/pytest")).toBe("search");
  });
});

describe("classifyClaudeTool", () => {
  it("maps Claude Code's tools", () => {
    expect(classifyClaudeTool("Read", { file_path: "/x/a.ts" })).toBe("read-whole");
    expect(classifyClaudeTool("Read", { file_path: "/x/a.ts", offset: 10, limit: 20 })).toBe("read-range");
    expect(classifyClaudeTool("Grep", { pattern: "x" })).toBe("search");
    expect(classifyClaudeTool("Glob", { pattern: "*.ts" })).toBe("search");
    for (const name of ["Write", "Edit", "MultiEdit"]) expect(classifyClaudeTool(name, {})).toBe("edit");
    expect(classifyClaudeTool("Bash", { command: "cd repo && npm test" })).toBe("test/build");
    expect(classifyClaudeTool("Agent", { prompt: "x" })).toBe("subagent");
    expect(classifyClaudeTool("WebFetch", { url: "x" })).toBe("web");
    expect(classifyClaudeTool("mcp__server__tool", {})).toBe("mcp");
    expect(classifyClaudeTool("TodoWrite", {})).toBe("other");
  });
});

describe("Codex calls", () => {
  it("pulls the shell commands out of a code-mode exec call and unescapes them", () => {
    const code = 'text(await tools.exec_command({cmd:"sed -n \'1,40p\' \\"a b.ts\\"\\nrg foo"}))';
    expect(codexCommands(code)).toEqual(["sed -n '1,40p' \"a b.ts\"\nrg foo"]);
    expect(classifyCodexCall("exec", code)).toBe("read-range");
  });

  it("classifies the older function-call shapes and patches", () => {
    expect(classifyCodexCall("shell", JSON.stringify({ command: ["bash", "-lc", "rg -n foo"] }))).toBe("search");
    expect(classifyCodexCall("exec_command", JSON.stringify({ cmd: "cargo test" }))).toBe("test/build");
    expect(classifyCodexCall("apply_patch", "*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch")).toBe("edit");
    expect(classifyCodexCall("exec", 'text(await tools.apply_patch("*** Begin Patch\\n*** End Patch"))')).toBe("edit");
    expect(classifyCodexCall("wait", "{}")).toBe("other");
  });

  it("counts only a call that applies a patch as a patch, not a search for one", () => {
    expect(classifyCodexCall("apply_patch", "anything")).toBe("edit");
    expect(classifyCodexCall("custom_patch_tool", "*** Begin Patch\n*** End Patch")).toBe("edit");
    expect(classifyCodexCall("exec", 'const r = await tools.apply_patch("*** Begin Patch\\n*** End Patch"); text(r)')).toBe("edit");
    expect(classifyCodexCall("exec", 'text(await tools.exec_command({cmd:"rg -n \\"*** Begin Patch\\" src"}))')).toBe("search");
    expect(classifyCodexCall("exec", 'text(await tools.exec_command({cmd:"rg -n \\"tools.apply_patch(\\" src"}))')).toBe("search");
  });
});
