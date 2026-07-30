# database-mcp

A controlled MCP gateway that gives Claude Code **safe, auditable** database access scoped strictly to **local development and testing** environments — enabling seeding, resetting, and query automation without exposing production data to risk. It is a generic "dumb executor": it holds **no** project-specific connection config. Each project passes its own context per request; per-project environment files remain the single source of truth.

> **Design authority:** the full rationale lives in the implementation guide at
> `C:\Users\chad\Repos\Claude\guides\mcp-database-server-implementation-guide.md`.
> This file is the working conventions doc; the guide is the "why".

## Stack

- **Runtime:** Node.js 18+ (global `fetch`), ES modules (`"type": "module"`).
- **Language:** TypeScript 5.6, `strict` mode, `module`/`moduleResolution` = `NodeNext`, target ES2022, emits to `dist/`.
- **Key dependencies:** `@modelcontextprotocol/sdk` ^1.18 (MCP server + stdio transport), `zod` ^3.23 (input schemas), `dotenv` ^16.4 (server config). Adapters add their own drivers: `pg` (PostgreSQL, v1); `mssql` (SQL Server) and `firebase-admin` (Firestore emulator) land in later milestones. Dev: `tsx`, `typescript`, `@types/*`.
- **Transport:** stdio (primary — the server runs as a local subprocess launched by Claude Code). An HTTP transport may be added for parity with `eigenfocus-mcp`, but the security model does **not** depend on it. In stdio mode `stdout` is reserved for the MCP protocol; **all diagnostics always go to `stderr`**.
- **No database config is baked in.** Connection details are resolved per request from a project's `.mcp-db.json` + `.env` (see *Per-Project Config* below).

## Commands

### Build & Run
- `npm run build` — compile TypeScript to `dist/` (`tsc`).
- `npm run dev` — run from source with `tsx src/index.ts` (no build step).
- `npm start` — run the compiled `dist/index.js`.
- `npm run inspect` — build, then launch the MCP Inspector against the server.
- `npm run db:up` / `npm run db:down` — start/stop the containerized dev databases (`docker/docker-compose.yml`).

### Test, Lint & Format
No test runner, linter, or formatter is configured. Type-checking via `tsc` (`npm run build`) is the only automated gate. Match this — do not introduce a test framework without being asked.

### Config
- Server config comes from `.env` (git-ignored; copy `.env.example`): `MCP_TRANSPORT`, `REMOTE_TARGET_POLICY`, and (later) `AUDIT_LOG_DIR`/`AUDIT_RETENTION_DAYS`. Loaded once in `main()` and validated at startup.

## Project Conventions

> Modeled on the sibling `eigenfocus-mcp` server so the two feel like one codebase. Where this server necessarily differs (multiple DB adapters instead of one HTTP client; a permission gate; per-request project config), the divergence is called out.

### Architecture at a glance

```
Claude Code ──(project, configPath, database, operation)──► MCP core (stdio)
                                                              │
   src/config.ts .......... server-level config, fails fast at startup
   src/tools/ ............. execute_query · reset_database · seed_data
   src/config/projectConfig.ts . resolves .mcp-db.json + .env → ConnectionContext
   src/permission/ ....... target-host gate (local → writable, remote → read-only/deny)
   src/adapters/ ......... DatabaseAdapter interface + Postgres/SqlServer/Firestore + registry
```

### Feature Placement

A "feature" is either **a tool** (`src/tools/<name>.ts`) or **an adapter** (`src/adapters/<Name>Adapter.ts`). Tool modules each export one `registerXxxTools(server, deps)` and are wired through the barrel `src/tools/index.ts`. Adapters implement the shared `DatabaseAdapter` interface (`src/adapters/DatabaseAdapter.ts`) and are constructed via `src/adapters/registry.ts` (`makeAdapter(kind)`) — adding a database type is a new adapter file + one registry line, with **zero** changes to tools or core. Infra files off-limits for per-feature logic: `src/config.ts`, `src/config/projectConfig.ts`, `src/permission/*`, and `src/adapters/registry.ts`. Entry point is `src/index.ts`. Filenames are `camelCase.ts` (adapters are `PascalCaseAdapter.ts`); imports use explicit `.js` extensions (NodeNext requirement).

### Tool Registration

Every tool is registered with `server.registerTool(name, definition, handler)`. The definition object always has `title`, `description`, and `inputSchema`. `inputSchema` is a **plain object of zod fields** (e.g. `{ project: z.string() }`), never a wrapping `z.object(...)`; an empty schema is `{}`. Tool names are `snake_case` verbs (`execute_query`, `reset_database`, `seed_data`). The handler is **always** wrapped by `runTool(fn)` from `shared.ts` — handlers are never passed raw. Tool `description` strings carry the behavioral contract (required inputs, read-vs-write semantics, that writes require a local target); write them densely — they are the MCP client's only documentation.

### The request pipeline (every tool follows this order)

1. **Resolve config** — `loadProjectConfig(configPath, database)` reads the project's `.mcp-db.json`, resolves the named env vars from its `.env`, and returns a typed `ConnectionContext`. Never accept raw credentials in the tool payload.
2. **Select adapter** — `makeAdapter(cfg.type)`; `connect(ctx)`.
3. **Permission gate** — `evaluateTargetGate(adapter.describeTarget())`; a write intent against a non-local target is refused (`assertAllowed`).
4. **Validate** — statement/intent validation (Milestone 3).
5. **Execute** via the adapter; **audit** the outcome (Milestone 3); always `disconnect()` in `finally`.

### Permission Gate (the core safety property)

Writes are gated on the **resolved connection target**, not the request origin (a stdio subprocess has no remote origin to check). A target that resolves to `localhost`, loopback, or an RFC 1918 private range → **read-write**. A target that resolves to a public/remote host → **read-only** or **deny**, per `REMOTE_TARGET_POLICY`. **Remote writes are never permitted.** Resolve a hostname once and connect to the resolved address to avoid DNS-rebinding between check and connect. This gate must exist before any write path is enabled.

### Adapters

Each adapter implements `DatabaseAdapter`: `connect` / `disconnect` / `executeQuery` / `reset` / `seed` / `describeTarget`. Adapters own connection and query specifics but speak the shared interface back to the core — no database-specific branching leaks into tools. Adapters enforce nothing about permissions; that decision is made upstream (step 3). Writes that mutate state (`reset`, `seed`, write queries) must be transactional/atomic where the engine supports it, with a clean rollback / compensating-cleanup path on failure.

### Per-Project Config (source of truth lives in the project, not here)

Each onboarding repo provides a committed `.mcp-db.json` (connection shape + env-var **names**, never secret values) and a git-ignored `.env` (the only place secret values exist). Claude's tool calls carry pointers — `project`, `configPath` (repo root), `database` (a key in `.mcp-db.json`) — never raw credentials. Validate `.mcp-db.json` with zod on load; a malformed or unknown config must fail loudly, never fall back to a default connection. See the guide §5 for the schema.

### Error Handling

Two layers, no try/catch in handlers for control flow:
1. Typed error classes (e.g. `PermissionDeniedError`, `ConfigError`, `AdapterError`) thrown from the infra layers with readable, **secret-free** messages.
2. A `runTool(fn)` wrapper (`src/tools/shared.ts`) that serializes success via `jsonResult` and converts any thrown error into an MCP `{ content, isError: true }` response, so the server never crashes on a bad call. Per-request validation failures are surfaced by throwing a plain `Error`. (Milestone 3 extends the wrapper to also drive audit begin/success/failure and the `finally` disconnect.)

### Secrets

Connection strings and credentials must never be logged or appear in MCP request/response payloads or audit logs. Secrets live only in a project's `.env`; the committed `.mcp-db.json` holds env-var names. A single `redact()` util scrubs sensitive fields before anything is logged or returned. Tool responses return result summaries (row counts, sampled columns), not echoed connection context.

### Configuration

`loadConfig()` (`src/config.ts`) runs `dotenv`, validates, and throws a single actionable error listing everything missing/malformed so the server **fails fast at startup** rather than on first tool call. Config is loaded once in `main()` and passed down; nothing else reads `process.env`.

### Server Bootstrap

`src/index.ts` is the entry point (starts with `#!/usr/bin/env node`) and follows a fixed sequence in `main()`: `loadConfig()` → build shared infra → branch on transport → for stdio, `createMcpServer(deps)` (`src/server.ts`) → connect a `StdioServerTransport`. `createMcpServer` builds a fresh `McpServer({ name, version })` and calls `registerAllTools`. Startup/diagnostic logs go to `console.error` (stderr); `main().catch` logs a fatal error and `process.exit(1)`.

### Documentation Style

Every exported function, class, and shared schema carries a JSDoc block with `@param`/`@returns`/`@throws` where relevant. Match this when adding code.

## Build Milestones

1. **M1 — working gated slice (current):** MCP core over stdio (`execute_query`, `reset_database`, `seed_data`) → server config loader → per-project config loader → Postgres adapter → **target-host permission gate**. Exit: a read runs against local Postgres; a write succeeds only because the target is local; a write against a public-host target is refused.
2. **M2 — adapters:** SQL Server, then Firestore (Admin SDK) + emulator provisioning.
3. **M3 — hardening + onboarding:** seeding (JSON default + per-project script override), query validation, audit logging, error handling/rollback, secrets redaction, onboarding README.

**Out of scope (v1):** temporary scratch schema/table creation; non-emulator Firestore.
