import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { connectionKeySchema, runTool, summarizeRows, withConnection, type ToolDeps } from "./shared.js";

export function registerExecuteStoredProcedureTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "execute_stored_procedure",
    {
      title: "Execute Stored Procedure",
      description:
        "Call a named stored procedure (SQL Server) or function/procedure (Postgres) with parameters " +
        "against the database named by `connection`. LOCAL OR SHARED TARGETS ONLY - refused outright against " +
        "any remote target, no exceptions. On a shared target (registry treatAsShared) the routine runs " +
        "unchecked: its internals are not inspected by the shared-tier deny-list. Always treated as write-class regardless of what the routine actually " +
        "does internally, since its effects can't be statically classified. Returns any result rows " +
        "plus rows-affected and the return value. On Postgres, dispatch is based on the routine's " +
        "catalog-reported kind: a procedure runs via CALL with rows: []; a function runs via SELECT * " +
        "FROM ..., and its scalar or row result lands in rows rather than returnValue, which is always " +
        "undefined for Postgres (it has no SQL-Server-style procedure return code). An unknown or " +
        "overloaded Postgres routine name fails listing the candidate signatures. Runs inside a " +
        "transaction — committed on success, rolled back on failure with no partial changes (the " +
        "error states rollback status explicitly).",
      inputSchema: {
        connection: connectionKeySchema,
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
