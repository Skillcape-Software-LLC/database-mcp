# database-mcp

A controlled MCP gateway giving Claude Code **safe, permission-gated** SQL Server and PostgreSQL access scoped strictly to **local development and testing** environments. It runs ad-hoc queries, commands, and stored procedures/functions against local dev databases without ever putting production data at risk.

The server is a generic "dumb executor": it holds **no** project connection config. Each project passes its own context per request; the project's environment files remain the single source of truth.

## Status

See `CLAUDE.md` → *Build Milestones*. **M1** (MCP core + config loaders + SQL Server adapter + permission gate), **M2** (statement tokenizer, transactional writes, GO-batch hardening, secrets redaction, onboarding docs), **M3** (schema introspection: `list_objects` / `describe_object`), and **M4** (PostgreSQL adapter) are complete.

## Quick start (dev)

```bash
npm install
npm run db:up      # optional: start containerized local SQL Server + Postgres (docker/docker-compose.yml)
                    # skip this if you already have a local instance of either engine
npm run dev         # run the server from source over stdio
```

## Tools

Every tool works against either engine — the project's `.mcp-db.json` picks the engine per database entry (see *Engine differences* below for what varies).

- **`execute_query`** — read-only `SELECT`. Works against local or remote targets (remote per `REMOTE_TARGET_POLICY`). Statements are tokenized by a real, dialect-aware lexer (not a substring/regex match) and rejected if they contain a write- or admin-shaped keyword as a real token outside comments or string/identifier literals — the blocked keyword set differs per engine (see *Engine differences*). Fails closed — an unquoted identifier matching a blocked keyword is rejected too (quote it to escape: bracket-quote on SQL Server, e.g. `AS [exec]`; double-quote on Postgres, e.g. `AS "set"`).
- **`execute_command`** — `INSERT`/`UPDATE`/`DELETE`/DDL. **Local-only, no exceptions.** Runs inside a transaction: committed on success, rolled back on failure with no partial changes (unless the statement is one the engine can't run inside a transaction at all — the error says so explicitly rather than claiming a clean rollback that didn't happen).
- **`execute_stored_procedure`** — named stored procedure (SQL Server) or function/procedure (Postgres) + params. **Local-only, no exceptions** — a routine's effects can't be statically classified, so it's always treated as a write. Same transactional/rollback semantics as `execute_command`.
- **`execute_local_script`** — runs a full SQL script from a local file path (e.g. a large `schema.sql`) instead of an inline string, so big scripts don't have to be pasted as a tool-call argument. Batching is engine-specific (see *Engine differences*), and all batches run inside a single transaction by default — all-or-nothing. On failure, the error names the exact failing batch (index and source line range) and states whether the rollback actually succeeded. **Local-only, no exceptions**, and not statement-sanitized — only point it at a trusted, project-owned script.
- **`list_objects`** — lists tables, views, and stored procedures/functions (optionally filtered to one schema). Read-only, same remote policy as `execute_query`.
- **`describe_object`** — describes a single table/view (columns, primary key, foreign keys, indexes) or routine (parameter signature) by name. The intended way to learn a routine's parameters before calling `execute_stored_procedure`, since `EXEC`-based introspection is blocked by the sanitizer. If the name is ambiguous across schemas, the call fails with the qualified candidates rather than guessing. Read-only, same remote policy as `execute_query`.

There is no separate seed or reset tool — seed/reset your local dev database with ordinary `execute_command` calls.

### Engine differences

| | SQL Server | Postgres |
|---|---|---|
| Named parameters | `@name` | `:name` (or `@name`) |
| Script batching | Split on `GO` (client-side batch separator; `GO <count>` repeats) | Split on top-level `;`; `$$ ... $$` dollar-quoted function/procedure bodies are preserved intact; a psql meta-command (`\i`, `\connect`, etc.) anywhere fails the call, since those can't be sent over the wire protocol |
| Non-transactable statements | `CREATE DATABASE`, `DROP DATABASE`, `ALTER DATABASE ... SET SINGLE_USER` (error 226) | `CREATE DATABASE`, `DROP DATABASE`, `CREATE INDEX CONCURRENTLY`, `REINDEX CONCURRENTLY`, `VACUUM` (SQLSTATE 25001) |
| `execute_stored_procedure` target | Stored procedure only | Function or procedure, dispatched on the routine's catalog kind; a function's result lands in `rows` and `returnValue` is always `undefined` |
| `execute_query` blocked keywords | `INSERT`/`UPDATE`/`DELETE`/`CREATE`/`ALTER`/`DROP`/`TRUNCATE`/`MERGE`/`EXEC`/`EXECUTE`/`GRANT`/`REVOKE`/`DENY`/`INTO`/`BACKUP`/`RESTORE`/`DBCC`/`SHUTDOWN`/`KILL`/`RECONFIGURE`/`OPENROWSET`/`BULK`/`WRITETEXT`/`UPDATETEXT` | `INSERT`/`UPDATE`/`DELETE`/`CREATE`/`ALTER`/`DROP`/`TRUNCATE`/`MERGE`/`GRANT`/`REVOKE`/`INTO`/`EXECUTE`/`CALL`/`DO`/`COPY`/`VACUUM`/`ANALYZE`/`REINDEX`/`CLUSTER`/`REFRESH`/`LOCK`/`LISTEN`/`NOTIFY`/`UNLISTEN`/`COMMENT`/`SET`/`RESET`/`DISCARD`/`PREPARE`/`DEALLOCATE`/`IMPORT` plus session/file-control functions (`PG_SLEEP`, `PG_READ_FILE`, `PG_TERMINATE_BACKEND`, etc.) |

## Safety model in one line

`execute_query`, `list_objects`, and `describe_object` may run anywhere; `execute_command`, `execute_stored_procedure`, and `execute_local_script` run **only** when the resolved connection target is local (localhost / loopback / RFC 1918 private range) — never remote, regardless of configuration. See `CLAUDE.md` → *Permission Gate*.

## Registering with Claude Code

Once built (`npm run build`), register the stdio server:

```bash
claude mcp add database-mcp -- node /absolute/path/to/database-mcp/dist/index.js
```

## Onboarding a project

Add two files to the project repo: a committed `.mcp-db.json` (connection shape + env-var **names**, never secret values) and a git-ignored `.env` (the secret values themselves). Claude's tool calls carry pointers only — `project`, `configPath` (the project directory), `database` (a key in `.mcp-db.json`) — never raw credentials.

### `.mcp-db.json` schema

```json
{
  "project": "my-project",
  "databases": {
    "main": {
      "type": "sqlserver",
      "host": "localhost",
      "port": 1433,
      "database": "MyProjectDb",
      "userEnv": "MYPROJECT_DB_USER",
      "passwordEnv": "MYPROJECT_DB_PASSWORD"
    },
    "analytics": {
      "type": "postgres",
      "host": "localhost",
      "port": 5432,
      "database": "MyProjectAnalyticsDb",
      "userEnv": "MYPROJECT_PG_USER",
      "passwordEnv": "MYPROJECT_PG_PASSWORD"
    }
  }
}
```

| Field | Type | Required | Notes |
|---|---|---|---|
| `project` | string | yes | Must match the `project` value Claude passes per request, or the config is rejected. |
| `databases` | object | yes | Map of database key → entry. The key (e.g. `"main"`) is what Claude passes as `database`. |
| `databases[key].type` | `"sqlserver"` \| `"postgres"` | yes | Selects the adapter for this entry. |
| `databases[key].host` | string | yes | Hostname or IP. Resolved once at connect time to determine local vs. remote (see *Permission Gate* below). |
| `databases[key].port` | number | no | Defaults to the engine's standard port if omitted (1433 for SQL Server, 5432 for Postgres). |
| `databases[key].database` | string | yes | Database name to connect to. |
| `databases[key].userEnv` | string | yes | Name of the env var (in `.env`) holding the username — not the username itself. |
| `databases[key].passwordEnv` | string | yes | Name of the env var (in `.env`) holding the password — not the password itself. |

A malformed or unknown `.mcp-db.json` fails loudly at request time (a `ConfigError` naming every problem found) — it never silently falls back to a default connection.

### Paired `.env` (git-ignored)

```
MYPROJECT_DB_USER=sa
MYPROJECT_DB_PASSWORD=your-local-dev-password
```

Both env vars named in the `.mcp-db.json` entry must be present or the request fails with a `ConfigError` naming the missing var — never a default or empty credential.

### Server-level config (this repo's own `.env`, not a project's)

- `MCP_TRANSPORT` — transport mode (stdio is primary).
- `REMOTE_TARGET_POLICY` — `read-only` (default; permits `execute_query` against remote targets) or `deny` (blocks `execute_query` remotely too). Never affects `execute_command`/`execute_stored_procedure`/`execute_local_script` — those are local-only unconditionally.

### Permission gate

Writes are gated on the **resolved connection target**, not request origin: `localhost`, loopback, or an RFC 1918 private range resolves to local; anything else is remote. `execute_command`, `execute_stored_procedure`, and `execute_local_script` run only against a local target — no override, no per-request confirmation, no allowlist. See `CLAUDE.md` → *Permission Gate* for the full rationale.

### Secrets

Never commit `.env` or paste secret values into `.mcp-db.json`. Error messages returned by the server have credential values scrubbed via a single redaction chokepoint before they can appear in a response — but this is defense in depth, not a substitute for keeping secrets out of the committed config in the first place.
