#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/31e6a4e91756f5649a9b45eb9ebd13291079c67466996f5cee459551ae7f6c91/contract';
import endContract from '../../snapshots/31e6a4e91756f5649a9b45eb9ebd13291079c67466996f5cee459551ae7f6c91/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/f685c1c58c8edaa130bd86595656b39bc318a69395b728706f134864cf883792/contract';
import startContract from '../../snapshots/f685c1c58c8edaa130bd86595656b39bc318a69395b728706f134864cf883792/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'ProviderConnection',
        column: col('usageCeiling', 'int4', {
          notNull: true,
          default: lit(100),
          codecRef: { codecId: 'pg/int4@1' },
        }),
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
