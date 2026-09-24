import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ServerConfig } from "../config.js";
import { loadProjectConfig } from "../config/projectConfig.js";
import { makeAdapter } from "../adapters/registry.js";
import type { DatabaseAdapter, QueryResult } from "../adapters/DatabaseAdapter.js";
import { evaluateTargetGate, assertToolAllowed, type ToolName } from "../permission/targetHostGate.js";
import { redact } from "../util/redact.js";

/**
 * Shared dependencies injected into tool handlers.
 * @property config - Server-level configuration (remote policy, transport settings).
 */
export interface ToolDeps {
  config: ServerConfig;
}

/**
 * Pointer to a project's database configuration — never includes raw credentials.
 * Tools receive this; credentials are resolved from the project's `.env`.
 * @property project - Project name (must match `.mcp-db.json` for validation).
 * @property configPath - Absolute or relative path to the project directory containing `.mcp-db.json` and `.env`.
 * @property database - Named database entry in `.mcp-db.json`.
 */
export interface ProjectPointer {
  project: string;
  configPath: string;
  database: string;
}

/** Maximum rows returned to the client in a single result (prevents response bloat). */
export const MAX_ROWS = 500;

/**
 * Request timeout applied to every tool's connection, overriding the driver's interactive-query
 * default (mssql: 15s). Ad-hoc queries and stored-procedure calls against this server routinely do
 * heavy work (large scans, bulk writes, migration scripts), which can legitimately run far longer
 * than that default.
 */
const REQUEST_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Caps rows returned to the client and flags truncation.
 * @param result - Full query result (may exceed MAX_ROWS).
 * @returns Result with capped row array and truncation flag.
 */
export function summarizeRows(result: QueryResult): { rowCount: number; truncated: boolean; rows: unknown[] } {
  return {
    rowCount: result.rowCount,
    truncated: result.rowCount > MAX_ROWS,
    rows: result.rows.slice(0, MAX_ROWS),
  };
}

/**
 * Serializes a tool result as pretty-printed JSON for the MCP response.
 * @param value - The result value (typically a summary object).
 * @returns MCP CallToolResult with the value as formatted text.
 */
export function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/**
 * Wraps a tool handler to ensure safe error handling and result serialization.
 * Success is serialized via `jsonResult`; any thrown error becomes an `isError: true` envelope.
 * The server never crashes on a bad call.
 * @param fn - The handler function.
 * @returns A wrapped handler that always returns a CallToolResult, never throws.
 * @template Args - The handler input type.
 */
export function runTool<Args>(fn: (args: Args) => Promise<unknown>): (args: Args) => Promise<CallToolResult> {
  return async (args: Args) => {
    try {
      const result = await fn(args);
      return jsonResult(result);
    } catch (err) {
      const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return { content: [{ type: "text", text: message }], isError: true };
    }
  };
}

/**
 * Orchestrates the complete request pipeline for a tool call:
 * loads project config, connects an adapter, enforces the permission gate,
 * runs the handler, and disconnects in `finally`.
 * @param deps - Shared dependencies (server config).
 * @param pointer - Project/database pointers (no credentials).
 * @param tool - Tool name for permission gate enforcement.
 * @param use - Handler function that executes the database operation.
 * @returns The handler's result.
 * @throws {ConfigError} if the project config cannot be loaded.
 * @throws {PermissionDeniedError} if the target is remote and the tool is write-class.
 * @throws {AdapterError} if the connection or operation fails.
 * @template T - The handler's return type.
 */
export async function withConnection<T>(
  deps: ToolDeps,
  pointer: ProjectPointer,
  tool: ToolName,
  use: (adapter: DatabaseAdapter) => Promise<T>
): Promise<T> {
  const projectConfig = await loadProjectConfig(pointer.configPath, pointer.database, pointer.project);
  const adapter = makeAdapter(projectConfig.type);
  const secrets = [projectConfig.connection.user, projectConfig.connection.password];

  try {
    await adapter.connect(projectConfig.connection, { requestTimeoutMs: REQUEST_TIMEOUT_MS });
    const gate = evaluateTargetGate(adapter.describeTarget());
    assertToolAllowed(gate, tool, deps.config.remoteTargetPolicy);
    return await use(adapter);
  } catch (err) {
    if (err instanceof Error) {
      err.message = redact(err.message, secrets);
    }
    throw err;
  } finally {
    await adapter.disconnect();
  }
}
