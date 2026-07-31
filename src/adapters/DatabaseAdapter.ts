/** Supported database backend type. */
export type DbKind = "sqlserver";

/**
 * Connection credentials and target, resolved from a project's `.mcp-db.json` + `.env` by `loadProjectConfig`.
 * Credentials are resolved from env vars only — never passed inline in tool payloads.
 * @property host - Server hostname or IP address.
 * @property port - Optional port; defaults to the database engine's standard.
 * @property database - Database name to connect to.
 * @property user - Optional username; resolved from env var.
 * @property password - Optional password; resolved from env var.
 */
export interface ConnectionContext {
  host: string;
  port?: number;
  database: string;
  user?: string;
  password?: string;
}

/**
 * Result of a read-only query.
 * @property rows - Recordset; empty array if no rows matched.
 * @property rowCount - Total rows returned (before truncation in the client).
 */
export interface QueryResult {
  rows: unknown[];
  rowCount: number;
}

/**
 * Result of a write (INSERT/UPDATE/DELETE/DDL) operation.
 * @property rowsAffected - Number of rows affected by the operation.
 */
export interface CommandResult {
  rowsAffected: number;
}

/**
 * Result of a stored procedure call; combines query and command semantics.
 * @property returnValue - The procedure's return value, if any.
 */
export interface ProcedureResult extends QueryResult, CommandResult {
  returnValue?: number;
}

/**
 * Result of a multi-batch script execution.
 * @property batchesExecuted - Number of GO-delimited batches that ran successfully.
 * @property rowsAffected - Cumulative rows affected across all batches.
 */
export interface ScriptResult {
  batchesExecuted: number;
  rowsAffected: number;
}

/**
 * Abstract database connection and execution interface.
 * Implementations (e.g. SqlServerAdapter) handle all database-specific details.
 * The adapter owns the connection lifecycle and statement-level execution;
 * it is not responsible for enforcing permission policies — that is done by the tools upstream.
 */
export interface DatabaseAdapter {
  /** Database backend type (e.g. "sqlserver"). */
  readonly kind: DbKind;

  /**
   * Establishes a connection to the database.
   * @param ctx - Connection credentials and target.
   * @throws {AdapterError} on connection failure.
   */
  connect(ctx: ConnectionContext): Promise<void>;

  /** Closes the connection and cleans up resources. Always called in a `finally` block. */
  disconnect(): Promise<void>;

  /**
   * Executes a read-only query.
   * @param statement - SELECT or WITH ... SELECT statement. Pre-validated by the sanitizer.
   * @param params - Optional named parameters (e.g. `{ "@id": 42 }`).
   * @returns Query result with rows and row count.
   * @throws {AdapterError} on execution failure.
   */
  executeQuery(statement: string, params?: Record<string, unknown>): Promise<QueryResult>;

  /**
   * Executes a write or DDL statement inside a transaction (commit on success, rollback on failure).
   * @param statement - INSERT/UPDATE/DELETE/CREATE/ALTER/DROP/etc. Local-only enforcement happens upstream.
   * @param params - Optional named parameters.
   * @returns Rows affected count.
   * @throws {AdapterError} on execution failure; the message states whether the rollback actually succeeded
   *   (a handful of DDL operations can't run inside a transaction at all, in which case that is stated too).
   */
  executeCommand(statement: string, params?: Record<string, unknown>): Promise<CommandResult>;

  /**
   * Calls a named stored procedure with parameters, inside a transaction.
   * Always treated as write-class (effects can't be statically classified).
   * @param name - Procedure name.
   * @param params - Optional parameters. Local-only enforcement happens upstream.
   * @returns Rows returned, rows affected, and return value.
   * @throws {AdapterError} on execution failure; the message states rollback status.
   */
  executeStoredProcedure(name: string, params?: Record<string, unknown>): Promise<ProcedureResult>;

  /**
   * Runs a full script's contents, split into `GO`-delimited batches and executed sequentially
   * inside a single transaction (all-or-nothing).
   * Local-only enforcement happens upstream. Not statement-sanitized — treat as untrusted content.
   * @param scriptText - Full script text (may contain multiple batches and DDL).
   * @returns Batches executed and cumulative rows affected.
   * @throws {AdapterError} on any batch failure, naming the failing batch's index and source line range,
   *   and stating whether the whole-script rollback actually succeeded (some DDL cannot run in a transaction at all).
   */
  executeScript(scriptText: string): Promise<ScriptResult>;

  /**
   * Reports the resolved target's locality, used by the permission gate.
   * Must only be called after a successful `connect()`.
   * @returns Host string and locality flag.
   */
  describeTarget(): { host: string; isLocal: boolean };
}
