// Copyright 2026 Ix Infrastructure Inc.

// Real-backend correctness scenarios: after any sequence of edits and maps the
// graph must equal a fresh ingest of the same tree. Run with
// `IX_E2E=1 npm run test:e2e` against the stack from `npm run e2e:up`
// (test/e2e/README.md).
//
// A scenario whose fix has not landed is wrapped in failsUntil([...]) and
// titled "[fails until <task ids>]" with every plan task it waits for. It
// passes while the graphs differ and turns red as soon as they match, so the
// PR that lands the last of those fixes has to unwrap it. A fix that lands
// earlier takes its own id out of the title and the list. Any other error (a
// crashed map, an unreachable database) fails the run either way.

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type Checkout,
  type E2eEnv,
  checkout,
  cleanupScratch,
  e2eEnv,
  freshSignature,
  git,
  ix,
  map,
  resetBackend,
  expectSameGraph,
  signature,
  workspaceId,
} from "./harness.js";
import { IxClient } from "../../src/client/api.js";
import { loadIngestionModules } from "../../src/cli/commands/ingestion-loader.js";

let env: E2eEnv;

beforeAll(() => {
  env = e2eEnv();
});

beforeEach(async () => {
  await resetBackend(env);
});

afterAll(() => {
  cleanupScratch();
});

function edit(co: Checkout, rel: string, change: (text: string) => string): void {
  const path = join(co.dir, rel);
  const before = readFileSync(path, "utf8");
  const after = change(before);
  if (after === before) throw new Error(`edit of ${rel} changed nothing`);
  writeFileSync(path, after);
}

const replaceAll = (from: string, to: string) => (text: string) => text.split(from).join(to);

describe("revert to earlier content", () => {
  // Was [fails until BEW-03]. BEW-03 is in the pinned backend; what was left
  // was the edited Python file's cross-file calls, resolved against itself
  // alone until the persisted symbol table (IN-10).
  it("A -> B -> A equals A", async () => {
    const co = checkout("polyglot");
    map(env, co);
    const a = await signature(env, co);

    edit(
      co,
      "app/pricing.py",
      (t) => t + "\n\ndef surcharge(amount):\n    return add_tax(amount) + 100\n",
    );
    map(env, co);
    edit(co, "app/pricing.py", (t) => t.slice(0, t.indexOf("\n\ndef surcharge")));
    map(env, co);

    expectSameGraph("A->B->A", await signature(env, co), a);
  });

  // Marked [fails until BEW-03] until tree-sitter/1.28. All that was left of
  // the renamed state was edges with no live node at either end: the renamed
  // function's CALLS to names that resolve nowhere (`re.sub`, `lower`) and
  // its chunk's DEFINES. 1.28 writes neither. A -> B -> A still covers BEW-03.
  it("rename a function and back equals the original", async () => {
    const co = checkout("polyglot");
    map(env, co);
    const a = await signature(env, co);

    for (const f of ["app/utils.py", "app/repository.py"])
      edit(co, f, replaceAll("to_snake_case", "to_snake_case_renamed"));
    map(env, co);
    git(co.dir, "checkout", "--", ".");
    map(env, co);

    expectSameGraph("rename and back", await signature(env, co), a);
  });

  // Was failsUntil BEW-03/IN-04(/IN-10). What was left was callers of the
  // deleted or renamed file's names: unchanged, so nothing re-resolved them.
  // IN-11 re-resolves the files that refer to a changed name.
  it("delete a file and restore it equals the original", async () => {
    const co = checkout("polyglot");
    map(env, co);
    const a = await signature(env, co);

    rmSync(join(co.dir, "app/pricing.py"));
    map(env, co);
    git(co.dir, "checkout", "--", "app/pricing.py");
    map(env, co);

    expectSameGraph("delete and restore", await signature(env, co), a);
  });

  // Was failsUntil BEW-03/IN-04(/IN-10). What was left was callers of the
  // deleted or renamed file's names: unchanged, so nothing re-resolved them.
  // IN-11 re-resolves the files that refer to a changed name.
  it("branch round trip equals the starting branch", async () => {
    const co = checkout("polyglot");
    git(co.dir, "checkout", "-q", "-b", "feature");
    edit(co, "app/services.py", replaceAll("def charge(", "def charge_order("));
    edit(co, "app/services.py", replaceAll("service.charge(", "service.charge_order("));
    edit(co, "web/src/cart.ts", replaceAll("summary()", "describe()"));
    edit(co, "web/src/index.ts", replaceAll("cart.summary()", "cart.describe()"));
    rmSync(join(co.dir, "app/events.py"));
    writeFileSync(
      join(co.dir, "app/audit.py"),
      "from app.utils import slugify\n\n\ndef audit_key(name):\n    return slugify(name)\n",
    );
    git(co.dir, "add", "-A");
    git(co.dir, "commit", "-q", "-m", "feature");
    git(co.dir, "checkout", "-q", "main");

    map(env, co);
    const main = await signature(env, co);
    git(co.dir, "checkout", "-q", "feature");
    map(env, co);
    git(co.dir, "checkout", "-q", "main");
    map(env, co);

    expectSameGraph("branch round trip", await signature(env, co), main);
  });
});

describe("two workspaces in one backend", () => {
  it("mapping a second workspace leaves the first one's graph alone (BEW-01, backend 1.0.31)", async () => {
    const one = checkout("polyglot");
    const two = checkout("polyglot-b");
    // Both register in one IX_HOME, as two repos on one machine would.
    const shared: Checkout = { dir: two.dir, ixHome: one.ixHome };

    map(env, one);
    const before = await signature(env, one);
    map(env, shared);
    await signature(env, shared); // the second workspace really was ingested

    expectSameGraph("first workspace after the second maps", await signature(env, one), before);
  });
});

describe("incremental equals fresh", () => {
  it("edit one Python file", async () => {
    const co = checkout("polyglot");
    map(env, co);
    edit(co, "app/services.py", (t) => t + "\n# edited\n");
    map(env, co);
    const incremental = await signature(env, co);

    expectSameGraph("python edit", incremental, await freshSignature(env, co));
  });

  it("edit one TypeScript file", async () => {
    const co = checkout("polyglot");
    map(env, co);
    edit(co, "web/src/cart.ts", (t) => t + "\n// edited\n");
    map(env, co);
    const incremental = await signature(env, co);

    expectSameGraph("typescript edit", incremental, await freshSignature(env, co));
  });

  // Was [fails until IN-04, IN-10]. Both have landed.
  it("rename a file", async () => {
    const co = checkout("polyglot");
    map(env, co);
    renameSync(join(co.dir, "app/events.py"), join(co.dir, "app/bus.py"));
    for (const f of ["app/services.py", "app/api.py"])
      edit(co, f, replaceAll("from app.events import", "from app.bus import"));
    map(env, co);
    const incremental = await signature(env, co);

    expectSameGraph("file rename", incremental, await freshSignature(env, co));
  });

  it("add a file", async () => {
    const co = checkout("polyglot");
    map(env, co);
    writeFileSync(
      join(co.dir, "app/refunds.py"),
      "from app.pricing import add_tax\nfrom app.utils import format_money\n\n\ndef refund(amount):\n    return format_money(-add_tax(amount))\n",
    );
    map(env, co);
    const incremental = await signature(env, co);

    expectSameGraph("file add", incremental, await freshSignature(env, co));
  });

  it("map twice gives the same graph", async () => {
    const co = checkout("polyglot");
    map(env, co);
    const first = await signature(env, co);
    map(env, co);

    expectSameGraph("map twice", await signature(env, co), first);
  });
});

describe("ix verify (CL-24A)", () => {
  // Nodes only: the graph is compared with a re-parse of the files on disk.
  it("a fresh map verifies clean; an unmapped edit is stale, not diverged", async () => {
    const co = checkout("polyglot");
    map(env, co);
    const clean = ix(env, co, ["verify", "--format", "llm", "--sample", "50"]);
    expect(clean.status).toBe(0);
    expect(clean.stdout).toMatch(/^verify graph=clean .*diverged=0/m);
    expect(clean.stdout).not.toMatch(/state=diverged/);

    edit(co, "app/services.py", (t) => t + "\n\ndef added_after_map():\n    return 1\n");
    const stale = ix(env, co, ["verify", "app/services.py", "--format", "llm"]);
    expect(stale.status).toBe(0);
    expect(stale.stdout).toMatch(/^verify graph=stale .*stale=1 .*diverged=0/m);
    expect(stale.stdout).toMatch(/^file path=app\/services\.py state=stale/m);
  });

  // The F-01 shape (rename a file, map, rename it back, map) was expected to
  // leave the file diverged. On backend 1.0.34 it does not: the last map
  // leaves replayedFiles empty and every node of the file stored with the
  // current hash (checked live, 2026-10-11), so verify must say clean.
  // Divergence itself is pinned by the fake-backend tests in verify.test.ts.
  it("a rename and rename back verifies clean", async () => {
    const co = checkout("polyglot");
    map(env, co);
    renameSync(join(co.dir, "app/pricing.py"), join(co.dir, "app/pricing_moved.py"));
    map(env, co);
    renameSync(join(co.dir, "app/pricing_moved.py"), join(co.dir, "app/pricing.py"));
    map(env, co);
    const out = ix(env, co, ["verify", "app/pricing.py", "--format", "llm"]);
    expect(out.status).toBe(0);
    expect(out.stdout).toMatch(/^verify graph=clean files=1 clean=1 .*diverged=0/m);
  });
});

// The outcome contract agents route on (ix-cli/src/cli/outcome.ts), against a
// real backend: `clamp` is defined in app/utils.py and web/src/math.ts, and
// app/pricing.py imports it (`from app.utils import clamp`, a one-line module
// entity the ambiguity ranks after both definitions, and --all skips). An
// ambiguous name is answered for its top candidate (`--pick 1`, a definition)
// with an `ambiguous_target` notice; exit 2 is `--strict` /
// IX_STRICT_TARGETS=1 only.
describe("agent outcomes", () => {
  it("exits 0 / 2 / 3 / 4 for results, strict ambiguity, a miss and an unmapped directory", () => {
    const co = checkout("polyglot");
    map(env, co);

    expect(ix(env, co, ["locate", "slugify", "--format", "json"]).status).toBe(0);

    const answered = ix(env, co, ["callers", "clamp", "--format", "json"], true);
    expect(answered.status).toBe(0);
    const body = JSON.parse(answered.stdout);
    expect(body.error).toBeUndefined();
    const notice = body.resolutionNotices.find((n: { code: string }) => n.code === "ambiguous_target");
    expect(notice).toMatchObject({ code: "ambiguous_target", target: "clamp" });
    expect(notice.candidates.length).toBeGreaterThanOrEqual(2);
    // The answer is for the candidate `--pick 1` names: a definition, never
    // the import in app/pricing.py.
    expect(notice.chosen.id).toBe(notice.candidates[0].id);
    expect(notice.chosen.path).toMatch(/(?:^|\/)(?:app\/utils\.py|web\/src\/math\.ts)$/);

    const ambiguous = ix(env, co, ["callers", "clamp", "--strict", "--format", "json"], true);
    expect(ambiguous.status).toBe(2);
    expect(JSON.parse(ambiguous.stdout).error).toBe("ambiguous_target");

    const miss = ix(env, co, ["locate", "definitelyNotAName", "--format", "json"], true);
    expect(miss.status).toBe(3);
    expect(JSON.parse(miss.stdout).error).toBe("unresolved_target");

    const unmapped = checkout("polyglot-b");
    const notMapped = ix(env, unmapped, ["locate", "slugify", "--format", "json"], true);
    expect(notMapped.status).toBe(4);
    expect(JSON.parse(notMapped.stdout).error).toBe("workspace_not_mapped");

    process.env.IX_STRICT_TARGETS = "1";
    try {
      expect(ix(env, co, ["callers", "clamp", "--format", "json"], true).status).toBe(2);
      process.env.IX_LEGACY_EXIT_CODES = "1";
      expect(ix(env, co, ["callers", "clamp", "--format", "json"], true).status).toBe(1);
    } finally {
      delete process.env.IX_STRICT_TARGETS;
      delete process.env.IX_LEGACY_EXIT_CODES;
    }
  });

  it("--all answers every candidate, and several targets answer in one call", () => {
    const co = checkout("polyglot");
    map(env, co);

    const all = JSON.parse(ix(env, co, ["callers", "clamp", "--all", "--format", "json"]).stdout);
    expect(all.resolutionMode).toBe("all");
    expect(all.candidates.map((c: { path: string }) => c.path).sort()).toEqual(["app/utils.py", "web/src/math.ts"]);
    expect(all.results.length).toBeGreaterThan(0);
    // Each candidate keeps the number --pick gives it in the ambiguity list,
    // the same list whether it is the answer's notice or the --strict error.
    const answered = JSON.parse(ix(env, co, ["callers", "clamp", "--format", "json"]).stdout);
    const listed = answered.resolutionNotices.find((n: { code: string }) => n.code === "ambiguous_target").candidates;
    const strict = JSON.parse(ix(env, co, ["callers", "clamp", "--strict", "--format", "json"], true).stdout).candidates;
    expect(listed.map((l: { id: string }) => l.id)).toEqual(strict.map((l: { id: string }) => l.id));
    for (const c of all.candidates) {
      expect(listed.find((l: { rank: number }) => l.rank === c.n)).toMatchObject({ id: c.id });
    }
    for (const row of all.results) expect(all.candidates.map((c: { n: number }) => c.n)).toContain(row.candidate);

    const many = ix(env, co, ["locate", "slugify", "clamp", "definitelyNotAName", "--format", "json"], true);
    expect(many.status).toBe(3);
    // The ambiguous `clamp` is answered for its top candidate; the miss keeps exit 3.
    expect(JSON.parse(many.stdout).targets.map((t: { exitCode: number }) => t.exitCode)).toEqual([0, 0, 3]);
  });
});

// Python callers through imports (fixtures/pyimports): app/main.py reaches
// pkg/sub/mod.py by an absolute import, an aliased module import and a typed
// receiver inside a method, and pkg/__init__.py by a package import.
// other/mod.py defines the same names; only other/use.py, which imports it,
// calls into it.
describe("python callers through imports", () => {
  type Row = { name?: string; path?: string };
  const callers = (co: Checkout, symbol: string, path: string): { resultSource: string; results: Row[] } =>
    JSON.parse(ix(env, co, ["callers", symbol, "--path", path, "--format", "json"]).stdout);

  it("answers from the graph for the imported module, the package and a typed receiver", () => {
    const co = checkout("pyimports");
    map(env, co);

    const load = callers(co, "load", "pkg/sub/mod.py");
    expect(load.resultSource).toBe("graph");
    expect(load.results.map((r) => r.name)).toEqual(expect.arrayContaining(["read_alias", "read_config"]));
    expect(load.results.every((r) => r.path === "app/main.py")).toBe(true);

    const where = callers(co, "where", "pkg/sub/mod.py");
    expect(where.resultSource).toBe("graph");
    expect(where.results.map((r) => r.name)).toContain("run");

    const entry = callers(co, "entry", "pkg/__init__.py");
    expect(entry.resultSource).toBe("graph");
    expect(entry.results.map((r) => r.name)).toContain("run");

    // The same-named module has exactly one caller, other/use.py, which
    // imports it: answered from the graph, with nothing from app/main.py.
    const other = callers(co, "load", "other/mod.py");
    expect(other.resultSource).toBe("graph");
    expect(other.results.map((r) => `${r.name}@${r.path}`)).toEqual(["read_other@other/use.py"]);
  });
});

// The lean issue view's "used in" line (fixtures/polyglot). The two named
// symbols are defined in DIFFERENT files -- formatPercent in web/src/format.ts,
// multiply in web/src/math.ts -- because the view keeps one start per file:
// two names from format.ts would leave the second with no start, and the
// batched read below would only ever carry one id. Both lines come from ONE
// /v1/context request with both ids in its node slice. Each symbol's line is
// checked against what `ix callers` (/v1/expand, one id at a time) says, so a
// backend that ignored the second id, or trimmed one id's neighbours, fails
// here, and a failure says whether the graph lacks the edge or the batched
// read does. multiply is also called from format.ts, the FIRST symbol's own
// file: that is excluded for formatPercent only, never for multiply.
describe("lean issue view: where the named symbols are used", () => {
  it("lists the files outside each symbol's own that call it, for both symbols from one request", () => {
    const co = checkout("polyglot");
    map(env, co);
    const issue = join(co.dir, "..", "issue.md");
    writeFileSync(issue, "The tax line is wrong: `formatPercent` rounds 0.085 down, because `multiply` loses precision on fractional cents.\n");

    // Per symbol, the files `ix callers` finds outside the symbol's own file.
    const callerFiles = (symbol: string, own: string): string[] => {
      const out = JSON.parse(ix(env, co, ["callers", symbol, "--format", "json"]).stdout) as {
        resultSource: string; results: Array<{ path?: string }>;
      };
      expect(out.resultSource).toBe("graph");
      return [...new Set(out.results.flatMap((r) => (r.path && r.path !== own ? [r.path] : [])))].sort();
    };
    const percentCallers = callerFiles("formatPercent", "web/src/format.ts");
    const multiplyCallers = callerFiles("multiply", "web/src/math.ts");
    expect(percentCallers).toContain("web/src/index.ts");
    expect(multiplyCallers).toEqual(expect.arrayContaining(["web/src/cart.ts", "web/src/format.ts"]));

    const lean = JSON.parse(ix(env, co, ["context", "--from-issue", issue, "--lean", "--format", "json"]).stdout) as {
      kind: string; confidence: string;
      startingPoints: Array<{ name: string; path: string; usedIn?: { files: string[]; total: number } }>;
    };
    expect(lean.kind).toBe("issue_lean");
    expect(lean.confidence).toBe("high");
    expect(lean.startingPoints.map((s) => `${s.name}@${s.path}`)).toEqual([
      "formatPercent@web/src/format.ts",
      "multiply@web/src/math.ts",
    ]);
    const byName = new Map(lean.startingPoints.map((s) => [s.name, s]));
    const percent = byName.get("formatPercent")?.usedIn;
    const mult = byName.get("multiply")?.usedIn;
    // Every file `ix callers` names is in the batched answer, for each id.
    expect(percent?.files).toEqual(expect.arrayContaining(percentCallers));
    expect(mult?.files).toEqual(expect.arrayContaining(multiplyCallers));
    expect(percent?.files).not.toContain("web/src/format.ts");
    expect(mult?.files).toContain("web/src/format.ts");
    for (const s of lean.startingPoints) expect(s.usedIn?.files ?? []).not.toContain(s.path);

    const text = ix(env, co, ["context", "--from-issue", issue, "--lean"]).stdout;
    expect(text).toMatch(/\n {4}used in: .*web\/src\/index\.ts/);
    expect(text).toMatch(/\n {4}used in: .*web\/src\/cart\.ts/);
  });
});

describe("an extractor upgrade over a real backend (IN-20)", () => {
  // The orphan sweep decides ownership from what POST /v1/nodes returns
  // (provenance.sourceUri, attrs.external, deletedRev). The unit suite proves
  // it against a hand-written fake; this proves the real route's answer.
  const uuidOf = (text: string): string => {
    const h = createHash("sha256").update(text).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };

  it("retires a node the previous extractor wrote and the current one does not, and keeps an external one", async () => {
    const co = checkout("polyglot");
    const fresh = await freshSignature(env, co);
    map(env, co);

    // What the previous extractor left for app/pricing.py at its current
    // bytes: a stored patch, under that extractor's patch id, upserting a
    // node the current extractor does not write, an external package node and
    // an edge between them. Committed through the bulk route, as the CLI does.
    const [, patchBuilder] = await loadIngestionModules();
    const previous = (patchBuilder as unknown as { PREVIOUS_EXTRACTORS: string[] }).PREVIOUS_EXTRACTORS[0]!;
    const file = "app/pricing.py";
    const hash = createHash("sha256").update(readFileSync(join(co.dir, file))).digest("hex");
    const ws = workspaceId(co);
    const ghost = uuidOf(`e2e-ghost-${ws}`);
    const external = uuidOf(`e2e-ghost-external-${ws}`);
    const client = new IxClient(env.endpoint);
    await client.commitPatchBulk([{
      patchId: patchBuilder.sourcePatchIdCandidates(file, hash, ws)[1]!,
      actor: "ix-e2e",
      timestamp: new Date().toISOString(),
      baseRev: 0,
      source: { uri: file, sourceHash: hash, extractor: previous, sourceType: "code", workspaceId: ws },
      ops: [
        { type: "UpsertNode", id: ghost, kind: "function", name: "e2e_ghost", attrs: {} },
        { type: "UpsertNode", id: external, kind: "module", name: "e2e-ghost-external", attrs: { external: true } },
        { type: "UpsertEdge", id: uuidOf(`e2e-ghost-edge-${ws}`), src: ghost, dst: external, predicate: "CALLS", attrs: {} },
      ],
      replaces: [],
      intent: "e2e: a previous extractor's output",
    }]);
    const before = await client.nodes([ghost, external], "full");
    expect(before.nodes.map((n) => n.id).sort()).toEqual([ghost, external].sort());
    // The fields the sweep reads, as the real route names them.
    const ghostNode = before.nodes.find((n) => n.id === ghost)!;
    expect((ghostNode.provenance as { sourceUri?: string }).sourceUri).toBe(file);
    expect((before.nodes.find((n) => n.id === external)!.attrs as { external?: boolean }).external).toBe(true);

    // The baseline says the workspace was last mapped by the previous extractor.
    const baselineFile = readdirSync(co.ixHome).find((f) => f.startsWith("ingest_mtimes_"));
    expect(baselineFile).toBeDefined();
    const baselinePath = join(co.ixHome, baselineFile!);
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as { extractor?: string };
    baseline.extractor = previous;
    writeFileSync(baselinePath, JSON.stringify(baseline));

    const res = map(env, co);
    expect(res.stderr).not.toContain("[orphans kept]");

    const after = await client.nodes([ghost, external], "full");
    expect(after.missing).toContain(ghost);
    expect(after.nodes.map((n) => n.id)).toEqual([external]);
    // Everything else, the ghost's edge included, matches a fresh ingest.
    const actual = await signature(env, co);
    expectSameGraph(
      "extractor upgrade retires the dropped node",
      { nodes: actual.nodes.filter((line) => !line.includes("e2e-ghost-external")), edges: actual.edges },
      fresh,
    );
  });

  it("retires the orphan of a file whose patch at the current extractor already landed without the delete", async () => {
    const co = checkout("polyglot");
    const fresh = await freshSignature(env, co);
    const [, patchBuilder] = await loadIngestionModules();
    const previous = (patchBuilder as unknown as { PREVIOUS_EXTRACTORS: string[] }).PREVIOUS_EXTRACTORS[0]!;
    const file = "app/pricing.py";
    const hash = createHash("sha256").update(readFileSync(join(co.dir, file))).digest("hex");
    map(env, co);
    const ws = workspaceId(co);
    const ghost = uuidOf(`e2e-precommitted-ghost-${ws}`);
    const client = new IxClient(env.endpoint);

    // The previous extractor's output, then a forced ingest of the file at
    // the current extractor that commits it again under its deterministic
    // patch id with no sweep: the current patch is the head and the ghost is
    // still live.
    await client.commitPatchBulk([{
      patchId: patchBuilder.sourcePatchIdCandidates(file, hash, ws)[1]!,
      actor: "ix-e2e",
      timestamp: new Date().toISOString(),
      baseRev: 0,
      source: { uri: file, sourceHash: hash, extractor: previous, sourceType: "code", workspaceId: ws },
      ops: [{ type: "UpsertNode", id: ghost, kind: "function", name: "e2e_precommitted_ghost", attrs: {} }],
      replaces: [],
      intent: "e2e: a previous extractor's output",
    }]);
    ix(env, co, ["ingest", "--path", join(co.dir, file), "--force"]);
    expect((await client.nodes([ghost], "full")).nodes.map((n) => n.id)).toEqual([ghost]);

    // The baseline says the previous extractor: the next map is an extractor
    // change, not a repair. Its delete for app/pricing.py must not go under
    // the patch id the backend already holds, or it is answered Idempotent.
    const baselineFile = readdirSync(co.ixHome).find((f) => f.startsWith("ingest_mtimes_"));
    const baselinePath = join(co.ixHome, baselineFile!);
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as { extractor?: string };
    baseline.extractor = previous;
    writeFileSync(baselinePath, JSON.stringify(baseline));
    const res = map(env, co);
    expect(res.stderr).not.toContain("[orphans kept]");

    expect((await client.nodes([ghost], "full")).missing).toContain(ghost);
    // The forced ingest wrote chunk nodes a map does not; everything else
    // matches a fresh map.
    const actual = await signature(env, co);
    const noChunks = (sig: typeof actual) => ({ nodes: sig.nodes.filter((line) => !line.startsWith("chunk|")), edges: sig.edges });
    expectSameGraph("a precommitted file's orphan is retired", noChunks(actual), noChunks(fresh));
  });
});

// `ix impact <file>` adds the files its git history changed with it (W3/W9):
// where a change follows that no call or import leads to.
describe("impact: what a file changes with", () => {
  it("lists the files changed in the same commits, from the checkout's history", () => {
    const co = checkout("polyglot");
    for (const n of [1, 2]) {
      edit(co, "web/src/format.ts", (t) => `${t}\n// change ${n}\n`);
      edit(co, "web/src/math.ts", (t) => `${t}\n// change ${n}\n`);
      git(co.dir, "commit", "-qam", `paired change ${n}`);
    }
    map(env, co);
    const out = JSON.parse(ix(env, co, ["impact", "web/src/format.ts", "--format", "json"]).stdout) as {
      changesWith?: Array<{ path: string; commits: number }>;
    };
    // The fixture's own first commit holds both files too: at least the two paired commits.
    const math = out.changesWith?.find((p) => p.path === "web/src/math.ts");
    expect(math?.commits).toBeGreaterThanOrEqual(2);
  });
});

// W8.1: a gRPC service shared by two repositories -- the server's, and a
// client that vendors its .proto -- is one service. Each repository is mapped
// on its own (a solo ingest, so the stitcher runs); the second map's stitch
// joins on `proto:<package>.<Service>` and links the two declarations, in both
// directions, while a vendored grpc.health proto links nothing.
describe("gRPC services across repositories", () => {
  const proto = (rpcs: string[]) => [
    'syntax = "proto3";', "package ix.e2e.graphstore.v1;", "",
    "service GraphWriter {", ...rpcs.map((r) => `  rpc ${r}(${r}Request) returns (${r}Response);`), "}",
    ...rpcs.flatMap((r) => [`message ${r}Request { string path = 1; }`, `message ${r}Response { repeated string paths = 1; }`]), "",
  ].join("\n");
  const health = ['syntax = "proto3";', "package grpc.health.v1;", "service Health {", "  rpc Check(Req) returns (Res);", "}",
    "message Req { string service = 1; }", "message Res { int32 status = 1; }", ""].join("\n");
  const repo = (name: string, files: Record<string, string>): string => {
    const dir = join(mkdtempSync(join(tmpdir(), "ix-e2e-src-")), name);
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    return dir;
  };

  it("links each repository's declaration of a service to the other's", async () => {
    const server = checkout(repo("gateway", {
      "go/proto/graphstore.proto": proto(["Write", "LookupSourcePaths"]),
      "go/proto/health.proto": health,
      "go/server/server.go": "package server\n\nfunc Serve() int { return 1 }\n",
    }));
    const client = checkout(repo("platform", {
      "shared/proto/graphstore.proto": proto(["Write"]),
      "shared/proto/health.proto": health,
      "src/client.ts": "export function connect(): number { return 1; }\n",
    }));
    map(env, server);
    map(env, client);

    const [, patchBuilder] = await loadIngestionModules();
    const nodeId = (patchBuilder as unknown as { symbolNodeId: (ws: string, path: string, qk: string) => string }).symbolNodeId;
    const serverSvc = nodeId(workspaceId(server), "go/proto/graphstore.proto", "GraphWriter");
    const clientSvc = nodeId(workspaceId(client), "shared/proto/graphstore.proto", "GraphWriter");
    const ixClient = new IxClient(env.endpoint);
    const linked = async (from: string, to: string): Promise<boolean> => {
      const out = await ixClient.expand(from, { direction: "both", predicates: ["IMPORTS"] });
      return out.edges.some((e) => (e.src === from && e.dst === to) || (e.src === to && e.dst === from));
    };
    expect(await linked(serverSvc, clientSvc), "server's service -> client's copy").toBe(true);
    expect(await linked(clientSvc, serverSvc), "client's copy -> server's service").toBe(true);

    const serverHealth = nodeId(workspaceId(server), "go/proto/health.proto", "Health");
    const clientHealth = nodeId(workspaceId(client), "shared/proto/health.proto", "Health");
    expect(await linked(serverHealth, clientHealth), "shared infrastructure protos are never linked").toBe(false);
  });
});

describe("impact on a .proto: the same service in other repositories", () => {
  it("names the other repository's copy and what changed with it there", async () => {
    const svc = ['syntax = "proto3";', "package ix.e2e.peer.v1;", "service Ledger {", "  rpc Expire(Req) returns (Res);", "}",
      "message Req { string id = 1; }", "message Res { int32 n = 1; }", ""].join("\n");
    const mk = (name: string, files: Record<string, string>): string => {
      const dir = join(mkdtempSync(join(tmpdir(), "ix-e2e-src-")), name);
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        writeFileSync(join(dir, rel), text);
      }
      return dir;
    };
    // Enough files in more than one directory for the map to form regions.
    const server = checkout(mk("ledger-server", {
      "proto/ledger.proto": svc,
      "cmd/server/main.go": "package main\n\nimport \"example.com/ledger/internal/ledger\"\n\nfunc main() { ledger.Serve() }\n",
      "internal/ledger/serve.go": "package ledger\n\nfunc Serve() int { return expire(1) }\n",
      "internal/ledger/expire.go": "package ledger\n\nfunc expire(n int) int { return n - 1 }\n",
    }));
    const clientCo = checkout(mk("ledger-client", {
      "shared/proto/ledger.proto": svc,
      "src/LedgerClient.ts": "export function expire(id: string): string { return id; }\n",
      "src/BudgetStore.ts": "import { expire } from \"./LedgerClient\";\nexport function settle(id: string): string { return expire(id); }\n",
      "src/app/main.ts": "import { settle } from \"../BudgetStore\";\nexport function run(): string { return settle(\"a\"); }\n",
    }));
    // One machine, one IX_HOME: both workspaces registered side by side.
    const client: Checkout = { dir: clientCo.dir, ixHome: server.ixHome };
    for (const n of [1, 2]) {
      edit(client, "shared/proto/ledger.proto", (t) => `${t}// rev ${n}\n`);
      edit(client, "src/LedgerClient.ts", (t) => `${t}// rev ${n}\n`);
      git(client.dir, "commit", "-qam", `ledger change ${n}`);
    }
    map(env, server);
    map(env, client);
    const out = JSON.parse(ix(env, server, ["impact", "proto/ledger.proto", "--format", "json"]).stdout) as {
      otherRepos?: Array<{ via: string; path: string; root?: string; changesWith?: Array<{ path: string; commits: number }> }>;
    };
    const peer = out.otherRepos?.find((p) => p.path === "shared/proto/ledger.proto");
    expect(peer?.via).toBe("proto:ix.e2e.peer.v1.Ledger");
    expect(peer?.root).toBe(client.dir);
    // The fixture's first commit holds both files too: at least the two paired commits.
    expect(peer?.changesWith?.find((c) => c.path === "src/LedgerClient.ts")?.commits).toBeGreaterThanOrEqual(2);
  });
});
