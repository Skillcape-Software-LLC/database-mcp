import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runTool, summarizeRows, withConnection, type ToolDeps } from "./shared.js";

export function registerExecuteStoredProcedureTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "execute_stored_procedure",
    {
      title: "Execute Stored Procedure",
      description:
        "Call a named stored procedure with parameters against a project's SQL Server database. " +
        "LOCAL TARGETS ONLY — refused outright against any non-local target, no exceptions. Always " +
        "treated as write-class regardless of what the procedure actually does internally, since its " +
        "effects can't be statically classified. Returns any result rows plus rows-affected and the " +
        "procedure's return value. Runs inside a transaction — committed on success, rolled back on " +
        "failure with no partial changes (the error states rollback status explicitly).",
      inputSchema: {
        project: z.string(),
        configPath: z.string(),
        database: z.string(),
        procedure: z.string(),
        params: z.record(z.unknown()).optional(),
      },
    },
    runTool(async (input) => {
      return withConnection(deps, input, "execute_stored_procedure", async (adapter) => {
        const result = await adapter.executeStoredProcedure(input.procedure, input.params);
        return {
          ...summarizeRows(result),
          rowsAffected: result.rowsAffected,
          returnValue: result.returnValue,
        };
      });
    })
  );
}
