# database-mcp

A controlled MCP gateway giving Claude Code **safe, auditable** database access scoped strictly to **local development and testing** environments. It seeds, resets, and queries local dev databases without ever putting production data at risk.

The server is a generic "dumb executor": it holds **no** project connection config. Each project passes its own context per request; the project's environment files remain the single source of truth.

## Status

Under active construction. See `CLAUDE.md` → *Build Milestones*. Currently building **M1**: MCP core + config loaders + PostgreSQL adapter + target-host permission gate.

## Quick start (dev)

```bash
npm install
npm run db:up      # start containerized dev databases (docker/docker-compose.yml)
npm run dev        # run the server from source over stdio
```

## Safety model in one line

Write operations are permitted **only** when the resolved connection target is local (localhost / loopback / RFC 1918 private range). Any remote target is read-only or denied — remote writes are never allowed. See `CLAUDE.md` → *Permission Gate*.

## Registering with Claude Code

Once built (`npm run build`), register the stdio server:

```bash
claude mcp add database-mcp -- node /absolute/path/to/database-mcp/dist/index.js
```

## Onboarding a project

Add a committed `.mcp-db.json` (connection shape + env-var **names**) and a git-ignored `.env` (secret values) to the project repo. Claude passes `project`, `configPath`, and a `database` key per request. Schema: see the implementation guide, §5.
