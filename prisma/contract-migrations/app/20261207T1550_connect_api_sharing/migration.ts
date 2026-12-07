#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/51980a40d6a66e6a00b1d4ae0765aacaebf757585e1989a8a3e211872df254f5/contract';
import endContract from '../../snapshots/51980a40d6a66e6a00b1d4ae0765aacaebf757585e1989a8a3e211872df254f5/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/716a29e26100c28f462ae8e38f9d19142bd8009f642d80960e825df96e3e251e/contract';
import startContract from '../../snapshots/716a29e26100c28f462ae8e38f9d19142bd8009f642d80960e825df96e3e251e/contract.json' with { type: 'json' };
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
