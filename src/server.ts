import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolDeps } from "./tools/shared.js";
import { registerAllTools } from "./tools/index.js";

/** MCP server name. */
export const SERVER_NAME = "database-mcp";

/** MCP server version. */
export const SERVER_VERSION = "0.2.0";

/**
 * Builds a fresh MCP server with all database tools registered.
 * @param deps - Shared dependencies (server config, etc.).
 * @returns Configured McpServer ready for transport binding.
 */
export function createMcpServer(deps: ToolDeps): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerAllTools(server, deps);
  return server;
}
