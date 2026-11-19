import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { connectionKeySchema, runTool, withConnection, type ToolDeps } from "./shared.js";

export function registerExecuteLocalScriptTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "execute_local_script",
    {
      title: "Execute Local Script",
      description:
        "Run a full SQL script read from a local file (e.g. schema.sql) instead of an inline " +
        "statement — use this rather than execute_command when the script is too large to pass " +
        "as a tool-call argument. `path` must be absolute. " +
        "Batching is engine-specific: on SQL Server the script is split on GO (the client-side " +
        "batch separator, including `GO <count>` repeats; GO inside comments or string literals is " +
        "not treated as a separator). On Postgres there is no GO — the script is split on top-level " +
        "`;`, with dollar-quoted function/procedure bodies (`$$ ... $$`) preserved intact so their " +
        "internal semicolons are not mistaken for statement terminators; a psql meta-command (\\i, " +
        "\\connect, etc.) anywhere in the script fails the call outright, since those are a psql " +
        "client feature the wire protocol cannot execute. By default all batches run inside a single " +
        "transaction — committed only if every batch succeeds. Pass transactional: false to run " +
        "every batch in autocommit instead (no rollback on failure; batches before the failing one " +
        "keep their effects) — required when the script contains a statement the engine refuses to " +
        "run inside a transaction at all (SQL Server: CREATE DATABASE, DROP DATABASE, ALTER DATABASE " +
        "... SET SINGLE_USER, error 226; Postgres: CREATE DATABASE, DROP DATABASE, CREATE INDEX " +
        "CONCURRENTLY, REINDEX CONCURRENTLY, VACUUM, SQLSTATE 25001). LOCAL TARGETS ONLY — refused " +
        "outright against any non-local target, no exceptions. Not statement-sanitized: only point " +
        "this at a trusted, project-owned script. On failure, the error names the exact failing " +
        "batch (index and source line range); transactional mode also states whether the rollback " +
        "actually succeeded (a handful of DDL forms can't run inside a transaction at all, in which " +
        "case the error says so explicitly rather than falsely claiming a clean rollback). " +
        "Schema changes go through the repo's own migration mechanism when it has one. SQL Server " +
        "traps: for a dry syntax check, SET PARSEONLY ON must sit alone in its own GO batch, or the " +
        "batch it shares really executes; CAST((SELECT ...) AS type) inside a PRINT concatenation fails " +
        "with \"Incorrect syntax near 'AS'\" here even though the T-SQL is valid.",
      inputSchema: {
        connection: connectionKeySchema,
        path: z.string().refine((p) => path.isAbsolute(p), "path must be absolute"),
        transactional: z.boolean().optional(),
      },
    },
    runTool(async (input) => {
      return withConnection(deps, input, "execute_local_script", async (adapter) => {
        const scriptText = await readFile(input.path, "utf8");
        return adapter.executeScript(scriptText, input.transactional ?? true);
      });
    })
  );
}
