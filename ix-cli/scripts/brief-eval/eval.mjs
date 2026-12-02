// Copyright 2026 Ix Infrastructure Inc.

// How precise a deterministic brief can be, offline, with no LLM: for each
// enterprise-bench locate task, plan the ticket at its base commit (the same
// planIssue the CLI runs, with a regex definition search standing in for the
// graph) and score what a brief would emit against the files the merged PR
// changed.
//
//   node eval.mjs --tasks ~/src/ebench-data/tasks --repos ~/src/ebench-repos --set dev [--out rows.jsonl]
//
// Per task: whether the plan is confident; precision of its confident starts;
// precision@k and recall@k of BM25; and the same for "starts, then BM25" -- the
// order a brief would list files in.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { bm25Tokens, issueConfidence, isSourcePath, planIssue } from "../../dist/cli/explain/issue.js";
import { defSearch } from "../ranking-eval/defs.mjs";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]);
  return acc;
}, []));
const TASKS = args.tasks;
const REPOS = args.repos;
const set = args.set ?? "dev";
if (set === "test" && args.final !== "yes-once") { console.error("test split: pass --final yes-once"); process.exit(2); }
const split = JSON.parse(readFileSync(join(TASKS, "split-locate.json"), "utf8"));

function corpus(repoDir, commit) {
  const listing = execFileSync("git", ["ls-tree", "-r", "-z", "--long", commit], { cwd: repoDir, encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\0").filter(Boolean);
  const files = [], wanted = [];
  for (const row of listing) {
    const tab = row.indexOf("\t");
    const [, type, oid, size] = row.slice(0, tab).trim().split(/\s+/);
    const path = row.slice(tab + 1);
    if (type !== "blob") continue;
    files.push(path);
    if (isSourcePath(path) && Number(size) <= 256 * 1024) wanted.push({ path, oid });
  }
  const texts = new Map();
  if (wanted.length) {
    const out = spawnSync("git", ["cat-file", "--batch"], { cwd: repoDir, input: wanted.map((w) => w.oid).join("\n") + "\n", maxBuffer: 2 ** 31 }).stdout;
    let pos = 0;
    for (const w of wanted) {
      const nl = out.indexOf(10, pos);
      const len = Number(out.toString("utf8", pos, nl).split(" ")[2]);
      texts.set(w.path, out.toString("utf8", nl + 1, nl + 1 + len));
      pos = nl + 1 + len + 1;
    }
  }
  const grep = (needle) => {
    const hits = [];
    for (const [path, text] of texts) {
      if (!text.includes(needle)) continue;
      for (const line of text.split("\n")) if (line.includes(needle)) { hits.push({ path, line }); break; }
    }
    return hits;
  };
  return { files: () => files, read: (p) => texts.get(p), grep };
}

/**
 * The repository's own history as a ranker: commits before `base`, each a
 * message and the files it changed. A ticket that reads like earlier commits
 * points at the files those commits changed. BM25 over messages, top K
 * commits, each voting its score for its (still existing, source) files.
 */
function history(repoDir, base, limit = 3000) {
  const out = execFileSync("git", ["log", "--no-merges", `-n${limit}`, "--name-only", "--format=%x00%H%x01%B%x02", base],
    { cwd: repoDir, encoding: "utf8", maxBuffer: 1 << 28 });
  return out.split("\0").filter(Boolean).map((chunk) => {
    const [head, rest = ""] = chunk.split("\x02");
    const msg = head.split("\x01")[1] ?? "";
    return { tokens: bm25Tokens(msg), files: rest.split("\n").map((l) => l.trim()).filter(Boolean) };
  }).filter((c) => c.files.length > 0 && c.files.length <= 40);
}

function historyRank(commits, ticket, exists, K = 25) {
  const N = commits.length;
  const df = new Map();
  for (const c of commits) for (const t of new Set(c.tokens)) df.set(t, (df.get(t) ?? 0) + 1);
  const avg = commits.reduce((n, c) => n + c.tokens.length, 0) / Math.max(1, N);
  const q = [...new Set(bm25Tokens(ticket))];
  const scored = commits.map((c) => {
    const tf = new Map(); for (const t of c.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    let s = 0;
    for (const t of q) {
      const f = tf.get(t); if (!f) continue;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      s += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * c.tokens.length / avg));
    }
    return { c, s };
  }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, K);
  const vote = new Map();
  for (const { c, s } of scored) for (const f of c.files) if (exists(f)) vote.set(f, (vote.get(f) ?? 0) + s / Math.sqrt(c.files.length));
  return [...vote.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f);
}

/** Reciprocal rank fusion of ranked lists. */
function fuse(lists, k = 20) {
  const score = new Map();
  for (const [list, w] of lists) list.forEach((f, i) => score.set(f, (score.get(f) ?? 0) + w / (k + i + 1)));
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f);
}

const prec = (list, gold) => (list.length === 0 ? undefined : list.filter((f) => gold.includes(f)).length / list.length);
const rec = (list, gold) => gold.filter((g) => list.includes(g)).length / gold.length;
const rows = [];
for (const [repo, sets] of Object.entries(split)) {
  const ids = new Set(sets[set]);
  const tasks = readFileSync(join(TASKS, `${repo}.locate.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter((t) => ids.has(t.id));
  for (const t of tasks) {
    const r = corpus(join(REPOS, repo), t.base);
    const gold = t.truth_files.filter((f) => r.files().includes(f));
    if (gold.length === 0) continue;
    const plan = await planIssue(t.ticket, { repo: r, search: defSearch(r, r.files().filter((f) => r.read(f) !== undefined)) });
    const conf = issueConfidence(plan);
    const starts = [...new Set(conf.starts.map((s) => s.path))];
    const bm25 = plan.bm25.map((h) => h.path).filter((p) => plan.sourcePaths?.has(p) ?? true);
    const merged = [...new Set([...starts, ...bm25])];
    const source = (p) => r.read(p) !== undefined && (plan.sourcePaths?.has(p) ?? true);
    const tracked = new Set(r.files());
    const GEN = /(\.pb\.go|_pb2\.py|\.lock|-lock\.json|\.sum|\.min\.js|\.snap)$|(^|\/)(vendor|node_modules|dist)\//;
    const commits = history(join(REPOS, repo), t.base);
    const histOk = (p) => tracked.has(p) && !GEN.test(p);
    // Commit subjects are short: the ticket's title is the comparable text; its body is mostly noise to them.
    const hist = historyRank(commits, t.ticket.split("\n")[0], histOk);
    const fused = [...new Set([...starts, ...fuse([[bm25, 1], [hist, 1]])])];
    const named = [...new Set(plan.starts.filter((s) => s.via === "path in issue").map((s) => s.path))];
    rows.push({
      id: t.id, repo, gold: gold.length, confident: conf.confident, starts: starts.length,
      startPrec: prec(starts, gold), named: named.length, namedPrec: prec(named, gold),
      bm25P3: prec(bm25.slice(0, 3), gold), bm25R5: rec(bm25.slice(0, 5), gold),
      mergedP3: prec(merged.slice(0, 3), gold), mergedR5: rec(merged.slice(0, 5), gold), mergedR10: rec(merged.slice(0, 10), gold),
      histP3: prec(hist.slice(0, 3), gold), histR5: rec(hist.slice(0, 5), gold), histR10: rec(hist.slice(0, 10), gold),
      fusedP3: prec(fused.slice(0, 3), gold), fusedP1: prec(fused.slice(0, 1), gold), fusedR5: rec(fused.slice(0, 5), gold), fusedR10: rec(fused.slice(0, 10), gold),
      startsList: starts, goldList: gold, fusedTop: fused.slice(0, 5),
    });
    process.stderr.write(".");
  }
}
process.stderr.write("\n");
if (args.out) writeFileSync(args.out, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
const mean = (xs) => { const v = xs.filter((x) => x !== undefined); return v.length ? (v.reduce((a, b) => a + b, 0) / v.length).toFixed(3) : "-"; };
for (const repo of [...new Set(rows.map((r) => r.repo)), "ALL"]) {
  const rs = rows.filter((r) => repo === "ALL" || r.repo === repo);
  const c = rs.filter((r) => r.confident);
  console.log(`${repo} n=${rs.length} confident=${c.length} startPrec(conf)=${mean(c.map((r) => r.startPrec))} `
    + `named=${rs.filter((r) => r.named > 0).length} namedPrec=${mean(rs.map((r) => r.namedPrec))} `
    + `bm25P@3=${mean(rs.map((r) => r.bm25P3))} bm25R@5=${mean(rs.map((r) => r.bm25R5))} `
    + `mergedP@3=${mean(rs.map((r) => r.mergedP3))} mergedR@5=${mean(rs.map((r) => r.mergedR5))} mergedR@10=${mean(rs.map((r) => r.mergedR10))}\n   `
    + `histP@3=${mean(rs.map((r) => r.histP3))} histR@5=${mean(rs.map((r) => r.histR5))} histR@10=${mean(rs.map((r) => r.histR10))} `
    + `fusedP@1=${mean(rs.map((r) => r.fusedP1))} fusedP@3=${mean(rs.map((r) => r.fusedP3))} fusedR@5=${mean(rs.map((r) => r.fusedR5))} fusedR@10=${mean(rs.map((r) => r.fusedR10))}`);
}
