import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import db from "@/lib/db/prisma";
import { POST as passwordRoute } from "@/app/api/app/v1/auth/password/route";
import { POST as secondFactorRoute } from "@/app/api/app/v1/auth/second-factor/route";
import { uniqueName } from "./database";
import { documentationAddress, enrollTotp, givePassword, totpCode } from "./factors";
import type { TestData } from "./fixtures";
import { setRequestHeaders } from "./next-request.mjs";
import type { Permission } from "@/types/auth";

export type AppRoute = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

export type AppCall = {
  method?: string;
  token?: string;
  body?: unknown;
  params?: Record<string, string>;
  search?: string;
};

export async function appCall(route: AppRoute, init: AppCall = {}) {
  const ip = "203.0.113.20";
  setRequestHeaders({ "x-forwarded-for": ip, "user-agent": "llmhub-app/1.0.0 (ios)" });
  const res = await route(
    new Request(`http://hub.local/api/app/v1/route${init.search ?? ""}`, {
      method: init.method ?? "GET",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": ip,
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
    { params: Promise.resolve(init.params ?? {}) },
  );
  assert.equal(res.headers.get("set-cookie"), null);
  const type = res.headers.get("content-type") ?? "";
  if (res.status !== 204 && !/^application\/(problem\+)?json/.test(type)) {
    return { status: res.status, code: undefined, data: null, text: await res.text() };
  }
  const json = res.status === 204 ? null : ((await res.json()) as Record<string, unknown>);
  return {
    status: res.status,
    code: json?.code,
    data: (json?.data ?? null) as Record<string, unknown> | null,
    text: "",
  };
}

export async function appSignIn(email: string, password: string, secret: string) {
  setRequestHeaders({ "x-forwarded-for": documentationAddress() });
  const step = await appCall(passwordRoute, { method: "POST", body: { email, password } });
  assert.equal(step.data?.step, "verify");
  const done = await appCall(secondFactorRoute, {
    method: "POST",
    body: {
      challengeToken: step.data?.challengeToken,
      method: "totp",
      code: await totpCode(secret),
      device: { name: "Integration phone", platform: "ios", installationId: randomUUID(), appVersion: "1.0.0" },
    },
  });
  assert.equal(done.status, 200);
  return (done.data?.session as { token: string }).token;
}

export async function signedInWithRole(data: TestData, permissions: readonly Permission[], roleIds: string[]) {
  const role = await db.orm.public.Role.create({ name: uniqueName("role"), permissions: [...permissions] });
  roleIds.push(role.id);
  const user = await data.user();
  await db.orm.public.User.where({ id: user.id }).update({ roleId: role.id });
  const password = await givePassword(user.id);
  const { secret } = await enrollTotp(user.id);
  return { user, token: await appSignIn(user.email, password, secret) };
}
