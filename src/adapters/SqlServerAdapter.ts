import sql from "mssql";
import { AdapterError } from "../errors.js";
import { resolveTarget, type ResolvedTarget } from "../permission/targetHostGate.js";
import type {
  CommandResult,
  ConnectionContext,
  DatabaseAdapter,
  DbKind,
  ProcedureResult,
  QueryResult,
  ScriptResult,
} from "./DatabaseAdapter.js";

const GO_BATCH_SEPARATOR = /^\s*GO\s*;?\s*$/i;

/**
 * Splits a script's text into batches on `GO` lines (SQL Server's
 * client-side batch separator — not valid T-SQL, so the server never sees
 * the literal token). Naive line-based split for M1; M2 hardens this for
 * `GO` inside comments/strings and `GO <count>`.
 */
export function splitGoBatches(scriptText: string): string[] {
  const lines = scriptText.split(/\r?\n/);
  const batches: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (GO_BATCH_SEPARATOR.test(line)) {
      const batch = current.join("\n").trim();
      if (batch.length > 0) batches.push(batch);
      current = [];
    } else {
      current.push(line);
    }
  }

  const last = current.join("\n").trim();
  if (last.length > 0) batches.push(last);

  return batches;
}

function bindParams(request: sql.Request, params?: Record<string, unknown>): void {
  if (!params) return;
  for (const [name, value] of Object.entries(params)) {
    request.input(name, value);
  }
}

function sumRowsAffected(rowsAffected: number[]): number {
  return rowsAffected.reduce((total, n) => total + n, 0);
}

/**
 * SQL Server implementation of the DatabaseAdapter interface.
 * Built on the `mssql` driver; manages connection pooling, parameter binding, and batch splitting.
 */
export class SqlServerAdapter implements DatabaseAdapter {
  readonly kind: DbKind = "sqlserver";

  private pool?: sql.ConnectionPool;
  private resolved?: ResolvedTarget;

  /**
   * Establishes a connection to a SQL Server instance.
   * Resolves the hostname once to prevent DNS-rebinding between permission check and connect.
   * @param ctx - Connection credentials and target.
   * @throws {AdapterError} if DNS resolution fails or the connection cannot be established.
   */
  async connect(ctx: ConnectionContext): Promise<void> {
    this.resolved = await resolveTarget(ctx.host);

    const config: sql.config = {
      server: this.resolved.connectHost,
      port: ctx.port,
      database: ctx.database,
      user: ctx.user,
      password: ctx.password,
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
   * Executes an INSERT/UPDATE/DELETE/DDL statement.
   * @param statement - Write or DDL statement.
   * @param params - Optional named parameters.
   * @returns Rows affected.
   * @throws {AdapterError} on command execution failure.
   */
  async executeCommand(statement: string, params?: Record<string, unknown>): Promise<CommandResult> {
    const request = this.requirePool().request();
    bindParams(request, params);

    try {
      const result = await request.query(statement);
      return { rowsAffected: sumRowsAffected(result.rowsAffected) };
    } catch (err) {
      throw new AdapterError(`Command failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Calls a named stored procedure.
   * @param name - Procedure name.
   * @param params - Optional parameters.
   * @returns Rows, rows affected, and return value.
   * @throws {AdapterError} if the procedure does not exist or execution fails.
   */
  async executeStoredProcedure(name: string, params?: Record<string, unknown>): Promise<ProcedureResult> {
    const request = this.requirePool().request();
    bindParams(request, params);

    try {
      const result = await request.execute(name);
      const rows = result.recordset ?? [];
      return {
        rows,
        rowCount: rows.length,
        rowsAffected: sumRowsAffected(result.rowsAffected),
        returnValue: result.returnValue,
      };
    } catch (err) {
      throw new AdapterError(`Stored procedure '${name}' failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Executes a multi-batch script, split on `GO` delimiters.
   * @param scriptText - Full script (may contain DDL, comments, batches).
   * @returns Batches executed and rows affected.
   * @throws {AdapterError} on any batch failure (no rollback in M1; earlier batches may have succeeded).
   */
  async executeScript(scriptText: string): Promise<ScriptResult> {
    const batches = splitGoBatches(scriptText);
    let rowsAffected = 0;

    for (let i = 0; i < batches.length; i++) {
      const request = this.requirePool().request();
      try {
        const result = await request.batch(batches[i]);
        rowsAffected += sumRowsAffected(result.rowsAffected);
      } catch (err) {
        throw new AdapterError(
          `Script failed at batch ${i + 1} of ${batches.length} (no transaction in M1 — earlier batches ` +
            `remain committed): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    return { batchesExecuted: batches.length, rowsAffected };
  }
}
