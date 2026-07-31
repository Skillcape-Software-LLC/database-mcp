/** Keywords whose presence marks a statement as write-class or admin-class; never permitted in execute_query. */
const BLOCKED_KEYWORDS: ReadonlySet<string> = new Set([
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

const WORD_START = /[A-Za-z_@#$]/;
const WORD_CONTINUE = /[A-Za-z0-9_@#$]/;

/**
 * Lexes a T-SQL statement into its word tokens (identifiers and keywords),
 * discarding punctuation, whitespace, comments, and the contents of string/
 * bracketed/quoted-identifier literals. Because literals and comments are
 * tracked by real lexical state (not stripped-then-rescanned text), a keyword
 * can never be smuggled in via a comment or a string literal, and content
 * inside a literal never leaks into the token stream.
 * @param sql - Raw statement text.
 * @returns Word tokens in source order, case-preserved.
 */
function tokenize(sql: string): string[] {
  const tokens: string[] = [];
  const n = sql.length;
  let i = 0;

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

    if (WORD_START.test(ch)) {
      let j = i + 1;
      while (j < n && WORD_CONTINUE.test(sql[j])) j++;
      tokens.push(sql.slice(i, j));
      i = j;
      continue;
    }

    i++;
  }

  return tokens;
}

/**
 * Rejects any statement that isn't a plain read (`SELECT`/`WITH`) or that
 * contains a write-shaped or admin-shaped keyword as a real token. Fails
 * closed: an unquoted identifier that happens to match a blocked keyword is
 * rejected too (bracket-quote it, e.g. `AS [exec]`, to escape).
 * @param statement - T-SQL statement to validate.
 * @throws {Error} naming the offending token or non-read leading statement.
 */
export function assertReadOnlyStatement(statement: string): void {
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
    if (BLOCKED_KEYWORDS.has(upper)) {
      throw new Error(`execute_query rejected: statement contains write-shaped keyword '${upper}'.`);
    }
  }
}
