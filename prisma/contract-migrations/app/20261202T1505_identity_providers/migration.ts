#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/b1b79a0315fd21f44c71d1422027db8d2b718179ba04bb3b1cd86422aec461ea/contract';
import endContract from '../../snapshots/b1b79a0315fd21f44c71d1422027db8d2b718179ba04bb3b1cd86422aec461ea/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/fd2b9fad942770808c1e51f70f9d5ecc111d97830c41b0b337e328f765e07474/contract';
import startContract from '../../snapshots/fd2b9fad942770808c1e51f70f9d5ecc111d97830c41b0b337e328f765e07474/contract.json' with { type: 'json' };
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
        table: 'IdentityProvider',
        columns: [
          col('appRoles', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('clientId', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('clientSecret', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('createdAt', 'timestamp(3)', {
            notNull: true,
            default: fn(sql`now()`),
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('defaultOrgId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('defaultRoleId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('domains', 'text[]', {
            default: lit([]),
            codecRef: { codecId: 'pg/text@1', many: true },
          }),
          col('enabled', 'bool', {
            notNull: true,
            default: lit(true),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('groupsClaim', 'text', {
            notNull: true,
            default: lit(''),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('id', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('issuer', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('name', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('orgId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('preset', 'text', {
            notNull: true,
            default: lit('generic'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('roleMappings', 'jsonb', { notNull: true, codecRef: { codecId: 'pg/jsonb@1' } }),
          col('scimTokenAt', 'timestamp(3)', {
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
          col('scimTokenHash', 'text', { codecRef: { codecId: 'pg/text@1' } }),
          col('scopes', 'text', {
            notNull: true,
            default: lit('openid email profile'),
            codecRef: { codecId: 'pg/text@1' },
          }),
          col('showOnLogin', 'bool', {
            notNull: true,
            default: lit(true),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('slug', 'text', { notNull: true, codecRef: { codecId: 'pg/text@1' } }),
          col('ssoOnly', 'bool', {
            notNull: true,
            default: lit(false),
            codecRef: { codecId: 'pg/bool@1' },
          }),
          col('updatedAt', 'timestamp(3)', {
            notNull: true,
            codecRef: { codecId: 'pg/timestamp-date@1', typeParams: { precision: 3 } },
          }),
        ],
        constraints: [primaryKey(['id'])],
      }),
      this.addColumn({
        schema: 'public',
        table: 'ScimGroup',
        column: col('providerId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'SsoSession',
        column: col('providerId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'UserIdentity',
        column: col('providerId', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.createIndex({
        schema: 'public',
        table: 'IdentityProvider',
        index: 'IdentityProvider_issuer_idx',
        columns: ['issuer'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'IdentityProvider',
        index: 'IdentityProvider_orgId_idx',
        columns: ['orgId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'IdentityProvider',
        index: 'IdentityProvider_scimTokenHash_key',
        columns: ['scimTokenHash'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'IdentityProvider',
        index: 'IdentityProvider_slug_key',
        columns: ['slug'],
        extras: { unique: true },
      }),
      this.createIndex({
        schema: 'public',
        table: 'ScimGroup',
        index: 'ScimGroup_providerId_idx',
        columns: ['providerId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'SsoSession',
        index: 'SsoSession_providerId_idx',
        columns: ['providerId'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'UserIdentity',
        index: 'UserIdentity_providerId_idx',
        columns: ['providerId'],
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'IdentityProvider',
        foreignKey: {
          name: 'IdentityProvider_defaultRoleId_fkey',
          columns: ['defaultRoleId'],
          references: { schema: 'public', table: 'Role', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'IdentityProvider',
        foreignKey: {
          name: 'IdentityProvider_defaultOrgId_fkey',
          columns: ['defaultOrgId'],
          references: { schema: 'public', table: 'Organization', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'IdentityProvider',
        foreignKey: {
          name: 'IdentityProvider_orgId_fkey',
          columns: ['orgId'],
          references: { schema: 'public', table: 'Organization', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'ScimGroup',
        foreignKey: {
          name: 'ScimGroup_providerId_fkey',
          columns: ['providerId'],
          references: { schema: 'public', table: 'IdentityProvider', columns: ['id'] },
          onDelete: 'cascade',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'SsoSession',
        foreignKey: {
          name: 'SsoSession_providerId_fkey',
          columns: ['providerId'],
          references: { schema: 'public', table: 'IdentityProvider', columns: ['id'] },
          onDelete: 'restrict',
          onUpdate: 'cascade',
        },
      }),
      this.addForeignKey({
        schema: 'public',
        table: 'UserIdentity',
        foreignKey: {
          name: 'UserIdentity_providerId_fkey',
          columns: ['providerId'],
          references: { schema: 'public', table: 'IdentityProvider', columns: ['id'] },
          onDelete: 'setNull',
          onUpdate: 'cascade',
        },
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
