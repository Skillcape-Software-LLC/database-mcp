import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { connectionKeySchema, runTool, withConnection, type ToolDeps } from "./shared.js";
import { assertSharedTierStatement } from "../validation/queryValidator.js";

/**
 * Registers the `execute_command` tool. On `shared` targets the statement text is checked by
 * `assertSharedTierStatement` before it runs; that check is best-effort, not a guarantee.
 */
export function registerExecuteCommandTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "execute_command",
    {
      title: "Execute Command",
      description:
        "Run an INSERT/UPDATE/DELETE/DDL statement against the database named by `connection` (SQL Server or " +
        "Postgres, per its connection registry entry). LOCAL OR SHARED TARGETS ONLY. On a local target " +
        "(localhost, loopback, RFC 1918 private range) any statement is accepted. " +
        "On a shared target (registry treatAsShared) the SQL text is first checked against a " +
        "best-effort deny-list - refused if it contains DROP, TRUNCATE, DATABASE, rename (SQL Server " +
        "sp_rename, Postgres RENAME), partition SWITCH/DETACH, DISABLE, GRANT/REVOKE, or server-admin " +
        "keywords as a real token; DML, CREATE, CREATE OR ALTER/REPLACE, non-dropping ALTER, and EXEC/CALL/" +
        "DO are allowed. Dynamic SQL and routine bodies are not inspected, so this is a guard, not a " +
        "guarantee - never use dynamic SQL to get around it. Refused outright against remote targets. " +
        "Named " +
        "parameters use @name on SQL Server and :name on Postgres. By default runs inside a " +
        "transaction — committed on success, rolled back on failure with no partial changes. Pass " +
        "transactional: false to run in autocommit mode instead (no rollback on failure — any " +
        "partial effects persist); this is required for statements the engine refuses to run inside " +
        "an explicit transaction at all — on SQL Server, CREATE DATABASE, DROP DATABASE, and ALTER " +
        "DATABASE ... SET SINGLE_USER (error 226); on Postgres, CREATE DATABASE, DROP DATABASE, " +
        "CREATE INDEX CONCURRENTLY, REINDEX CONCURRENTLY, and VACUUM (SQLSTATE 25001). Postgres can " +
        "roll back DDL cleanly, so a failed transactional script or command there leaves nothing " +
        "behind — SQL Server's rollback has the handful of exceptions listed above.",
      inputSchema: {
        connection: connectionKeySchema,
        statement: z.string(),
        params: z.record(z.unknown()).optional(),
        transactional: z.boolean().optional(),
      },
    },
    runTool(async (input) => {
      return withConnection(deps, input, "execute_command", async (adapter, gate) => {
        if (gate.classification === "shared") {
          assertSharedTierStatement(input.statement, adapter.kind, "execute_command", adapter.describeTarget().host);
        }
        return adapter.executeCommand(input.statement, input.params, input.transactional ?? true);
      });
    })
  );
}
