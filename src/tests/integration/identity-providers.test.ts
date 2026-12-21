import "./support/oidc-env";
import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { adoptIdentityProviders } from "@/lib/auth/identity-provider-adoption";
import { IDENTITY_PROVIDERS_ADOPTED, providerById, readyProviderForEmail, readyProviders } from "@/lib/auth/identity-providers";
import { currentLocalSignInPolicy, hasEmergencyAccess, localSessionRefused, localSignInAccess } from "@/lib/auth/local-sign-in";
import { deleteScimUser, getScimUser, listScimUsers, requireScimToken, updateScimUser } from "@/lib/auth/scim";
import { deleteScimGroup, getScimGroup, listScimGroups, patchScimGroup } from "@/lib/auth/scim-groups";
import { signInWithSso, SsoError } from "@/lib/auth/sso-user";
import { digest, seal } from "@/lib/crypto";
import { createIdentityProvider, deleteIdentityProvider, updateIdentityProvider } from "@/lib/settings/sign-in";
import type { OidcIdentity } from "@/types/auth";
import type { ScimScope } from "@/types/identity-providers";
import { closeDatabase, createUser, ownerSession, uniqueName } from "./support/database";

const created = { users: [] as string[], orgs: [] as string[], roles: [] as string[] };

afterAll(async () => {
  await clearProviders();
  await db.orm.public.User.where((row, { fns }) => fns.or(row.id.in(created.users), row.orgId.in(created.orgs))).deleteAndCount();
  await db.orm.public.Organization.where((row) => row.id.in(created.orgs)).deleteAndCount();
  await db.orm.public.Role.where((row) => row.id.in(created.roles)).deleteAndCount();
  await closeDatabase();
});

const PAGE = { startIndex: 1, count: 200 };

async function organization() {
  const org = await db.orm.public.Organization.create({ alias: uniqueName("org") });
  created.orgs.push(org.id);
  return org;
}

async function role() {
  const row = await db.orm.public.Role.create({ name: uniqueName("role"), permissions: [] });
  created.roles.push(row.id);
  return row;
}

async function trackedUser(input: Parameters<typeof createUser>[0] = {}) {
  const user = await createUser(input);
  created.users.push(user.id);
  return user;
}

async function trackedOwnerSession() {
  const owner = await ownerSession();
  created.users.push(owner.user.id);
  return owner;
}

async function provider(overrides: Record<string, unknown> = {}) {
  const slug = uniqueName("idp").slice(0, 40).replace(/-+$/, "");
  return db.orm.public.IdentityProvider.create({
    slug,
    name: slug,
    issuer: `https://${slug}.idp.example.test`,
    clientId: "hub-client",
    clientSecret: seal("company-secret"),
    roleMappings: [],
    domains: [],
    ...overrides,
  });
}

async function settingsOf(id: string) {
  const settings = await providerById(id);
  assert.ok(settings);
  return settings;
}

function identity(issuer: string, patch: Partial<OidcIdentity> = {}): OidcIdentity {
  const subject = uniqueName("sub");
  return { issuer, subject, email: "", groups: [], appRoles: null, externalIds: [subject], ...patch };
}

async function session(userId: string, providerId: string | null, issuer = "https://legacy.example.test") {
  const row = await db.orm.public.Session.create({
    tokenHash: digest(uniqueName("token")),
    userId,
    secondFactor: "SSO",
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  await db.orm.public.SsoSession.create({ sessionId: row.id, issuer, subject: uniqueName("sub"), providerId });
  return row;
}

function scimRequest(token: string) {
  return new Request("http://hub.local/scim/v2/Users", { headers: { authorization: `Bearer ${token}` } });
}

async function scopeOf(token: string): Promise<ScimScope> {
  return requireScimToken(scimRequest(token));
}

async function clearProviders() {
  const sessions = await db.orm.public.SsoSession.where((row) => row.providerId.isNotNull())
    .select("sessionId")
    .all();
  if (sessions.length) {
    await db.orm.public.Session.where((row) => row.id.in(sessions.map((entry) => entry.sessionId))).deleteAndCount();
  }
  await db.orm.public.ScimGroup.where((row) => row.providerId.isNotNull()).deleteAndCount();
  await db.orm.public.IdentityProvider.where((row) => row.id.isNotNull()).deleteAndCount();
  await db.orm.public.Setting.where({ key: IDENTITY_PROVIDERS_ADOPTED }).deleteAndCount();
}

async function withSettings<T>(rows: Record<string, string | null>, run: () => Promise<T>): Promise<T> {
  const before = await db.orm.public.Setting.where((row) => row.key.in(Object.keys(rows))).all();
  try {
    for (const [key, value] of Object.entries(rows)) {
      await db.orm.public.Setting.where({ key }).deleteAndCount();
      if (value !== null) await db.orm.public.Setting.create({ key, value });
    }
    return await run();
  } finally {
    await db.orm.public.Setting.where((row) => row.key.in(Object.keys(rows))).deleteAndCount();
    for (const row of before) await db.orm.public.Setting.create({ key: row.key, value: row.value });
  }
}

test("boot adopts the stored OIDC configuration once as a platform provider and keeps Enterprise.oidc as it was", async () => {
  await clearProviders();
  const [org, mapped] = await Promise.all([organization(), role()]);
  const issuer = `https://${uniqueName("adopt")}.idp.example.test`;
  const enterprise = JSON.stringify({
    registration_enabled: false,
    oidc: {
      enabled: true,
      provider: "keycloak",
      issuer: `${issuer}/`,
      client_id: "hub-client",
      scopes: "openid email profile groups",
      groups_claim: "groups",
      role_mappings: [{ group: "hub-admins", role_id: mapped.id }],
      default_role_id: mapped.id,
      default_org_id: org.id,
      allowed_domains: ["example.test"],
      sso_only: true,
      display_name: "Hub ID",
      app_roles: true,
    },
  });
  const scimHash = digest("scim_adopted-token");
  const person = await trackedUser();
  const linked = await db.orm.public.UserIdentity.create({ userId: person.id, issuer, subject: uniqueName("sub") });
  const other = await db.orm.public.UserIdentity.create({
    userId: person.id,
    issuer: "https://elsewhere.example.test",
    subject: uniqueName("sub"),
  });
  const running = await session(person.id, null, issuer);
  const group = await db.orm.public.ScimGroup.create({ displayName: uniqueName("group") });

  await withSettings({ enterprise, scim_token_hash: scimHash }, async () => {
    assert.equal(await adoptIdentityProviders(), "adopted");
    const [adopted, ...rest] = await db.orm.public.IdentityProvider.all();
    assert.equal(rest.length, 0);
    assert.ok(adopted);
    assert.equal(adopted.slug, "hub-id");
    assert.equal(adopted.name, "Hub ID");
    assert.equal(adopted.preset, "keycloak");
    assert.equal(adopted.issuer, issuer);
    assert.equal(adopted.clientSecret, null);
    assert.equal(adopted.orgId, null);
    assert.equal(adopted.defaultOrgId, org.id);
    assert.equal(adopted.defaultRoleId, mapped.id);
    assert.deepEqual(adopted.roleMappings, [{ group: "hub-admins", role_id: mapped.id }]);
    assert.deepEqual(adopted.domains, ["example.test"]);
    assert.deepEqual([adopted.enabled, adopted.ssoOnly, adopted.appRoles, adopted.showOnLogin], [true, true, true, true]);
    assert.equal(adopted.scimTokenHash, scimHash);
    const settings = await settingsOf(adopted.id);
    assert.equal(settings.secretSource, "environment");
    assert.equal(settings.clientSecret, "integration-oidc-client-secret");
    assert.deepEqual(
      (await readyProviders()).map((entry) => entry.id),
      [adopted.id],
    );

    assert.equal((await db.orm.public.UserIdentity.where({ id: linked.id }).firstOrThrow()).providerId, adopted.id);
    assert.equal((await db.orm.public.UserIdentity.where({ id: other.id }).firstOrThrow()).providerId, null);
    assert.equal((await db.orm.public.SsoSession.where({ sessionId: running.id }).firstOrThrow()).providerId, adopted.id);
    assert.equal((await db.orm.public.ScimGroup.where({ id: group.id }).firstOrThrow()).providerId, adopted.id);
    assert.equal((await db.orm.public.Setting.where({ key: IDENTITY_PROVIDERS_ADOPTED }).firstOrThrow()).value, adopted.id);
    assert.equal((await db.orm.public.Setting.where({ key: "enterprise" }).firstOrThrow()).value, enterprise);
    assert.equal((await db.orm.public.Setting.where({ key: "scim_token_hash" }).firstOrThrow()).value, scimHash);

    const scope = await scopeOf("scim_adopted-token");
    assert.deepEqual([scope.providerId, scope.orgId], [adopted.id, null]);

    assert.equal(await adoptIdentityProviders(), "already_adopted");
    await db.orm.public.Session.where({ id: running.id }).deleteAndCount();
    await db.orm.public.IdentityProvider.where({ id: adopted.id }).deleteAndCount();
    assert.equal(await adoptIdentityProviders(), "already_adopted");
    assert.equal((await db.orm.public.IdentityProvider.all()).length, 0);
  });
});

test("parallel boots adopt the configuration exactly once, and nothing is adopted without one", async () => {
  await clearProviders();
  const issuer = `https://${uniqueName("race")}.idp.example.test`;
  const enterprise = JSON.stringify({ oidc: { enabled: true, issuer, client_id: "hub-client" } });
  await withSettings({ enterprise, scim_token_hash: null }, async () => {
    const outcomes = await Promise.all(Array.from({ length: 4 }, () => adoptIdentityProviders()));
    assert.equal(outcomes.filter((outcome) => outcome === "adopted").length, 1);
    assert.equal((await db.orm.public.IdentityProvider.all()).length, 1);
  });
  await clearProviders();
  await withSettings({ enterprise: JSON.stringify({ oidc: { enabled: true, issuer: "", client_id: "" } }) }, async () => {
    assert.equal(await adoptIdentityProviders(), "not_configured");
    assert.equal(await db.orm.public.Setting.where({ key: IDENTITY_PROVIDERS_ADOPTED }).first(), null);
  });
  await withSettings({ enterprise }, async () => {
    const existing = await provider({ orgId: null });
    assert.equal(await adoptIdentityProviders(), "providers_exist");
    assert.deepEqual(
      (await db.orm.public.IdentityProvider.all()).map((row) => row.id),
      [existing.id],
    );
  });
  await clearProviders();
});

test("a company provider refuses accounts of other companies and platform users with a security event", async () => {
  const [orgA, orgB, defaultRole] = await Promise.all([organization(), organization(), role()]);
  const companyRow = await provider({ orgId: orgA.id, defaultRoleId: defaultRole.id });
  const company = await settingsOf(companyRow.id);
  const outsider = await trackedUser({ orgId: orgB.id });
  const platformUser = await trackedUser();
  const insider = await trackedUser({ orgId: orgA.id });
  await db.orm.public.User.where({ id: insider.id }).update({ roleId: defaultRole.id });

  for (const target of [outsider, platformUser]) {
    await assert.rejects(
      signInWithSso(identity(company.issuer, { email: target.email }), company, "192.0.2.10"),
      (err: unknown) => err instanceof SsoError && err.reason === "company",
    );
    const events = await db.orm.public.UserSecurityEvent.where({ userId: target.id, action: "sso.refused" }).all();
    assert.equal(events.length, 1);
    assert.equal(events[0]?.ipAddress, "192.0.2.10");
    assert.equal(await db.orm.public.UserIdentity.where({ userId: target.id }).first(), null);
  }

  const linkedElsewhere = identity(company.issuer, { email: "" });
  await db.orm.public.UserIdentity.create({ userId: outsider.id, issuer: company.issuer, subject: linkedElsewhere.subject });
  await assert.rejects(signInWithSso(linkedElsewhere, company, null), (err: unknown) => err instanceof SsoError && err.reason === "company");

  const own = identity(company.issuer, { email: insider.email });
  assert.deepEqual(await signInWithSso(own, company, null), { id: insider.id, blocked: false });
  const link = await db.orm.public.UserIdentity.where({ issuer: company.issuer, subject: own.subject }).firstOrThrow();
  assert.deepEqual([link.userId, link.providerId], [insider.id, company.id]);
  assert.equal((await db.orm.public.User.where({ id: insider.id }).firstOrThrow()).orgId, orgA.id);
});

test("new accounts through a company provider join its company", async () => {
  const [org, defaultRole] = await Promise.all([organization(), role()]);
  const company = await settingsOf((await provider({ orgId: org.id, defaultRoleId: defaultRole.id })).id);
  await trackedUser({ isOwner: true });
  const email = `${uniqueName("new")}@example.test`;
  const created = await signInWithSso(identity(company.issuer, { email }), company, null);
  const user = await db.orm.public.User.where({ id: created.id }).firstOrThrow();
  assert.deepEqual([user.email, user.orgId, user.roleId], [email, org.id, defaultRole.id]);
});

test("SSO only on a company provider restricts local sign-in for that company alone", async () => {
  const [orgA, orgB] = await Promise.all([organization(), organization()]);
  const companyRow = await provider({ orgId: orgA.id, ssoOnly: true });
  const member = await trackedUser({ orgId: orgA.id });
  const emergency = await trackedUser({ orgId: orgA.id });
  await db.orm.public.User.where({ id: emergency.id }).update({ emergencyAccess: true });
  const elsewhere = await trackedUser({ orgId: orgB.id });
  const platform = await trackedUser();
  const account = (user: { id: string; isOwner: boolean; orgId: string | null }, emergencyAccess = false) => ({
    id: user.id,
    isOwner: user.isOwner,
    emergencyAccess,
    externalId: null,
  });

  await assert.rejects(localSignInAccess(account(member)), { message: "SSO_REQUIRED" });
  assert.equal(await localSignInAccess(account(emergency, true)), true);
  assert.equal(await localSignInAccess(account(elsewhere)), false);
  assert.equal(await localSignInAccess(account(platform)), false);

  const policy = await currentLocalSignInPolicy();
  assert.ok(policy.companies.some((rule) => rule.orgId === orgA.id && rule.ssoOnly));
  assert.equal(policy.ssoOnly, false);
  assert.equal(hasEmergencyAccess({ isOwner: false, emergencyAccess: true, orgId: orgA.id }, false, policy), true);
  assert.equal(hasEmergencyAccess({ isOwner: false, emergencyAccess: false, orgId: orgB.id }, false, policy), false);

  const identities = [{ issuer: companyRow.issuer }];
  assert.equal(await localSessionRefused({ ...account(member), orgId: orgA.id, identities }), true);
  assert.equal(await localSessionRefused({ ...account(elsewhere), orgId: orgB.id, identities }), false);
  assert.equal(await localSessionRefused({ ...account(member), orgId: orgA.id, identities: [] }), false);

  await db.orm.public.IdentityProvider.where({ id: companyRow.id }).update({ enabled: false });
  assert.equal(await localSignInAccess(account(member)), false);
  await db.orm.public.IdentityProvider.where({ id: companyRow.id }).update({ enabled: true, clientSecret: null });
  assert.equal(await localSignInAccess(account(member)), false);
  await db.orm.public.IdentityProvider.where({ id: companyRow.id }).deleteAndCount();
});

test("a company provider's SCIM token sees, changes, and deletes only people and groups of its company", async () => {
  const [orgA, orgB] = await Promise.all([organization(), organization()]);
  const tokenA = `scim_${uniqueName("a")}`;
  const tokenB = `scim_${uniqueName("b")}`;
  const tokenPlatform = `scim_${uniqueName("platform")}`;
  const providerA = await provider({ orgId: orgA.id, scimTokenHash: digest(tokenA) });
  const providerB = await provider({ orgId: orgB.id, scimTokenHash: digest(tokenB) });
  await provider({ orgId: null, clientSecret: null, scimTokenHash: digest(tokenPlatform) });
  const inA = await trackedUser({ orgId: orgA.id });
  const inB = await trackedUser({ orgId: orgB.id });
  const groupA = await db.orm.public.ScimGroup.create({ displayName: uniqueName("group-a"), providerId: providerA.id });
  const groupB = await db.orm.public.ScimGroup.create({ displayName: uniqueName("group-b"), providerId: providerB.id });
  await db.orm.public.ScimGroupMember.createAll([
    { groupId: groupA.id, userId: inA.id },
    { groupId: groupA.id, userId: inB.id },
    { groupId: groupB.id, userId: inB.id },
  ]);

  const scopeA = await scopeOf(tokenA);
  assert.deepEqual([scopeA.providerId, scopeA.orgId], [providerA.id, orgA.id]);
  const listed = await listScimUsers(null, PAGE, scopeA);
  assert.ok(listed.users.some((user) => user.id === inA.id));
  assert.ok(listed.users.every((user) => user.orgId === orgA.id));
  assert.equal(listed.total, listed.users.length);
  assert.equal((await listScimUsers(`userName eq "${inB.email}"`, PAGE, scopeA)).total, 0);
  assert.equal(await getScimUser(inB.id, scopeA), null);
  await assert.rejects(updateScimUser(inB.id, [{ op: "replace", attribute: "active", value: false }], null, scopeA), { status: 404 });
  await assert.rejects(deleteScimUser(inB.id, scopeA), { status: 404 });
  const untouched = await db.orm.public.User.where({ id: inB.id }).firstOrThrow();
  assert.equal(untouched.blocked, false);

  const groups = await listScimGroups(null, PAGE, true, scopeA);
  assert.deepEqual(
    groups.groups.map((group) => group.id),
    [groupA.id],
  );
  assert.deepEqual(
    groups.groups[0]?.members?.map(({ user }) => user?.id),
    [inA.id],
  );
  assert.equal(await getScimGroup(groupB.id, scopeA), null);
  await assert.rejects(patchScimGroup(groupB.id, [{ kind: "removeMembers", ids: null }], null, scopeA), { status: 404 });
  await assert.rejects(deleteScimGroup(groupB.id, null, scopeA), { status: 404 });
  assert.equal((await db.orm.public.ScimGroupMember.where({ groupId: groupB.id }).all()).length, 1);

  const platform = await scopeOf(tokenPlatform);
  assert.equal(platform.orgId, null);
  assert.ok((await getScimUser(inB.id, platform))?.id === inB.id);
  assert.ok((await getScimGroup(groupB.id, platform))?.id === groupB.id);

  await db.orm.public.IdentityProvider.where({ id: providerA.id }).update({ scimTokenHash: null });
  await assert.rejects(scopeOf(tokenA), { status: 401 });
  await assert.rejects(scopeOf("scim_unknown"), { status: 401 });
});

test("an email domain belongs to one provider, and Continue with SSO finds only enabled ones", async () => {
  const owner = await trackedOwnerSession();
  const domain = `${uniqueName("claimed")}.example.test`;
  const claimed = await provider({ orgId: null, clientSecret: null, domains: [domain] });
  const input = {
    name: "Second",
    slug: uniqueName("second").slice(0, 40).replace(/-+$/, ""),
    preset: "generic",
    issuer: "https://second.idp.example.test",
    client_id: "second",
    client_secret: "second-secret",
    clear_client_secret: false,
    scopes: "openid email profile",
    groups_claim: "",
    role_mappings: [],
    default_role_id: "",
    default_org_id: "",
    org_id: "",
    domains: [domain.toUpperCase()],
    show_on_login: true,
    enabled: true,
    sso_only: false,
    role_fields_touched: true,
  };
  await assert.rejects(
    runAsPrincipal(owner, () => createIdentityProvider(input)),
    { message: "DOMAIN_TAKEN" },
  );
  await assert.rejects(
    runAsPrincipal(owner, () => createIdentityProvider({ ...input, domains: [], slug: claimed.slug })),
    {
      message: "SLUG_TAKEN",
    },
  );
  await assert.rejects(
    runAsPrincipal(owner, () => createIdentityProvider({ ...input, domains: [], org_id: "missing-org" })),
    { message: "ORG_NOT_FOUND" },
  );
  const org = await organization();
  await assert.rejects(
    runAsPrincipal(owner, () => createIdentityProvider({ ...input, domains: [], client_secret: "", org_id: org.id })),
    { message: "CLIENT_SECRET_REQUIRED" },
  );
  const other = await provider({ orgId: null, clientSecret: null });
  await assert.rejects(
    runAsPrincipal(owner, () => updateIdentityProvider({ ...input, id: other.id, slug: other.slug, domains: [domain], client_secret: "" })),
    { message: "DOMAIN_TAKEN" },
  );

  assert.equal((await readyProviderForEmail(`someone@${domain}`))?.id, claimed.id);
  assert.equal(await readyProviderForEmail(`someone@${uniqueName("free")}.example.test`), null);
  await db.orm.public.IdentityProvider.where({ id: claimed.id }).update({ enabled: false });
  assert.equal(await readyProviderForEmail(`someone@${domain}`), null);
  await db.orm.public.IdentityProvider.where((row) => row.id.in([claimed.id, other.id])).deleteAndCount();
});

test("deleting a provider ends the sessions it started, deletes its SCIM groups, and keeps the accounts", async () => {
  const owner = await trackedOwnerSession();
  const target = await provider({ orgId: null, clientSecret: null });
  const keep = await provider({ orgId: null, clientSecret: null });
  const person = await trackedUser();
  const started = await session(person.id, target.id);
  const elsewhere = await session(person.id, keep.id);
  const link = await db.orm.public.UserIdentity.create({
    userId: person.id,
    issuer: target.issuer,
    subject: uniqueName("sub"),
    providerId: target.id,
  });
  const group = await db.orm.public.ScimGroup.create({ displayName: uniqueName("group"), providerId: target.id });

  const view = await runAsPrincipal(owner, () => deleteIdentityProvider({ id: target.id }));
  assert.ok(view.providers.every((entry) => entry.id !== target.id));
  assert.equal(await db.orm.public.Session.where({ id: started.id }).first(), null);
  assert.ok(await db.orm.public.Session.where({ id: elsewhere.id }).first());
  assert.equal(await db.orm.public.ScimGroup.where({ id: group.id }).first(), null);
  assert.equal((await db.orm.public.UserIdentity.where({ id: link.id }).firstOrThrow()).providerId, null);
  assert.ok(await db.orm.public.User.where({ id: person.id }).first());
  assert.equal((await db.orm.public.UserSecurityEvent.where({ userId: person.id, action: "sessions.revoked" }).all()).length, 1);
  const audit = await db.orm.public.GatewayAuditLog.where({ action: "identity_provider.delete", objectId: target.id }).firstOrThrow();
  const logged = JSON.parse(audit.beforeJson) as Record<string, unknown>;
  assert.equal(logged.clientSecretSet, false);
  assert.equal("clientSecret" in logged || "scimTokenHash" in logged, false);
  assert.deepEqual(JSON.parse(audit.afterJson), { endedSessions: 1, scimGroups: 1 });

  const companyOrg = await organization();
  await provider({ orgId: companyOrg.id });
  await assert.rejects(db.orm.public.Organization.where({ id: companyOrg.id }).deleteAndCount());
  await db.orm.public.Session.where({ id: elsewhere.id }).deleteAndCount();
  await db.orm.public.IdentityProvider.where({ id: keep.id }).deleteAndCount();
});
