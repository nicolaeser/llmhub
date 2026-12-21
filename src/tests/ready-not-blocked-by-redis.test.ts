import assert from "node:assert/strict";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { test, spyOn } from "bun:test";
import { recordedDb } from "./support/recorded-db";

process.env.REDIS_URL = "redis://127.0.0.1:1";

recordedDb.base = { User: { aggregate: () => ({ users: 1 }) } };

const socketConnects = spyOn(net.Socket.prototype, "connect");

const redisModule = /[\\/](?:ioredis|bullmq)[\\/]|[\\/]lib[\\/](?:redis|jobs)[\\/]/;

function loadedModules(relativePath: string): string[] {
  const loaded = Object.keys(require.cache);
  assert.ok(loaded.includes(fileURLToPath(new URL(relativePath, import.meta.url))), relativePath);
  assert.ok(loaded.length > 1, relativePath);
  return loaded;
}

test("the ready probe answers from the database alone while Redis is configured but unreachable", async () => {
  const { GET } = await import("@/app/internal-api/ready/route");
  const res = await GET();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ready" });
  assert.deepEqual(
    recordedDb.calls.map((call) => `${call.model}.${call.method}`),
    ["User.aggregate"],
  );
  assert.equal(socketConnects.mock.calls.length, 0);
  assert.deepEqual(
    loadedModules("../../src/app/internal-api/ready/route.ts").filter((id) => redisModule.test(id)),
    [],
  );
});

test("the health probe reports the worker without loading or contacting Redis", async () => {
  const { GET } = await import("@/app/internal-api/health/route");
  const res = await GET();
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, "ok");
  assert.deepEqual(body.worker, { mode: "unavailable" });
  assert.equal(socketConnects.mock.calls.length, 0);
  assert.deepEqual(
    loadedModules("../../src/app/internal-api/health/route.ts").filter((id) => redisModule.test(id)),
    [],
  );
});
