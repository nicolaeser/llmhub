import "server-only";

import db from "@/lib/db/prisma";
import { containsPattern, prefixPattern } from "@/lib/db/like";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { JsonValue } from "@/lib/db/types";
import type { SealedColumn } from "@/types/secrets";

const SEALED = prefixPattern("enc1:");
const HOLDS_SEALED = containsPattern("enc1:");

function listed(rows: readonly { id: string; value: string | null }[]): { id: string; value: string }[] {
  return rows.flatMap(({ id, value }) => (value ? [{ id, value }] : []));
}

export const SEALED_COLUMNS: readonly SealedColumn[] = [
  {
    name: "IdentityProvider.clientSecret",
    rows: async () =>
      listed(
        (
          await db.orm.public.IdentityProvider.where((row) => row.clientSecret.like(SEALED))
            .select("id", "clientSecret")
            .all()
        ).map((row) => ({ id: row.id, value: row.clientSecret })),
      ),
    write: (id, from, to) => db.orm.public.IdentityProvider.where({ id, clientSecret: from }).updateAndCount({ clientSecret: to }),
  },
  {
    name: "SsoSession.refreshToken",
    rows: async () =>
      listed(
        (
          await db.orm.public.SsoSession.where((row) => row.refreshToken.like(SEALED))
            .select("id", "refreshToken")
            .all()
        ).map((row) => ({ id: row.id, value: row.refreshToken })),
      ),
    write: (id, from, to) => db.orm.public.SsoSession.where({ id, refreshToken: from }).updateAndCount({ refreshToken: to }),
  },
  {
    name: "UserTotp.secret",
    rows: async () =>
      listed(
        (
          await db.orm.public.UserTotp.where((row) => row.secret.like(SEALED))
            .select("userId", "secret")
            .all()
        ).map((row) => ({ id: row.userId, value: row.secret })),
      ),
    write: (id, from, to) => db.orm.public.UserTotp.where({ userId: id, secret: from }).updateAndCount({ secret: to }),
  },
  {
    name: "UserTotp.pendingSecret",
    rows: async () =>
      listed(
        (
          await db.orm.public.UserTotp.where((row) => row.pendingSecret.like(SEALED))
            .select("userId", "pendingSecret")
            .all()
        ).map((row) => ({ id: row.userId, value: row.pendingSecret })),
      ),
    write: (id, from, to) => db.orm.public.UserTotp.where({ userId: id, pendingSecret: from }).updateAndCount({ pendingSecret: to }),
  },
  {
    name: "ProviderConnection.apiKey",
    rows: async () =>
      listed(
        (
          await db.orm.public.ProviderConnection.where((row) => row.apiKey.like(SEALED))
            .select("id", "apiKey")
            .all()
        ).map((row) => ({ id: row.id, value: row.apiKey })),
      ),
    write: (id, from, to) => db.orm.public.ProviderConnection.where({ id, apiKey: from }).updateAndCount({ apiKey: to }),
  },
  {
    name: "ProviderLogin.tokens",
    rows: async () =>
      listed(
        (
          await db.orm.public.ProviderLogin.where((row) => row.tokens.like(SEALED))
            .select("providerId", "tokens")
            .all()
        ).map((row) => ({ id: row.providerId, value: row.tokens })),
      ),
    write: (id, from, to) => db.orm.public.ProviderLogin.where({ providerId: id, tokens: from }).updateAndCount({ tokens: to }),
  },
  {
    name: "ConnectLink.token",
    rows: async () =>
      listed(
        (
          await db.orm.public.ConnectLink.where((row) => row.token.like(SEALED))
            .select("id", "token")
            .all()
        ).map((row) => ({ id: row.id, value: row.token })),
      ),
    write: (id, from, to) => db.orm.public.ConnectLink.where({ id, token: from }).updateAndCount({ token: to }),
  },
  {
    name: "KnowledgeConnection.sealedSecret",
    rows: async () =>
      listed(
        (
          await db.orm.public.KnowledgeConnection.where((row) => row.sealedSecret.like(SEALED))
            .select("id", "sealedSecret")
            .all()
        ).map((row) => ({ id: row.id, value: row.sealedSecret })),
      ),
    write: (id, from, to) => db.orm.public.KnowledgeConnection.where({ id, sealedSecret: from }).updateAndCount({ sealedSecret: to }),
  },
  {
    name: "McpServer.authSecret",
    rows: async () =>
      listed(
        (
          await db.orm.public.McpServer.where((row) => row.authSecret.like(SEALED))
            .select("id", "authSecret")
            .all()
        ).map((row) => ({ id: row.id, value: row.authSecret })),
      ),
    write: (id, from, to) => db.orm.public.McpServer.where({ id, authSecret: from }).updateAndCount({ authSecret: to }),
  },
  {
    name: "McpInstallation.authSecret",
    rows: async () =>
      listed(
        (
          await db.orm.public.McpInstallation.where((row) => row.authSecret.like(SEALED))
            .select("id", "authSecret")
            .all()
        ).map((row) => ({ id: row.id, value: row.authSecret })),
      ),
    write: (id, from, to) => db.orm.public.McpInstallation.where({ id, authSecret: from }).updateAndCount({ authSecret: to }),
  },
  {
    name: "McpUserCredential.authSecret",
    rows: async () =>
      listed(
        (
          await db.orm.public.McpUserCredential.where((row) => row.authSecret.like(SEALED))
            .select("id", "authSecret")
            .all()
        ).map((row) => ({ id: row.id, value: row.authSecret })),
      ),
    write: (id, from, to) => db.orm.public.McpUserCredential.where({ id, authSecret: from }).updateAndCount({ authSecret: to }),
  },
  {
    name: "McpOAuthLogin.client",
    rows: async () =>
      listed(
        (
          await db.orm.public.McpOAuthLogin.where((row) => row.client.like(SEALED))
            .select("serverId", "client")
            .all()
        ).map((row) => ({ id: row.serverId, value: row.client })),
      ),
    write: (id, from, to) => db.orm.public.McpOAuthLogin.where({ serverId: id, client: from }).updateAndCount({ client: to }),
  },
  {
    name: "McpOAuthLogin.tokens",
    rows: async () =>
      listed(
        (
          await db.orm.public.McpOAuthLogin.where((row) => row.tokens.like(SEALED))
            .select("serverId", "tokens")
            .all()
        ).map((row) => ({ id: row.serverId, value: row.tokens })),
      ),
    write: (id, from, to) => db.orm.public.McpOAuthLogin.where({ serverId: id, tokens: from }).updateAndCount({ tokens: to }),
  },
  {
    name: "McpInstallationLogin.client",
    rows: async () =>
      listed(
        (
          await db.orm.public.McpInstallationLogin.where((row) => row.client.like(SEALED))
            .select("installationId", "client")
            .all()
        ).map((row) => ({ id: row.installationId, value: row.client })),
      ),
    write: (id, from, to) => db.orm.public.McpInstallationLogin.where({ installationId: id, client: from }).updateAndCount({ client: to }),
  },
  {
    name: "McpInstallationLogin.tokens",
    rows: async () =>
      listed(
        (
          await db.orm.public.McpInstallationLogin.where((row) => row.tokens.like(SEALED))
            .select("installationId", "tokens")
            .all()
        ).map((row) => ({ id: row.installationId, value: row.tokens })),
      ),
    write: (id, from, to) => db.orm.public.McpInstallationLogin.where({ installationId: id, tokens: from }).updateAndCount({ tokens: to }),
  },
  {
    name: "McpUserOAuthLogin.client",
    rows: async () =>
      listed(
        (
          await db.orm.public.McpUserOAuthLogin.where((row) => row.client.like(SEALED))
            .select("credentialId", "client")
            .all()
        ).map((row) => ({ id: row.credentialId, value: row.client })),
      ),
    write: (id, from, to) => db.orm.public.McpUserOAuthLogin.where({ credentialId: id, client: from }).updateAndCount({ client: to }),
  },
  {
    name: "McpUserOAuthLogin.tokens",
    rows: async () =>
      listed(
        (
          await db.orm.public.McpUserOAuthLogin.where((row) => row.tokens.like(SEALED))
            .select("credentialId", "tokens")
            .all()
        ).map((row) => ({ id: row.credentialId, value: row.tokens })),
      ),
    write: (id, from, to) => db.orm.public.McpUserOAuthLogin.where({ credentialId: id, tokens: from }).updateAndCount({ tokens: to }),
  },
  {
    name: "CredentialReference.sealedSecret",
    rows: async () =>
      listed(
        (
          await db.orm.public.CredentialReference.where((row) => row.sealedSecret.like(SEALED))
            .select("id", "sealedSecret")
            .all()
        ).map((row) => ({ id: row.id, value: row.sealedSecret })),
      ),
    write: (id, from, to) => db.orm.public.CredentialReference.where({ id, sealedSecret: from }).updateAndCount({ sealedSecret: to }),
  },
  {
    name: "Setting.value",
    rows: async () =>
      (
        await db.orm.public.Setting.where((row) => row.value.like(HOLDS_SEALED))
          .select("key", "value")
          .all()
      ).map((row) => ({ id: row.key, value: row.value })),
    write: (id, from, to) => db.orm.public.Setting.where({ key: id, value: from }).updateAndCount({ value: to }),
  },
  {
    name: "McpDocsCrawl.config",
    rows: async () =>
      (await db.orm.public.McpDocsCrawl.select("id", "config").all())
        .map((row) => ({ id: row.id, value: JSON.stringify(row.config) }))
        .filter((row) => row.value.includes("enc1:")),
    write: (id, _from, to) => db.orm.public.McpDocsCrawl.where({ id }).updateAndCount({ config: parseJsonOrNull(to) as JsonValue }),
  },
];
