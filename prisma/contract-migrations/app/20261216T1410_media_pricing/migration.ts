#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/794fb9ec1ce4ff4c0eee9014c9897e5d9a4e647ce785cd7d66e42bca8d2f298d/contract';
import endContract from '../../snapshots/794fb9ec1ce4ff4c0eee9014c9897e5d9a4e647ce785cd7d66e42bca8d2f298d/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/ca3c47bca43066368dcb057177781fb60ecb4a12a1503a2f544345d69bae6bfa/contract';
import startContract from '../../snapshots/ca3c47bca43066368dcb057177781fb60ecb4a12a1503a2f544345d69bae6bfa/contract.json' with { type: 'json' };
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
        table: 'MediaPrice',
        columns: [
          col('alias', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('rates', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('updatedBy', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addColumn({
        schema: 'public',
        table: 'RequestLog',
        column: col('media', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
      }),
      this.createIndex({
        schema: 'public',
        table: 'MediaPrice',
        index: 'MediaPrice_alias_key',
        columns: ['alias'],
        extras: { unique: true },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
