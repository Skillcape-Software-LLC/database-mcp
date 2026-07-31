import sql from "mssql";
import { AdapterError } from "../errors.js";
import { resolveTarget, type ResolvedTarget } from "../permission/targetHostGate.js";
import { splitGoBatches } from "./goBatchSplitter.js";
import type {
  CommandResult,
  ConnectionContext,
  DatabaseAdapter,
  DbKind,
  ProcedureResult,
  QueryResult,
  ScriptResult,
} from "./DatabaseAdapter.js";

/** SQL Server error number for "statement not allowed within a multi-statement transaction" (e.g. most CREATE DATABASE forms). */
const ERROR_NOT_ALLOWED_IN_TRANSACTION = 226;

function bindParams(request: sql.Request, params?: Record<string, unknown>): void {
  if (!params) return;
  for (const [name, value] of Object.entries(params)) {
    request.input(name, value);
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
   * Executes an INSERT/UPDATE/DELETE/DDL statement inside a transaction.
   * @param statement - Write or DDL statement.
   * @param params - Optional named parameters.
   * @returns Rows affected.
   * @throws {AdapterError} on execution failure; the message states whether the transaction rolled back cleanly.
   */
  async executeCommand(statement: string, params?: Record<string, unknown>): Promise<CommandResult> {
    return this.runInTransaction(
      async (tx) => {
        const request = new sql.Request(tx);
        bindParams(request, params);
        const result = await request.query(statement);
        return { rowsAffected: sumRowsAffected(result.rowsAffected) };
      },
      (cause, rolledBack, note) => `Command failed (${describeRollbackStatus(rolledBack, note)}): ${cause}`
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
   * Executes a multi-batch script, split on `GO` delimiters, inside a single transaction.
   * @param scriptText - Full script (may contain DDL, comments, batches).
   * @returns Batches executed and rows affected.
   * @throws {AdapterError} on any batch failure, naming the failing batch's index and source line range,
   *   and stating whether the whole-script rollback actually succeeded (some DDL cannot run in a transaction at all).
   */
  async executeScript(scriptText: string): Promise<ScriptResult> {
    const batches = splitGoBatches(scriptText);
    let currentBatchIndex = 0;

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
          `(${describeRollbackStatus(rolledBack, note)}): ${cause}`
        );
      }
    );
  }
}
