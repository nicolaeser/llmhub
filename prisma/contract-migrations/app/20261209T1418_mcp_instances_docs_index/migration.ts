#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/7a87157b3bb537865f781fe80f7ef2a54c7743b990bb32cc01657fbdaf89a539/contract';
import startContract from '../../snapshots/7a87157b3bb537865f781fe80f7ef2a54c7743b990bb32cc01657fbdaf89a539/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/90a89148332b1c6cb8236f328d7cdd60cbbd01b1e5a3f81c9eb36ee65e738437/contract';
import endContract from '../../snapshots/90a89148332b1c6cb8236f328d7cdd60cbbd01b1e5a3f81c9eb36ee65e738437/contract.json' with { type: 'json' };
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
      this.dropIndex({
        schema: 'public',
        table: 'McpInstallation',
        index: 'McpInstallation_serverId_orgId_key',
      }),
      this.dropIndex({
        schema: 'public',
        table: 'McpUserCredential',
        index: 'McpUserCredential_serverId_memberId_key',
      }),
      this.dropIndex({
        schema: 'public',
        table: 'McpUserCredential',
        index: 'McpUserCredential_serverId_userId_key',
      }),
      this.createTable({
        schema: 'public',
        table: 'McpDocsBuild',
        columns: [
          col('coverage', 'jsonb', {
            notNull: true,
            default: lit({}),
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('crawlId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('createdById', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('draft', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
          col('error', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('finishedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('input', 'jsonb', {
            notNull: true,
            default: lit({}),
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('inventory', 'jsonb', {
            notNull: true,
            default: lit([]),
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('leaseToken', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('leaseUntil', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('progress', 'jsonb', {
            notNull: true,
            default: lit({}),
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('serverId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('startedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('status', 'text', {
            notNull: true,
            default: lit('queued'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'McpDocsChunk',
        columns: [
          col('crawlId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('embedding', 'bytea', { codecRef: { codecId: 'pg/bytea@1' } }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('ord', 'int4', { notNull: true, codecRef: { codecId: 'pg/int4@1' } }),
          col('pageId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('section', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('terms', 'bytea', { notNull: true, codecRef: { codecId: 'pg/bytea@1' } }),
          col('text', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('tokens', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'McpDocsCrawl',
        columns: [
          col('config', 'jsonb', {
            notNull: true,
            default: lit({}),
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('createdById', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('error', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('finishedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('leaseToken', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('leaseUntil', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('serverId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('startedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('stats', 'jsonb', {
            notNull: true,
            default: lit({}),
            codecRef: { codecId: 'pg/jsonb@1' },
          }),
          col('status', 'text', {
            notNull: true,
            default: lit('queued'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.createTable({
        schema: 'public',
        table: 'McpDocsPage',
        columns: [
          col('attempts', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('bytes', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('chunkedHash', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('contentHash', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('crawlId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('depth', 'int4', {
            notNull: true,
            default: lit(0),
            codecRef: { codecId: 'pg/int4@1' },
          }),
          col('fetchedAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('kind', 'text', {
            notNull: true,
            default: lit('page'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('reason', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('status', 'text', {
            notNull: true,
            default: lit('indexed'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('text', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('title', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('url', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('version', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('via', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addColumn({
        schema: 'public',
        table: 'McpInstallation',
        column: col('description', 'text', {
          notNull: true,
          default: lit(''),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'McpInstallation',
        column: col('name', 'text', {
          notNull: true,
          default: lit(''),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'McpInstallation',
        column: col('slug', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'McpUserCredential',
        column: col('installationId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'McpUserCredential',
        column: col('instanceKey', 'text', {
          notNull: true,
          default: lit(''),
          codecRef: { codecId: 'pg/text@1' },
        }),
      }),
      this.dropNotNull({ schema: 'public', table: 'McpInstallation', column: 'orgId' }),
      this.createIndex({
        schema: 'public',
        table: 'McpDocsBuild',
        index: 'McpDocsBuild_crawlId_idx',
        columns: ['crawlId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpDocsBuild',
        index: 'McpDocsBuild_createdById_createdAt_idx',
        columns: ['createdById', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpDocsBuild',
        index: 'McpDocsBuild_status_leaseUntil_idx',
        columns: ['status', 'leaseUntil'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpDocsChunk',
        index: 'McpDocsChunk_crawlId_pageId_ord_idx',
        columns: ['crawlId', 'pageId', 'ord'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpDocsChunk',
        index: 'McpDocsChunk_pageId_idx',
        columns: ['pageId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpDocsCrawl',
        index: 'McpDocsCrawl_createdById_createdAt_idx',
        columns: ['createdById', 'createdAt'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpDocsCrawl',
        index: 'McpDocsCrawl_serverId_idx',
        columns: ['serverId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpDocsCrawl',
        index: 'McpDocsCrawl_status_leaseUntil_idx',
        columns: ['status', 'leaseUntil'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpDocsPage',
        index: 'McpDocsPage_crawlId_status_idx',
        columns: ['crawlId', 'status'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpDocsPage',
        index: 'McpDocsPage_crawlId_url_key',
        columns: ['crawlId', 'url'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpInstallation',
        index: 'McpInstallation_serverId_orgId_idx',
        columns: ['serverId', 'orgId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpInstallation',
        index: 'McpInstallation_serverId_slug_key',
        columns: ['serverId', 'slug'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpUserCredential',
        index: 'McpUserCredential_installationId_idx',
        columns: ['installationId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpUserCredential',
        index: 'McpUserCredential_serverId_memberId_instanceKey_key',
        columns: ['serverId', 'memberId', 'instanceKey'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'McpUserCredential',
        index: 'McpUserCredential_serverId_userId_instanceKey_key',
        columns: ['serverId', 'userId', 'instanceKey'],
        extras: { unique: true },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'McpDocsBuild',
        foreignKey: {
          name: 'McpDocsBuild_crawlId_fkey',
          columns: ['crawlId'],
          references: { schema: 'public', table: 'McpDocsCrawl', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'McpDocsBuild',
        foreignKey: {
          name: 'McpDocsBuild_createdById_fkey',
          columns: ['createdById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'McpDocsBuild',
        foreignKey: {
          name: 'McpDocsBuild_serverId_fkey',
          columns: ['serverId'],
          references: { schema: 'public', table: 'McpServer', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'McpDocsChunk',
        foreignKey: {
          name: 'McpDocsChunk_crawlId_fkey',
          columns: ['crawlId'],
          references: { schema: 'public', table: 'McpDocsCrawl', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'McpDocsChunk',
        foreignKey: {
          name: 'McpDocsChunk_pageId_fkey',
          columns: ['pageId'],
          references: { schema: 'public', table: 'McpDocsPage', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'McpDocsCrawl',
        foreignKey: {
          name: 'McpDocsCrawl_createdById_fkey',
          columns: ['createdById'],
          references: { schema: 'public', table: 'User', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'McpDocsCrawl',
        foreignKey: {
          name: 'McpDocsCrawl_serverId_fkey',
          columns: ['serverId'],
          references: { schema: 'public', table: 'McpServer', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'McpDocsPage',
        foreignKey: {
          name: 'McpDocsPage_crawlId_fkey',
          columns: ['crawlId'],
          references: { schema: 'public', table: 'McpDocsCrawl', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'McpUserCredential',
        foreignKey: {
          name: 'McpUserCredential_installationId_fkey',
          columns: ['installationId'],
          references: { schema: 'public', table: 'McpInstallation', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
