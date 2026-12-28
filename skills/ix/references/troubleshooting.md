# Troubleshooting & Prerequisites

## Prerequisites

- **Node.js >= 22** — required by the `ix` CLI.
- **git** — used for workspace detection.
- **Docker + Docker Compose** — runs the local backend (the Ix Memory Layer on
  127.0.0.1:8090, and ArangoDB behind it with no host port). Docker Desktop
  must be running on macOS/Windows.
- **ripgrep** — powers `ix text`; optional but recommended (non-fatal if
  missing).

The bootstrap script (`scripts/bootstrap.sh` / `bootstrap.ps1`) checks and
installs these, then installs the `ix` CLI if missing.

## Backend not reachable

Most first-run problems are the backend not being up yet. Diagnose in order:

```bash
ix status          # is the backend reachable?
ix docker start    # start the backend (ArangoDB + memory layer)
ix doctor          # check system health — server, database, graph integrity
```

If a command reports `Ix backend not reachable`, run `ix docker start` and try
again.

## Common failure modes

| Symptom | Fix |
|---|---|
| `Ix backend not reachable` | `ix docker start`, wait, then `ix doctor` |
| `error code=backend_connection_dropped` from `ix verify` | A connection closed before a verify read completed. A large `--sample` fans out one read per file and node kind, so a busy backend can drop an in-flight response; a restarting backend or a proxy/port-forward drop looks the same. The endpoint is reachable, so this is not the `backend_unreachable` case. Reduce `--sample` (for example `ix verify --sample 200`), wait for the backend to finish, retry, then run `ix status` / `ix doctor` |
| `error code=local_token_required` | The backend requires a token this CLI did not send. On the local backend run `ix docker start --local-token` (gives it the CLI's stored token) or set `IX_TOKEN`. No token is ever sent to a backend on another host: forward its port to this machine and point `IX_ENDPOINT` at the loopback address. `ix doctor` reports it under "Backend token" |
| `error code=backend_contract_error` | The backend answered a lookup in a shape this CLI does not read (the message names the route and the field). The backend and the CLI are probably from different releases: run `ix doctor`, then `ix upgrade`. Retrying will not help |
| Docker daemon not running | Start Docker Desktop / the Docker service, then re-run bootstrap |
| `ix: command not found` | Re-run bootstrap (installs the CLI), or restart the shell so PATH picks up the wrapper |
| `The '<name>' command requires Ix Pro.` | Not installed — skip the step, do not retry or mention it again this session |
| `ix text` errors | Install ripgrep (brew/apt/dnf/choco) |
| `Compass UI not found` on `ix view` | Run `ix upgrade` to fetch Compass. Re-running the installer wipes the Compass assets, so bootstrap auto-restores them with `ix upgrade`; skip with `IX_SKIP_COMPASS=1` |
| Compass shows "Compass not connected to a codebase" | The scoped workspace has no graph — run `ix map .` from the repo root, then reload the tab |
| Slow or stale results | Re-run `ix map --silent` to refresh the graph |
| `error code=workspace_not_mapped` | The directory is in no registered workspace. Graph reads no longer fall back to the `default: true` workspace (an unrelated repo) or to every workspace on the backend. Run `ix map` in the repo (the error names the root it would map), or run from inside a mapped one |
| `graph status=degraded` / `classification=degraded` | The graph kept its nodes but lost its edges, so zero callers/members mean *unknown*, not none. Usually another checkout of the same repo was ingested into this backend later (Ix-memory#211). `ix map` and `ix ingest --force` do not repair it; `ix reset --workspace --yes --ingest` (this workspace only) does. It hollows the other checkout in turn until the backend fix ships |
| `verify graph=diverged` | Some files' stored nodes do not match a re-parse of the bytes on disk, though the graph claims those bytes: either the stored source hash equals the disk hash (nodes an earlier ingest left behind, or a lost write), or the last map could not apply the file (F-01: a revert the backend answered `Idempotent`; `ix status` shows it as `not_applied`, and verify gives `reason=replayed_not_applied`). `ix map` does not repair it; `ix reset --workspace --yes --ingest` (this workspace only) does. A file reported `state=stale` has a stored hash that is not the disk hash: usually an edit since the last map, which `ix map` fixes. If it is still stale after `ix map` (for example a revert the map did not record as not applied), rebuild as above. `ix verify` compares nodes only, not edges |
| `verify graph=stale` | No sampled file diverged, but at least one changed since the last ingest, so the sample cannot vouch for the graph (it is not `clean`). Run `ix map`, then `ix verify` again. If the same files stay stale after a map, treat it as `graph=diverged` above |
| Reads under one subdirectory find almost nothing, while the repo root answers | A stray workspace registered for that subdirectory, left by an older `ix ingest <subdir or file>`. `ix doctor` names it under "No stray nested workspaces" with the repair: `ix reset --workspace --yes` from inside it, then delete its entry from `config.yaml` |
| `Commits against <endpoint> kept failing` | Commits kept failing, so `ix map` gave up rather than sending one doomed request per file. Read the `Last error` line it prints — the CLI cannot tell the two causes apart, because the memory layer answers 500 for both. **A saturated database:** `ix doctor` still passes (it asks whether the backend is reachable and the graph consistent, and an ArangoDB too busy to begin a transaction is both), so check `docker stats` and `GET /_db/<db>/_api/query/current`, then re-map once it is idle. **Patches the backend will not accept:** the error names the patch or the field; re-map after fixing it, or `IX_COMMIT_FAILURE_LIMIT=0` to send the rest regardless. |

## Environment flags

- `IX_DEBUG=1` — full stack traces on any error.
- `IX_SKIP_INSTALL=1` — skip the CLI install step in bootstrap.
- `IX_SKIP_BACKEND=1` — skip starting/waiting for the backend in bootstrap.
- `IX_SKIP_MAP=1` — skip `ix map` in bootstrap.
- `IX_COMMIT_FAILURE_LIMIT=N` — consecutive failed commits before `ix map`
  stops sending more (default 5). `0` sends every patch regardless, which is
  the pre-#560 behaviour.
- `IX_GRAPH_HEALTH=0` — skip the graph-structure check `ix explain` / `ix context`
  run alongside their queries; `IX_GRAPH_HEALTH_TIMEOUT_MS` bounds it (default 2000).
- `IX_COMMIT_BASE_REV_RETRIES=N` — how many times a commit is re-sent after
  another writer (a second `ix map` on the same backend) moved the graph
  revision under it (default 8). Only a commit that loses every retry is
  counted as failed and left for the next run.
- `IX_PARSE_BUDGET_MS=N` — how long `ix map` / `ix ingest` may spend parsing
  one file (default 10000). A file that runs past it is skipped and named in
  the summary (`parseTimeouts` in `--format json`). It is not recorded as
  ingested: every later run tries it again, and `ix status` warns about it by
  name (`parseTimeouts` in `--format json`, `parse_timeouts` in `--format llm`)
  until a run gets it in. `0` turns the budget off.
- `IX_PARSE_WORKERS=N` — the most parse workers `ix map` / `ix ingest` starts
  (default 8, never more than the cores less one). Each loads every grammar,
  so a small edit starts one; raise it for a faster first map on a large machine.
- `IX_LEGACY_EXIT_CODES=1` — exit `1` for every failure, as before the graph
  commands split ambiguous (`2`), not found (`3`) and workspace not mapped (`4`)
  out of it. For an integration that compares the status against `1`.
- `IX_MISS_PROBE=0` — skip the bounded `rg -l` a graph command runs when a
  symbol is not in the graph (at most 5 seconds per command, all misses together), to say whether the name is in a file that was
  never indexed, in an indexed file as something the parser does not extract,
  or nowhere at all.
- `IX_PATCH_ACTOR=<actor>` — the `actor` on each graph patch `ix map` / `ix ingest`
  sends (default `ix/ingestion`; GitHub ingest uses `ix/github-ingest`). Set it
  empty (`IX_PATCH_ACTOR=`) for a backend that authenticates writers and stamps
  the verified principal itself; such a backend answers 403 `body actor ...
  conflicts with verified principal` to a non-empty actor that differs from it.
  Any other value is sent as the actor.

## Harness presence (hermetic reproduction)

The skill installer reads the explicit harness table in
`ix-cli/scripts/skill-harnesses.mjs` (claude, agents, codex, cursor — each
entry's skills directory verified against what that harness actually reads;
`ix mcp install` uses the separate MCP host registry in
`ix-cli/src/mcp/hosts.ts`). The helper's `--probe` emits one row per harness
with a `1`/`0` presence field and the detection source. When `TOOLSCAN_PATH`
is set, its discovery output is consumed as additive evidence for binaries
installed outside `PATH`; otherwise the embedded `PATH` and config-directory
probes decide.

Use these environment variables to reproduce the decision without using the
real user configuration:

| Variable | Scope | Purpose | Default |
|---|---|---|---|
| `TOOLSCAN_PATH` | helper and `ix mcp install` | An executable, script, or `dist/toolscan.mjs` to query. Opt-in only — the CLI never looks `toolscan` up on `PATH`, and it executes whatever this names, so point it only at a binary you trust. | Unset — no toolscan; embedded probes decide. |
| `HARNESS_HOME` | `skill-harnesses.mjs --probe` | Replaces Node's home directory when expanding `~` for config-directory presence checks. | `os.homedir()` |

A no-write local probe is:

```bash
HARNESS_HOME="$(mktemp -d)" \
  node ix-cli/scripts/skill-harnesses.mjs --probe
```

To include a local checkout or an npm-installed toolscan bundle:

```bash
TOOLSCAN_PATH=/path/to/toolscan/dist/toolscan.mjs \
  HARNESS_HOME="$(mktemp -d)" \
  node ix-cli/scripts/skill-harnesses.mjs --probe
```

To exercise the CLI surface against a fixture, restrict it with `--host` (an
unknown id fails loudly, so a renamed host cannot pass silently):

```bash
HOME="$(mktemp -d)" \
TOOLSCAN_PATH=/path/to/toolscan/dist/toolscan.mjs \
node ix-cli/dist/cli/main.js mcp install --host claude codex openclaw --dry-run --format json
```

The CI smoke job repeats this in a clean `node:22-bookworm` container with a
fake `toolscan` result naming only `claude`. The fake `claude` is installed at
`$HOME/.local/bin` — off PATH — so the job proves both directions of the seam:
presence decided by toolscan, and the off-PATH CLI invoked through the absolute
path toolscan reported. It asserts `claude` is present and `codex`/`agents`/
`cursor` are absent through the shell installer, and `claude` registers
(not a false conflict) plus `codex`/`openclaw` absent through `ix mcp install`;
the fake command and temporary home prevent host-machine state from making the
check pass accidentally.

## Re-mapping

The graph persists between sessions but goes stale as code changes. Re-run
`ix map --silent` from the repo root after every meaningful code change so
answers stay current.
