# database-mcp

A controlled MCP gateway giving Claude Code **safe, permission-gated** SQL Server access scoped strictly to **local development and testing** environments. It runs ad-hoc queries, commands, and stored procedures against local dev databases without ever putting production data at risk.

The server is a generic "dumb executor": it holds **no** project connection config. Each project passes its own context per request; the project's environment files remain the single source of truth.

## Status

Under active construction. See `CLAUDE.md` → *Build Milestones*. Currently building **M1**: MCP core + config loaders + SQL Server adapter + permission gate.

## Quick start (dev)

```bash
npm install
npm run db:up      # optional: start a containerized local SQL Server (docker/docker-compose.yml)
                    # skip this if you already have a local SQL Server instance
npm run dev         # run the server from source over stdio
```

## Tools

- **`execute_query`** — read-only `SELECT`. Works against local or remote targets (remote per `REMOTE_TARGET_POLICY`). Statements containing write-shaped keywords (`INSERT`/`UPDATE`/`DELETE`/`CREATE`/…) are rejected.
- **`execute_command`** — `INSERT`/`UPDATE`/`DELETE`/DDL. **Local-only, no exceptions.**
- **`execute_stored_procedure`** — named stored procedure + params. **Local-only, no exceptions** — a procedure's effects can't be statically classified, so it's always treated as a write.
- **`execute_local_script`** — runs a full SQL script from a local file path (e.g. a large `schema.sql`) instead of an inline string, so big scripts don't have to be pasted as a tool-call argument. **Local-only, no exceptions**, and not statement-sanitized — only point it at a trusted, project-owned script.

There is no separate seed or reset tool — seed/reset your local dev database with ordinary `execute_command` calls.

## Safety model in one line

`execute_query` may run anywhere; `execute_command`, `execute_stored_procedure`, and `execute_local_script` run **only** when the resolved connection target is local (localhost / loopback / RFC 1918 private range) — never remote, regardless of configuration. See `CLAUDE.md` → *Permission Gate*.

## Registering with Claude Code

Once built (`npm run build`), register the stdio server:

```bash
claude mcp add database-mcp -- node /absolute/path/to/database-mcp/dist/index.js
```

## Onboarding a project

Add a committed `.mcp-db.json` (connection shape + env-var **names**) and a git-ignored `.env` (secret values) to the project repo. Claude passes `project`, `configPath`, and a `database` key per request. Schema: see the implementation guide, §5.
