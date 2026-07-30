import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { assertReadOnlyStatement } from "../validation/queryValidator.js";
import { runTool, summarizeRows, withConnection, type ToolDeps } from "./shared.js";

export function registerExecuteQueryTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "execute_query",
    {
      title: "Execute Query",
      description:
        "Run a read-only SELECT (or WITH ... SELECT) against a project's SQL Server database. " +
        "Permitted against local or remote targets — remote behavior controlled by REMOTE_TARGET_POLICY " +
        "('read-only' permits remote reads, 'deny' blocks them too). The statement is rejected if it " +
        "contains any write-shaped keyword (INSERT/UPDATE/DELETE/CREATE/ALTER/DROP/TRUNCATE/MERGE/" +
        "EXEC/EXECUTE/GRANT/REVOKE/INTO) outside comments or string/identifier literals — use " +
        "execute_command or execute_stored_procedure for writes. Rows are capped and flagged if truncated.",
      inputSchema: {
        project: z.string(),
        configPath: z.string(),
        database: z.string(),
        statement: z.string(),
        params: z.record(z.unknown()).optional(),
      },
    },
    runTool(async (input) => {
      return withConnection(deps, input, "execute_query", async (adapter) => {
        assertReadOnlyStatement(input.statement);
        const result = await adapter.executeQuery(input.statement, input.params);
        return summarizeRows(result);
      });
    })
  );
}
