import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConnectionRegistry } from "../config/connectionRegistry.js";
import { evaluateTargetGate, isToolAllowed, resolveTarget, TOOL_NAMES } from "../permission/targetHostGate.js";
import { runTool, type ToolDeps } from "./shared.js";

/**
 * Registers the list_connections tool.
 * Lists connection keys from the registry with classification and tool eligibility.
 * Reloads the registry on each call so edits take effect without restarting.
 * @param server - MCP server instance.
 * @param deps - Tool dependencies (server config, transport settings).
 */
export function registerListConnectionsTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "list_connections",
    {
      title: "List Connections",
      description:
        "List the connection keys defined in this developer's connection registry, optionally filtered " +
        "by key prefix (e.g. 'alphasnap.'). Each entry reports type, host, port, database, treatAsRemote, " +
        "treatAsShared, the gate's classification (local | shared | remote | unresolvable), and which " +
        "tools are permitted against it. A shared key is a shared dev database: reads, writes, procs and " +
        "scripts are allowed, but destructive DDL (DROP, TRUNCATE, rename, ...) is refused best-effort. Never returns user names or passwords. Makes no database connection. " +
        "Use this when a repo's CLAUDE.md key is reported as not defined, or to confirm what a key allows " +
        "before calling it. Keys are pass-through values for the `connection` input of every other tool. " +
        "Keys follow client.database.env (e.g. alphalocates.crm.local); each repo's CLAUDE.md lists its " +
        "keys. The local SQL Server `sql_fts` (localhost:1432) is standing infrastructure: test against " +
        "it rather than spinning up throwaway containers (a project's documented docker-compose database " +
        "is fine).",
      inputSchema: {
        prefix: z.string().optional(),
      },
    },
    runTool(async (input) => {
      const registry = await loadConnectionRegistry(deps.config.connectionsPath);
      const keys = [...registry.keys()].filter((k) => !input.prefix || k.startsWith(input.prefix)).sort();

      const connections = await Promise.all(
        keys.map(async (key) => {
          const entry = registry.get(key)!;
          const base = {
            key,
            type: entry.type,
            host: entry.connection.host,
            port: entry.connection.port,
            database: entry.connection.database,
            treatAsRemote: entry.treatAsRemote,
            treatAsShared: entry.treatAsShared,
          };
          try {
            const gate = evaluateTargetGate(
              await resolveTarget(entry.connection.host),
              entry.treatAsRemote,
              entry.treatAsShared
            );
            return {
              ...base,
              classification: gate.classification,
              permittedTools: TOOL_NAMES.filter((t) => isToolAllowed(gate, t, deps.config.remoteTargetPolicy)),
            };
          } catch {
            return { ...base, classification: "unresolvable", permittedTools: [] };
          }
        })
      );

      return { registry: deps.config.connectionsPath, connections };
    })
  );
}
