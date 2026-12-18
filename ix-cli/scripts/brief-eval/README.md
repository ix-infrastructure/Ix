# brief-eval

Offline precision of a deterministic task brief: no LLM, no backend. For each
locate task in a task set, the ticket is planned at its base commit with the
CLI's own `planIssue` (a regex definition search stands in for the graph), and
each file signal a brief could list is scored against the files the merged PR
changed.

```
npm run build   # eval.mjs imports dist/cli/explain/issue.js
node scripts/brief-eval/eval.mjs --tasks <task-dir> --repos <repos-dir> --set dev --out rows.jsonl
```

Signals: confident starts (`issueConfidence`), paths the ticket names, BM25
over source files, the repository's history (BM25 of the ticket's title over
earlier commit subjects, each similar commit voting for the files it changed),
and reciprocal-rank fusion of BM25 and history after the starts.

`<task-dir>` holds `split-locate.json` and the task files; `<repos-dir>` holds
a clone of each task's repository. The test split is scored once, for the final
configuration (`--final yes-once`).
