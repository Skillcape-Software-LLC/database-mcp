import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ServerConfig } from "../config.js";
import { CONNECTION_KEY_PATTERN, resolveConnection } from "../config/connectionRegistry.js";
import { makeAdapter } from "../adapters/registry.js";
import type { DatabaseAdapter, QueryResult } from "../adapters/DatabaseAdapter.js";
import { evaluateTargetGate, assertToolAllowed, type Gate, type ToolName } from "../permission/targetHostGate.js";
import { redact } from "../util/redact.js";

/**
 * Shared dependencies injected into tool handlers.
 * @property config - Server-level configuration (remote policy, transport settings).
 */
export interface ToolDeps {
  config: ServerConfig;
}

/**
 * Pointer to a connection registry entry - never includes raw credentials.
 * @property connection - Registry key, e.g. `alphasnap.crm.local`.
 */
export interface ConnectionPointer {
  connection: string;
}

/** Shared zod field for the `connection` tool input. */
export const connectionKeySchema = z
  .string()
  .regex(CONNECTION_KEY_PATTERN, "connection must be a registry key like 'client.database.env'")
  .describe("Connection registry key (client.database.env). Call list_connections to discover keys.");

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
 * @returns Object with rowCount, truncation flag, and capped rows array.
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
 * @returns MCP CallToolResult with the value as formatted JSON text.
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
 * resolves the connection key from the registry, connects an adapter, enforces the
 * permission gate, runs the handler, and disconnects in `finally`.
 * @param deps - Shared dependencies (server config).
 * @param pointer - Connection registry key (no credentials).
 * @param tool - Tool name for permission gate enforcement.
 * @param use - Handler function that executes the database operation; receives the connected adapter
 *   and the gate decision (so write tools can apply shared-tier statement checks).
 * @returns The handler's result.
 * @throws {ConfigError} if the registry is invalid or the key is not defined.
 * @throws {PermissionDeniedError} if the tool is not permitted against the target's classification.
 * @throws {AdapterError} if the connection or operation fails.
 * @template T - The handler's return type.
 */
export async function withConnection<T>(
  deps: ToolDeps,
  pointer: ConnectionPointer,
  tool: ToolName,
  use: (adapter: DatabaseAdapter, gate: Gate) => Promise<T>
): Promise<T> {
  const entry = await resolveConnection(deps.config.connectionsPath, pointer.connection);
  const adapter = makeAdapter(entry.type);
  const secrets = [entry.connection.user, entry.connection.password];

  try {
    await adapter.connect(entry.connection, { requestTimeoutMs: REQUEST_TIMEOUT_MS });
    const gate = evaluateTargetGate(adapter.describeTarget(), entry.treatAsRemote, entry.treatAsShared);
    assertToolAllowed(gate, tool, deps.config.remoteTargetPolicy);
    return await use(adapter, gate);
  } catch (err) {
    if (err instanceof Error) {
      err.message = redact(err.message, secrets);
    }
    throw err;
  } finally {
    await adapter.disconnect();
  }
}
