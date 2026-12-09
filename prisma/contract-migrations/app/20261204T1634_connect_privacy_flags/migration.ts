#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/2d7251d0fa455ef794a287f93eeae24adee6e00b0220a50a0b9cc372a1cf06ac/contract';
import startContract from '../../snapshots/2d7251d0fa455ef794a287f93eeae24adee6e00b0220a50a0b9cc372a1cf06ac/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/588ebc92f6758ac374b9ad982d93bf6eedc8e2ed38d87e130fb8ee5da9a7f036/contract';
import endContract from '../../snapshots/588ebc92f6758ac374b9ad982d93bf6eedc8e2ed38d87e130fb8ee5da9a7f036/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'ConnectLink',
        column: col('hostInspectsPii', 'bool', { codecRef: { codecId: 'pg/bool@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'ConnectLink',
        column: col('hostLogsContent', 'bool', { codecRef: { codecId: 'pg/bool@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'ConnectLink',
        column: col('requireNoLogging', 'bool', {
          notNull: true,
          default: lit(false),
          codecRef: { codecId: 'pg/bool@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'ConnectLink',
        column: col('requireNoPii', 'bool', {
          notNull: true,
          default: lit(false),
          codecRef: { codecId: 'pg/bool@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'ConnectShare',
        column: col('peerNoLogging', 'bool', {
          notNull: true,
          default: lit(false),
          codecRef: { codecId: 'pg/bool@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'ConnectShare',
        column: col('peerNoPii', 'bool', {
          notNull: true,
          default: lit(false),
          codecRef: { codecId: 'pg/bool@1' },
        }),
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
