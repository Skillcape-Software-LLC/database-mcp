const WORD_START = /[A-Za-z_]/;
const WORD_CONTINUE = /[A-Za-z0-9_$]/;

/** Matches a dollar-quote opening delimiter: `$$` or `$tag$`, tag being alnum/underscore only (no nested `$`). */
const DOLLAR_QUOTE_OPEN = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/;

/**
 * Lexes a Postgres statement into its word tokens (identifiers and keywords),
 * discarding punctuation, whitespace, comments, and the contents of string/
 * dollar-quoted/quoted-identifier literals. Differs from the T-SQL tokenizer
 * because Postgres syntax differs: `[` is array-subscript punctuation (never
 * a quote delimiter), `$tag$...$tag$` dollar-quoting has no T-SQL equivalent,
 * and `E'...'`/`e'...'` strings honor backslash escapes that a plain `'...'`
 * string does not.
 * @param sql - Raw statement text.
 * @returns Word tokens in source order, case-preserved.
 */
export function tokenizePg(sql: string): string[] {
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

    if (sql[i] === "$") {
      const match = DOLLAR_QUOTE_OPEN.exec(sql.slice(i));
      if (match) {
        const delim = match[0];
        const closeIdx = sql.indexOf(delim, i + delim.length);
        i = closeIdx === -1 ? n : closeIdx + delim.length;
        continue;
      }
    }

    const ch = sql[i];

    if ((ch === "E" || ch === "e") && sql[i + 1] === "'") {
      i += 2;
      while (i < n) {
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      i++;
      while (i < n) {
        if (sql[i] === ch && sql[i + 1] === ch) {
          i += 2;
          continue;
        }
        if (sql[i] === ch) {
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
