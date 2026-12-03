# database-mcp build history and design notes

Relocated from CLAUDE.md. History and rationale only; the working rules live in CLAUDE.md and the
code. Full design rationale: `C:\Users\chad\Repos\Workshop\workshop\guides\mcp-database-server-implementation-guide.md`.

## Build milestones

1. **M1 - working gated slice (complete):** MCP core over stdio (`execute_query`, `execute_command`, `execute_stored_procedure`, `execute_local_script`) -> server config loader -> per-project config loader -> SQL Server adapter -> target-host + tool-eligibility permission gate. Exit: a read runs against local SQL Server; a command/proc/script succeeds only because the target is local; a command/proc/script against a remote target is refused; a read against a remote target succeeds (per `REMOTE_TARGET_POLICY`) only after passing the `execute_query` sanitizer.
2. **M2 - hardening + onboarding (complete):** `execute_query` statement sanitizer (real tokenizer, reject write-shaped keywords), `GO`-batch splitting for `execute_local_script`, transactional error handling/rollback for `execute_command`/`execute_stored_procedure`/`execute_local_script`, secrets redaction, onboarding README documenting the `.mcp-db.json` schema.
3. **M3 - schema introspection (complete):** `list_objects` (list tables/views/procedures, optionally filtered by schema) and `describe_object` (columns/PK/FKs/indexes for a table or view, parameter signature for a procedure) - both backed by new `DatabaseAdapter.listObjects`/`describeObject` methods with SQL Server catalog queries (`sys.objects`, `sys.columns`, `sys.key_constraints`, `sys.foreign_keys`, `sys.indexes`, `sys.parameters`) contained in `SqlServerAdapter`, and classified read-class in the permission gate alongside `execute_query`. Exit: `list_objects` returns known tables/views/procedures; `describe_object` returns correct columns/PK for a known table and correct parameters for a known procedure; an unknown name fails with a readable error; an ambiguous unqualified name across schemas fails listing the qualified candidates rather than guessing.
4. **M4 - PostgreSQL adapter (complete):** `PostgresAdapter` behind the same `DatabaseAdapter` interface, with a Postgres-aware tokenizer for the `execute_query` sanitizer and `;`/dollar-quote statement splitting for `execute_local_script`.
5. **M5 - central connection registry (complete):** replaced per-repo `.mcp-db.json` + `.env` with the per-developer `~/.database-mcp/connections.env`; every tool takes a `connection` key; new `list_connections` tool; per-connection `treatAsRemote` tightening flag; server `.env` read from the repo root; `execute_local_script` requires an absolute path. Per-repo `.mcp-db.json` files are no longer supported.
6. **M6 - shared tier (current):** registry flag `treatAsShared` and gate classification `shared` for the occasional shared dev database: every tool permitted (procs and EXEC included), with a best-effort destructive-DDL token deny-list (`assertSharedTierStatement`) on `execute_command` and `execute_local_script` text; `REMOTE_TARGET_POLICY=deny` blocks it entirely; `list_connections` reports it.

## Design notes

- **Sibling project.** Modeled on `eigenfocus-mcp` so the two feel like one codebase; divergences are the permission gate and per-request connection resolution. An HTTP transport could be added for parity, but the security model does not depend on it.
- **Why `execute_stored_procedure` is write-class.** A procedure's internal effects cannot be statically classified, so it is treated as a write regardless of what it does. Procs were kept off remote targets in M5 and allowed on shared targets in M6.
- **Why `execute_local_script` exists.** A large script (e.g. a multi-thousand-line `schema.sql`) passed inline would burn the caller's context on one call; the tool reads it from an absolute local path instead.
- **Why `describe_object` exists.** `EXEC`-based introspection (`sp_help`, etc.) is blocked by the `execute_query` sanitizer, leaving no other way to learn a procedure's parameters before calling `execute_stored_procedure`.
- **Why the gate checks the resolved target, not the request origin.** A stdio subprocess has no remote origin to check.
- **Shared-tier deny-list scope.** Denies destructive DDL only; DML, CREATE, non-dropping ALTER, and EXEC/CALL/DO stay allowed by user decision.
- **No audit logging.** If a compliance need emerges, that is a new decision, not an implicit v1 feature.
