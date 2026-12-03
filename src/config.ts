import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { ConfigError } from "./errors.js";

/**
 * The database-mcp repo root (parent of `src/` or `dist/`). The server's `.env` is read from here,
 * not the process working directory - Claude Code launches the server with the consuming repo as
 * its CWD, and that repo's `.env` must not be able to change server policy.
 */
export const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Default registry location: `~/.database-mcp/connections.env`. */
const DEFAULT_CONNECTIONS_PATH = path.join(os.homedir(), ".database-mcp", "connections.env");

/**
 * Controls non-local targets. `read-only` permits read-class tools against remote targets and every
 * shared-tier tool against `treatAsShared` targets; `deny` blocks every tool against both.
 */
export type RemoteTargetPolicy = "read-only" | "deny";

/**
 * Server-level configuration resolved from the server's `.env` at startup.
 * @property transport - Only "stdio" is supported.
 * @property remoteTargetPolicy - "read-only" permits remote reads and shared-tier tools; "deny" blocks
 *   every tool against remote and shared targets.
 * @property connectionsPath - Absolute path to the per-developer connection registry.
 */
export interface ServerConfig {
  transport: "stdio";
  remoteTargetPolicy: RemoteTargetPolicy;
  connectionsPath: string;
}

/**
 * Loads and validates server-level configuration from `<SERVER_ROOT>/.env` and `process.env`.
 * @throws {ConfigError} listing every missing/malformed setting, so the server fails fast at startup.
 */
export function loadConfig(): ServerConfig {
  dotenv.config({ path: path.join(SERVER_ROOT, ".env") });
  const problems: string[] = [];

  const transportRaw = process.env.MCP_TRANSPORT ?? "stdio";
  if (transportRaw !== "stdio") {
    problems.push(`MCP_TRANSPORT must be "stdio" (got "${transportRaw}")`);
  }

  const remotePolicyRaw = process.env.REMOTE_TARGET_POLICY ?? "read-only";
  if (remotePolicyRaw !== "read-only" && remotePolicyRaw !== "deny") {
    problems.push(`REMOTE_TARGET_POLICY must be "read-only" or "deny" (got "${remotePolicyRaw}")`);
  }

  if (problems.length > 0) {
    throw new ConfigError(`Invalid server configuration:\n- ${problems.join("\n- ")}`);
  }

  const connectionsRaw = process.env.DB_CONNECTIONS_PATH;
  return {
    transport: "stdio",
    remoteTargetPolicy: remotePolicyRaw as RemoteTargetPolicy,
    connectionsPath: connectionsRaw ? path.resolve(SERVER_ROOT, connectionsRaw) : DEFAULT_CONNECTIONS_PATH,
  };
}
