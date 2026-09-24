import { SqlServerAdapter } from "./SqlServerAdapter.js";
import { PostgresAdapter } from "./PostgresAdapter.js";
import type { DatabaseAdapter, DbKind } from "./DatabaseAdapter.js";

/**
 * Constructs a `DatabaseAdapter` for the given database kind.
 * @param kind - Database type ("sqlserver" or "postgres").
 * @returns A new adapter instance.
 * @throws {Error} if the kind is unsupported.
 */
export function makeAdapter(kind: DbKind): DatabaseAdapter {
  switch (kind) {
    case "sqlserver":
      return new SqlServerAdapter();
    case "postgres":
      return new PostgresAdapter();
    default: {
      const exhaustive: never = kind;
      throw new Error(`Unsupported database kind: ${exhaustive}`);
    }
  }
}
