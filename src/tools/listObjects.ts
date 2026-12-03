import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { connectionKeySchema, runTool, withConnection, type ToolDeps } from "./shared.js";

export function registerListObjectsTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "list_objects",
    {
      title: "List Objects",
      description:
        "List tables, views, and stored procedures/functions in the database named by `connection` (SQL Server or " +
        "Postgres, per its connection registry entry), optionally filtered to one schema. System catalogs " +
        "(sys.* / pg_catalog / information_schema) are excluded. On Postgres, materialized views are " +
        "reported as type 'view' and partitioned tables as type 'table'. Read-only — permitted " +
        "against local or remote targets, remote behavior controlled by REMOTE_TARGET_POLICY " +
        "('read-only' permits it remotely, 'deny' blocks it too), same as execute_query; shared " +
        "targets are permitted unless REMOTE_TARGET_POLICY=deny. Use this to " +
        "orient yourself in an unfamiliar database before writing a query, command, or procedure call.",
      inputSchema: {
        connection: connectionKeySchema,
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
