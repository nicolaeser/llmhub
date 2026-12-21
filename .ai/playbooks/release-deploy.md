---
type: playbook
description: Procedure for building and running the app.
---

# Release and deploy

## Use when

Building, changing boot, or publishing the web process.

## Required context

[operations.md](../instructions/operations.md), [database-migration.md](database-migration.md).

## Prerequisites

A `.env` file exists (`generate-env.sh` for self-hosting). Postgres is reachable.

## Branch and version contract

| Branch | Purpose | Image tag | GitHub release and `BUILD_ID` |
| --- | --- | --- | --- |
| `dev/<kebab-topic>` | Quality checks only | None | None |
| `development` | Prerelease | `dev` | `vdevYYYY.MM.DD.sha7` |
| `main` | Release | `latest` | `vYYYY.MM.DD.sha7` |

Start new work with `git fetch origin` and `git switch -c dev/<kebab-topic> origin/development`. If the integration branch does not exist, resolve that explicitly instead of silently branching from `main`. Preserve existing worktrees and uncommitted work. Creating commits, publishing branches, and merging follow the user's authorization.

The date comes from the built commit's committer timestamp and the suffix is its first seven SHA characters. For a merged feature this is the merge commit, not the feature tip. `scripts/build-version.mjs` enforces `^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$`. Rebuilding the same commit must produce the same version. Publish only the channel tag on the multi-platform manifest. Pin releases with the `LLMHUB_TAG` value from the release notes. Existing version and commit tags remain pinned.

## Procedure

1. Confirm the `Dockerfile` `CMD` is still `bun start.mjs`, that the image still links `node` to Bun for older compose files, and that `scripts/start.mjs` still runs `migrate-deploy.mjs` before `server.js`.
2. Confirm `src/instrumentation.ts` still ensures the catalog and starts the in-process worker.
3. `bun run build` (runs the `check` gates first) or `docker build .` (needs about 9 GiB of free memory for Next's TypeScript step). CI publishes the image on pushes to `main` and `development` and bundles the Google OAuth client secret from the repository secret `ANTIGRAVITY_CLIENT_SECRET`. A local build without `--secret id=antigravity_client_secret,src=<file>` has none, so Google sign-in asks for it in the Subscriptions tab of `/providers`.
4. Check `/internal-api/health` and `/internal-api/ready` on the published origin. Health may report `worker.mode` `local` when Redis is unset; that is valid. `/internal-api/version` must show the release version, not `development`.
5. First operator is created at `/internal-api/setup` when the user table is empty.
6. With `docker-compose.au.yml`, the `updater` container is healthy and the console's status badge shows the updater connected; an update recreates the app and leaves `docker compose up -d --dry-run` with nothing to recreate.

## Validation

- `bun run check` passes
- Schema or boot changes pass `bun run test:migrations` against a disposable local PostgreSQL server and the integration suite
- `src/tests/build-version.test.ts` and the release/updater tests pass after version changes
- Health 200
- Ready 200 when Postgres is up
- Version reports the published `BUILD_ID`

## Rollback

Migrations are forward-only. For a schema-incompatible image rollback, restore the pre-upgrade backup. Failed migrations require explicit Prisma recovery using the current image; see [database-migration.md](database-migration.md). Plan the compatibility content-copy upgrade with enough free space and a maintenance window; automatic update readiness expires after ten minutes. A database last started on an image older than v2026.11.24 that still holds MCP access rules must start a release from v2026.11.24 to v2026.12.01 once before updating past `20261202103933_drop_mcp_legacy_access`; the migrate-deploy preflight refuses until then. The first start on Prisma `8.0.0-rc.28` re-signs databases an earlier Prisma 8 release candidate signed and moves Prisma's records to the `prisma` schema; it reports a schema change, so the updater does not roll back automatically, and an older image needs the pre-upgrade backup.

## Definition of done

Web starts, migrations are idempotent, catalog exists, and no user exists until setup.
