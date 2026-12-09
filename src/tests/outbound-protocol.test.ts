import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Server } from "node:net";
import test, { after, before } from "node:test";
import {
  activeOutboundProtocol,
  applyOutboundProtocol,
  outboundAgentOptions,
  watchOutboundProtocol,
} from "@/lib/http/outbound";
import { DEFAULT_OUTBOUND_PROTOCOL, outboundProtocol } from "@/lib/http/outbound-protocol";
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

before(async () => {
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

after(async () => {
  applyOutboundProtocol(DEFAULT_OUTBOUND_PROTOCOL);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function offerOfNextFetch(): Promise<string[] | null> {
  lastOffer = null;
  await assert.rejects(fetch(`https://127.0.0.1:${port}/`));
  return lastOffer;
}

test("unknown and missing protocol values fall back to HTTP/1.1", () => {
  assert.equal(DEFAULT_OUTBOUND_PROTOCOL, "http1");
  assert.equal(outboundProtocol(undefined), "http1");
  assert.equal(outboundProtocol("h3"), "http1");
  assert.equal(outboundProtocol("http2"), "http2");
  assert.equal(normalizeEnterprise({}).outbound_protocol, "http1");
  assert.equal(normalizeEnterprise({ outbound_protocol: "http2" }).outbound_protocol, "http2");
  assert.equal(normalizeEnterprise({ outbound_protocol: "spdy" }).outbound_protocol, "http1");
});

test("general settings accept a missing protocol and reject an unknown one", () => {
  const switches = { registration_enabled: false, update_check: true };
  assert.equal(generalSettingsSchema.safeParse(switches).success, true);
  assert.equal(generalSettingsSchema.safeParse({ ...switches, outbound_protocol: "http2" }).success, true);
  assert.equal(generalSettingsSchema.safeParse({ ...switches, outbound_protocol: "h3" }).success, false);
});

test("only the HTTP/2 choice lets the agent negotiate HTTP/2", () => {
  assert.equal(outboundAgentOptions("http1").allowH2, false);
  assert.equal(outboundAgentOptions("http2").allowH2, true);
  assert.equal(typeof outboundAgentOptions("http1").connect, "function");
});

test("the global fetch offers HTTP/2 only while the HTTP/2 choice is applied", async () => {
  applyOutboundProtocol("http1");
  assert.equal(activeOutboundProtocol(), "http1");
  assert.deepEqual(await offerOfNextFetch(), ["http/1.1"]);

  assert.equal(applyOutboundProtocol("http2"), true);
  assert.equal(activeOutboundProtocol(), "http2");
  const offered = await offerOfNextFetch();
  assert.ok(offered?.includes("h2"), `expected h2 in ${JSON.stringify(offered)}`);

  assert.equal(applyOutboundProtocol("http2"), false);
  assert.equal(applyOutboundProtocol("http1"), true);
  assert.deepEqual(await offerOfNextFetch(), ["http/1.1"]);
});

test("the watcher follows the stored setting and keeps the last choice when a read fails", async () => {
  let stored: unknown = "http2";
  let failing = false;
  const stop = await watchOutboundProtocol(async () => {
    if (failing) throw new Error("settings unavailable");
    return stored;
  }, 10);
  try {
    assert.equal(activeOutboundProtocol(), "http2");
    stored = "http1";
    await waitFor(() => activeOutboundProtocol() === "http1");
    failing = true;
    stored = "http2";
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(activeOutboundProtocol(), "http1");
    failing = false;
    await waitFor(() => activeOutboundProtocol() === "http2");
  } finally {
    stop();
  }
});

async function waitFor(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
