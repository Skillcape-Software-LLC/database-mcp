# database-mcp

A controlled MCP gateway that gives Claude Code **safe, permission-gated** SQL Server access scoped strictly to **local development and testing** environments — enabling ad-hoc queries, commands, and stored-procedure execution without exposing production data to risk. It is a generic "dumb executor": consuming repos hold **no** connection config. Each developer keeps a private, never-committed connection registry (`~/.database-mcp/connections.env`) mapping shared connection keys (e.g. `alphasnap.crm.local`) to hosts and credentials; consuming repos document only the keys in their own CLAUDE.md.

> **Design authority:** the full rationale lives in the implementation guide at
> `C:\Users\chad\Repos\Claude\guides\mcp-database-server-implementation-guide.md`.
> This file is the working conventions doc; the guide is the "why".

## Stack

- **Runtime:** Node.js 18+ (global `fetch`), ES modules (`"type": "module"`).
- **Language:** TypeScript 5.6, `strict` mode, `module`/`moduleResolution` = `NodeNext`, target ES2022, emits to `dist/`.
- **Key dependencies:** `@modelcontextprotocol/sdk` ^1.18 (MCP server + stdio transport), `zod` ^3.23 (input schemas), `dotenv` ^16.4 (server config), `mssql` (SQL Server driver), `pg` (PostgreSQL driver). Dev: `tsx`, `typescript`, `@types/*`.
- **Transport:** stdio (primary — the server runs as a local subprocess launched by Claude Code). An HTTP transport may be added for parity with `eigenfocus-mcp`, but the security model does **not** depend on it. In stdio mode `stdout` is reserved for the MCP protocol; **all diagnostics always go to `stderr`**.
- **No database config lives in consuming repos.** Connection details are resolved per request from the per-developer connection registry (see *Connection Registry* below).
- **No audit logging.** This server does not keep a query history or audit trail — only startup/fatal diagnostics go to stderr. If a compliance need for audit logging emerges later, that is a new decision, not an implicit v1 feature.

## Commands

### Build & Run
- `npm run build` — compile TypeScript to `dist/` (`tsc`).
- `npm run dev` — run from source with `tsx src/index.ts` (no build step).
- `npm start` — run the compiled `dist/index.js`.
- `npm run inspect` — build, then launch the MCP Inspector against the server.
- `npm run db:up` / `npm run db:down` — **optional.** Start/stop a containerized local SQL Server (`docker/docker-compose.yml`) for developers who don't already have one running. If you already run SQL Server locally (Docker, a named instance, whatever), just point a key in your `connections.env` at it — the compose file is a convenience, not a requirement.

### Test, Lint & Format
No test runner, linter, or formatter is configured. Type-checking via `tsc` (`npm run build`) is the only automated gate. Match this — do not introduce a test framework without being asked.

### Config
- Server config comes from `.env` at the repo root (git-ignored; copy `.env.example`): `MCP_TRANSPORT`, `REMOTE_TARGET_POLICY`, `DB_CONNECTIONS_PATH`. Loaded once in `main()` and validated at startup, along with the connection registry (template: `connections.env.example`).

## Project Conventions

> Modeled on the sibling `eigenfocus-mcp` server so the two feel like one codebase. Where this server necessarily differs (a permission gate; per-request project config), the divergence is called out.

### Architecture at a glance

```
Claude Code ──(connection key, operation)──► MCP core (stdio)
                                                              │
   src/config.ts .......... server-level config, fails fast at startup
   src/tools/ ............. execute_* · list_objects · describe_object · list_connections
   src/config/connectionRegistry.ts . resolves a key in connections.env → ConnectionContext
   src/permission/ ....... target-host + tool-eligibility gate
   src/adapters/ ......... DatabaseAdapter interface + SqlServer/Postgres adapters + registry
```

### Feature Placement

A "feature" is either **a tool** (`src/tools/<name>.ts`) or **an adapter** (`src/adapters/<Name>Adapter.ts`). Tool modules each export one `registerXxxTools(server, deps)` and are wired through the barrel `src/tools/index.ts`. Adapters implement the shared `DatabaseAdapter` interface (`src/adapters/DatabaseAdapter.ts`) and are constructed via `src/adapters/registry.ts` (`makeAdapter(kind)`) — It registers `"sqlserver"` and `"postgres"`. The interface stays adapter-shaped so a future database type is a new adapter file + one registry line, with **zero** changes to tools or core. Infra files off-limits for per-feature logic: `src/config.ts`, `src/config/connectionRegistry.ts`, `src/permission/*`, and `src/adapters/registry.ts`. Entry point is `src/index.ts`. Filenames are `camelCase.ts` (adapters are `PascalCaseAdapter.ts`); imports use explicit `.js` extensions (NodeNext requirement).

### Tool Registration

Every tool is registered with `server.registerTool(name, definition, handler)`. The definition object always has `title`, `description`, and `inputSchema`. `inputSchema` is a **plain object of zod fields** (e.g. `{ project: z.string() }`), never a wrapping `z.object(...)`; an empty schema is `{}`. Tool names are `snake_case` verbs, deliberately Dapper-shaped:

- `execute_query` — read-only `SELECT`. Permitted against **local or remote** targets (remote behavior controlled by `REMOTE_TARGET_POLICY`).
- `execute_command` — `INSERT`/`UPDATE`/`DELETE`/DDL. **Local-only**, no exceptions.
- `execute_stored_procedure` — named proc + params (mirrors Dapper's `Query`/`Execute` invoked with a stored-procedure command type). **Local-only**, no exceptions — a procedure's internal effects can't be statically classified, so it is always treated as write-class regardless of what it actually does.
- `execute_local_script` — executes a full SQL script read from a local file path instead of an inline string. Exists so a large script (e.g. a multi-thousand-line `schema.sql`) doesn't have to be pasted as a tool-call argument, which would otherwise burn the caller's context on one call. Takes an absolute `path` instead of `statement`; the file is split into batches on `GO` separators (SQL Server's client-side batch convention, not valid T-SQL) and executed sequentially inside one transaction. **Local-only**, no exceptions — same bucket as `execute_command`. It is **not** statement-sanitized like `execute_query`, so only ever point it at a trusted, project-owned script.
- `list_objects` — lists tables, views, and stored procedures via `sys.objects`/`sys.schemas`, optionally filtered to one schema. Read-class: permitted against local or remote targets, same as `execute_query` (subject to `REMOTE_TARGET_POLICY`).
- `describe_object` — describes a single table/view (columns, primary key, foreign keys, indexes) or stored procedure (parameter signature) by name, via `sys.columns`/`sys.key_constraints`/`sys.foreign_keys`/`sys.indexes`/`sys.parameters`. Exists because `EXEC`-based introspection (`sp_help`, etc.) is blocked by the `execute_query` sanitizer, leaving no other way to learn a procedure's parameters before calling `execute_stored_procedure`. If `schema` is omitted and `name` matches objects in multiple schemas, fails with an error listing the qualified candidates rather than guessing. Read-class, same remote policy as `execute_query`.
- `list_connections` - lists the keys in the connection registry (optional `prefix`) with type, host, port, database, `treatAsRemote`, the gate's classification (local | remote | unresolvable), and permitted tools. Never returns `user`/`password`; makes no database connection and is not itself gated.

Every database tool takes a single `connection` input (the shared `connectionKeySchema` in `shared.ts`) instead of raw connection details.

The handler is **always** wrapped by `runTool(fn)` from `shared.ts` — handlers are never passed raw. Tool `description` strings carry the behavioral contract (required inputs, read-vs-write semantics, which tools are local-only); write them densely — they are the MCP client's only documentation.

### The request pipeline (every tool follows this order)

1. **Resolve connection** — `resolveConnection(config.connectionsPath, connection)` re-reads the registry file (so edits apply without a restart), validates it with zod, and returns the entry's `ConnectionContext`, adapter `type`, and `treatAsRemote` flag. Never accept raw credentials in the tool payload.
2. **Select adapter** — `makeAdapter("sqlserver")`; `connect(ctx)`.
3. **Permission gate** — `evaluateTargetGate(adapter.describeTarget(), entry.treatAsRemote)` resolves local vs. remote, then `assertToolAllowed(gate, toolName)` enforces tool eligibility: `execute_query` is permitted for any resolved target (subject to `REMOTE_TARGET_POLICY`); `execute_command`, `execute_stored_procedure`, and `execute_local_script` are refused outright unless the target is local. This is a **tool-level** gate, not just a statement classification.
4. **Validate** — `execute_query` additionally runs through the statement sanitizer, which rejects any statement containing write-shaped keywords (`INSERT`, `UPDATE`, `DELETE`, `CREATE`, `ALTER`, `DROP`, `TRUNCATE`, `MERGE`, `EXEC`/`EXECUTE`, `GRANT`, `REVOKE`, …) using a real T-SQL tokenizer — never a naive substring/regex match, to close comment- and string-literal-smuggling tricks. `execute_local_script` instead reads the file at `path` and splits it into `GO`-delimited batches; it is deliberately **not** keyword-sanitized (a schema script is expected to contain DDL), so treat it as write-class content from a trusted source only.
5. **Execute** via the adapter; always `disconnect()` in `finally`. There is no audit step.

### Permission Gate (the core safety property)

Writes are gated on the **resolved connection target**, not the request origin (a stdio subprocess has no remote origin to check). Resolve a hostname once and connect to the resolved address to avoid DNS-rebinding between check and connect. The gate has two layers:

1. **Target-host resolution** — `localhost`, loopback, or an RFC 1918 private range → **local**; anything else → **remote**. The connection key's name (e.g. a `.local` or `.prod` suffix) plays no part. A registry entry with `treatAsRemote=true` is forced to **remote** even if it resolves to a private address (production over VPN/VNet); the flag can only tighten the gate, never loosen it.
2. **Tool eligibility** — the read-class tools (`execute_query`, `list_objects`, `describe_object`) run against local or remote (`REMOTE_TARGET_POLICY=read-only`, the default, permits them remotely; `REMOTE_TARGET_POLICY=deny` blocks them too). `execute_command`, `execute_stored_procedure`, and `execute_local_script` run **only** against a local target — no override, no per-request confirmation flow, no per-procedure/per-script allowlist. **Remote writes, remote procedure calls, and remote script execution are never permitted, full stop.** This gate must exist before any write path is enabled.

### Adapters

The single adapter implements `DatabaseAdapter`: `connect` / `disconnect` / `executeQuery` / `executeCommand` / `executeStoredProcedure` / `executeScript` / `listObjects` / `describeObject` / `describeTarget`. v1 ships `SqlServerAdapter` (built on `mssql`) only. Adapters own connection and query specifics but speak the shared interface back to the core — no database-specific branching leaks into tools. Adapters enforce nothing about permissions; that decision is made upstream (step 3). `executeCommand` and `executeStoredProcedure` must be transactional/atomic where the engine supports it (SQL Server: `BEGIN TRAN` → operation → `COMMIT`, `ROLLBACK` on failure), with a clean rollback path on failure. `executeScript` splits the file content into `GO`-delimited batches and runs them sequentially inside one transaction, rolling back the whole script on any batch's failure — with the caveat that a handful of SQL Server DDL operations can't run inside a user transaction at all, in which case the error must name the exact failing batch rather than claim a clean rollback that didn't happen.

### Connection Registry

Each developer keeps one never-committed registry file, `~/.database-mcp/connections.env` by default (`DB_CONNECTIONS_PATH` in the server `.env` overrides it, absolute or relative to the repo root). It is dotenv format, parsed with `dotenv.parse` and never loaded into `process.env`: one `<client>.<database>.<env>.<field>=value` line per field, fields `type`, `host`, `port?`, `database`, `user`, `password`, `treatAsRemote?`. Keys match `CONNECTION_KEY_PATTERN` (three lowercase segments). Unknown fields, malformed keys, and failed zod validation are collected into one `ConfigError` - a malformed file or unknown key fails loudly, never falls back to a default connection. The registry is validated at startup (fail fast) and re-read on every tool call (live edits). Keys are the team contract, documented in each consuming repo's CLAUDE.md via `references/consumer-claude-md-template.md`; values are per machine. Per-repo `.mcp-db.json` files are no longer supported.

### Error Handling

Two layers, no try/catch in handlers for control flow:
1. Typed error classes (e.g. `PermissionDeniedError`, `ConfigError`, `AdapterError`) thrown from the infra layers with readable, **secret-free** messages.
2. A `runTool(fn)` wrapper (`src/tools/shared.ts`) that serializes success via `jsonResult` and converts any thrown error into an MCP `{ content, isError: true }` response, so the server never crashes on a bad call, and always disconnects the adapter in `finally`. Per-request validation failures are surfaced by throwing a plain `Error`.

### Secrets

Connection strings and credentials must never be logged or appear in MCP request/response payloads. Secrets live only in the per-developer registry file, outside every repo; `list_connections` never returns `user` or `password`. A single `redact()` util scrubs sensitive fields before anything is included in an error message or returned to the client. Tool responses return result summaries (row counts, sampled columns), not echoed connection context.

### Configuration

`loadConfig()` (`src/config.ts`) runs `dotenv` against `<SERVER_ROOT>/.env` (never the process CWD, which is the consuming repo), validates, and throws a single actionable error listing everything missing/malformed so the server **fails fast at startup** rather than on first tool call. Config knobs: `MCP_TRANSPORT`, `REMOTE_TARGET_POLICY` (`read-only` | `deny`), `DB_CONNECTIONS_PATH`. Config is loaded once in `main()` and passed down; nothing else reads `process.env`.

### Server Bootstrap

`src/index.ts` is the entry point (starts with `#!/usr/bin/env node`) and follows a fixed sequence in `main()`: `loadConfig()` → `loadConnectionRegistry()` (fail-fast validation) → build shared infra → branch on transport → for stdio, `createMcpServer(deps)` (`src/server.ts`) → connect a `StdioServerTransport`. `createMcpServer` builds a fresh `McpServer({ name, version })` and calls `registerAllTools`. Startup/diagnostic logs go to `console.error` (stderr); `main().catch` logs a fatal error and `process.exit(1)`.

### Documentation Style

Every exported function, class, and shared schema carries a JSDoc block with `@param`/`@returns`/`@throws` where relevant. Match this when adding code.

## Build Milestones

1. **M1 — working gated slice (complete):** MCP core over stdio (`execute_query`, `execute_command`, `execute_stored_procedure`, `execute_local_script`) → server config loader → per-project config loader → SQL Server adapter → target-host + tool-eligibility permission gate. Exit: a read runs against local SQL Server; a command/proc/script succeeds only because the target is local; a command/proc/script against a remote target is refused; a read against a remote target succeeds (per `REMOTE_TARGET_POLICY`) only after passing the `execute_query` sanitizer.
2. **M2 — hardening + onboarding (complete):** `execute_query` statement sanitizer (real tokenizer, reject write-shaped keywords), `GO`-batch splitting for `execute_local_script`, transactional error handling/rollback for `execute_command`/`execute_stored_procedure`/`execute_local_script`, secrets redaction, onboarding README documenting the `.mcp-db.json` schema.
3. **M3 — schema introspection (complete):** `list_objects` (list tables/views/procedures, optionally filtered by schema) and `describe_object` (columns/PK/FKs/indexes for a table or view, parameter signature for a procedure) — both backed by new `DatabaseAdapter.listObjects`/`describeObject` methods with SQL-Server catalog queries (`sys.objects`, `sys.columns`, `sys.key_constraints`, `sys.foreign_keys`, `sys.indexes`, `sys.parameters`) contained in `SqlServerAdapter`, and classified read-class in the permission gate alongside `execute_query`. Exit: `list_objects` returns known tables/views/procedures; `describe_object` returns correct columns/PK for a known table and correct parameters for a known procedure; an unknown name fails with a readable error; an ambiguous unqualified name across schemas fails listing the qualified candidates rather than guessing.
4. **M4 - PostgreSQL adapter (complete):** `PostgresAdapter` behind the same `DatabaseAdapter` interface, with a Postgres-aware tokenizer for the `execute_query` sanitizer and `;`/dollar-quote statement splitting for `execute_local_script`.
5. **M5 - central connection registry (current):** replaced per-repo `.mcp-db.json` + `.env` with the per-developer `~/.database-mcp/connections.env`; every tool takes a `connection` key; new `list_connections` tool; per-connection `treatAsRemote` tightening flag; server `.env` read from the repo root; `execute_local_script` requires an absolute path.

**Out of scope (v1):** Firestore/Firebase adapter (dropped, not deferred — revisit only if a concrete need arises); allowing stored procedures against remote targets (decided against in M5 - procs stay local-only); audit/query logging; a dedicated seeding tool (seed data via `execute_command`/`execute_stored_procedure` like any other local write); a dedicated reset tool (reset via `execute_command`); temporary scratch schema/table creation; non-emulator Firestore; HTTP transport.
