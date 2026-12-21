---
type: playbook
description: Procedure for forward-only Prisma 8 schema changes and existing-installation upgrades.
---

# Database migration

## Use when

Changing `prisma/schema/`, adding a migration package, or altering database boot.

## Required context

[data-persistence.md](../instructions/data-persistence.md), [system-overview.md](../knowledge/system-overview.md).

## Compatibility boundary

The 82 Prisma 7 migrations in `prisma/migrations` are frozen and immutable, including their custom SQL; `src/tests/support/legacy-migrations.json` pins the 63 original ones. `20261115145000_prisma_compatibility` stays the single customized exception. Never squash this history, change its checksums, or add another Prisma 7 migration.

Prisma 8 owns every later change. The baseline package `prisma/contract-migrations/app/20261202T1504_baseline` describes exactly the schema after the last Prisma 7 migration; older databases are handed over by finishing the Prisma 7 history and signing them with that baseline, new databases are created from it. Every later package must be untouched `prisma migration plan` output. Application code follows the lane rules in data-persistence.md; data changes are idempotent application transformations, never data steps in a migration package.

## Procedure

1. Use a disposable development PostgreSQL database and bring it to the current state with `bun run db:migrate` (the same `scripts/migrate-deploy.mjs` that containers run).
2. Edit `prisma/schema/*.prisma`. Keep `User` as the operator model. Implement unsupported database features in domain services and cover their write paths and concurrency invariants.
3. Run `bun --bun prisma contract emit`, then `bun --bun prisma migration plan --name <change>`. Review the planned operations with the skill's `references/migration-review.md`: refuse drops, renames, type changes, and new NOT NULL columns without defaults on existing tables; replan instead of editing generated files. A package must sort after every existing package.
4. Run `bun --bun prisma db migrate`, `bun --bun prisma db verify --strict`, and `bun --bun prisma migration check`. Commit the schema, the package, and the snapshot and ref files Prisma wrote. Generated types stay ignored under `src/generated/`.
5. After fetching the comparison branch, run `bun run migrations:check <base-ref>`; it rejects new Prisma 7 folders, changed Prisma 7 SQL, changed or removed packages, and out-of-order additions.
6. Run the production schema step, `bun scripts/migrate-deploy.mjs`, against a scratch database that was migrated by the previous release. It runs the read-only MCP access preflight before finishing a Prisma 7 history. Keep `scripts/start.mjs` as the web supervisor and keeper compatibility path.

## Validation

- `DATABASE_URL=<local disposable server URL> bun run test:migrations` creates and removes its own databases. It upgrades every historical Prisma 7 prefix with data through the Prisma 8 handover, compares an upgraded database with a fresh one, boots concurrently, refuses non-public schemas, and covers rollback of the compatibility copy, P3009 recovery, and P3005 refusal. Never supply production credentials.
- `bun run test`, `bun run test:integration`, `bun run typecheck`, and the repository UI, localization, lint, and build gates.
- Bootstrap changes also require the seed production guard and concurrent first-operator tests. Development reset/fixtures are documented in [data-persistence.md](../instructions/data-persistence.md#development-fixtures).

## Deployment and recovery

Back up before upgrading. The first Prisma 8 start signs the database without changing tables; rolling back to a Prisma 7 image stays safe until a later Prisma 8 package applies.

P3005 means a nonempty database has no migration history: refuse boot. Adoption is a manual, backed-up, schema-verified procedure; resolve only the exact Prisma 7 migrations already represented by that database. Do not blindly mark the whole history applied.

P3009/P3018 in the Prisma 7 step requires operator investigation. Correct or complete the schema, then use `prisma7 migrate resolve --rolled-back <name>` or `--applied <name>` with `--config prisma7.config.ts`. Never rewrite `_prisma_migrations` manually. The compatibility bridge itself is transactional and rolls back its copy on failure.

A refused `db sign` means the tables differ from the baseline: nothing was changed. A failed `db migrate` is rolled back as one transaction and keeps the previous signature. Never write `prisma.signatures` or `prisma.config` by hand.

## Definition of done

Schema, emitted contract, migration packages, and domain services agree. Historical databases keep operators, credentials, settings, usage, and content. New deployments need neither a production seed nor a manual baseline. Document validation limits and any maintenance-window requirements.
