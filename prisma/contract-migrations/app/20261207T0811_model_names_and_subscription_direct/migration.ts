#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/00fdc137457c9e02377630e95e577d07aadb5dbb4293570c8d91b546746ece35/contract';
import endContract from '../../snapshots/00fdc137457c9e02377630e95e577d07aadb5dbb4293570c8d91b546746ece35/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/6aa1e33c5b27e9bc24880f3913843230522ec931c8c340a55679cb989f32fa72/contract';
import startContract from '../../snapshots/6aa1e33c5b27e9bc24880f3913843230522ec931c8c340a55679cb989f32fa72/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'ModelGroup',
        column: col('hiddenExtraNames', 'text[]', {
          default: lit([]),
          codecRef: { codecId: 'pg/text@1', many: true },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'ModelGroup',
        column: col('subscriptionDirect', 'bool', {
          notNull: true,
          default: lit(false),
          codecRef: { codecId: 'pg/bool@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'RequestLog',
        column: col('requestedModel', 'text', {
          notNull: true,
          default: lit(''),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.createIndex({
        schema: 'public',
        table: 'RequestLog',
        index: 'RequestLog_requestedModel_createdAt_idx',
        columns: ['requestedModel', 'createdAt'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
