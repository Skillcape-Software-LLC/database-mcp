import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runTool, withConnection, type ToolDeps } from "./shared.js";

export function registerDescribeObjectTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "describe_object",
    {
      title: "Describe Object",
      description:
        "Describe a single table, view, or stored procedure/function by name in a project's database " +
        "(SQL Server or Postgres, per its .mcp-db.json). For a table or view, returns columns " +
        "(name/type/nullable/identity/default), primary key, foreign keys, and indexes — on Postgres, " +
        "'identity' covers both GENERATED ... AS IDENTITY columns and serial-defaulted columns. For a " +
        "routine, returns its parameter signature (name/type/output/has-default) — this is the " +
        "intended way to learn a routine's parameters before calling it with execute_stored_procedure, " +
        "since EXEC-based introspection (sp_help, etc.) is blocked by the query sanitizer. If 'schema' " +
        "is omitted and the name matches objects in multiple schemas, the call fails with an error " +
        "listing the qualified candidates rather than guessing — pass 'schema' to disambiguate; on " +
        "Postgres this ambiguity error also fires for a routine overloaded within a single schema, " +
        "since 'schema' alone cannot disambiguate that case. Read-only — permitted against local or " +
        "remote targets, remote behavior controlled by REMOTE_TARGET_POLICY, same as execute_query.",
      inputSchema: {
        project: z.string(),
        configPath: z.string(),
        database: z.string(),
        name: z.string(),
        schema: z.string().optional(),
      },
    },
    runTool(async (input) => {
      return withConnection(deps, input, "describe_object", async (adapter) => {
        return adapter.describeObject(input.name, input.schema);
      });
    })
  );
}
