/** Supported database backend type. */
export type DbKind = "sqlserver" | "postgres";

/**
 * Connection credentials and target, resolved from the per-developer connection registry by `resolveConnection`.
 * Credentials live only in the registry file - never passed inline in tool payloads.
 * @property host - Server hostname or IP address.
 * @property port - Optional port; defaults to the database engine's standard.
 * @property database - Database name to connect to.
 * @property user - Optional username; from the registry entry.
 * @property password - Optional password; from the registry entry.
 */
export interface ConnectionContext {
  host: string;
  port?: number;
  database: string;
  user?: string;
  password?: string;
}

/**
 * Per-call behavior tuning that isn't part of the project's connection identity.
 * @property requestTimeoutMs - Overrides the driver's default request/query timeout for the
 *   connection's lifetime. Used by long-running tools (e.g. `execute_local_script`) whose batches
 *   can legitimately exceed the interactive-query default; omitted, the driver's own default applies.
 */
export interface ConnectOptions {
  requestTimeoutMs?: number;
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
 * @property batchesExecuted - Number of batches that ran successfully (GO-delimited on SQL Server,
 *   `;`-delimited on Postgres).
 * @property rowsAffected - Cumulative rows affected across all batches.
 */
export interface ScriptResult {
  batchesExecuted: number;
  rowsAffected: number;
}

/** A single batch split from a script, with its 1-based source line range for error reporting. */
export interface ScriptBatch {
  text: string;
  startLine: number;
  endLine: number;
}

/** Object kinds surfaced by introspection. */
export type ObjectKind = "table" | "view" | "procedure";

/**
 * One catalog entry returned by `listObjects`.
 * @property schema - Owning schema (e.g. "dbo").
 * @property name - Unqualified object name.
 * @property type - Object kind.
 */
export interface ObjectSummary {
  schema: string;
  name: string;
  type: ObjectKind;
}

/** Result of `listObjects`. */
export interface ListObjectsResult {
  objects: ObjectSummary[];
}

/**
 * One column in a table/view description.
 * @property name - Column name.
 * @property type - Engine-native type name (e.g. "nvarchar(50)" on SQL Server, "integer" on Postgres).
 * @property nullable - Whether the column allows NULL.
 * @property identity - Whether the column is an identity/auto-increment column (IDENTITY on SQL Server;
 *   GENERATED ... AS IDENTITY or a serial default on Postgres).
 * @property defaultDefinition - Default constraint definition text, if any.
 */
export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  identity: boolean;
  defaultDefinition?: string;
}

/**
 * One foreign key on a table.
 * @property columns - Local column names participating in the key.
 * @property referencesTable - Schema-qualified name of the referenced table.
 * @property referencesColumns - Referenced column names, positionally matched to `columns`.
 */
export interface ForeignKeyInfo {
  columns: string[];
  referencesTable: string;
  referencesColumns: string[];
}

/**
 * One index on a table/view.
 * @property name - Index name.
 * @property unique - Whether the index enforces uniqueness.
 * @property columns - Key column names, in index order.
 */
export interface IndexInfo {
  name: string;
  unique: boolean;
  columns: string[];
}

/**
 * One parameter in a stored procedure's signature.
 * @property name - Parameter name, as the engine reports it (including the leading "@" on SQL Server;
 *   no prefix on Postgres).
 * @property type - Engine-native type name.
 * @property output - Whether the parameter is OUTPUT.
 * @property hasDefault - Whether the parameter has a default value.
 */
export interface ParameterInfo {
  name: string;
  type: string;
  output: boolean;
  hasDefault: boolean;
}

/** Description of a table or view: columns, primary key, foreign keys, and indexes. */
export interface TableDescription {
  kind: "table" | "view";
  schema: string;
  name: string;
  columns: ColumnInfo[];
  primaryKey: string[];
  foreignKeys: ForeignKeyInfo[];
  indexes: IndexInfo[];
  /** Saved source of a view (never set for a table). Absent when the engine withholds it (encrypted, or no VIEW DEFINITION permission). */
  definition?: string;
}

/** Description of a stored procedure: its parameter signature and saved source. */
export interface ProcedureDescription {
  kind: "procedure";
  schema: string;
  name: string;
  parameters: ParameterInfo[];
  /** Saved source of the routine. Absent when the engine withholds it (encrypted, or no VIEW DEFINITION permission). */
  definition?: string;
}

/** Result of `describeObject` — a table/view shape or a procedure shape, discriminated by `kind`. */
export type ObjectDescription = TableDescription | ProcedureDescription;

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
   * @param options - Optional per-call behavior tuning (e.g. request timeout override).
   * @throws {AdapterError} on connection failure.
   */
  connect(ctx: ConnectionContext, options?: ConnectOptions): Promise<void>;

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
   * Executes a write or DDL statement, by default inside a transaction (commit on success, rollback on failure).
   * @param statement - INSERT/UPDATE/DELETE/CREATE/ALTER/DROP/etc. Local-only enforcement happens upstream.
   * @param params - Optional named parameters.
   * @param transactional - Defaults to `true`. Pass `false` to run in autocommit mode instead of inside a
   *   transaction — no rollback on failure, any partial effects persist. Required for `CREATE DATABASE`,
   *   `DROP DATABASE`, and `ALTER DATABASE ... SET SINGLE_USER`, which SQL Server refuses to run inside an
   *   explicit transaction at all (error 226).
   * @returns Rows affected count.
   * @throws {AdapterError} on execution failure. When transactional, the message states whether the rollback
   *   actually succeeded (a handful of DDL operations can't run inside a transaction at all, in which case that
   *   is stated too). When non-transactional, the message states plainly that no rollback was attempted.
   */
  executeCommand(
    statement: string,
    params?: Record<string, unknown>,
    transactional?: boolean
  ): Promise<CommandResult>;

  /**
   * Calls a named stored procedure with parameters, inside a transaction.
   * Always treated as write-class (effects can't be statically classified). On Postgres this covers
   * both procedures and functions, dispatched on the routine's catalog-reported kind; a function's
   * scalar result appears in `rows` rather than `returnValue`, which is Postgres-`undefined`.
   * @param name - Procedure (or, on Postgres, function) name.
   * @param params - Optional parameters. Local-only enforcement happens upstream.
   * @returns Rows returned, rows affected, and return value.
   * @throws {AdapterError} on execution failure; the message states rollback status.
   * @throws {Error} if the name is not found, or is ambiguous/overloaded and cannot be resolved uniquely.
   */
  executeStoredProcedure(name: string, params?: Record<string, unknown>): Promise<ProcedureResult>;

  /**
   * Runs a full script's contents, split into batches (`GO`-delimited on SQL Server, `;`-delimited
   * on Postgres, respecting dollar-quoted function bodies).
   * Local-only enforcement happens upstream. Not statement-sanitized — treat as untrusted content.
   * @param scriptText - Full script text (may contain multiple batches and DDL).
   * @param transactional - Defaults to `true` (all batches inside a single all-or-nothing transaction).
   *   Pass `false` to run every batch sequentially in autocommit instead — no rollback on failure, batches
   *   before the failing one keep their effects. Required when the script contains `CREATE DATABASE`,
   *   `DROP DATABASE`, or `ALTER DATABASE ... SET SINGLE_USER` (error 226 under the transactional default).
   * @returns Batches executed and cumulative rows affected.
   * @throws {AdapterError} on any batch failure, naming the failing batch's index and source line range.
   *   Transactional: also states whether the whole-script rollback actually succeeded (some DDL cannot run
   *   inside a transaction at all). Non-transactional: states plainly that no rollback was attempted.
   */
  executeScript(scriptText: string, transactional?: boolean): Promise<ScriptResult>;

  /**
   * Lists tables, views, and stored procedures, optionally filtered to one schema.
   * System objects are excluded. Read-only.
   * @param schema - Optional schema name to filter to (e.g. "dbo"); omitted lists all user schemas.
   * @returns Matching objects with their schema and kind.
   * @throws {AdapterError} on query failure.
   */
  listObjects(schema?: string): Promise<ListObjectsResult>;

  /**
   * Describes a single table, view, or stored procedure by name. Read-only.
   * @param name - Unqualified object name.
   * @param schema - Optional schema name to disambiguate; omitted searches all schemas.
   * @returns Column/key/index detail for a table or view, or the parameter signature for a procedure.
   * @throws {Error} if no object matches, or if the name is ambiguous across multiple schemas
   *   (the message lists the qualified candidates — never guesses).
   * @throws {AdapterError} on query failure.
   */
  describeObject(name: string, schema?: string): Promise<ObjectDescription>;

  /**
   * Reports the resolved target's locality, used by the permission gate.
   * Must only be called after a successful `connect()`.
   * @returns Host string and locality flag.
   */
  describeTarget(): { host: string; isLocal: boolean };
}
