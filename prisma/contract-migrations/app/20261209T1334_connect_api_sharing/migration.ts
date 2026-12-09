#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/c338005e1e5b3ba2b39558131ba2a97ec8a4260f8d898e34650a2d36038a6249/contract';
import startContract from '../../snapshots/c338005e1e5b3ba2b39558131ba2a97ec8a4260f8d898e34650a2d36038a6249/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/f685c1c58c8edaa130bd86595656b39bc318a69395b728706f134864cf883792/contract';
import endContract from '../../snapshots/f685c1c58c8edaa130bd86595656b39bc318a69395b728706f134864cf883792/contract.json' with { type: 'json' };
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
