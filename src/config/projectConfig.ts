import { readFile } from "node:fs/promises";
import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";
import { ConfigError } from "../errors.js";
import type { ConnectionContext, DbKind } from "../adapters/DatabaseAdapter.js";

// z.enum is sufficient today because every supported engine's config entry has the same shape
// (host/port/database/userEnv/passwordEnv). If a future engine needs a differently-shaped entry,
// switch this to z.discriminatedUnion("type", [...]) instead of widening the enum further.
const mcpDbEntrySchema = z.object({
  type: z.enum(["sqlserver", "postgres"]),
  host: z.string(),
  port: z.number().int().positive().optional(),
  database: z.string(),
  userEnv: z.string(),
  passwordEnv: z.string(),
});

const mcpDbFileSchema = z.object({
  project: z.string(),
  databases: z.record(mcpDbEntrySchema),
});

/**
 * Resolved database configuration for a project.
 * @property type - Database backend type (e.g. "sqlserver").
 * @property connection - Resolved connection credentials and target.
 */
export interface ProjectDbConfig {
  type: DbKind;
  connection: ConnectionContext;
}

/**
 * Loads and validates a project's `.mcp-db.json` + `.env`, resolving the named database entry into a `ConnectionContext`.
 * Credentials are resolved from env vars only; never passed inline in tool payloads.
 * The `.mcp-db.json` file must declare the correct project name and contain the named database.
 * The `.env` file must define both `userEnv` and `passwordEnv` variables referenced in the config.
 * @param configPath - Absolute or relative path to the project directory (contains `.mcp-db.json` and `.env`).
 * @param database - Named database entry in `.mcp-db.json`.
 * @param expectedProject - Project name; must match the `project` field in `.mcp-db.json`.
 * @returns Resolved database configuration with credentials.
 * @throws {ConfigError} if `.mcp-db.json` or `.env` is missing, malformed, validation fails, or credentials cannot be resolved (never exposes secret values).
 */
export async function loadProjectConfig(
  configPath: string,
  database: string,
  expectedProject: string
): Promise<ProjectDbConfig> {
  const configFilePath = path.join(configPath, ".mcp-db.json");

  let raw: string;
  try {
    raw = await readFile(configFilePath, "utf8");
  } catch {
    throw new ConfigError(`Could not read '${configFilePath}'. Does this project have a .mcp-db.json?`);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`'${configFilePath}' is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  const parseResult = mcpDbFileSchema.safeParse(parsedJson);
  if (!parseResult.success) {
    const issues = parseResult.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new ConfigError(`'${configFilePath}' failed validation: ${issues}`);
  }
  const parsed = parseResult.data;

  if (parsed.project !== expectedProject) {
    throw new ConfigError(
      `'${configFilePath}' declares project '${parsed.project}', but the request specified project '${expectedProject}'.`
    );
  }

  const entry = parsed.databases[database];
  if (!entry) {
    const available = Object.keys(parsed.databases).join(", ") || "(none)";
    throw new ConfigError(`Database '${database}' is not defined in '${configFilePath}'. Available: ${available}`);
  }

  const envFilePath = path.join(configPath, ".env");
  let envVars: Record<string, string>;
  try {
    const envRaw = await readFile(envFilePath, "utf8");
    envVars = dotenv.parse(envRaw);
  } catch {
    throw new ConfigError(`Could not read '${envFilePath}'. This project's secrets must live in a git-ignored .env.`);
  }

  const user = envVars[entry.userEnv];
  if (user === undefined) {
    throw new ConfigError(`Env var '${entry.userEnv}' (referenced by database '${database}') is not set in '${envFilePath}'.`);
  }

  const password = envVars[entry.passwordEnv];
  if (password === undefined) {
    throw new ConfigError(`Env var '${entry.passwordEnv}' (referenced by database '${database}') is not set in '${envFilePath}'.`);
  }

  return {
    type: entry.type,
    connection: {
      host: entry.host,
      port: entry.port,
      database: entry.database,
      user,
      password,
    },
  };
}
