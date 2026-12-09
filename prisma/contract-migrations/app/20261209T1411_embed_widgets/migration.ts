#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/31e6a4e91756f5649a9b45eb9ebd13291079c67466996f5cee459551ae7f6c91/contract';
import startContract from '../../snapshots/31e6a4e91756f5649a9b45eb9ebd13291079c67466996f5cee459551ae7f6c91/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/c9e215f4d810b21efe99a71eb15ea33dbd17c543afdef4eabb9577d62ed0917b/contract';
import endContract from '../../snapshots/c9e215f4d810b21efe99a71eb15ea33dbd17c543afdef4eabb9577d62ed0917b/contract.json' with { type: 'json' };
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
        table: 'EmbedWidget',
        columns: [
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('createdById', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('enabled', 'bool', {
            notNull: true,
            default: lit(true),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('expiresAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('lastViewedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('locale', 'text', {
            notNull: true,
            default: lit('auto'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('metric', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('orgId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('origins', 'text[]', {
            default: lit([]),
            codecRef: { codecId: 'pg/text@1', many: true },
          }),
          col('period', 'text', {
            notNull: true,
            default: lit('today'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('rotatedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('size', 'text', {
            notNull: true,
            default: lit('compact'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('target', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('theme', 'text', {
            notNull: true,
            default: lit('auto'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('title', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('tokenHash', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('transparent', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('visual', 'text', {
            notNull: true,
            default: lit('none'),
            codecRef: { codecId: 'pg/text@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createIndex({
        schema: 'public',
        table: 'EmbedWidget',
        index: 'EmbedWidget_createdById_idx',
        columns: ['createdById'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'EmbedWidget',
        index: 'EmbedWidget_orgId_idx',
        columns: ['orgId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'EmbedWidget',
        index: 'EmbedWidget_tokenHash_key',
        columns: ['tokenHash'],
        extras: { unique: true },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'EmbedWidget',
        foreignKey: {
          name: 'EmbedWidget_createdById_fkey',
          columns: ['createdById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'EmbedWidget',
        foreignKey: {
          name: 'EmbedWidget_orgId_fkey',
          columns: ['orgId'],
          references: { schema: 'public', table: 'Organization', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
