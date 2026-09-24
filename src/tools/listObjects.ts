import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runTool, withConnection, type ToolDeps } from "./shared.js";

export function registerListObjectsTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "list_objects",
    {
      title: "List Objects",
      description:
        "List tables, views, and stored procedures/functions in a project's database (SQL Server or " +
        "Postgres, per its .mcp-db.json), optionally filtered to one schema. System catalogs " +
        "(sys.* / pg_catalog / information_schema) are excluded. On Postgres, materialized views are " +
        "reported as type 'view' and partitioned tables as type 'table'. Read-only — permitted " +
        "against local or remote targets, remote behavior controlled by REMOTE_TARGET_POLICY " +
        "('read-only' permits it remotely, 'deny' blocks it too), same as execute_query. Use this to " +
        "orient yourself in an unfamiliar database before writing a query, command, or procedure call.",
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
