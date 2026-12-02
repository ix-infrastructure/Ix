# brief-eval

Offline precision of a deterministic task brief: no LLM, no backend. For each
enterprise-bench locate task, the ticket is planned at its base commit with the
CLI's own `planIssue` (a regex definition search stands in for the graph), and
each file signal a brief could list is scored against the files the merged PR
changed.

```
npm run build   # eval.mjs imports dist/cli/explain/issue.js
node scripts/brief-eval/eval.mjs --tasks ~/src/ebench-data/tasks --repos ~/src/ebench-repos --set dev --out rows.jsonl
```

Signals: confident starts (`issueConfidence`), paths the ticket names, BM25
over source files, the repository's history (BM25 of the ticket's title over
earlier commit subjects, each similar commit voting for the files it changed),
and reciprocal-rank fusion of BM25 and history after the starts.

Dev split, 2026-12-01 (n=75: Ix-pro 19, db-gateway 56):

| signal | Ix-pro | db-gateway |
|---|---|---|
| named paths: tasks / precision | 4 / 0.88 | 2 / 1.00 |
| confident starts: tasks / precision | 14 / 0.58 | 10 / 0.47 |
| BM25 P@3, R@5, R@10 | 0.47, 0.67, 0.81 | 0.36, 0.41, 0.51 |
| history P@3, R@5, R@10 | 0.46, 0.66, 0.79 | 0.10, 0.19, 0.34 |
| starts + fused P@1, P@3, R@5, R@10 | 0.68, 0.54, 0.77, 0.97 | 0.45, 0.23, 0.28, 0.41 |

A brief lists a file only above precision@3 0.6, so today only paths the ticket
names qualify everywhere. The test split is scored once, for the final
configuration (`--final yes-once`).
