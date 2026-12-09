#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/2b721ba6dfe4422797886f2c702526a8b740d73127b3f3205f9cc24263f0099f/contract';
import endContract from '../../snapshots/2b721ba6dfe4422797886f2c702526a8b740d73127b3f3205f9cc24263f0099f/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/a2cc72af167510004f16ae1ae6fc34ddb4517f3f051efb25942add16e456c139/contract';
import startContract from '../../snapshots/a2cc72af167510004f16ae1ae6fc34ddb4517f3f051efb25942add16e456c139/contract.json' with { type: 'json' };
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
