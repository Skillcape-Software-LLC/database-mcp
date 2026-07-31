/** A single GO-delimited batch, with its 1-based source line range for error reporting. */
export interface ScriptBatch {
  text: string;
  startLine: number;
  endLine: number;
}

/** Matches a line that is nothing but a GO batch separator, optionally with a repeat count (`GO 3`), a trailing `;`, or a trailing line comment. */
const GO_LINE = /^[ \t]*GO(?:[ \t]+(\d+))?[ \t]*;?[ \t]*(?:--.*)?$/i;

interface LexState {
  blockCommentDepth: number;
  inString: boolean;
}

/**
 * Advances lexical state across a single line, tracking only what can span
 * lines: nested `/* *\/` block comments and `'...'` string literals (`''`
 * escape). `--` line comments never carry state past their own line.
 */
function scanLine(line: string, state: LexState): LexState {
  let { blockCommentDepth, inString } = state;
  const n = line.length;
  let i = 0;

  while (i < n) {
    if (blockCommentDepth > 0) {
      const two = line.slice(i, i + 2);
      if (two === "/*") {
        blockCommentDepth++;
        i += 2;
      } else if (two === "*/") {
        blockCommentDepth--;
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (inString) {
      if (line[i] === "'" && line[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (line[i] === "'") {
        inString = false;
        i++;
        continue;
      }
      i++;
      continue;
    }

    const two = line.slice(i, i + 2);
    if (two === "--") break;
    if (two === "/*") {
      blockCommentDepth = 1;
      i += 2;
      continue;
    }
    if (line[i] === "'") {
      inString = true;
      i++;
      continue;
    }
    i++;
  }

  return { blockCommentDepth, inString };
}

/**
 * Splits a script's text into batches on `GO` lines (SQL Server's client-side
 * batch separator — not valid T-SQL, so the server never sees the literal
 * token). A line is only treated as a separator when it sits outside any
 * open block comment or string literal, closing the "GO inside a comment or
 * string" smuggling gap the M1 line splitter had. `GO <count>` repeats the
 * preceding batch `count` times.
 * @param scriptText - Full script text (may contain multiple batches, DDL, comments, multi-line strings).
 * @returns Batches in source order, each with its 1-based start/end line for error reporting.
 */
export function splitGoBatches(scriptText: string): ScriptBatch[] {
  const lines = scriptText.split(/\r?\n/);
  const batches: ScriptBatch[] = [];
  let currentLines: string[] = [];
  let batchStartLine = 1;
  let state: LexState = { blockCommentDepth: 0, inString: false };

  const flush = (endLine: number): boolean => {
    const text = currentLines.join("\n").trim();
    currentLines = [];
    if (text.length === 0) return false;
    batches.push({ text, startLine: batchStartLine, endLine });
    return true;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const line = lines[idx];
    const atLineStart = state.blockCommentDepth === 0 && !state.inString;

    if (atLineStart) {
      const match = line.match(GO_LINE);
      if (match) {
        const pushed = flush(lineNo - 1);
        const repeat = match[1] ? parseInt(match[1], 10) : 1;
        if (pushed && repeat > 1) {
          const last = batches[batches.length - 1];
          for (let r = 1; r < repeat; r++) batches.push({ ...last });
        }
        batchStartLine = lineNo + 1;
        continue;
      }
    }

    currentLines.push(line);
    state = scanLine(line, state);
  }

  flush(lines.length);
  return batches;
}
