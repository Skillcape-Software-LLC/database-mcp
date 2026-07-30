import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolDeps } from "./shared.js";
import { registerExecuteQueryTools } from "./executeQuery.js";
import { registerExecuteCommandTools } from "./executeCommand.js";
import { registerExecuteStoredProcedureTools } from "./executeStoredProcedure.js";
import { registerExecuteLocalScriptTools } from "./executeLocalScript.js";

export function registerAllTools(server: McpServer, deps: ToolDeps): void {
  registerExecuteQueryTools(server, deps);
  registerExecuteCommandTools(server, deps);
  registerExecuteStoredProcedureTools(server, deps);
  registerExecuteLocalScriptTools(server, deps);
}
