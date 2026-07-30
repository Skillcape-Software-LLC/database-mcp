const WRITE_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|MERGE|EXEC|EXECUTE|GRANT|REVOKE|INTO)\b/i;

/**
 * Strips T-SQL comments (`--` and nested `/* *\/`), string literals (`'...'`
 * with `''` escapes), and bracketed/quoted identifiers (`[...]`/`"..."`) from
 * a statement so keyword scanning can't be tricked by content inside them.
 */
function stripNoise(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const two = sql.slice(i, i + 2);

    if (two === "--") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? n : nl;
      continue;
    }

    if (two === "/*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        const pair = sql.slice(i, i + 2);
        if (pair === "/*") {
          depth++;
          i += 2;
        } else if (pair === "*/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    const ch = sql[i];

    if (ch === "'" || ch === "[" || ch === '"') {
      const closer = ch === "[" ? "]" : ch;
      i++;
      while (i < n) {
        if (sql[i] === closer && sql[i + 1] === closer) {
          i += 2;
          continue;
        }
        if (sql[i] === closer) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Rejects any statement that isn't a plain read (`SELECT`/`WITH`) or that
 * contains a write-shaped keyword outside comments/literals. Fails closed:
 * an unquoted identifier that happens to match a keyword is rejected too.
 * @throws {Error} naming the offending keyword or non-read leading statement.
 */
export function assertReadOnlyStatement(statement: string): void {
  const stripped = stripNoise(statement);
  const trimmed = stripped.trim();

  if (trimmed.length === 0) {
    throw new Error("execute_query rejected: statement is empty after removing comments/literals.");
  }

  const leading = trimmed.match(/^[A-Za-z]+/)?.[0]?.toUpperCase() ?? "";
  if (leading !== "SELECT" && leading !== "WITH") {
    throw new Error(
      `execute_query only permits SELECT/WITH statements (found leading token '${leading || trimmed.slice(0, 20)}').`
    );
  }

  const match = stripped.match(WRITE_KEYWORDS);
  if (match) {
    throw new Error(`execute_query rejected: statement contains write-shaped keyword '${match[0].toUpperCase()}'.`);
  }
}
