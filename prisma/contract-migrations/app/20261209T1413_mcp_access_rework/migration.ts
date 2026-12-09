#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/7a87157b3bb537865f781fe80f7ef2a54c7743b990bb32cc01657fbdaf89a539/contract';
import endContract from '../../snapshots/7a87157b3bb537865f781fe80f7ef2a54c7743b990bb32cc01657fbdaf89a539/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/c9e215f4d810b21efe99a71eb15ea33dbd17c543afdef4eabb9577d62ed0917b/contract';
import startContract from '../../snapshots/c9e215f4d810b21efe99a71eb15ea33dbd17c543afdef4eabb9577d62ed0917b/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'McpAssignment',
        column: col('userId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'McpInstallation',
        column: col('checkedAt', 'timestamp(3)', {
          codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'McpInstallation',
        column: col('lastError', 'text', {
          notNull: true,
          default: lit(''),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'McpUserCredential',
        column: col('checkedAt', 'timestamp(3)', {
          codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'McpUserCredential',
        column: col('lastError', 'text', {
          notNull: true,
          default: lit(''),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpAssignment',
        index: 'McpAssignment_serverId_userId_key',
        columns: ['serverId', 'userId'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpAssignment',
        index: 'McpAssignment_userId_idx',
        columns: ['userId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'McpAssignment',
        foreignKey: {
          name: 'McpAssignment_userId_fkey',
          columns: ['userId'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
