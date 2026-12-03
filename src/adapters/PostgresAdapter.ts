import { Client } from "pg";
import { AdapterError } from "../errors.js";
import { resolveTarget, type ResolvedTarget } from "../permission/targetHostGate.js";
import { bindNamedParams } from "./pgNamedParams.js";
import { splitPgStatements } from "./pgStatementSplitter.js";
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
  ProcedureResult,
  QueryResult,
  ScriptResult,
} from "./DatabaseAdapter.js";

/** Postgres SQLSTATE for "statement cannot run inside a transaction block" (e.g. CREATE DATABASE, CREATE INDEX CONCURRENTLY, VACUUM). */
const SQLSTATE_ACTIVE_SQL_TRANSACTION = "25001";

function describeRollbackStatus(rolledBack: boolean, note: string | undefined): string {
  const status = rolledBack
    ? "transaction rolled back — no changes committed"
    : "ROLLBACK FAILED — partial changes may persist";
  return note ? `${status}; ${note}` : status;
}

/**
 * PostgreSQL implementation of the DatabaseAdapter interface.
 * Built on the `pg` driver; manages a single connection, positional-parameter rewriting,
 * `;`-based statement splitting, and transactions.
 */
export class PostgresAdapter implements DatabaseAdapter {
  readonly kind: DbKind = "postgres";

  private client?: Client;
  private resolved?: ResolvedTarget;

  /**
   * Establishes a connection to a Postgres instance.
   * Resolves the hostname once to prevent DNS-rebinding between permission check and connect.
   * @param ctx - Connection credentials and target.
   * @param options - Optional per-call behavior tuning (e.g. request timeout override).
   * @throws {AdapterError} if DNS resolution fails or the connection cannot be established.
   */
  async connect(ctx: ConnectionContext, options?: ConnectOptions): Promise<void> {
    this.resolved = await resolveTarget(ctx.host);

    const client = new Client({
      host: this.resolved.connectHost,
      port: ctx.port ?? 5432,
      database: ctx.database,
      user: ctx.user,
      password: ctx.password,
      query_timeout: options?.requestTimeoutMs,
    });

    // An unhandled 'error' event on a pg.Client (e.g. an unexpected server-side disconnect) is a
    // process-level crash by default. Log to stderr only — stdout carries MCP protocol frames.
    client.on("error", (err) => {
      console.error(`[PostgresAdapter] connection error: ${err instanceof Error ? err.message : String(err)}`);
    });

    try {
      await client.connect();
    } catch (err) {
      throw new AdapterError(`Failed to connect to '${ctx.host}': ${err instanceof Error ? err.message : String(err)}`);
    }
    this.client = client;
  }

  /** Closes the connection and cleans up resources. */
  async disconnect(): Promise<void> {
    await this.client?.end();
    this.client = undefined;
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

  private requireClient(): Client {
    if (!this.client) {
      throw new AdapterError("Adapter is not connected.");
    }
    return this.client;
  }

  /**
   * Runs `work` inside `BEGIN`/`COMMIT`, rolling back on failure. The rollback attempt's actual
   * outcome (not an assumption) determines what `describeFailure` is told — some DDL (SQLSTATE
   * 25001) can't run in a transaction at all, so the reported status is always the observed one.
   * @throws {AdapterError} built from `describeFailure(cause, rolledBack, note)` on any failure.
   */
  private async runInTransaction<T>(
    work: () => Promise<T>,
    describeFailure: (cause: string, rolledBack: boolean, note: string | undefined) => string
  ): Promise<T> {
    const client = this.requireClient();
    await client.query("BEGIN");

    try {
      const result = await work();
      await client.query("COMMIT");
      return result;
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      const sqlState = err instanceof Error && "code" in err ? (err as Error & { code?: string }).code : undefined;

      let rolledBack = false;
      try {
        await client.query("ROLLBACK");
        rolledBack = true;
      } catch {
        rolledBack = false;
      }

      const note =
        sqlState === SQLSTATE_ACTIVE_SQL_TRANSACTION
          ? "this statement cannot run inside a transaction block (SQLSTATE 25001)"
          : undefined;

      throw new AdapterError(describeFailure(cause, rolledBack, note));
    }
  }

  /**
   * Executes a read-only query.
   * @param statement - SELECT or WITH ... SELECT statement (pre-validated).
   * @param params - Optional named parameters (`:name` or `@name`).
   * @returns Rows and row count.
   * @throws {AdapterError} on query execution failure.
   */
  async executeQuery(statement: string, params?: Record<string, unknown>): Promise<QueryResult> {
    const { text, values } = bindNamedParams(statement, params);
    try {
      const result = await this.requireClient().query(text, values);
      const rows = result.rows ?? [];
      return { rows, rowCount: rows.length };
    } catch (err) {
      throw new AdapterError(`Query failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Executes an INSERT/UPDATE/DELETE/DDL statement, by default inside a transaction.
   * @param statement - Write or DDL statement.
   * @param params - Optional named parameters.
   * @param transactional - Defaults to `true`. Pass `false` to run in autocommit mode instead — required
   *   for `CREATE DATABASE`, `DROP DATABASE`, `CREATE INDEX CONCURRENTLY`, `REINDEX CONCURRENTLY`, and
   *   `VACUUM`, which Postgres refuses to run inside a transaction block at all (SQLSTATE 25001).
   * @returns Rows affected.
   * @throws {AdapterError} on execution failure. Transactional: the message states whether the transaction
   *   rolled back cleanly. Non-transactional: the message states plainly that no rollback was attempted.
   */
  async executeCommand(
    statement: string,
    params?: Record<string, unknown>,
    transactional = true
  ): Promise<CommandResult> {
    const { text, values } = bindNamedParams(statement, params);

    if (!transactional) {
      try {
        const result = await this.requireClient().query(text, values);
        return { rowsAffected: result.rowCount ?? 0 };
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        throw new AdapterError(
          `Command failed (non-transactional — no rollback attempted; any partial effects persist): ${cause}`
        );
      }
    }

    return this.runInTransaction(
      async () => {
        const result = await this.requireClient().query(text, values);
        return { rowsAffected: result.rowCount ?? 0 };
      },
      (cause, rolledBack, note) =>
        `Command failed (${describeRollbackStatus(rolledBack, note && `${note} — retry with transactional: false`)}): ${cause}`
    );
  }

  /**
   * Calls a named function or procedure inside a transaction. Dispatches on the routine's catalog-
   * reported kind: `CALL schema.name(argname => $1, ...)` for a procedure, `SELECT * FROM
   * schema.name(argname => $1, ...)` for a function (its scalar/row result lands in `rows`, and
   * `returnValue` is always `undefined` — Postgres has no SQL Server-style procedure return code).
   * Every key in `params` must name a real argument of the resolved routine; that check is the
   * injection containment for this call, since argument names (never values) are interpolated into
   * the SQL text — only names the catalog itself returned are ever emitted.
   * @param name - Function or procedure name.
   * @param params - Optional named parameters, bound positionally.
   * @throws {AdapterError} on execution failure; the message states rollback status.
   * @throws {Error} if the name is not found, is ambiguous/overloaded, or `params` names an unknown argument.
   */
  async executeStoredProcedure(name: string, params?: Record<string, unknown>): Promise<ProcedureResult> {
    const candidates = await this.queryCatalog<{
      schemaName: string;
      routineName: string;
      oid: number;
      prokind: string;
      signature: string | null;
    }>(
      `SELECT n.nspname AS "schemaName", p.proname AS "routineName", p.oid AS "oid", p.prokind AS "prokind",
              pg_catalog.pg_get_function_identity_arguments(p.oid) AS "signature"
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE p.proname = $1 AND p.prokind IN ('f','p')
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
      [name]
    );

    if (candidates.length === 0) {
      throw new Error(`No function or procedure named '${name}' found.`);
    }
    if (candidates.length > 1) {
      const qualified = candidates.map((c) => `${c.schemaName}.${c.routineName}(${c.signature ?? ""})`).join(", ");
      throw new Error(`'${name}' is ambiguous (overloaded or present in multiple schemas): ${qualified}.`);
    }

    const routine = candidates[0];

    const argNameRows = await this.queryCatalog<{ argName: string }>(
      `SELECT unnest(COALESCE(proargnames, ARRAY[]::text[])) AS "argName" FROM pg_catalog.pg_proc WHERE oid = $1`,
      [routine.oid]
    );
    const validArgNames = new Set(argNameRows.map((r) => r.argName));

    const entries = Object.entries(params ?? {});
    for (const [key] of entries) {
      if (!validArgNames.has(key)) {
        throw new Error(
          `'${key}' is not a valid argument name for '${routine.schemaName}.${routine.routineName}'. ` +
            `Valid names: ${[...validArgNames].join(", ") || "(none)"}.`
        );
      }
    }

    const qualifiedName = `"${routine.schemaName}"."${routine.routineName}"`;
    const argList = entries.map(([argName], i) => `${argName} => $${i + 1}`).join(", ");
    const values = entries.map(([, value]) => value);
    const callStatement =
      routine.prokind === "p" ? `CALL ${qualifiedName}(${argList})` : `SELECT * FROM ${qualifiedName}(${argList})`;

    return this.runInTransaction(
      async () => {
        const result = await this.requireClient().query(callStatement, values);
        const rows = result.rows ?? [];
        return {
          rows,
          rowCount: rows.length,
          rowsAffected: result.rowCount ?? 0,
          returnValue: undefined,
        };
      },
      (cause, rolledBack, note) => `Routine '${name}' failed (${describeRollbackStatus(rolledBack, note)}): ${cause}`
    );
  }

  /**
   * Executes a multi-statement script, split on top-level `;` (dollar-quoted function bodies preserved intact).
   * @param scriptText - Full script (may contain DDL, comments, dollar-quoted routine bodies).
   * @param transactional - Defaults to `true` (all statements inside a single all-or-nothing transaction).
   *   Pass `false` to run every statement sequentially in autocommit instead — no rollback on failure,
   *   statements before the failing one keep their effects. Required when the script contains
   *   `CREATE DATABASE`, `DROP DATABASE`, `CREATE INDEX CONCURRENTLY`, `REINDEX CONCURRENTLY`, or `VACUUM`
   *   (SQLSTATE 25001 under the transactional default).
   * @returns Statements executed and rows affected.
   * @throws {AdapterError} on any statement failure, naming the failing statement's index and source line range.
   * @throws {Error} if the script contains a psql meta-command (\i, \connect, etc.), which cannot be sent
   *   over the wire protocol.
   */
  async executeScript(scriptText: string, transactional = true): Promise<ScriptResult> {
    const batches = splitPgStatements(scriptText);
    let currentBatchIndex = 0;

    if (!transactional) {
      const client = this.requireClient();
      let rowsAffected = 0;
      try {
        for (let i = 0; i < batches.length; i++) {
          currentBatchIndex = i;
          const result = await client.query(batches[i].text);
          rowsAffected += result.rowCount ?? 0;
        }
        return { batchesExecuted: batches.length, rowsAffected };
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        const batch = batches[currentBatchIndex];
        const location = batch ? ` (lines ${batch.startLine}-${batch.endLine})` : "";
        throw new AdapterError(
          `Script failed at statement ${currentBatchIndex + 1} of ${batches.length}${location} ` +
            `(non-transactional — no rollback attempted; statements before this one persist): ${cause}`
        );
      }
    }

    return this.runInTransaction(
      async () => {
        const client = this.requireClient();
        let rowsAffected = 0;
        for (let i = 0; i < batches.length; i++) {
          currentBatchIndex = i;
          const result = await client.query(batches[i].text);
          rowsAffected += result.rowCount ?? 0;
        }
        return { batchesExecuted: batches.length, rowsAffected };
      },
      (cause, rolledBack, note) => {
        const batch = batches[currentBatchIndex];
        const location = batch ? ` (lines ${batch.startLine}-${batch.endLine})` : "";
        return (
          `Script failed at statement ${currentBatchIndex + 1} of ${batches.length}${location} ` +
          `(${describeRollbackStatus(rolledBack, note && `${note} — retry with transactional: false`)}): ${cause}`
        );
      }
    );
  }

  /** Runs a catalog query with positional parameters and returns its rows, wrapping failures in `AdapterError`. */
  private async queryCatalog<T>(statement: string, values?: unknown[]): Promise<T[]> {
    try {
      const result = await this.requireClient().query(statement, values);
      return (result.rows ?? []) as T[];
    } catch (err) {
      throw new AdapterError(`Catalog query failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Lists tables, views, and functions/procedures via `pg_catalog`, optionally filtered to one schema.
   * @param schema - Optional schema name filter.
   * @returns Objects in the database, excluding system catalogs.
   * @throws {AdapterError} on query failure.
   */
  async listObjects(schema?: string): Promise<ListObjectsResult> {
    const rows = await this.queryCatalog<{ schemaName: string; objName: string; objType: "table" | "view" | "procedure" }>(
      `SELECT n.nspname AS "schemaName", c.relname AS "objName",
              CASE WHEN c.relkind IN ('r','p') THEN 'table' ELSE 'view' END AS "objType"
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r','p','v','m')
         AND n.nspname NOT IN ('pg_catalog','information_schema')
         AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'
         AND ($1::text IS NULL OR n.nspname = $1::text)
       UNION ALL
       SELECT n.nspname, p.proname, 'procedure'
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prokind IN ('f','p')
         AND n.nspname NOT IN ('pg_catalog','information_schema')
         AND ($1::text IS NULL OR n.nspname = $1::text)
       ORDER BY 1, 2`,
      [schema ?? null]
    );

    return { objects: rows.map((r) => ({ schema: r.schemaName, name: r.objName, type: r.objType })) };
  }

  /**
   * Describes a table, view, or routine by name via `pg_catalog`.
   * @param name - Unqualified object name.
   * @param schema - Optional schema filter to disambiguate.
   * @returns The object's structure: columns/keys/indexes for a table or view, or parameter signature for a routine.
   * @throws {Error} if no object matches, or the name is ambiguous across schemas or overloaded within one.
   * @throws {AdapterError} on query failure.
   */
  async describeObject(name: string, schema?: string): Promise<ObjectDescription> {
    const candidates = await this.queryCatalog<{
      schemaName: string;
      objName: string;
      oid: number;
      objKind: "table" | "view" | "procedure";
      signature: string | null;
    }>(
      `SELECT n.nspname AS "schemaName", c.relname AS "objName", c.oid AS "oid",
              CASE WHEN c.relkind IN ('r','p') THEN 'table' ELSE 'view' END AS "objKind",
              NULL::text AS "signature"
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relname = $1 AND c.relkind IN ('r','p','v','m')
         AND n.nspname NOT IN ('pg_catalog','information_schema')
         AND ($2::text IS NULL OR n.nspname = $2::text)
       UNION ALL
       SELECT n.nspname, p.proname, p.oid, 'procedure', pg_catalog.pg_get_function_identity_arguments(p.oid)
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE p.proname = $1 AND p.prokind IN ('f','p')
         AND n.nspname NOT IN ('pg_catalog','information_schema')
         AND ($2::text IS NULL OR n.nspname = $2::text)`,
      [name, schema ?? null]
    );

    if (candidates.length === 0) {
      const scope = schema ? `schema '${schema}'` : "any schema";
      throw new Error(`No table, view, or routine named '${name}' found in ${scope}.`);
    }
    if (candidates.length > 1) {
      const qualified = candidates
        .map((c) => (c.objKind === "procedure" ? `${c.schemaName}.${c.objName}(${c.signature ?? ""})` : `${c.schemaName}.${c.objName}`))
        .join(", ");
      throw new Error(
        `'${name}' is ambiguous: ${qualified}. Pass 'schema' to disambiguate (overloaded routines within one schema cannot be disambiguated this way).`
      );
    }

    const target = candidates[0];

    // Saved source: pg_get_viewdef for a view or materialized view, pg_get_functiondef for a
    // function or procedure (prokind f/p only, so never an aggregate, which it rejects). A NULL
    // leaves `definition` absent rather than failing the describe.
    let definition: string | undefined;
    if (target.objKind === "view" || target.objKind === "procedure") {
      const defSql = target.objKind === "view"
        ? `SELECT pg_catalog.pg_get_viewdef($1::oid, true) AS "def"`
        : `SELECT pg_catalog.pg_get_functiondef($1::oid) AS "def"`;
      const defRows = await this.queryCatalog<{ def: string | null }>(defSql, [target.oid]);
      definition = defRows[0]?.def ?? undefined;
    }

    if (target.objKind === "procedure") {
      const parameters = await this.queryCatalog<{
        paramName: string;
        typeName: string;
        paramMode: string;
        hasDefault: boolean;
      }>(
        `SELECT COALESCE(p.proargnames[i], '$' || i) AS "paramName",
                pg_catalog.format_type(COALESCE(p.proallargtypes[i], p.proargtypes[i-1]), NULL) AS "typeName",
                COALESCE(p.proargmodes[i], 'i') AS "paramMode",
                (i > (p.pronargs - p.pronargdefaults)) AS "hasDefault"
         FROM pg_catalog.pg_proc p
         CROSS JOIN LATERAL generate_series(1, COALESCE(array_length(p.proallargtypes, 1), p.pronargs)) AS i
         WHERE p.oid = $1
         ORDER BY i`,
        [target.oid]
      );

      return {
        kind: "procedure",
        schema: target.schemaName,
        name: target.objName,
        parameters: parameters.map((p) => ({
          name: p.paramName,
          type: p.typeName,
          output: p.paramMode === "o" || p.paramMode === "b" || p.paramMode === "t",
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
      `SELECT a.attname AS "colName", pg_catalog.format_type(a.atttypid, a.atttypmod) AS "typeName",
              NOT a.attnotnull AS "isNullable",
              COALESCE(a.attidentity <> '' OR pg_catalog.pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval(%', false) AS "isIdentity",
              pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS "defaultDefinition"
       FROM pg_catalog.pg_attribute a
       LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`,
      [target.oid]
    );

    const primaryKeyRows = await this.queryCatalog<{ colName: string }>(
      `SELECT a.attname AS "colName"
       FROM pg_catalog.pg_constraint con
       CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
       JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
       WHERE con.conrelid = $1 AND con.contype = 'p'
       ORDER BY k.ord`,
      [target.oid]
    );

    const fkRows = await this.queryCatalog<{
      fkName: string;
      localColumn: string;
      refSchema: string;
      refTable: string;
      refColumn: string;
    }>(
      `SELECT con.conname AS "fkName", a.attname AS "localColumn",
              rn.nspname AS "refSchema", rc.relname AS "refTable", ra.attname AS "refColumn"
       FROM pg_catalog.pg_constraint con
       CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(attnum, refattnum, ord)
       JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
       JOIN pg_catalog.pg_class rc ON rc.oid = con.confrelid
       JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
       JOIN pg_catalog.pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = k.refattnum
       WHERE con.conrelid = $1 AND con.contype = 'f'
       ORDER BY con.conname, k.ord`,
      [target.oid]
    );

    const indexRows = await this.queryCatalog<{
      idxName: string;
      isUnique: boolean;
      colName: string | null;
    }>(
      `SELECT ic.relname AS "idxName", i.indisunique AS "isUnique",
              COALESCE(a.attname, '(expression)') AS "colName"
       FROM pg_catalog.pg_index i
       JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
       CROSS JOIN LATERAL unnest(i.indkey::int[]) WITH ORDINALITY AS k(attnum, ord)
       LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
       WHERE i.indrelid = $1 AND k.ord <= i.indnkeyatts
       ORDER BY ic.relname, k.ord`,
      [target.oid]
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
      const existing = indexes.find((idx) => idx.name === row.idxName);
      if (existing) {
        existing.columns.push(row.colName ?? "(expression)");
      } else {
        indexes.push({ name: row.idxName, unique: row.isUnique, columns: [row.colName ?? "(expression)"] });
      }
    }

    return {
      kind: target.objKind as "table" | "view",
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
