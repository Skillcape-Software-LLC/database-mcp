import type { ScriptBatch } from "./DatabaseAdapter.js";

/** Matches a dollar-quote opening delimiter: `$$` or `$tag$`. */
const DOLLAR_QUOTE_OPEN = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/;

/**
 * Splits a Postgres script into statements on top-level `;`. Unlike SQL Server's client-side `GO`
 * separator, Postgres has no batch concept — the wire protocol just executes `;`-separated
 * statements — but a naive split on every `;` breaks the moment a script defines a function or
 * procedure body, because `CREATE FUNCTION ... AS $$ ... statement; statement; ... $$ LANGUAGE
 * plpgsql;` contains semicolons that are part of the dollar-quoted body, not statement terminators.
 * This splitter tracks `'...'`/`E'...'`/`"..."` literals, `$tag$...$tag$` dollar-quoted bodies, and
 * `--`/`/* *\/` comments so only a genuinely top-level `;` ends a batch.
 * @param scriptText - Full script text.
 * @returns Batches in source order, each with its 1-based start/end line for error reporting.
 * @throws {Error} if a line outside any literal/comment starts with a psql meta-command (`\i`,
 *   `\connect`, etc.) — those are psql-client-only features the wire protocol cannot execute, and
 *   silently sending one (or silently skipping it) produces either an opaque server error or a
 *   script that quietly ran against the wrong target; erroring explicitly is the safer failure.
 */
export function splitPgStatements(scriptText: string): ScriptBatch[] {
  const n = scriptText.length;
  const batches: ScriptBatch[] = [];
  let i = 0;
  let line = 1;
  let batchStart = 0;
  let batchStartLine = 1;

  const advanceLines = (from: number, to: number): number => {
    let count = 0;
    for (let k = from; k < to; k++) if (scriptText[k] === "\n") count++;
    return count;
  };

  const flush = (end: number, endLine: number): void => {
    const text = scriptText.slice(batchStart, end).trim();
    if (text.length > 0) {
      if (/^[ \t]*\\/.test(text)) {
        throw new Error(
          `Script contains a psql meta-command ('${text.split(/\r?\n/)[0].trim()}') starting at line ${batchStartLine}. ` +
            "Meta-commands (\\i, \\connect, \\copy, etc.) are a psql client feature and cannot be sent over the wire protocol."
        );
      }
      batches.push({ text, startLine: batchStartLine, endLine });
    }
    batchStart = end;
    batchStartLine = endLine;
  };

  while (i < n) {
    const two = scriptText.slice(i, i + 2);

    if (two === "--") {
      const nl = scriptText.indexOf("\n", i);
      const end = nl === -1 ? n : nl;
      line += advanceLines(i, end);
      i = end;
      continue;
    }

    if (two === "/*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        const pair = scriptText.slice(j, j + 2);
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
      line += advanceLines(i, j);
      i = j;
      continue;
    }

    if (scriptText[i] === "$") {
      const match = DOLLAR_QUOTE_OPEN.exec(scriptText.slice(i));
      if (match) {
        const delim = match[0];
        const closeIdx = scriptText.indexOf(delim, i + delim.length);
        const end = closeIdx === -1 ? n : closeIdx + delim.length;
        line += advanceLines(i, end);
        i = end;
        continue;
      }
    }

    const ch = scriptText[i];

    if ((ch === "E" || ch === "e") && scriptText[i + 1] === "'") {
      let j = i + 2;
      while (j < n) {
        if (scriptText[j] === "\\") {
          j += 2;
          continue;
        }
        if (scriptText[j] === "'" && scriptText[j + 1] === "'") {
          j += 2;
          continue;
        }
        if (scriptText[j] === "'") {
          j++;
          break;
        }
        j++;
      }
      line += advanceLines(i, j);
      i = j;
      continue;
    }

    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (scriptText[j] === ch && scriptText[j + 1] === ch) {
          j += 2;
          continue;
        }
        if (scriptText[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      line += advanceLines(i, j);
      i = j;
      continue;
    }

    if (ch === ";") {
      i++;
      flush(i, line);
      continue;
    }

    if (ch === "\n") line++;
    i++;
  }

  flush(n, line);
  return batches;
}
