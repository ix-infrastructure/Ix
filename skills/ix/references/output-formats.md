# Output Formats & Pro Features

## Output formats

Query commands accept `--format text|json|llm`:

- **`--format llm`** — use when reading the result yourself. Token-minimal,
  newline-delimited (`key=value`, one record per line). Smallest output; on
  `ix context` it is roughly a ninth of the same answer in `json`.
- **`--format json`** — use when chaining results between commands or pulling a
  specific field out of a response.
- **`--format text`** — human-oriented tables and trees.

### What an `llm` row already tells you

Each row carries the location you would otherwise grep or re-read for:

- `search` rows: `path=` and `lines=` (e.g. `lines=320-340`). An empty search
  ends in a `hint` record — search matches one identifier, so search a single
  word, or use `ix text` for a phrase. Once the definition of the term is
  listed, rows that only import that name are folded away, and a `diagnostic
  code=imports_folded` record says how many (`--quiet` drops it); list them
  with `ix imported-by <term>`.
- `callers`, `callees`, `imports`, `imported-by` rows: `site=` is the call or
  import itself, with `snippet=` (the line) and `also=` (more sites in the
  same scope); `path=`/`lines=` are where the other entity is defined. A site
  in the row's own file (`callers`, `imported-by`) is just the line
  (`site=64`, in `path=`); one in another file (`callees`, `imports`) is
  `site=path:line`.
  On a Java method, `callers` also lists callers through a superclass or
  interface after the direct ones, each ending `via=<Supertype>.<method>`
  (json: `via`).
- `overrides` rows: `override name=... relation=... owner=<Type> path=...
  lines=... depth=<n>`, where `relation` is `overrides` or `implements` (a
  base declaration), `overridden_by` (below the target) or `sibling` (another
  implementation of a root's method, `via=<Root>.<method>`). The header's
  `root=` is the farthest declaring supertype; `roots=` lists every top one
  when there are several (two interfaces, or a class and an interface).
- `read`: every source line is `<line number><TAB><source>`, after a
  `content lines=<n> numbered=true` record — cite and edit by those numbers.
- `text`: `match path=... line=... snippet=...`.

Ids appear only where two rows would otherwise read the same (same name, kind
and path); pass one back as the symbol to pick that row. `--fields id` prints
them everywhere.

A `diagnostic code=map_stale` record (json: `map_stale: true`, with
`regions_as_of: {map_rev, file_count}` when known) on `ix overview`,
`subsystems`, `locate`, `impact`, `explain` or `map` means the architecture
map was not recomputed after the latest edits: system paths and regions are
the last map's. The answer is still usable; run `ix map --remap` when the
hierarchy itself matters. A fresh map adds neither.

### Setting it once

Resolution is: the flag, then `IX_FORMAT`, then `format` in `~/.ix/config.yaml`
(`ix config set format llm`), then `text`. Set the env var or the config key and
stop passing the flag; an explicit `--format` still wins on the call that needs
something else. `ix config show` reports when `IX_FORMAT` is overriding the
stored value.

A command that does not implement the configured format keeps its own default
rather than being handed one it cannot render — `query` renders `text` and
`json` only, so `IX_FORMAT=llm` leaves it on `text`.
### JSON is compact unless a person is watching

`--format json` prints one line when stdout is not a terminal — a pipe, a
command substitution, an agent's tool result — and indents only when you are
reading it on screen. Indentation is whitespace a parser throws away, and it is
about a fifth of the payload. `--pretty` forces the indented shape anywhere.

### JSON compatibility

`--format json` is a public interface: plugins and scripts parse it. The rule:

- Fields are only added. A new field may appear in any answer, so ignore keys
  you do not know.
- A rename or a removal keeps the old field next to the new one for one
  deprecation period before the old field goes.

The shapes are TypeScript types in `ix-cli/src/cli/contracts/`, and a test pins
the keys each one prints. Covered so far: the shared miss records, `ix locate`,
`ix read` and `ix text` (a bare array of matches, no envelope). Their field
paths are also published as data (`contracts/fields.ts`), together with the
failure record (`error`, `message`, `dir`, `next`) and, for `ix locate a b`, the
`{ targets: [{ target, exitCode, ... }], summary }` grouping
(`contracts/envelope.ts`). The plugin contract check fails a plugin that reads
a field not listed there. The other
commands' json is not typed yet; the rule applies to it all the same.

**Misses share one envelope.** A target that resolves to nothing, or to several
entities when nothing is answered, prints a string `error` slug and a
`message`, with the exit code to match:

| `error` | Exit | Also carries |
|---|---|---|
| `unresolved_target` | 3 | `reason`, `files`, `suggestions`, `didYouMean`, `graph` when known; `targets` when the target was a list of alternatives |
| `ambiguous_target` | 2 | `candidates` (pick with `--pick <n>`), `total`, `truncated`, `diagnostics` |

`candidates` belongs to an ambiguity only; a miss lists near names in
`suggestions` and `didYouMean`. An ambiguity that was answered for its top
candidate (exit 0) is not an error: it is a `resolutionNotices` entry beside
the answer.

**Guessed answers carry notices.** When `ix locate` or `ix read` answers a name
that matched several entities (without `--strict`) or matched only fuzzily, the
answer (exit 0) adds `resolutionNotices`: one record per guess, with `code`
(`ambiguous_target` or `fuzzy_match`), `target`, `message`, `chosen`,
`candidates`, `total`, and `truncated` or `diagnostics` when they apply. A fuzzy
match also sets `resolutionMode: "fuzzy"`. These keys are part of the typed
answers and are pinned by the same test.

**An overloaded method is one target.** A name that is one method with several
overloads (Java) resolves to the first overload, exit 0 also under `--strict`,
with a `resolutionNotices` entry of `code: "overloaded_target"`. Its
`overloads` array lists every overload as `{ id, line, signature }`, the
resolved one first; `candidates` is the resolved row alone and `total` is 1,
since `--pick <n>` counts the method once. `answered` is how many overloads,
from the first, the answer is for. Commands that answer from edges (`callers`,
`callees`, `imports`, `imported-by`, `contains`, `depends`, `impact`, `trace`,
and the callers, callees and dependents of `explain`) answer for all of them
together (at most 16): rows are merged, counts are of the merged list, and a
one-hop row carries `overload` (`"put(String,int)"`, several joined by ` | `),
the overload it is an edge of. One overload calling another is the method
calling itself: no caller, callee or dependent row, no tree child. Commands that show the definition or are
seeded by one node (`read`, `locate`, `overview`, `context`, `history`,
`diff`, `overrides`) answer for the first alone: `answered: 1`. Pass one
overload's `id` as the target to answer for it alone; an id is always one
node and carries no notice. In any `candidates` list, a row that stands for an
overloaded method carries the same `overloads` array. llm prints `diagnostic
code=overloaded_target ... overloads=<n> answered=<n>` and one `overload
name=... line=... id=<full id>` record each, ending `answered=true` when the
answer is for the group. A class with several constructors is not an
overloaded name: no notice, no `overload` on its rows; `callees` and a
downstream `trace` of the class include what its later constructors call.

Two records predate the envelope and keep their shape for now:

- `ix locate --strict` on an ambiguous name puts the slug in `code`, not
  `error` (exit 2), beside locate's own `resolvedTarget: null`,
  `resolutionMode: "ambiguous"`, `systemPath` and `diagnostics`.
- `ix read` on an ambiguous file or symbol name exits 0 with `targetType:
  "ambiguous-file"` or `"ambiguous-symbol"` and its `candidates`, and no
  `error`.

Both stay as they are because some readers treat any string `error` as a
failure and would drop the candidates. Moving them is a deliberate change:
each gains `error: "ambiguous_target"` and `message`, and keeps `code` or
`targetType` for one deprecation period under the rule above.

### `ix impact` JSON

One object per target (under `--all`, one per candidate in `results`). Top-level
keys, each omitted when empty: `resolvedTarget`, `graph` (only on a degraded
graph), `depth`, `systemPath`, `riskSummary`, `riskLevel`, `riskCategory`,
`atRiskBehavior`, `nextStep`, `flowPropagation`, `summary`, then

- leaf targets (functions, methods, ...): `callerList`, `calleeList`,
  `propagationBuckets`;
- container targets (`class`, `module`, `file`, `object`, `trait`,
  `interface`): `topImpactedMembers`, `propagationBuckets`, `dependentList`, and for a file
  in a local git checkout `changesWith` (`{path, commits}`: files changed in the same
  commits, from git history; `IX_IMPACT_COCHANGE=0` turns it off);

then `decisions`, `tasks`, `bugs` (and `diagnostics` on containers).

Rows say where their entity is: `callerList[]`, `calleeList[]`,
`propagationBuckets[].members[]`, `topImpactedMembers[]` and `dependentList[]`
carry `path` (workspace-relative), `lineStart` and `lineEnd` next to `kind`
and `name`. A `file` row has `path` only; a field the graph does not know is
left out, never `null`. The span is the entity's own, not the line of the call.

`dependentList` is every direct importer and dependent of a container, each
once, importers first: `{ kind, name, path?, lineStart?, lineEnd?, via }`, with
`via: "importer"` for a node reached over `IMPORTS` and `via: "dependent"` for
one reached over `CALLS`/`REFERENCES` (a node reached both ways is an
`importer`). `summary.directImporters` and `summary.directDependents` count the
two expands before that dedup.

`summary.dependents` (llm: `dependents_total=` on the `counts` record) is the one
"how many things depend on this" number: distinct entities that call or reference
a leaf target, or that import, call or reference a container or call one of its
members, each counted once, the target and what is inside it left out. For a
container with more than 20 members it is a lower bound (member callers are read
from the first 20 members only). Use it
rather than adding or taking the max of the other counts, which overlap. The
definition is in `docs/llm-format.md` ("Dependents: the one count").

`--limit` cuts `topImpactedMembers` and the `llm` caller/callee rows only.
`callerList`, `calleeList` and `dependentList` are never cut;
`propagationBuckets[].members` lists the first five of each bucket's `count`.

### Commands that accept `--format` but route `llm` to `text`

The deprecated `query` takes `text|json` only. `diff --content` (verbatim hunks)
and `ingest` fall back to text without an error. `explain`, `read`, `status`,
`doctor` and `savings` **do** implement `llm` — that was the last prose
fallback, and `explain`'s records are about 55% smaller than the `json` people
used as a workaround.

### Commands with no `--format` at all

`config`, `init`, `reset`, `upgrade`, `view`, `watch`. (`ingest` does accept
`--format`, despite being an action command.)

## Pro features

Commands marked **[Pro]** require Ix Pro (server-side). The **Planning** and
**Workflows** sections of the CLI are entirely Pro-only — including `plan`,
`task`, `tasks`, and `workflow`. The old `ix plans` is now `ix plan list`.

If any Pro command prints `The '<name>' command requires Ix Pro.`, this install
does not have them — skip that step, do not retry it, and do not mention it
again for the rest of the session. Nothing outside those marks is Pro-gated.

To know in advance, without running a Pro command, read
`ix capabilities --format json`: `pro.available` is true when Ix Pro is
installed and its entry point resolves to a file that exists. It is not started to check, so a Pro
that then fails to initialize still reads `available`; the Pro command you
call next exits 1 with "could not initialize", which is the signal to stop
calling Pro commands (`ix doctor` / `ix upgrade` repair it). See
[flags.md](flags.md#ix-capabilities) for the full shape.

Pro-only surface: `plan`, `task`, `tasks`, `workflow`, `decide`,
`decisions`, `goal`, `truth`, `bug`, `briefing`.

### Semantic boundaries (Pro record types)

- **decision** — a choice between alternatives, with rationale. Use `ix decide`.
- **bug** — something broken, missing, or incorrect. Use `ix bug create`.
- **task/plan** — intended work and sequencing. Use `ix plan` / `ix plan task`.

## Confidence scores

Ix returns confidence scores with results. When data has low confidence:

- Mention the uncertainty to the user.
- Suggest re-running `ix map` to refresh the graph.
- Never present low-confidence data as established fact.
