import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { assertReadOnlyStatement } from "../validation/queryValidator.js";
import { runTool, summarizeRows, withConnection, type ToolDeps } from "./shared.js";

export function registerExecuteQueryTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "execute_query",
    {
      title: "Execute Query",
      description:
        "Run a read-only SELECT (or WITH ... SELECT) against a project's database (SQL Server or " +
        "Postgres, per its .mcp-db.json). Permitted against local or remote targets — remote behavior " +
        "controlled by REMOTE_TARGET_POLICY ('read-only' permits remote reads, 'deny' blocks them too). " +
        "The statement is tokenized by a real, dialect-aware lexer (not a substring/regex match) and " +
        "rejected if it contains any write- or admin-shaped keyword as a real token outside comments or " +
        "string/identifier literals — use execute_command or execute_stored_procedure for writes. On SQL " +
        "Server the blocked set is INSERT/UPDATE/DELETE/CREATE/ALTER/DROP/TRUNCATE/MERGE/EXEC/EXECUTE/" +
        "GRANT/REVOKE/DENY/INTO/BACKUP/RESTORE/DBCC/SHUTDOWN/KILL/RECONFIGURE/OPENROWSET/BULK/WRITETEXT/" +
        "UPDATETEXT; on Postgres it's INSERT/UPDATE/DELETE/CREATE/ALTER/DROP/TRUNCATE/MERGE/GRANT/REVOKE/" +
        "INTO/EXECUTE/CALL/DO/COPY/VACUUM/ANALYZE/REINDEX/CLUSTER/REFRESH/LOCK/LISTEN/NOTIFY/UNLISTEN/" +
        "COMMENT/SET/RESET/DISCARD/PREPARE/DEALLOCATE/IMPORT plus session- and file-control functions " +
        "(PG_SLEEP, PG_READ_FILE, PG_TERMINATE_BACKEND, etc.). Fails closed: an unquoted identifier that " +
        "happens to match a blocked keyword is rejected too (quote it to escape — bracket-quote on SQL " +
        "Server, e.g. `AS [exec]`; double-quote on Postgres, e.g. `AS \"set\"`). Named parameters use " +
        "`@name` on SQL Server and `:name` on Postgres. Rows are capped and flagged if truncated.",
      inputSchema: {
        project: z.string(),
        configPath: z.string(),
        database: z.string(),
        statement: z.string(),
        params: z.record(z.unknown()).optional(),
      },
    },
    runTool(async (input) => {
      return withConnection(deps, input, "execute_query", async (adapter) => {
        assertReadOnlyStatement(input.statement, adapter.kind);
        const result = await adapter.executeQuery(input.statement, input.params);
        return summarizeRows(result);
      });
    })
  );
}
