import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Server } from "node:net";
import { test, afterAll, beforeAll } from "bun:test";
import { unguardedFetch } from "@/lib/http/egress";
import { guardOutboundFetch } from "@/lib/http/outbound";
import { normalizeEnterprise } from "@/lib/settings/enterprise";
import { generalSettingsSchema } from "@/schemas/settings";

const TLS_HANDSHAKE_RECORD = 22;
const CLIENT_HELLO = 1;
const ALPN_EXTENSION = 16;

function offeredProtocols(hello: Buffer): string[] | null {
  if (hello.length < 5 || hello[0] !== TLS_HANDSHAKE_RECORD) return null;
  const recordEnd = 5 + hello.readUInt16BE(3);
  if (hello.length < recordEnd || hello[5] !== CLIENT_HELLO) return null;
  let at = 5 + 4 + 2 + 32;
  at += 1 + hello.readUInt8(at);
  at += 2 + hello.readUInt16BE(at);
  at += 1 + hello.readUInt8(at);
  const extensionsEnd = at + 2 + hello.readUInt16BE(at);
  at += 2;
  while (at + 4 <= extensionsEnd) {
    const type = hello.readUInt16BE(at);
    const size = hello.readUInt16BE(at + 2);
    if (type === ALPN_EXTENSION) {
      const names: string[] = [];
      let cursor = at + 6;
      const listEnd = cursor + hello.readUInt16BE(at + 4);
      while (cursor < listEnd) {
        const length = hello.readUInt8(cursor);
        names.push(hello.toString("latin1", cursor + 1, cursor + 1 + length));
        cursor += 1 + length;
      }
      return names;
    }
    at += 4 + size;
  }
  return [];
}

let server: Server;
let port = 0;
let lastOffer: string[] | null = null;

beforeAll(async () => {
  server = createServer((socket) => {
    let received = Buffer.alloc(0);
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, Buffer.from(chunk)]);
      const offer = offeredProtocols(received);
      if (!offer) return;
      lastOffer = offer;
      socket.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function offerOfNextFetch(): Promise<string[] | null> {
  lastOffer = null;
  await assert.rejects(fetch(`https://127.0.0.1:${port}/`));
  return lastOffer;
}

test("a protocol choice stored by an earlier release loads and is ignored", () => {
  for (const stale of ["http2", "http1", "h3", null, 42]) {
    const enterprise = normalizeEnterprise({ outbound_protocol: stale, update_check: false });
    assert.equal("outbound_protocol" in enterprise, false, String(stale));
    assert.equal(enterprise.update_check, false);
  }
  const switches = { registration_enabled: false, update_check: true };
  for (const stale of ["http2", "h3"]) {
    const parsed = generalSettingsSchema.safeParse({ ...switches, outbound_protocol: stale });
    assert.equal(parsed.success, true, stale);
    assert.deepEqual(parsed.data, switches);
  }
});

test("the global fetch stays behind one connect-time egress guard", () => {
  guardOutboundFetch();
  const guarded = globalThis.fetch;
  assert.notEqual(unguardedFetch(), guarded);
  guardOutboundFetch();
  assert.equal(globalThis.fetch, guarded);
});

test("every server-side fetch offers only HTTP/1.1", async () => {
  guardOutboundFetch();
  assert.deepEqual(await offerOfNextFetch(), ["http/1.1"]);
  assert.deepEqual(await offerOfNextFetch(), ["http/1.1"]);
});
