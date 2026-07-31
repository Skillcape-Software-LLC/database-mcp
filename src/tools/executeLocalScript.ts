import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runTool, withConnection, type ToolDeps } from "./shared.js";

export function registerExecuteLocalScriptTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "execute_local_script",
    {
      title: "Execute Local Script",
      description:
        "Run a full SQL script read from a local file (e.g. schema.sql) instead of an inline " +
        "statement — use this rather than execute_command when the script is too large to pass " +
        "as a tool-call argument. `path` is resolved relative to configPath unless absolute. The " +
        "script is split into batches on GO (SQL Server's client-side batch separator, including " +
        "`GO <count>` repeats; GO inside comments or string literals is not treated as a separator) " +
        "and all batches run inside a single transaction — committed only if every batch succeeds. " +
        "LOCAL TARGETS ONLY — refused outright against any non-local target, no exceptions. Not " +
        "statement-sanitized: only point this at a trusted, project-owned script. On failure, the " +
        "error names the exact failing batch (index and source line range) and states whether the " +
        "rollback actually succeeded — a handful of DDL forms can't run inside a transaction at all, " +
        "in which case the error says so explicitly rather than falsely claiming a clean rollback.",
      inputSchema: {
        project: z.string(),
        configPath: z.string(),
        database: z.string(),
        path: z.string(),
      },
    },
    runTool(async (input) => {
      return withConnection(deps, input, "execute_local_script", async (adapter) => {
        const resolvedPath = path.isAbsolute(input.path) ? input.path : path.resolve(input.configPath, input.path);
        const scriptText = await readFile(resolvedPath, "utf8");
        return adapter.executeScript(scriptText);
      });
    })
  );
}
