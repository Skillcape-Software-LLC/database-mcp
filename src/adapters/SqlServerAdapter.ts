import sql from "mssql";
import { AdapterError } from "../errors.js";
import { resolveTarget, type ResolvedTarget } from "../permission/targetHostGate.js";
import { splitGoBatches } from "./goBatchSplitter.js";
import type {
  CommandResult,
  ConnectionContext,
  ConnectOptions,
  DatabaseAdapter,
  DbKind,
  ForeignKeyInfo,
  IndexInfo,
  ListObjectsResult,
  ObjectDescription,
  ObjectKind,
  ProcedureResult,
  QueryResult,
  ScriptResult,
} from "./DatabaseAdapter.js";

/** Maps a `sys.objects.type` code to the introspection-facing object kind. */
const OBJECT_TYPE_CODES: Record<string, ObjectKind> = { U: "table", V: "view", P: "procedure" };

/** SQL Server error number for "statement not allowed within a multi-statement transaction" (e.g. most CREATE DATABASE forms). */
const ERROR_NOT_ALLOWED_IN_TRANSACTION = 226;

/**
 * Binds named parameters onto a request. Accepts names with or without a leading "@"
 * (the public tool contract documents params as `{ "@id": 42 }`) and strips it before
 * calling `mssql`'s `Request.input`, which declares parameters without the "@" itself
 * and prepends one when generating the query — passing it through unstripped double-
 * prefixes the declared variable and makes every parameterized call fail at the server.
 */
function bindParams(request: sql.Request, params?: Record<string, unknown>): void {
  if (!params) return;
  for (const [name, value] of Object.entries(params)) {
    request.input(name.startsWith("@") ? name.slice(1) : name, value);
  }
}

function sumRowsAffected(rowsAffected: number[]): number {
  return rowsAffected.reduce((total, n) => total + n, 0);
}

function describeRollbackStatus(rolledBack: boolean, note: string | undefined): string {
  const status = rolledBack
    ? "transaction rolled back — no changes committed"
    : "ROLLBACK FAILED — partial changes may persist";
  return note ? `${status}; ${note}` : status;
}

/**
 * SQL Server implementation of the DatabaseAdapter interface.
 * Built on the `mssql` driver; manages connection pooling, parameter binding, batch splitting, and transactions.
 */
export class SqlServerAdapter implements DatabaseAdapter {
  readonly kind: DbKind = "sqlserver";

  private pool?: sql.ConnectionPool;
  private resolved?: ResolvedTarget;

  /**
   * Establishes a connection to a SQL Server instance.
   * Resolves the hostname once to prevent DNS-rebinding between permission check and connect.
   * @param ctx - Connection credentials and target.
   * @param options - Optional per-call behavior tuning (e.g. request timeout override).
   * @throws {AdapterError} if DNS resolution fails or the connection cannot be established.
   */
  async connect(ctx: ConnectionContext, options?: ConnectOptions): Promise<void> {
    this.resolved = await resolveTarget(ctx.host);

    const config: sql.config = {
      // Pin to the resolved IP only for local targets: that is the rebinding case that matters,
      // since only local targets may run writes. Remote targets are read-only, so connecting by
      // hostname is safe - and required for Azure SQL, whose gateway routes on the login's
      // server name and rejects a bare IP.
      server: this.resolved.isLocal ? this.resolved.connectHost : ctx.host,
      port: ctx.port,
      database: ctx.database,
      user: ctx.user,
      password: ctx.password,
      requestTimeout: options?.requestTimeoutMs,
      options: {
        encrypt: true,
        trustServerCertificate: true,
      },
    };

    try {
      this.pool = new sql.ConnectionPool(config);
      await this.pool.connect();
    } catch (err) {
      throw new AdapterError(`Failed to connect to '${ctx.host}': ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Closes the connection pool and cleans up resources. */
  async disconnect(): Promise<void> {
    await this.pool?.close();
    this.pool = undefined;
  }

  /**
   * Reports the resolved target's hostname and locality status.
   * @throws {AdapterError} if called before `connect()` succeeds.
   */
  describeTarget(): { host: string; isLocal: boolean } {
    if (!this.resolved) {
      throw new AdapterError("describeTarget() called before a successful connect().");
    }
    return { host: this.resolved.host, isLocal: this.resolved.isLocal };
  }

  private requirePool(): sql.ConnectionPool {
    if (!this.pool) {
      throw new AdapterError("Adapter is not connected.");
    }
    return this.pool;
  }

  /**
   * Runs `work` inside a `BEGIN TRAN`/`COMMIT`, rolling back on failure.
   * The rollback attempt's actual outcome (not an assumption) determines what
   * `describeFailure` is told — some DDL (SQL Server error 226) can't run in
   * a transaction at all, and a small number of failures can doom rollback
   * itself, so the reported status is always the observed one.
   * @throws {AdapterError} built from `describeFailure(cause, rolledBack, note)` on any failure.
   */
  private async runInTransaction<T>(
    work: (tx: sql.Transaction) => Promise<T>,
    describeFailure: (cause: string, rolledBack: boolean, note: string | undefined) => string
  ): Promise<T> {
    const tx = new sql.Transaction(this.requirePool());
    await tx.begin();

    try {
      const result = await work(tx);
      await tx.commit();
      return result;
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      const errorNumber = err instanceof Error && "number" in err ? (err as Error & { number?: number }).number : undefined;

      let rolledBack = false;
      try {
        await tx.rollback();
        rolledBack = true;
      } catch {
        rolledBack = false;
      }

      const note =
        errorNumber === ERROR_NOT_ALLOWED_IN_TRANSACTION
          ? "this statement cannot run inside a multi-statement transaction (SQL Server error 226)"
          : undefined;

      throw new AdapterError(describeFailure(cause, rolledBack, note));
    }
  }

  /**
   * Executes a read-only query.
   * @param statement - SELECT or WITH ... SELECT statement (pre-validated).
   * @param params - Optional named parameters.
   * @returns Rows and row count.
   * @throws {AdapterError} on query execution failure.
   */
  async executeQuery(statement: string, params?: Record<string, unknown>): Promise<QueryResult> {
    const request = this.requirePool().request();
    bindParams(request, params);

    try {
      const result = await request.query(statement);
      const rows = result.recordset ?? [];
      return { rows, rowCount: rows.length };
    } catch (err) {
      throw new AdapterError(`Query failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Executes an INSERT/UPDATE/DELETE/DDL statement, by default inside a transaction.
   * @param statement - Write or DDL statement.
   * @param params - Optional named parameters.
   * @param transactional - Defaults to `true`. Pass `false` to run in autocommit mode instead — required for
   *   `CREATE DATABASE`, `DROP DATABASE`, and `ALTER DATABASE ... SET SINGLE_USER`, which SQL Server refuses to
   *   run inside an explicit transaction at all (error 226).
   * @returns Rows affected.
   * @throws {AdapterError} on execution failure. Transactional: the message states whether the transaction
   *   rolled back cleanly. Non-transactional: the message states plainly that no rollback was attempted.
   */
  async executeCommand(
    statement: string,
    params?: Record<string, unknown>,
    transactional = true
  ): Promise<CommandResult> {
    if (!transactional) {
      const request = this.requirePool().request();
      bindParams(request, params);
      try {
        const result = await request.query(statement);
        return { rowsAffected: sumRowsAffected(result.rowsAffected) };
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        throw new AdapterError(
          `Command failed (non-transactional — no rollback attempted; any partial effects persist): ${cause}`
        );
      }
    }

    return this.runInTransaction(
      async (tx) => {
        const request = new sql.Request(tx);
        bindParams(request, params);
        const result = await request.query(statement);
        return { rowsAffected: sumRowsAffected(result.rowsAffected) };
      },
      (cause, rolledBack, note) =>
        `Command failed (${describeRollbackStatus(rolledBack, note && `${note} — retry with transactional: false`)}): ${cause}`
    );
  }

  /**
   * Calls a named stored procedure inside a transaction.
   * @param name - Procedure name.
   * @param params - Optional parameters.
   * @returns Rows, rows affected, and return value.
   * @throws {AdapterError} if the procedure does not exist or execution fails; the message states rollback status.
   */
  async executeStoredProcedure(name: string, params?: Record<string, unknown>): Promise<ProcedureResult> {
    return this.runInTransaction(
      async (tx) => {
        const request = new sql.Request(tx);
        bindParams(request, params);
        const result = await request.execute(name);
        const rows = result.recordset ?? [];
        return {
          rows,
          rowCount: rows.length,
          rowsAffected: sumRowsAffected(result.rowsAffected),
          returnValue: result.returnValue,
        };
      },
      (cause, rolledBack, note) => `Stored procedure '${name}' failed (${describeRollbackStatus(rolledBack, note)}): ${cause}`
    );
  }

  /**
   * Executes a multi-batch script, split on `GO` delimiters.
   * @param scriptText - Full script (may contain DDL, comments, batches).
   * @param transactional - Defaults to `true` (all batches inside a single all-or-nothing transaction).
   *   Pass `false` to run every batch sequentially in autocommit instead — no rollback on any failure,
   *   batches before the failing one keep their effects. Required when the script contains `CREATE DATABASE`,
   *   `DROP DATABASE`, or `ALTER DATABASE ... SET SINGLE_USER`, which SQL Server refuses to run inside an
   *   explicit transaction at all (error 226) — those statements have no path to success under the
   *   transactional default.
   * @returns Batches executed and rows affected.
   * @throws {AdapterError} on any batch failure, naming the failing batch's index and source line range.
   *   Transactional: also states whether the whole-script rollback actually succeeded (some DDL cannot run
   *   inside a transaction at all). Non-transactional: states plainly that no rollback was attempted.
   */
  async executeScript(scriptText: string, transactional = true): Promise<ScriptResult> {
    const batches = splitGoBatches(scriptText);
    let currentBatchIndex = 0;

    if (!transactional) {
      const pool = this.requirePool();
      let rowsAffected = 0;
      try {
        for (let i = 0; i < batches.length; i++) {
          currentBatchIndex = i;
          const request = pool.request();
          const result = await request.batch(batches[i].text);
          rowsAffected += sumRowsAffected(result.rowsAffected);
        }
        return { batchesExecuted: batches.length, rowsAffected };
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        const batch = batches[currentBatchIndex];
        const location = batch ? ` (lines ${batch.startLine}-${batch.endLine})` : "";
        throw new AdapterError(
          `Script failed at batch ${currentBatchIndex + 1} of ${batches.length}${location} ` +
            `(non-transactional — no rollback attempted; batches before this one persist): ${cause}`
        );
      }
    }

    return this.runInTransaction(
      async (tx) => {
        let rowsAffected = 0;
        for (let i = 0; i < batches.length; i++) {
          currentBatchIndex = i;
          const request = new sql.Request(tx);
          const result = await request.batch(batches[i].text);
          rowsAffected += sumRowsAffected(result.rowsAffected);
        }
        return { batchesExecuted: batches.length, rowsAffected };
      },
      (cause, rolledBack, note) => {
        const batch = batches[currentBatchIndex];
        const location = batch ? ` (lines ${batch.startLine}-${batch.endLine})` : "";
        return (
          `Script failed at batch ${currentBatchIndex + 1} of ${batches.length}${location} ` +
          `(${describeRollbackStatus(rolledBack, note && `${note} — retry with transactional: false`)}): ${cause}`
        );
      }
    );
  }

  /** Runs a catalog query with bound parameters and returns its recordset, wrapping failures in `AdapterError`. */
  private async queryCatalog<T>(statement: string, params?: Record<string, unknown>): Promise<T[]> {
    const request = this.requirePool().request();
    bindParams(request, params);
    try {
      const result = await request.query(statement);
      return (result.recordset ?? []) as T[];
    } catch (err) {
      throw new AdapterError(`Catalog query failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Lists tables, views, and stored procedures via `sys.objects`, optionally filtered to one schema.
   * @param schema - Optional schema name filter.
   * @returns Objects in the database, excluding system objects.
   * @throws {AdapterError} on query failure.
   */
  async listObjects(schema?: string): Promise<ListObjectsResult> {
    const rows = await this.queryCatalog<{ schemaName: string; objName: string; objType: string }>(
      `SELECT s.name AS schemaName, o.name AS objName, o.type AS objType
       FROM sys.objects o
       JOIN sys.schemas s ON o.schema_id = s.schema_id
       WHERE o.type IN ('U','V','P') AND o.is_ms_shipped = 0
         AND (@schema IS NULL OR s.name = @schema)
       ORDER BY s.name, o.name`,
      { "@schema": schema ?? null }
    );

    return {
      objects: rows.map((r) => ({
        schema: r.schemaName,
        name: r.objName,
        type: OBJECT_TYPE_CODES[r.objType.trim()] ?? "table",
      })),
    };
  }

  /**
   * Describes a table, view, or stored procedure by name via `sys.*` catalog views.
   * @param name - Unqualified object name.
   * @param schema - Optional schema filter to disambiguate.
   * @returns The object's structure: columns/keys/indexes for a table or view, or parameter signature for a procedure.
   * @throws {Error} if no object matches or the name is ambiguous across schemas.
   * @throws {AdapterError} on query failure.
   */
  async describeObject(name: string, schema?: string): Promise<ObjectDescription> {
    const candidates = await this.queryCatalog<{
      schemaName: string;
      objName: string;
      objType: string;
      objectId: number;
    }>(
      `SELECT s.name AS schemaName, o.name AS objName, o.type AS objType, o.object_id AS objectId
       FROM sys.objects o
       JOIN sys.schemas s ON o.schema_id = s.schema_id
       WHERE o.name = @name AND o.type IN ('U','V','P') AND o.is_ms_shipped = 0
         AND (@schema IS NULL OR s.name = @schema)`,
      { "@name": name, "@schema": schema ?? null }
    );

    if (candidates.length === 0) {
      const scope = schema ? `schema '${schema}'` : "any schema";
      throw new Error(`No table, view, or procedure named '${name}' found in ${scope}.`);
    }
    if (candidates.length > 1) {
      const qualified = candidates.map((c) => `${c.schemaName}.${c.objName}`).join(", ");
      throw new Error(`'${name}' is ambiguous across multiple schemas: ${qualified}. Pass 'schema' to disambiguate.`);
    }

    const target = candidates[0];
    const kind = OBJECT_TYPE_CODES[target.objType.trim()];

    // OBJECT_DEFINITION returns NULL for a table, an encrypted module, or a caller without
    // VIEW DEFINITION; any of those leaves `definition` absent rather than failing the describe.
    let definition: string | undefined;
    if (kind === "view" || kind === "procedure") {
      const defRows = await this.queryCatalog<{ def: string | null }>(
        `SELECT OBJECT_DEFINITION(@objectId) AS def`,
        { "@objectId": target.objectId }
      );
      definition = defRows[0]?.def ?? undefined;
    }

    if (kind === "procedure") {
      const parameters = await this.queryCatalog<{
        paramName: string;
        typeName: string;
        isOutput: boolean;
        hasDefault: boolean;
      }>(
        `SELECT p.name AS paramName, ty.name AS typeName, p.is_output AS isOutput, p.has_default_value AS hasDefault
         FROM sys.parameters p
         JOIN sys.types ty ON p.user_type_id = ty.user_type_id
         WHERE p.object_id = @objectId
         ORDER BY p.parameter_id`,
        { "@objectId": target.objectId }
      );

      return {
        kind: "procedure",
        schema: target.schemaName,
        name: target.objName,
        parameters: parameters.map((p) => ({
          name: p.paramName,
          type: p.typeName,
          output: p.isOutput,
          hasDefault: p.hasDefault,
        })),
        ...(definition !== undefined ? { definition } : {}),
      };
    }

    const columns = await this.queryCatalog<{
      colName: string;
      typeName: string;
      isNullable: boolean;
      isIdentity: boolean;
      defaultDefinition: string | null;
    }>(
      `SELECT c.name AS colName, ty.name AS typeName, c.is_nullable AS isNullable, c.is_identity AS isIdentity,
              dc.definition AS defaultDefinition
       FROM sys.columns c
       JOIN sys.types ty ON c.user_type_id = ty.user_type_id
       LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
       WHERE c.object_id = @objectId
       ORDER BY c.column_id`,
      { "@objectId": target.objectId }
    );

    const primaryKeyRows = await this.queryCatalog<{ colName: string }>(
      `SELECT c.name AS colName
       FROM sys.key_constraints kc
       JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id
       JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       WHERE kc.parent_object_id = @objectId AND kc.type = 'PK'
       ORDER BY ic.key_ordinal`,
      { "@objectId": target.objectId }
    );

    const fkRows = await this.queryCatalog<{
      fkName: string;
      localColumn: string;
      refSchema: string;
      refTable: string;
      refColumn: string;
    }>(
      `SELECT fk.name AS fkName, pc.name AS localColumn, rs.name AS refSchema, rt.name AS refTable, rc.name AS refColumn
       FROM sys.foreign_keys fk
       JOIN sys.foreign_key_columns fc ON fc.constraint_object_id = fk.object_id
       JOIN sys.columns pc ON pc.object_id = fc.parent_object_id AND pc.column_id = fc.parent_column_id
       JOIN sys.columns rc ON rc.object_id = fc.referenced_object_id AND rc.column_id = fc.referenced_column_id
       JOIN sys.tables rt ON rt.object_id = fc.referenced_object_id
       JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
       WHERE fk.parent_object_id = @objectId
       ORDER BY fk.name, fc.constraint_column_id`,
      { "@objectId": target.objectId }
    );

    const indexRows = await this.queryCatalog<{
      idxName: string;
      isUnique: boolean;
      colName: string;
    }>(
      `SELECT i.name AS idxName, i.is_unique AS isUnique, c.name AS colName
       FROM sys.indexes i
       JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
       JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       WHERE i.object_id = @objectId AND i.type > 0 AND i.name IS NOT NULL
       ORDER BY i.name, ic.key_ordinal`,
      { "@objectId": target.objectId }
    );

    const foreignKeysByName = new Map<string, ForeignKeyInfo>();
    for (const row of fkRows) {
      let fk = foreignKeysByName.get(row.fkName);
      if (!fk) {
        fk = { columns: [], referencesTable: `${row.refSchema}.${row.refTable}`, referencesColumns: [] };
        foreignKeysByName.set(row.fkName, fk);
      }
      fk.columns.push(row.localColumn);
      fk.referencesColumns.push(row.refColumn);
    }
    const foreignKeys: ForeignKeyInfo[] = [...foreignKeysByName.values()];

    const indexes: IndexInfo[] = [];
    for (const row of indexRows) {
      const existing = indexes.find((i) => i.name === row.idxName);
      if (existing) {
        existing.columns.push(row.colName);
      } else {
        indexes.push({ name: row.idxName, unique: row.isUnique, columns: [row.colName] });
      }
    }

    return {
      kind: kind as "table" | "view",
      schema: target.schemaName,
      name: target.objName,
      columns: columns.map((c) => ({
        name: c.colName,
        type: c.typeName,
        nullable: c.isNullable,
        identity: c.isIdentity,
        defaultDefinition: c.defaultDefinition ?? undefined,
      })),
      primaryKey: primaryKeyRows.map((r) => r.colName),
      foreignKeys,
      indexes,
      ...(definition !== undefined ? { definition } : {}),
    };
  }
}
