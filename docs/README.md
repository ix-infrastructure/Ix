# Ix documentation

- [Architecture](architecture.md) — how the code is put together: packages, command registration, ingest, the client, MCP, the backend contract, releases and tests
- [Releasing](releasing.md) — for repo admins: the tag ruleset and the `release` environment that gate the tag-triggered release, what they don't cover, and how to re-run one
- [HTTP API reference](api/) — the backend JSON API exposed on `http://localhost:8090`
- [`--format llm` output convention](llm-format.md) — the machine-readable record stream
- [`ix mcp`](mcp.md) — serving the graph tools over MCP, and registering AI clients
- [Consolidating the per-host plugins onto `ix mcp`](mcp-plugin-consolidation.md)
- [System prerequisites](prerequisites.md) — what the installer checks for and installs
- [Installing the skill into a harness](skill-harnesses.md) — where `install-skill.sh` writes, and how it decides a harness is present
- [Parse-pool teardown](parse-pool-teardown.md) — why nothing calls `terminate()`, and what was measured
