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
 * @property type - SQL Server type name (e.g. "nvarchar(50)").
 * @property nullable - Whether the column allows NULL.
 * @property identity - Whether the column is an IDENTITY column.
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
 * @property name - Parameter name, including the leading "@".
 * @property type - SQL Server type name.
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
}

/** Description of a stored procedure: its parameter signature. */
export interface ProcedureDescription {
  kind: "procedure";
  schema: string;
  name: string;
  parameters: ParameterInfo[];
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
