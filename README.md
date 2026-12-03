# database-mcp

A controlled MCP gateway giving Claude Code **safe, permission-gated** SQL Server and PostgreSQL access scoped strictly to **local development and testing** environments. It runs ad-hoc queries, commands, and stored procedures/functions against local dev databases without ever putting production data at risk.

The server is a generic "dumb executor". Each developer keeps a private connection registry (`~/.database-mcp/connections.env`) mapping shared connection keys like `alphasnap.crm.local` to hosts and credentials; consuming repos only document the keys in their `CLAUDE.md`.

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

Every tool takes a `connection` key and works against either engine — the key's registry entry picks the engine (see *Engine differences* below for what varies).

- **`execute_query`** — read-only `SELECT`. Works against local or remote targets (remote per `REMOTE_TARGET_POLICY`). Statements are tokenized by a real, dialect-aware lexer (not a substring/regex match) and rejected if they contain a write- or admin-shaped keyword as a real token outside comments or string/identifier literals — the blocked keyword set differs per engine (see *Engine differences*). Fails closed — an unquoted identifier matching a blocked keyword is rejected too (quote it to escape: bracket-quote on SQL Server, e.g. `AS [exec]`; double-quote on Postgres, e.g. `AS "set"`).
- **`execute_command`** — `INSERT`/`UPDATE`/`DELETE`/DDL. **Local or shared targets only; never remote.** On a shared target the statement is checked against a best-effort destructive-DDL deny-list first (see *Permission gate*). Runs inside a transaction: committed on success, rolled back on failure with no partial changes (unless the statement is one the engine can't run inside a transaction at all — the error says so explicitly rather than claiming a clean rollback that didn't happen).
- **`execute_stored_procedure`** — named stored procedure (SQL Server) or function/procedure (Postgres) + params. **Local or shared targets only; never remote** — a routine's effects can't be statically classified, so it's always treated as a write (and on a shared target it runs unchecked). Same transactional/rollback semantics as `execute_command`.
- **`execute_local_script`** — runs a full SQL script from a local file path (e.g. a large `schema.sql`) instead of an inline string, so big scripts don't have to be pasted as a tool-call argument. Batching is engine-specific (see *Engine differences*), and all batches run inside a single transaction by default — all-or-nothing. On failure, the error names the exact failing batch (index and source line range) and states whether the rollback actually succeeded. **Local or shared targets only; never remote.** Not statement-sanitized on a local target — only point it at a trusted, project-owned script; on a shared target the whole script is checked against the destructive-DDL deny-list before any batch runs.
- **`list_objects`** — lists tables, views, and stored procedures/functions (optionally filtered to one schema). Read-only, same remote policy as `execute_query`.
- **`describe_object`** — describes a single table/view (columns, primary key, foreign keys, indexes) or routine (parameter signature) by name. The intended way to learn a routine's parameters before calling `execute_stored_procedure`, since `EXEC`-based introspection is blocked by the sanitizer. If the name is ambiguous across schemas, the call fails with the qualified candidates rather than guessing. Read-only, same remote policy as `execute_query`.
- **`list_connections`** - lists the keys in your connection registry (optionally by prefix) with host, database, local/shared/remote classification, and permitted tools. Never returns credentials; makes no database connection.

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

`execute_query`, `list_objects`, and `describe_object` may run anywhere; `execute_command`, `execute_stored_procedure`, and `execute_local_script` run **only** when the resolved connection target is local (localhost / loopback / RFC 1918 private range) or marked `treatAsShared` — never remote, regardless of configuration. See `CLAUDE.md` → *Permission Gate*.

## Registering with Claude Code

Once built (`npm run build`), register the stdio server:

```bash
claude mcp add database-mcp -- node /absolute/path/to/database-mcp/dist/index.js
```

## Connection registry

Connections live in one per-developer, never-committed file owned by this server - not in the consuming repos. Default location: `~/.database-mcp/connections.env` (`%USERPROFILE%\.database-mcp\connections.env` on Windows); override with `DB_CONNECTIONS_PATH` in this repo's `.env`. Start from the template:

```bash
mkdir -p ~/.database-mcp && cp connections.env.example ~/.database-mcp/connections.env
```

Each line is `<client>.<database>.<env>.<field>=value`:

```
alphasnap.crm.local.type=sqlserver
alphasnap.crm.local.host=localhost
alphasnap.crm.local.port=1433
alphasnap.crm.local.database=AlphaSnapCrm
alphasnap.crm.local.user=sa
alphasnap.crm.local.password="your-local-dev-password"
```

| Field | Required | Notes |
|---|---|---|
| `type` | yes | `sqlserver` or `postgres`. Selects the adapter. |
| `host` | yes | Hostname or IP. Resolved once at connect time to decide local vs. remote. |
| `port` | no | Defaults to the engine's standard port (1433 / 5432). |
| `database` | yes | Database name to connect to. |
| `user` | yes | Login name. |
| `password` | yes | Quote it if it contains `#`. |
| `treatAsRemote` | no | `true` forces the gate to treat the target as remote even if it resolves to a private IP (e.g. production over VPN). Default `false`. |
| `treatAsShared` | no | `true` classifies the target as `shared` (a shared dev database) whatever it resolves to: reads, writes, procs and scripts permitted; destructive DDL refused best-effort. Mutually exclusive with `treatAsRemote`. Default `false`. |

- **Keys are the team contract.** The key (`alphasnap.crm.local`) is the same for every developer and is documented in each consuming repo's `CLAUDE.md` (template: [`references/consumer-claude-md-template.md`](references/consumer-claude-md-template.md)). The values are per machine.
- Every tool takes the key as its `connection` input. `list_connections` shows what's defined (never credentials).
- The file is re-read on every tool call, so edits take effect without restarting the server. It is also validated at startup, and a missing or malformed file stops the server with a `ConfigError` listing every problem. Unknown fields (e.g. a typo like `passwrod`) are rejected. If a line is duplicated, the last one wins.
- `execute_local_script` requires an absolute `path`.

### Migrating a repo off `.mcp-db.json`

1. Copy each entry from the repo's old `.mcp-db.json` (+ the values from its `.env`) into your `connections.env` under a `client.database.env` key.
2. Delete `.mcp-db.json` and the related `.env` variables from the repo.
3. Paste the consumer template block into the repo's `CLAUDE.md` with its keys.

### Server-level config (this repo's own `.env`)

Read from this repo's root, never from the directory Claude Code launches the server in.

- `MCP_TRANSPORT` - transport mode (stdio only).
- `REMOTE_TARGET_POLICY` - `read-only` (default; permits the read-class tools against remote targets and every tool against shared targets) or `deny` (blocks every tool against remote and shared targets). `execute_command`/`execute_stored_procedure`/`execute_local_script` never run against a remote target, whatever this is set to.
- `DB_CONNECTIONS_PATH` - optional registry location (absolute, or relative to this repo's root).

### Permission gate

Writes are gated on the **resolved connection target**, not the key's name or request origin: `localhost`, loopback, or an RFC 1918 private range resolves to local; anything else is remote. A key named `.local` that points at a public host is remote. `execute_command`, `execute_stored_procedure`, and `execute_local_script` run only against a local or shared target - never remote, no per-request confirmation, no allowlist. `treatAsRemote=true` forces remote. `treatAsShared=true` forces a restricted write tier for a shared dev database: everything is allowed except command/script text containing destructive DDL (SQL Server: `DROP TRUNCATE DATABASE RESTORE SWITCH DISABLE SP_RENAME GRANT REVOKE DENY DBCC SHUTDOWN KILL RECONFIGURE`; Postgres: `DROP TRUNCATE DATABASE RENAME DETACH DISABLE REASSIGN GRANT REVOKE PG_TERMINATE_BACKEND PG_CANCEL_BACKEND`). That check is best-effort: dynamic SQL, routine bodies and cross-database names are not inspected, so pair it with a DDL trigger (SQL Server) or `sql_drop` event trigger (Postgres) on the shared database if you need a hard stop. See `CLAUDE.md` -> *Permission Gate* for the full rationale.

### Secrets

Credentials exist only in your `connections.env`, outside every repo. Error messages returned by the server have credential values scrubbed via a single redaction chokepoint, and `list_connections` never returns `user` or `password`.

