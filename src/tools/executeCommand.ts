import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runTool, withConnection, type ToolDeps } from "./shared.js";

export function registerExecuteCommandTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "execute_command",
    {
      title: "Execute Command",
      description:
        "Run an INSERT/UPDATE/DELETE/DDL statement against a project's SQL Server database. " +
        "LOCAL TARGETS ONLY — refused outright against any target that doesn't resolve to " +
        "localhost, loopback, or an RFC 1918 private range, with no override. Not statement-" +
        "sanitized: any statement is accepted as long as the target is local. Runs inside a " +
        "transaction — committed on success, rolled back on failure with no partial changes " +
        "(unless the statement is one of the handful of DDL forms SQL Server can't run inside " +
        "a transaction at all, in which case the error says so explicitly).",
      inputSchema: {
        project: z.string(),
        configPath: z.string(),
        database: z.string(),
        statement: z.string(),
        params: z.record(z.unknown()).optional(),
      },
    },
    runTool(async (input) => {
      return withConnection(deps, input, "execute_command", async (adapter) => {
        return adapter.executeCommand(input.statement, input.params);
      });
    })
  );
}
