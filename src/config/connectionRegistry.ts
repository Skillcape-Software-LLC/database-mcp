import { readFile } from "node:fs/promises";
import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";
import { ConfigError } from "../errors.js";
import type { ConnectionContext, DbKind } from "../adapters/DatabaseAdapter.js";

/**
 * Connection key grammar: exactly three lowercase segments, read as `client.database.env`
 * (e.g. `alphasnap.crm.local`). The `env` segment is a human label only - the permission gate
 * classifies on the resolved host, never on the key's name.
 */
export const CONNECTION_KEY_PATTERN = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*){2}$/;

const FIELDS = ["type", "host", "port", "database", "user", "password", "treatAsRemote", "treatAsShared"] as const;
type Field = (typeof FIELDS)[number];
const FIELD_SET: ReadonlySet<string> = new Set(FIELDS);

// z.enum is sufficient today because every supported engine's entry has the same shape. If a
// future engine needs different fields, switch to z.discriminatedUnion("type", [...]).
const entrySchema = z.object({
  type: z.enum(["sqlserver", "postgres"]),
  host: z.string().min(1),
  port: z.coerce.number().int().positive().optional(),
  database: z.string().min(1),
  user: z.string().min(1),
  password: z.string().min(1),
  treatAsRemote: z.enum(["true", "false"]).optional(),
  treatAsShared: z.enum(["true", "false"]).optional(),
});

/**
 * One resolved registry entry.
 * @property type - Database backend type.
 * @property connection - Resolved connection target and credentials.
 * @property treatAsRemote - When true, the gate treats the target as remote even if it resolves
 *   to a private address (e.g. production reached over VPN). Tightens the gate.
 * @property treatAsShared - When true, the gate classifies the target as `shared` whatever it
 *   resolves to: a restricted write tier (writes, procs and scripts allowed; destructive DDL
 *   denied best-effort). Mutually exclusive with `treatAsRemote`.
 */
export interface ConnectionEntry {
  type: DbKind;
  connection: ConnectionContext;
  treatAsRemote: boolean;
  treatAsShared: boolean;
}

/** All registry entries, keyed by connection key. */
export type ConnectionRegistry = ReadonlyMap<string, ConnectionEntry>;

/**
 * Parses registry text (dotenv format, `<key>.<field>=value` lines) into validated entries.
 * Values are never echoed in error messages.
 * @param text - Raw file contents.
 * @param sourcePath - File path, used only in error messages.
 * @returns The validated registry.
 * @throws {ConfigError} listing every malformed key, unknown field, failed validation, or entry with
 *   both `treatAsRemote` and `treatAsShared` set, at once.
 */
export function parseConnectionRegistry(text: string, sourcePath: string): ConnectionRegistry {
  const problems: string[] = [];
  const groups = new Map<string, Partial<Record<Field, string>>>();

  for (const [lineKey, value] of Object.entries(dotenv.parse(text))) {
    const dot = lineKey.lastIndexOf(".");
    const connKey = dot === -1 ? "" : lineKey.slice(0, dot);
    const field = dot === -1 ? lineKey : lineKey.slice(dot + 1);

    if (!CONNECTION_KEY_PATTERN.test(connKey)) {
      problems.push(`'${lineKey}': expected <client>.<database>.<env>.<field> with lowercase segments`);
      continue;
    }
    if (!FIELD_SET.has(field)) {
      problems.push(`'${lineKey}': unknown field '${field}' (allowed: ${FIELDS.join(", ")})`);
      continue;
    }
    const group = groups.get(connKey) ?? {};
    group[field as Field] = value;
    groups.set(connKey, group);
  }

  const registry = new Map<string, ConnectionEntry>();
  for (const [connKey, group] of groups) {
    const result = entrySchema.safeParse(group);
    if (!result.success) {
      const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      problems.push(`'${connKey}': ${issues}`);
      continue;
    }
    const e = result.data;
    if (e.treatAsRemote === "true" && e.treatAsShared === "true") {
      problems.push(`'${connKey}': treatAsRemote and treatAsShared are mutually exclusive`);
      continue;
    }
    registry.set(connKey, {
      type: e.type,
      connection: { host: e.host, port: e.port, database: e.database, user: e.user, password: e.password },
      treatAsRemote: e.treatAsRemote === "true",
      treatAsShared: e.treatAsShared === "true",
    });
  }

  if (problems.length > 0) {
    throw new ConfigError(`Invalid connection registry '${sourcePath}':\n- ${problems.join("\n- ")}`);
  }
  return registry;
}

/**
 * Reads and validates the connection registry file. Called on every tool call so edits take
 * effect without restarting the server.
 * @param filePath - Absolute path to the registry file.
 * @returns The validated registry.
 * @throws {ConfigError} if the file is missing or invalid.
 */
export async function loadConnectionRegistry(filePath: string): Promise<ConnectionRegistry> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    throw new ConfigError(
      `Could not read connection registry '${filePath}'. Copy connections.env.example from the ` +
        `database-mcp repo to that path (or set DB_CONNECTIONS_PATH in the server's .env).`
    );
  }
  return parseConnectionRegistry(text, filePath);
}

/**
 * Resolves one connection key from the registry.
 * @param filePath - Absolute path to the registry file.
 * @param key - Connection key, e.g. `alphasnap.crm.local`.
 * @returns The resolved entry.
 * @throws {ConfigError} if the registry is invalid or the key is not defined (lists available keys).
 */
export async function resolveConnection(filePath: string, key: string): Promise<ConnectionEntry> {
  const registry = await loadConnectionRegistry(filePath);
  const entry = registry.get(key);
  if (!entry) {
    const available = [...registry.keys()].sort().join(", ") || "(none)";
    const guide = path.join(path.dirname(filePath), "CLAUDE.md");
    throw new ConfigError(
      `Connection '${key}' is not defined in '${filePath}'. Available: ${available}. ` +
        `To add it, follow '${guide}'.`
    );
  }
  return entry;
}
