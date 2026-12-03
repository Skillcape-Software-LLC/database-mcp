# database-mcp

Permission-gated MCP gateway (stdio) giving Claude Code SQL Server and PostgreSQL access for local dev and testing. A "dumb executor": consuming repos hold no connection config, only shared connection keys (e.g. `alphasnap.crm.local`) that each developer maps to hosts and credentials in a private, never-committed registry (`~/.database-mcp/connections.env`).

Stack: node-server-cli (Node 18+, TypeScript 5 strict, ESM with `NodeNext` - imports need explicit `.js` extensions; MCP SDK 1.x)

Design rationale: `C:\Users\chad\Repos\Workshop\workshop\guides\mcp-database-server-implementation-guide.md`. Build history and design notes: `references/build-history.md`.

## Commands

- `npm run build` - `tsc` to `dist/`. The only automated gate: no test runner, linter, or formatter exists; do not add one unless asked.
- `npm run dev` - run from source via `tsx`. `npm start` runs `dist/index.js`.
- `npm run inspect` - build, then open the MCP Inspector against the server.
- `npm run db:up` / `db:down` - optional containerized SQL Server (`docker/docker-compose.yml`); any local instance works if a registry key points at it.
- Setup: copy `.env.example` to `.env` at the repo root and `connections.env.example` to `~/.database-mcp/connections.env`.

## Project Conventions

### Feature Placement

A feature is a tool (`src/tools/<camelName>.ts`, exporting one `registerXxxTools(server, deps)`, wired in `src/tools/index.ts`) or an adapter (`src/adapters/<Name>Adapter.ts` implementing `DatabaseAdapter`, plus one case in `src/adapters/registry.ts`). A new database type must need zero changes to tools or core: no engine-specific branching in tools (pass `adapter.kind` to dialect-aware helpers instead). Every handler is `runTool(...)` wrapping `withConnection(...)` from `src/tools/shared.ts`; `inputSchema` is a plain object of zod fields, never `z.object(...)`, and database tools take only the shared `connectionKeySchema`, never raw connection details. Every exported function, class, and shared schema gets a JSDoc block (`@param`/`@returns`/`@throws`).

### Permission Gate (security invariants)

The gate (`src/permission/targetHostGate.ts`) runs inside `withConnection` and classifies the resolved connection target, never the key's name:

- **Classification:** `local` (localhost, loopback, or private address - every DNS-resolved address must be private), `shared`, or `remote` (anything else). Precedence: `treatAsRemote` > `treatAsShared` > host resolution. The two registry flags are mutually exclusive (both set is a `ConfigError`). `treatAsRemote` only tightens; `treatAsShared` forces `shared` whatever the host resolves to.
- **Remote:** read-class tools only (`execute_query`, `list_objects`, `describe_object`). Write-class tools (`execute_command`, `execute_stored_procedure`, `execute_local_script`) never run against `remote` - no override, no confirmation flow, no allowlist. Procs are always write-class.
- **Shared:** permits only tools in `SHARED_TIER_TOOLS`, an explicit allow-list, so a new tool is denied on shared targets until deliberately added. `REMOTE_TARGET_POLICY=deny` blocks every tool on both shared and remote targets.
- **Shared-tier deny-list is best-effort only.** `assertSharedTierStatement` (`src/validation/queryValidator.ts`) token-scans command/script text for destructive DDL; dynamic SQL and routine bodies are not inspected. It is not called by `withConnection` - each write tool that accepts SQL text must call it itself when `gate.classification === "shared"`, before executing anything (a refused script runs zero batches). A hard stop belongs on the database (DDL trigger / `sql_drop` event trigger).
- **New tools:** add to `TOOL_NAMES`. Anything not in `READ_CLASS_TOOLS` is write-class (local only, plus shared if listed).
- **`execute_query` sanitizer:** dialect tokenizer (`src/validation/`), never substring or regex matching - that is what closes comment and string-literal smuggling. Leading token must be `SELECT`/`WITH`. Fails closed on unquoted identifiers that match a blocked keyword.
- `execute_local_script` is not keyword-sanitized on local targets; it is for trusted, project-owned scripts only.
- Adapters resolve the host once via `resolveTarget` and connect to the resolved address for local targets (DNS-rebinding guard). Adapters enforce no permissions themselves.

### Invariants

- **stdout is the MCP protocol.** All diagnostics go to `console.error`; a stray `console.log` corrupts the stream.
- **Secrets:** credentials never appear in logs, errors, or responses. `withConnection` value-redacts `user`/`password` from error messages via `src/util/redact.ts`; `list_connections` never returns them; responses summarize results rather than echo connection context.
- **Config:** `loadConfig()` (`src/config.ts`) reads `<SERVER_ROOT>/.env`, never the process CWD (the consuming repo, whose `.env` must not change server policy). It is the only reader of `process.env`; everything else gets config passed down. Startup fails fast with one error listing every problem.
- **Registry** (`src/config/connectionRegistry.ts`): parsed with `dotenv.parse`, never loaded into `process.env`. Validated at startup and re-read on every call (live edits). Any malformed key, unknown field, or unknown connection fails loudly - never fall back to a default connection.
- **Transactions:** write paths run in one transaction with rollback by default; `execute_local_script` supports `transactional: false` for statements the engine refuses inside a transaction. On failure the error names the failing batch and states whether the rollback actually happened - never claim a clean rollback that did not occur.
- **Errors:** infra throws typed, secret-free errors (`src/errors.ts`); `runTool` turns any throw into an `isError` result so the server never crashes. No try/catch for control flow in handlers.
- **Tool `description` strings are the MCP client's only documentation** - keep them dense and update them when behavior (read/write class, tier rules) changes.

### Out of Scope (settled)

Firestore/Firebase adapter (dropped, not deferred); stored procedures against remote targets (procs run on local and shared only); audit/query logging; dedicated seed or reset tools (use `execute_command`/`execute_stored_procedure`); temporary scratch schema/table creation; HTTP transport.

### Where to Look

- Consumer repo CLAUDE.md template for documenting keys: `references/consumer-claude-md-template.md`
- Registry format and field list: `connections.env.example`
- Server config knobs: `.env.example`
- Exemplar write tool with shared-tier check: `src/tools/executeCommand.ts`
