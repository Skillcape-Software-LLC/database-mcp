import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runTool, withConnection, type ToolDeps } from "./shared.js";

export function registerExecuteCommandTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "execute_command",
    {
      title: "Execute Command",
      description:
        "Run an INSERT/UPDATE/DELETE/DDL statement against a project's database (SQL Server or " +
        "Postgres, per its .mcp-db.json). LOCAL TARGETS ONLY — refused outright against any target " +
        "that doesn't resolve to localhost, loopback, or an RFC 1918 private range, with no override. " +
        "Not statement-sanitized: any statement is accepted as long as the target is local. Named " +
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
        project: z.string(),
        configPath: z.string(),
        database: z.string(),
        statement: z.string(),
        params: z.record(z.unknown()).optional(),
        transactional: z.boolean().optional(),
      },
    },
    runTool(async (input) => {
      return withConnection(deps, input, "execute_command", async (adapter) => {
        return adapter.executeCommand(input.statement, input.params, input.transactional ?? true);
      });
    })
  );
}
