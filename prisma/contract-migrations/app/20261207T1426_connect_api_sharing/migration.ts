#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/00fdc137457c9e02377630e95e577d07aadb5dbb4293570c8d91b546746ece35/contract';
import startContract from '../../snapshots/00fdc137457c9e02377630e95e577d07aadb5dbb4293570c8d91b546746ece35/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/4b58df739a73975906f87b8af6f5132a91f9acf84f7eb48b57f31573c69872df/contract';
import endContract from '../../snapshots/4b58df739a73975906f87b8af6f5132a91f9acf84f7eb48b57f31573c69872df/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'ConnectShare',
        column: col('allowApi', 'bool', {
          notNull: true,
          default: lit(false),
          codecRef: { codecId: 'pg/bool@1' },
        }),
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
