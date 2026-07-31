import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runTool, withConnection, type ToolDeps } from "./shared.js";

export function registerListObjectsTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "list_objects",
    {
      title: "List Objects",
      description:
        "List tables, views, and stored procedures in a project's SQL Server database, optionally " +
        "filtered to one schema. System objects are excluded. Read-only — permitted against local or " +
        "remote targets, remote behavior controlled by REMOTE_TARGET_POLICY ('read-only' permits it " +
        "remotely, 'deny' blocks it too), same as execute_query. Use this to orient yourself in an " +
        "unfamiliar database before writing a query, command, or stored procedure call.",
      inputSchema: {
        project: z.string(),
        configPath: z.string(),
        database: z.string(),
        schema: z.string().optional(),
      },
    },
    runTool(async (input) => {
      return withConnection(deps, input, "list_objects", async (adapter) => {
        return adapter.listObjects(input.schema);
      });
    })
  );
}
