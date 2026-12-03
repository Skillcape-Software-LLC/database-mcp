import type { DbKind } from "../adapters/DatabaseAdapter.js";
import { tokenizeTsql } from "./tsqlTokenizer.js";
import { tokenizePg } from "./pgTokenizer.js";
import { PermissionDeniedError } from "../errors.js";

/** Keywords whose presence marks a T-SQL statement as write-class or admin-class; never permitted in execute_query. */
const BLOCKED_KEYWORDS_TSQL: ReadonlySet<string> = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "MERGE",
  "EXEC",
  "EXECUTE",
  "GRANT",
  "REVOKE",
  "DENY",
  "INTO",
  "BACKUP",
  "RESTORE",
  "DBCC",
  "SHUTDOWN",
  "KILL",
  "RECONFIGURE",
  "OPENROWSET",
  "BULK",
  "WRITETEXT",
  "UPDATETEXT",
]);

/**
 * Keywords whose presence marks a Postgres statement as write-class or admin-class; never permitted
 * in execute_query. Distinct from the T-SQL set: Postgres has no EXEC (kept EXECUTE, for prepared
 * statements), and has write/admin surface T-SQL doesn't — COPY (including `COPY ... TO PROGRAM`,
 * arbitrary command execution), CALL, DO, VACUUM, REINDEX, CLUSTER, REFRESH, LOCK, NOTIFY/LISTEN,
 * COMMENT, SET/RESET, and a handful of superuser functions that read files or control sessions.
 */
const BLOCKED_KEYWORDS_POSTGRES: ReadonlySet<string> = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "MERGE",
  "GRANT",
  "REVOKE",
  "INTO",
  "EXECUTE",
  "CALL",
  "DO",
  "COPY",
  "VACUUM",
  "ANALYZE",
  "REINDEX",
  "CLUSTER",
  "REFRESH",
  "LOCK",
  "LISTEN",
  "NOTIFY",
  "UNLISTEN",
  "COMMENT",
  "SET",
  "RESET",
  "DISCARD",
  "PREPARE",
  "DEALLOCATE",
  "IMPORT",
  "SECURITY",
  "DBLINK",
  "LO_IMPORT",
  "LO_EXPORT",
  "PG_READ_FILE",
  "PG_READ_BINARY_FILE",
  "PG_LS_DIR",
  "PG_SLEEP",
  "NEXTVAL",
  "SETVAL",
  "PG_TERMINATE_BACKEND",
  "PG_CANCEL_BACKEND",
  "PG_RELOAD_CONF",
]);

/**
 * T-SQL keywords refused in execute_command / execute_local_script text against a `shared` target:
 * destructive DDL (DROP also covers ALTER ... DROP COLUMN/CONSTRAINT), database-level operations,
 * partition SWITCH-out, DISABLE (triggers, indexes), renames, permission changes, and server admin.
 */
const SHARED_DENY_TSQL: ReadonlySet<string> = new Set([
  "DROP",
  "TRUNCATE",
  "DATABASE",
  "RESTORE",
  "SWITCH",
  "DISABLE",
  "SP_RENAME",
  "GRANT",
  "REVOKE",
  "DENY",
  "DBCC",
  "SHUTDOWN",
  "KILL",
  "RECONFIGURE",
]);

/**
 * Postgres keywords refused in execute_command / execute_local_script text against a `shared`
 * target: destructive DDL (DROP also covers ALTER ... DROP and DROP OWNED), database-level
 * operations, renames, partition DETACH, DISABLE (triggers, RLS), ownership and permission changes,
 * and backend termination.
 */
const SHARED_DENY_POSTGRES: ReadonlySet<string> = new Set([
  "DROP",
  "TRUNCATE",
  "DATABASE",
  "RENAME",
  "DETACH",
  "DISABLE",
  "REASSIGN",
  "GRANT",
  "REVOKE",
  "PG_TERMINATE_BACKEND",
  "PG_CANCEL_BACKEND",
]);

function tokenizeFor(dialect: DbKind): (sql: string) => string[] {
  return dialect === "postgres" ? tokenizePg : tokenizeTsql;
}

/**
 * Best-effort guard for write tools against a `shared` target: rejects SQL text containing a
 * destructive-DDL or admin keyword as a real token (comments and string literals are ignored by the
 * dialect tokenizer). Deliberately NOT a guarantee: dynamic SQL (`EXEC('DROP ...')`,
 * `sp_executesql`, `EXECUTE format(...)`), stored procedure/function internals, Postgres
 * dollar-quoted bodies, and cross-database names are not inspected. Fails closed on an unquoted
 * identifier that matches a denied keyword - quote it to escape.
 * @param sql - Statement or whole script text to check.
 * @param dialect - Which engine's lexer/deny-list to apply.
 * @param tool - The calling tool, named in the error.
 * @param host - Target host, named in the error.
 * @throws {PermissionDeniedError} naming the first denied keyword found.
 */
export function assertSharedTierStatement(
  sql: string,
  dialect: DbKind,
  tool: "execute_command" | "execute_local_script",
  host: string
): void {
  const denied = dialect === "postgres" ? SHARED_DENY_POSTGRES : SHARED_DENY_TSQL;
  for (const token of tokenizeFor(dialect)(sql)) {
    const upper = token.toUpperCase();
    if (denied.has(upper)) {
      throw new PermissionDeniedError(
        `${tool} blocked: target host '${host}' is marked treatAsShared and the statement contains ` +
          `shared-tier denied keyword '${upper}'. Destructive DDL (DROP, TRUNCATE, rename, ...) is not ` +
          `permitted on shared databases. This check is best-effort; dynamic SQL and routine bodies are ` +
          `not inspected.`
      );
    }
  }
}

/**
 * Rejects any statement that isn't a plain read (`SELECT`/`WITH`) or that
 * contains a write-shaped or admin-shaped keyword as a real token, using a
 * dialect-appropriate lexer and keyword set (SQL Server's `[...]` bracket-quoting
 * and Postgres's `$$...$$` dollar-quoting are not interchangeable, and each
 * dialect has write/admin verbs the other doesn't). Fails closed: an unquoted
 * identifier that happens to match a blocked keyword is rejected too (quote it
 * to escape — bracket-quote on SQL Server, e.g. `AS [exec]`; double-quote on
 * Postgres, e.g. `AS "set"`).
 * @param statement - Statement to validate.
 * @param dialect - Which engine's lexer/keyword-set to apply.
 * @throws {Error} naming the offending token or non-read leading statement.
 */
export function assertReadOnlyStatement(statement: string, dialect: DbKind): void {
  const tokenize = tokenizeFor(dialect);
  const blockedKeywords = dialect === "postgres" ? BLOCKED_KEYWORDS_POSTGRES : BLOCKED_KEYWORDS_TSQL;
  const tokens = tokenize(statement);

  if (tokens.length === 0) {
    throw new Error("execute_query rejected: statement is empty after removing comments/literals.");
  }

  const leading = tokens[0].toUpperCase();
  if (leading !== "SELECT" && leading !== "WITH") {
    throw new Error(`execute_query only permits SELECT/WITH statements (found leading token '${tokens[0]}').`);
  }

  for (const token of tokens) {
    const upper = token.toUpperCase();
    if (blockedKeywords.has(upper)) {
      throw new Error(`execute_query rejected: statement contains write-shaped keyword '${upper}'.`);
    }
  }
}
