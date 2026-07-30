import "dotenv/config";
import { ConfigError } from "./errors.js";

/** Controls whether `execute_query` is permitted against remote targets. */
export type RemoteTargetPolicy = "read-only" | "deny";

/**
 * Server-level configuration resolved from `process.env` at startup.
 * @property transport - Only "stdio" is supported in M1.
 * @property remoteTargetPolicy - "read-only" permits remote reads; "deny" blocks them too.
 */
export interface ServerConfig {
  transport: "stdio";
  remoteTargetPolicy: RemoteTargetPolicy;
}

/**
 * Loads and validates server-level configuration from `process.env`.
 * @throws {ConfigError} listing every missing/malformed setting, so the server fails fast at startup.
 */
export function loadConfig(): ServerConfig {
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

  return {
    transport: "stdio",
    remoteTargetPolicy: remotePolicyRaw as RemoteTargetPolicy,
  };
}
