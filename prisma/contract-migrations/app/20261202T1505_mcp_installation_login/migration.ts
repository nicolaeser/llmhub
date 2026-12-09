#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/b1b79a0315fd21f44c71d1422027db8d2b718179ba04bb3b1cd86422aec461ea/contract';
import startContract from '../../snapshots/b1b79a0315fd21f44c71d1422027db8d2b718179ba04bb3b1cd86422aec461ea/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/2d7251d0fa455ef794a287f93eeae24adee6e00b0220a50a0b9cc372a1cf06ac/contract';
import endContract from '../../snapshots/2d7251d0fa455ef794a287f93eeae24adee6e00b0220a50a0b9cc372a1cf06ac/contract.json' with { type: 'json' };
import {
  Migration,
  MigrationCLI,
  col,
  fn,
  lit,
  primaryKey,
  sql,
} from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.createTable({
        schema: 'public',
        table: 'McpInstallationLogin',
        columns: [
          col('client', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('connectedAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('connectedById', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('expiresAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('installationId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('issuer', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('leaseUntil', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('needsScope', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('resource', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('revocationEndpoint', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('scope', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('status', 'text', {
            notNull: true,
            default: lit('active'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('tokenEndpoint', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('tokens', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('version', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
        ],
        constraints: [primaryKey(['installationId'])],
      }),
      this.addColumn({
        schema: 'public',
        table: 'McpOAuthLogin',
        column: col('needsScope', 'text', {
          notNull: true,
          default: lit(''),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'McpOAuthLogin',
        column: col('revocationEndpoint', 'text', {
          notNull: true,
          default: lit(''),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'McpInstallationLogin',
        foreignKey: {
          name: 'McpInstallationLogin_installationId_fkey',
          columns: ['installationId'],
          references: { schema: 'public', table: 'McpInstallation', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
