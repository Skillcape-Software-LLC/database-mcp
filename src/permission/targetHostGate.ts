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
 * Encodes a target's locality and a human-readable justification for permission enforcement.
 * @property isLocal - True if the target is localhost, loopback, or RFC 1918 private range.
 * @property reason - Explanatory message for audit/error logging.
 */
export type Gate = { isLocal: boolean; reason: string };

/** Valid tool names; used in permission gate enforcement. */
export type ToolName =
  | "execute_query"
  | "execute_command"
  | "execute_stored_procedure"
  | "execute_local_script"
  | "list_objects"
  | "describe_object";

/**
 * Read-class tools: permitted against local targets always, and against remote
 * targets subject to `REMOTE_TARGET_POLICY`. Every other tool is write-class —
 * local-only, no exceptions.
 */
const READ_CLASS_TOOLS: ReadonlySet<ToolName> = new Set(["execute_query", "list_objects", "describe_object"]);

/**
 * Turns a resolved target's locality into a gate decision with a human-readable reason.
 * @param target - The target host and its locality classification.
 * @returns A gate with the locality flag and explanatory reason.
 */
export function evaluateTargetGate(target: { host: string; isLocal: boolean }): Gate {
  return target.isLocal
    ? { isLocal: true, reason: "target resolves to a local/private host" }
    : { isLocal: false, reason: `target host '${target.host}' is remote` };
}

/**
 * Enforces tool-level eligibility against a gate decision.
 * Read-class tools (`execute_query`, `list_objects`, `describe_object`) may run
 * remotely subject to `remotePolicy`; every other (write-class) tool never runs
 * against a remote target, regardless of policy.
 * @throws {PermissionDeniedError} if the tool is not allowed against this target.
 */
export function assertToolAllowed(gate: Gate, tool: ToolName, remotePolicy: RemoteTargetPolicy): void {
  if (gate.isLocal) return;

  if (READ_CLASS_TOOLS.has(tool)) {
    if (remotePolicy === "deny") {
      throw new PermissionDeniedError(`${tool} blocked: ${gate.reason} and REMOTE_TARGET_POLICY=deny.`);
    }
    return;
  }

  throw new PermissionDeniedError(
    `${tool} blocked: ${gate.reason}. This server only permits writes, stored procedure calls, ` +
      `and script execution against a local target — never remote, regardless of policy.`
  );
}
