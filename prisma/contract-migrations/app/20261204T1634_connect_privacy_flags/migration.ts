#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/43b1f0ce29223733c6d614b00257ab2105e49437d606548d9038c326dc32ff6c/contract';
import startContract from '../../snapshots/43b1f0ce29223733c6d614b00257ab2105e49437d606548d9038c326dc32ff6c/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/bbdce26447d0cd5c926b024ebf8647e17c77cae873504172c23b5782297538a0/contract';
import endContract from '../../snapshots/bbdce26447d0cd5c926b024ebf8647e17c77cae873504172c23b5782297538a0/contract.json' with { type: 'json' };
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
