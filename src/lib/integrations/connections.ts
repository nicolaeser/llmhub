import "server-only";
import db from "@/lib/db/prisma";
import { companyOf } from "@/lib/auth/scope";
import { metadataOf, openEnvelope, sealEnvelope } from "@/lib/integrations/credentials";
import { assertCompany, audit, credentialUser } from "@/lib/integrations/guards";
import { authorizeUrl, exchangeClient, exchangeCode, oauthState, pkcePair } from "@/lib/integrations/oauth";
import { loadIntegrationPage } from "@/lib/integrations/page";
import { asJson, fail, parse, strings } from "@/lib/integrations/records";
import { tokenFetch } from "@/lib/integrations/runtime";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import { guardedFetch } from "@/lib/mcp/transport";
import { McpError } from "@/lib/mcp/errors";
import { connectionSchema, oauthCompleteSchema } from "@/schemas/integrations";
import type { IntegrationPage } from "@/types/integrations";

export async function saveConnection(raw: unknown): Promise<IntegrationPage> {
  const session = await credentialUser();
  const input = parse(connectionSchema, raw);
  const integration = await db.orm.public.CompanyIntegration.where({ id: input.companyIntegrationId })
    .include("blueprint", (blueprint) => blueprint.select("baseUrl"))
    .first();
  if (!integration) fail("INTEGRATION_NOT_FOUND");
  assertCompany(session, integration.orgId);
  if (input.internal && companyOf(session)) fail("PLATFORM_ONLY");
  const baseUrl = input.baseUrl || integration.blueprint?.baseUrl || "";
  if (baseUrl) {
    const verdict = checkServerUrl(baseUrl, input.internal);
    if (!verdict.ok) fail(verdict.code);
  }
  const metadata = {
    headerName: input.headerName,
    tokenUrl: input.tokenUrl,
    authorizeUrl: input.authorizeUrl,
    clientId: input.clientId,
    scopes: input.scopes ?? [],
  };
  const envelope = input.secret
    ? input.authMethod === "basic"
      ? { apiKey: input.secret }
      : input.authMethod === "oauth2"
        ? { clientSecret: input.secret }
        : {
            apiKey: input.secret,
            accessToken: input.authMethod === "bearer" || input.authMethod === "service_account" ? input.secret : undefined,
          }
    : null;
  const secretData = envelope ? sealEnvelope(envelope) : undefined;
  if (input.authMethod !== "none" && !secretData && !input.id) fail("CREDENTIAL_REQUIRED");
  const data = {
    name: input.name,
    authMethod: input.authMethod,
    baseUrl,
    internal: input.internal,
    status: secretData || input.authMethod === "none" ? "configured" : "unconfigured",
    providerScopes: asJson(input.scopes ?? []),
  };
  const connection = input.id
    ? await db.orm.public.Connection.where({ id: input.id }).update(data)
    : await db.orm.public.Connection.create({
        ...data,
        orgId: integration.orgId,
        companyIntegrationId: integration.id,
        createdById: session.user.id,
      });
  if (!connection) fail("INTEGRATION_NOT_FOUND");
  if (connection.orgId !== integration.orgId) fail("FORBIDDEN");
  if (secretData) {
    await db.orm.public.CredentialReference.upsert({
      conflictOn: { connectionId: connection.id } as never,
      create: {
        orgId: integration.orgId,
        connectionId: connection.id,
        kind: input.authMethod,
        label: input.label ?? "",
        sealedSecret: secretData,
        metadata: asJson(metadata),
      },
      update: {
        sealedSecret: secretData,
        label: input.label ?? "",
        kind: input.authMethod,
        metadata: asJson(metadata),
        revokedAt: null,
        rotatedAt: new Date(),
      },
    });
  }
  await audit(session, "integration.connection_save", connection.id, { authMethod: input.authMethod, hasSecret: Boolean(secretData) });
  return loadIntegrationPage();
}

export async function beginOauth(connectionId: string): Promise<{ authorizeUrl: string; state: string; page: IntegrationPage }> {
  const session = await credentialUser();
  const connection = await db.orm.public.Connection.where({ id: connectionId }).include("credential").first();
  if (!connection) fail("INTEGRATION_NOT_FOUND");
  assertCompany(session, connection.orgId);
  const metadata = metadataOf(connection.credential?.metadata);
  if (!metadata.authorizeUrl || !metadata.clientId) fail("CREDENTIAL_REQUIRED");
  const pair = pkcePair();
  const state = oauthState();
  const current = openEnvelope(connection.credential?.sealedSecret ?? "");
  const sealed = sealEnvelope({ ...current, verifier: pair.verifier });
  await db.orm.public.CredentialReference.upsert({
    conflictOn: { connectionId: connection.id } as never,
    create: {
      orgId: connection.orgId,
      connectionId: connection.id,
      kind: "oauth2",
      sealedSecret: sealed,
      metadata: asJson({ ...metadata, state }),
    },
    update: { sealedSecret: sealed, metadata: asJson({ ...metadata, state }) },
  });
  return {
    authorizeUrl: authorizeUrl({
      authorizeUrl: metadata.authorizeUrl,
      clientId: metadata.clientId,
      scopes: metadata.scopes ?? [],
      state,
      challenge: pair.challenge,
    }),
    state,
    page: await loadIntegrationPage(),
  };
}

export async function completeOauth(raw: unknown): Promise<IntegrationPage> {
  const session = await credentialUser();
  const input = parse(oauthCompleteSchema, raw);
  const connection = await db.orm.public.Connection.where({ id: input.connectionId }).include("credential").first();
  if (!connection?.credential) fail("CREDENTIAL_REQUIRED");
  assertCompany(session, connection.orgId);
  const metadata = metadataOf(connection.credential.metadata);
  if (!metadata.state || metadata.state !== input.state || !metadata.tokenUrl || !metadata.clientId) fail("VALIDATION");
  const current = openEnvelope(connection.credential.sealedSecret);
  if (!current.verifier) fail("CREDENTIAL_REQUIRED");
  const fetched = await exchangeCode(
    {
      tokenUrl: metadata.tokenUrl,
      clientId: metadata.clientId,
      clientSecret: current.clientSecret,
      code: input.code,
      verifier: current.verifier,
    },
    tokenFetch(connection.internal),
  );
  const stored = await db.orm.public.CredentialReference.where({ connectionId: connection.id }).update({
    sealedSecret: sealEnvelope({ ...current, ...fetched.envelope, verifier: undefined }),
    expiresAt: fetched.expiresAt ? new Date(fetched.expiresAt) : null,
    metadata: asJson({ ...metadata, state: "" }),
  });
  if (!stored) fail("CREDENTIAL_REQUIRED");
  const configured = await db.orm.public.Connection.where({ id: connection.id }).update({
    status: "configured",
    providerScopes: asJson(fetched.scopes.length ? fetched.scopes : strings(connection.providerScopes)),
  });
  if (!configured) fail("INTEGRATION_NOT_FOUND");
  await audit(session, "integration.oauth_complete", connection.id, { hasSecret: true });
  return loadIntegrationPage();
}

export async function checkConnection(connectionId: string): Promise<IntegrationPage> {
  const session = await credentialUser();
  const connection = await db.orm.public.Connection.where({ id: connectionId }).first();
  if (!connection) fail("INTEGRATION_NOT_FOUND");
  assertCompany(session, connection.orgId);
  let status = "unconfigured";
  let healthError: string;
  if (!connection.baseUrl) healthError = "MCP_URL_INVALID";
  else {
    try {
      const response = await guardedFetch(connection.internal)(connection.baseUrl, {
        method: "GET",
        headers: {},
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      status = response.status >= 200 && response.status < 300 ? "healthy" : "error";
      healthError = status === "healthy" ? "" : `http_${response.status}`;
    } catch (err) {
      status = "error";
      healthError = err instanceof McpError ? err.code : "MCP_UNREACHABLE";
    }
  }
  if (!(await db.orm.public.Connection.where({ id: connection.id }).update({ status, healthError, healthCheckedAt: new Date() }))) {
    fail("INTEGRATION_NOT_FOUND");
  }
  await audit(session, "integration.connection_health", connection.id, { status, healthError });
  return loadIntegrationPage();
}

export async function revokeCredential(connectionId: string): Promise<IntegrationPage> {
  const session = await credentialUser();
  const connection = await db.orm.public.Connection.where({ id: connectionId }).include("credential").first();
  if (!connection?.credential) fail("CREDENTIAL_REQUIRED");
  assertCompany(session, connection.orgId);
  if (!(await db.orm.public.CredentialReference.where({ id: connection.credential.id }).update({ sealedSecret: "", revokedAt: new Date() }))) {
    fail("CREDENTIAL_REQUIRED");
  }
  if (!(await db.orm.public.Connection.where({ id: connection.id }).update({ status: "revoked" }))) fail("INTEGRATION_NOT_FOUND");
  await audit(session, "integration.credential_revoke", connection.id, { revoked: true });
  return loadIntegrationPage();
}

export async function clientCredentials(connectionId: string): Promise<IntegrationPage> {
  const session = await credentialUser();
  const connection = await db.orm.public.Connection.where({ id: connectionId }).include("credential").first();
  if (!connection?.credential) fail("CREDENTIAL_REQUIRED");
  assertCompany(session, connection.orgId);
  const metadata = metadataOf(connection.credential.metadata);
  const envelope = openEnvelope(connection.credential.sealedSecret);
  if (!metadata.tokenUrl || !metadata.clientId || !envelope.clientSecret) fail("CREDENTIAL_REQUIRED");
  const fetched = await exchangeClient(
    { tokenUrl: metadata.tokenUrl, clientId: metadata.clientId, clientSecret: envelope.clientSecret, scopes: metadata.scopes ?? [] },
    tokenFetch(connection.internal),
  );
  const rotated = await db.orm.public.CredentialReference.where({ id: connection.credential.id }).update({
    sealedSecret: sealEnvelope({ ...envelope, ...fetched.envelope }),
    expiresAt: fetched.expiresAt ? new Date(fetched.expiresAt) : null,
    rotatedAt: new Date(),
  });
  if (!rotated) fail("CREDENTIAL_REQUIRED");
  await audit(session, "integration.client_credentials", connection.id, { hasSecret: true });
  return loadIntegrationPage();
}
