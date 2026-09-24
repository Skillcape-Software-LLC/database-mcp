const WORD_CONTINUE = /[A-Za-z0-9_]/;

/** Matches a dollar-quote opening delimiter: `$$` or `$tag$`. */
const DOLLAR_QUOTE_OPEN = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/;

/**
 * Rewrites `:name` (or `@name`, or bare `name`) placeholders in a statement into positional
 * `$1..$n` parameters and returns the matching positional value array, because `pg` (unlike
 * `mssql`) has no named-parameter binding — only `$n`. Lexically aware of `'...'` strings
 * (`''` escape), `E'...'`/`e'...'` strings (backslash + `''` escapes), `"..."` identifiers
 * (`""` escape), `$tag$...$tag$` dollar-quoted bodies, `--`/`/* *\/` comments, and the `::`
 * cast operator, so a placeholder-shaped token inside any of those is never rewritten, and a
 * `::` is never mistaken for the start of a placeholder.
 * @param statement - Statement text containing zero or more named placeholders.
 * @param params - Values keyed by placeholder name (prefix optional; `:id`, `@id`, and `id` all match).
 * @returns Rewritten statement text (placeholders replaced with `$1..$n`) and the positional values.
 * @throws {Error} naming any placeholder with no matching key in `params`, or any key in `params`
 *   that matches no placeholder in the statement — fails closed rather than silently binding NULL
 *   or silently ignoring an unused value.
 */
export function bindNamedParams(
  statement: string,
  params?: Record<string, unknown>
): { text: string; values: unknown[] } {
  const paramsByName = new Map<string, unknown>();
  const usedNames = new Set<string>();
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      const bare = key.startsWith(":") || key.startsWith("@") ? key.slice(1) : key;
      paramsByName.set(bare, value);
    }
  }

  const values: unknown[] = [];
  const placeholderIndex = new Map<string, number>();
  let out = "";
  const n = statement.length;
  let i = 0;

  while (i < n) {
    const two = statement.slice(i, i + 2);

    if (two === "--") {
      const nl = statement.indexOf("\n", i);
      const end = nl === -1 ? n : nl;
      out += statement.slice(i, end);
      i = end;
      continue;
    }

    if (two === "/*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        const pair = statement.slice(j, j + 2);
        if (pair === "/*") {
          depth++;
          j += 2;
        } else if (pair === "*/") {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      out += statement.slice(i, j);
      i = j;
      continue;
    }

    if (statement[i] === "$") {
      const match = DOLLAR_QUOTE_OPEN.exec(statement.slice(i));
      if (match) {
        const delim = match[0];
        const closeIdx = statement.indexOf(delim, i + delim.length);
        const end = closeIdx === -1 ? n : closeIdx + delim.length;
        out += statement.slice(i, end);
        i = end;
        continue;
      }
    }

    const ch = statement[i];

    if ((ch === "E" || ch === "e") && statement[i + 1] === "'") {
      let j = i + 2;
      while (j < n) {
        if (statement[j] === "\\") {
          j += 2;
          continue;
        }
        if (statement[j] === "'" && statement[j + 1] === "'") {
          j += 2;
          continue;
        }
        if (statement[j] === "'") {
          j++;
          break;
        }
        j++;
      }
      out += statement.slice(i, j);
      i = j;
      continue;
    }

    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (statement[j] === ch && statement[j + 1] === ch) {
          j += 2;
          continue;
        }
        if (statement[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      out += statement.slice(i, j);
      i = j;
      continue;
    }

    if (two === "::") {
      out += "::";
      i += 2;
      continue;
    }

    if (ch === ":" || ch === "@") {
      let j = i + 1;
      while (j < n && WORD_CONTINUE.test(statement[j])) j++;
      const name = statement.slice(i + 1, j);
      if (name.length > 0) {
        if (!paramsByName.has(name)) {
          throw new Error(`Statement references placeholder '${ch}${name}' with no matching key in params.`);
        }
        usedNames.add(name);
        let idx = placeholderIndex.get(name);
        if (idx === undefined) {
          values.push(paramsByName.get(name));
          idx = values.length;
          placeholderIndex.set(name, idx);
        }
        out += `$${idx}`;
        i = j;
        continue;
      }
    }

    out += ch;
    i++;
  }

  const unusedKeys = [...paramsByName.keys()].filter((key) => !usedNames.has(key));
  if (unusedKeys.length > 0) {
    throw new Error(`params contains key(s) not referenced by any placeholder in the statement: ${unusedKeys.join(", ")}.`);
  }

  return { text: out, values };
}
