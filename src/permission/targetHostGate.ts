import net from "node:net";
import dns from "node:dns/promises";
import { PermissionDeniedError } from "../errors.js";
import type { RemoteTargetPolicy } from "../config.js";

const PRIVATE_V4 = [
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^127\./, // loopback
  /^169\.254\./, // link-local
];

function isPrivateAddress(addr: string): boolean {
  return addr === "::1" || PRIVATE_V4.some((rx) => rx.test(addr));
}

export interface ResolvedTarget {
  /** The host string as configured. */
  host: string;
  /** The address the adapter should actually connect to (resolved once, here, to avoid DNS-rebinding). */
  connectHost: string;
  isLocal: boolean;
}

/**
 * Resolves a configured host to a connect address and a locality verdict.
 * Literal IPs and "localhost" are classified without a DNS lookup; anything
 * else is resolved via DNS, and every resolved address must be private for
 * the target to count as local — this resolved address is also what the
 * adapter should connect to, so a host can't test local and connect remote.
 * @param host - The configured hostname or IP address.
 * @throws {PermissionDeniedError} if the host cannot be resolved at all.
 */
export async function resolveTarget(host: string): Promise<ResolvedTarget> {
  if (host.toLowerCase() === "localhost" || host === "::1") {
    return { host, connectHost: host, isLocal: true };
  }

  if (net.isIP(host)) {
    return { host, connectHost: host, isLocal: isPrivateAddress(host) };
  }

  let addrs: string[];
  try {
    addrs = (await dns.lookup(host, { all: true })).map((a) => a.address);
  } catch (err) {
    throw new PermissionDeniedError(
      `Could not resolve host '${host}': ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (addrs.length === 0) {
    throw new PermissionDeniedError(`Host '${host}' resolved to no addresses.`);
  }

  return {
    host,
    connectHost: addrs[0],
    isLocal: addrs.every(isPrivateAddress),
  };
}

/**
 * Gate classification of a target:
 * - `local` - localhost, loopback, or RFC 1918 private range; every tool permitted.
 * - `shared` - registry entry marked `treatAsShared`; every tool permitted unless
 *   `REMOTE_TARGET_POLICY=deny`, with a best-effort destructive-DDL deny-list on command/script text.
 * - `remote` - anything else, or `treatAsRemote`; read-class tools only, subject to policy.
 */
export type TargetClassification = "local" | "shared" | "remote";

/**
 * Encodes a target's classification and a human-readable justification for permission enforcement.
 * @property classification - The gate tier the target falls into.
 * @property reason - Explanatory message for error reporting.
 */
export type Gate = { classification: TargetClassification; reason: string };

/** Every gated tool name. */
export const TOOL_NAMES = [
  "execute_query",
  "execute_command",
  "execute_stored_procedure",
  "execute_local_script",
  "list_objects",
  "describe_object",
] as const;

/** Valid tool names; used in permission gate enforcement. */
export type ToolName = (typeof TOOL_NAMES)[number];

/**
 * Read-class tools: permitted against local targets always, and against remote
 * targets subject to `REMOTE_TARGET_POLICY`. Every other tool is write-class -
 * local or shared only, never remote.
 */
const READ_CLASS_TOOLS: ReadonlySet<ToolName> = new Set(["execute_query", "list_objects", "describe_object"]);

/**
 * Tools permitted against a `shared` target. Listed explicitly so a future tool is denied on
 * shared targets until it is deliberately added here.
 */
const SHARED_TIER_TOOLS: ReadonlySet<ToolName> = new Set([
  "execute_query",
  "execute_command",
  "execute_stored_procedure",
  "execute_local_script",
  "list_objects",
  "describe_object",
]);

/**
 * Turns a resolved target and the registry flags into a gate decision with a human-readable reason.
 * Precedence: `treatAsRemote` > `treatAsShared` > host resolution.
 * @param target - The target host and its locality classification.
 * @param treatAsRemote - Registry flag forcing a `remote` verdict.
 * @param treatAsShared - Registry flag forcing a `shared` verdict.
 * @returns A gate with the classification and explanatory reason.
 */
export function evaluateTargetGate(
  target: { host: string; isLocal: boolean },
  treatAsRemote = false,
  treatAsShared = false
): Gate {
  if (treatAsRemote) {
    return {
      classification: "remote",
      reason: `target host '${target.host}' is marked treatAsRemote in the connection registry`,
    };
  }
  if (treatAsShared) {
    return {
      classification: "shared",
      reason: `target host '${target.host}' is marked treatAsShared in the connection registry`,
    };
  }
  return target.isLocal
    ? { classification: "local", reason: "target resolves to a local/private host" }
    : { classification: "remote", reason: `target host '${target.host}' is remote` };
}

/**
 * Non-throwing form of `assertToolAllowed`, used to report permitted tools per connection.
 * @param gate - The target's classification and reason from evaluateTargetGate.
 * @param tool - Tool name to check.
 * @param remotePolicy - Server policy controlling non-local targets.
 * @returns True if `tool` may run against a target with this gate decision.
 */
export function isToolAllowed(gate: Gate, tool: ToolName, remotePolicy: RemoteTargetPolicy): boolean {
  switch (gate.classification) {
    case "local":
      return true;
    case "shared":
      return remotePolicy !== "deny" && SHARED_TIER_TOOLS.has(tool);
    case "remote":
      return remotePolicy !== "deny" && READ_CLASS_TOOLS.has(tool);
  }
}

/**
 * Enforces tool-level eligibility against a gate decision.
 * Local targets permit every tool. Shared targets permit every tool in `SHARED_TIER_TOOLS`
 * unless `remotePolicy` is `deny`. Remote targets permit only read-class tools
 * (`execute_query`, `list_objects`, `describe_object`), and only when `remotePolicy` allows it;
 * write-class tools never run against a remote target, regardless of policy.
 * @param gate - The target's classification and reason from evaluateTargetGate.
 * @param tool - Tool name to check.
 * @param remotePolicy - Server policy controlling non-local targets.
 * @throws {PermissionDeniedError} if the tool is not allowed against this target.
 */
export function assertToolAllowed(gate: Gate, tool: ToolName, remotePolicy: RemoteTargetPolicy): void {
  if (isToolAllowed(gate, tool, remotePolicy)) return;

  if (remotePolicy === "deny" && gate.classification !== "local") {
    throw new PermissionDeniedError(`${tool} blocked: ${gate.reason} and REMOTE_TARGET_POLICY=deny.`);
  }
  if (gate.classification === "shared") {
    throw new PermissionDeniedError(`${tool} blocked: ${gate.reason}, and ${tool} is not permitted on shared targets.`);
  }
  throw new PermissionDeniedError(
    `${tool} blocked: ${gate.reason}. This server only permits writes, stored procedure calls, ` +
      `and script execution against a local or treatAsShared target - never remote, regardless of policy.`
  );
}
