/**
 * Scrubs known secret values out of a string before it can reach a log, error
 * message, or MCP response. Value-based (not key-based): the leak vector is
 * driver/OS error text that may embed a credential verbatim, not our own
 * structured objects.
 * @param text - Text to scrub (e.g. an error message).
 * @param secrets - Candidate secret values; `undefined`/empty entries are skipped.
 * @returns `text` with every occurrence of each secret replaced by `[REDACTED]`.
 */
export function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}
