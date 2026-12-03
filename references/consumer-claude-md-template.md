# Consumer CLAUDE.md template

Paste the block below into a consuming repo's `CLAUDE.md` and fill in the key table.
Keys are shared across the team; each developer maps them to hosts and credentials in their own
connection registry (`~/.database-mcp/connections.env` by default). Do not commit connection
details to the consuming repo.

---

```markdown
## Database access (database-mcp)

Databases are reached through the `database-mcp` server by connection key. Keys are shared
across the team; each developer maps them to hosts/credentials in their own
`~/.database-mcp/connections.env`. Never add connection details or credentials to this repo.

| Key | Purpose | Expected access |
|---|---|---|
| `alphasnap.crm.local` | Local dev CRM | local: read + write + procs + scripts |
| `alphasnap.crm.shared` | Shared dev CRM | shared: read + write + procs + scripts; no DROP/TRUNCATE/rename (best-effort) |
| `alphasnap.crm.prod`  | Production CRM | remote: execute_query, list_objects, describe_object only |

- Pass the key as `connection` on every database-mcp tool call.
- If a call fails with "not defined", run `list_connections` with prefix `alphasnap.` and tell
  the user which key to add to their connections.env. Do not substitute a different key.
- `execute_local_script` requires an absolute `path`.
```
