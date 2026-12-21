import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { PERMISSIONS as P } from "@/lib/auth/permissions";
import { authenticateBearer } from "@/lib/gateway/access/principal";
import { MCP_TOKEN_PREFIX } from "@/lib/keys/kind";
import {
  GET as tokensGet,
  POST as tokensPost,
} from "@/app/api/app/v1/mcp-tokens/route";
import { GET as tokenServers } from "@/app/api/app/v1/mcp-tokens/servers/route";
import { GET as tokenStores } from "@/app/api/app/v1/mcp-tokens/knowledge-bases/route";
import { DELETE as tokenRevoke } from "@/app/api/app/v1/mcp-tokens/[id]/route";
import { POST as tokenRotate } from "@/app/api/app/v1/mcp-tokens/[id]/rotate/route";
import {
  GET as accessGet,
  PUT as accessPut,
} from "@/app/api/app/v1/mcp-tokens/[id]/mcp-access/route";
import { GET as appsGet } from "@/app/api/app/v1/connected-apps/route";
import { DELETE as appRevoke } from "@/app/api/app/v1/connected-apps/[id]/route";
import { appCall as call, appSignIn } from "./support/app-api";
import { closeDatabase, uniqueName } from "./support/database";
import { enrollTotp, givePassword } from "./support/factors";
import { TestData } from "./support/fixtures";
import type { Permission } from "@/types/auth";

afterAll(closeDatabase);

const TOOLS = ["search", "save"].map((name) => ({
  name,
  title: "",
  description: name,
  inputSchema: { type: "object" },
}));

function serverRow(label: string) {
  return db.orm.public.McpServer.create({
    name: uniqueName(label).slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    tools: TOOLS,
    toolActions: { search: "read", save: "write" },
    refreshedAt: new Date(),
  });
}

async function companySignedIn(
  data: TestData,
  orgId: string,
  permissions: readonly Permission[],
  roleIds: string[],
) {
  const role = await db.orm.public.Role.create({
    name: uniqueName("role"),
    permissions: [...permissions],
  });
  roleIds.push(role.id);
  const user = await data.user({ orgId });
  await db.orm.public.User.where({ id: user.id }).update({ roleId: role.id });
  const password = await givePassword(user.id);
  const { secret } = await enrollTotp(user.id);
  return { user, token: await appSignIn(user.email, password, secret) };
}

test("MCP tokens through the app API: mcp:connect issues for itself within its access, the secret once, rotate, MCP access, revoke", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const server = await serverRow("app-token");
  try {
    const org = await data.org();
    await db.orm.public.McpAssignment.create({
      serverId: server.id,
      orgId: org.id,
      access: "read",
    });
    const connector = await companySignedIn(
      data,
      org.id,
      [P.MCP_CONNECT, P.TENANCY_MANAGE],
      roleIds,
    );
    const reader = await companySignedIn(data, org.id, [P.KEYS_READ], roleIds);
    const nobody = await companySignedIn(data, org.id, [P.SPEND_READ], roleIds);

    const page = await call(tokensGet, { token: connector.token });
    assert.equal(page.status, 200);
    assert.deepEqual(
      [page.data?.canManage, page.data?.canManageOthers],
      [true, false],
    );
    assert.equal((await call(tokensGet, { token: reader.token })).status, 200);
    assert.equal(
      (await call(tokensGet, { token: nobody.token })).code,
      "FORBIDDEN",
    );

    const offered = await call(tokenServers, {
      token: connector.token,
      search: "?kind=self",
    });
    assert.deepEqual(
      (offered.data as unknown as { serverId: string; level: string }[]).map(
        (entry) => [entry.serverId, entry.level],
      ),
      [[server.id, "read"]],
    );
    assert.equal(
      (
        await call(tokenServers, {
          token: connector.token,
          search: "?kind=member",
        })
      ).status,
      400,
    );
    assert.equal(
      (await call(tokenServers, { token: reader.token, search: "?kind=self" }))
        .code,
      "FORBIDDEN",
    );
    assert.equal(
      (
        await call(tokenStores, {
          token: connector.token,
          search: "?kind=self",
        })
      ).status,
      200,
    );

    const tooMuch = {
      name: "Too much",
      target: { kind: "self" },
      servers: [{ serverId: server.id, access: "write" }],
    };
    assert.equal(
      (
        await call(tokensPost, {
          method: "POST",
          token: connector.token,
          body: tooMuch,
        })
      ).code,
      "FORBIDDEN",
    );
    const created = await call(tokensPost, {
      method: "POST",
      token: connector.token,
      body: {
        name: "Editor",
        target: { kind: "self" },
        servers: [{ serverId: server.id, access: "read" }],
        days: 30,
      },
    });
    assert.equal(created.status, 200, JSON.stringify(created));
    const secret = String(
      (created.data as Record<string, unknown> | null)?.["secret"] ?? "",
    );
    const id = (created.data!.token as { id: string }).id;
    assert.ok(secret.startsWith(MCP_TOKEN_PREFIX));
    assert.equal((await authenticateBearer(secret)).key?.token_id, id);
    const listed = await call(tokensGet, { token: connector.token });
    assert.equal(
      JSON.stringify(listed.data).includes(secret),
      false,
      "the list never carries the secret",
    );

    const rotated = await call(tokenRotate, {
      method: "POST",
      token: connector.token,
      params: { id },
      body: {},
    });
    assert.ok((rotated.data!.secret as string).startsWith(MCP_TOKEN_PREFIX));
    assert.equal(
      (await call(accessGet, { token: connector.token, params: { id } })).code,
      "FORBIDDEN",
    );

    assert.equal(
      (
        await call(tokenRevoke, {
          method: "DELETE",
          token: connector.token,
          params: { id },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await call(tokenRevoke, {
          method: "DELETE",
          token: connector.token,
          params: { id },
        })
      ).code,
      "NOT_FOUND",
    );
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});

test("a keys manager sees MCP access of a token, and connected apps list and refuse an unknown grant", async () => {
  const data = new TestData();
  const roleIds: string[] = [];
  const server = await serverRow("app-token-access");
  try {
    const org = await data.org();
    await db.orm.public.McpAssignment.create({
      serverId: server.id,
      orgId: org.id,
      access: "all",
    });
    const manager = await companySignedIn(
      data,
      org.id,
      [
        P.KEYS_READ,
        P.KEYS_MANAGE,
        P.TENANCY_READ,
        P.TENANCY_MANAGE,
        P.MCP_INSTALL,
        P.MCP_CONNECT,
      ],
      roleIds,
    );
    const created = await call(tokensPost, {
      method: "POST",
      token: manager.token,
      body: {
        name: "Agent",
        target: { kind: "self" },
        servers: [{ serverId: server.id, access: "read" }],
      },
    });
    assert.equal(created.status, 200, JSON.stringify(created));
    const id = (created.data!.token as { id: string }).id;
    const access = await call(accessGet, {
      token: manager.token,
      params: { id },
    });
    assert.equal(access.status, 200, JSON.stringify(access));
    const saved = await call(accessPut, {
      method: "PUT",
      token: manager.token,
      params: { id },
      body: { servers: [] },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved));

    const apps = await call(appsGet, { token: manager.token });
    assert.equal(apps.status, 200);
    assert.deepEqual(apps.data?.grants, []);
    assert.equal(
      (
        await call(appRevoke, {
          method: "DELETE",
          token: manager.token,
          params: { id: "grant_missing" },
        })
      ).code,
      "OAUTH_GRANT_NOT_FOUND",
    );
    await call(tokenRevoke, {
      method: "DELETE",
      token: manager.token,
      params: { id },
    });
  } finally {
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
    if (roleIds.length) await db.orm.public.Role.where((row) => row.id.in(roleIds)).deleteAndCount();
  }
});
