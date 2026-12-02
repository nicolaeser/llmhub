import assert from "node:assert/strict";
import dns from "node:dns";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import test, { after, before, mock } from "node:test";
import { toGateError, retryHeaders } from "@/lib/gateway/access/gate";
import { applyOutboundProtocol } from "@/lib/http/outbound";
import {
  OutboundBlockedError,
  outboundAddressAllowed,
  outboundBlocked,
  outboundHostAllowed,
  outboundLookup,
} from "@/lib/http/outbound-guard";
import { addressAllowed } from "@/lib/mcp/url-guard";

const FAKE_RECORDS: Record<string, { address: string; family: number }[]> = {
  "rebind.example.test": [{ address: "169.254.169.254", family: 4 }],
  "mapped.example.test": [{ address: "::ffff:169.254.169.254", family: 6 }],
  "mixed.example.test": [
    { address: "127.0.0.1", family: 4 },
    { address: "fd00:ec2::254", family: 6 },
  ],
  "ollama.example.test": [{ address: "127.0.0.1", family: 4 }],
};

let server: Server;
let port = 0;
let hits = 0;
const realLookup = dns.lookup;

before(async () => {
  mock.method(dns, "lookup", (hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const records = FAKE_RECORDS[hostname];
    if (!records) return (realLookup as (...args: unknown[]) => void)(hostname, options, callback);
    const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all;
    if (all) callback(null, records);
    else callback(null, records[0]!.address, records[0]!.family);
  });
  syncBuiltinESMExports();
  server = createServer((_req, res) => {
    hits += 1;
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  applyOutboundProtocol("http1");
});

after(async () => {
  mock.restoreAll();
  syncBuiltinESMExports();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function lookupAll(hostname: string): Promise<{ address: string; family: number }[]> {
  return new Promise((resolve, reject) => {
    outboundLookup(hostname, { all: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses as unknown as { address: string; family: number }[]);
    });
  });
}

async function refusal(url: string): Promise<unknown> {
  const before = hits;
  const err = await fetch(url).then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(err, `expected ${url} to be refused`);
  assert.equal(hits, before);
  return err;
}

test("link-local and cloud metadata addresses are refused in every spelling", () => {
  for (const address of [
    "169.254.169.254",
    "169.254.0.1",
    "100.100.100.200",
    "fd00:ec2::254",
    "fe80::1",
    "fe80::1%eth0",
    "[fe80::abcd]",
    "febf::1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:169.254.169.254",
  ]) {
    assert.equal(outboundAddressAllowed(address), false, address);
  }
});

test("private, loopback, CGNAT, unspecified and public addresses stay reachable", () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.10",
    "192.168.1.20",
    "100.64.0.1",
    "100.100.100.201",
    "0.0.0.0",
    "::1",
    "::",
    "fd12:3456::1",
    "fd00:ec2::253",
    "fec0::1",
    "::ffff:127.0.0.1",
    "203.0.113.7",
    "2001:db8::1",
  ]) {
    assert.equal(outboundAddressAllowed(address), true, address);
  }
  assert.equal(outboundAddressAllowed("not-an-ip"), false);
});

test("metadata host names are refused before any lookup", () => {
  assert.equal(outboundHostAllowed("metadata.google.internal"), false);
  assert.equal(outboundHostAllowed("METADATA.Google.Internal."), false);
  assert.equal(outboundHostAllowed("metadata"), false);
  assert.equal(outboundHostAllowed("169.254.169.254"), false);
  assert.equal(outboundHostAllowed("ollama.local"), true);
  assert.equal(outboundHostAllowed("localhost"), true);
  assert.equal(outboundHostAllowed("api.openai.com"), true);
});

test("the MCP address check still refuses what it refused before", () => {
  for (const address of ["169.254.169.254", "fe80::1", "fd00:ec2::254", "100.100.100.200", "::ffff:a9fe:a9fe", "0.0.0.0", "224.0.0.1", "ff02::1", "::"]) {
    assert.equal(addressAllowed(address, true), false, address);
  }
  assert.equal(addressAllowed("10.0.0.1", true), true);
  assert.equal(addressAllowed("10.0.0.1", false), false);
  assert.equal(addressAllowed("8.8.8.8", false), true);
});

test("the lookup refuses a host name once any of its addresses is link-local or metadata", async () => {
  for (const hostname of ["rebind.example.test", "mapped.example.test", "mixed.example.test"]) {
    await assert.rejects(lookupAll(hostname), (err: unknown) => err instanceof OutboundBlockedError && err.host === hostname);
  }
  assert.deepEqual(await lookupAll("ollama.example.test"), [{ address: "127.0.0.1", family: 4 }]);
});

test("the global fetch still reaches loopback and private upstreams", async () => {
  const direct = await fetch(`http://127.0.0.1:${port}/v1/models`);
  assert.equal(direct.status, 200);
  assert.equal(await direct.text(), "ok");
  const named = await fetch(`http://ollama.example.test:${port}/v1/models`);
  assert.equal(named.status, 200);
  assert.equal(await named.text(), "ok");
});

test("the global fetch refuses metadata literals and host names that resolve to them", async () => {
  for (const url of [
    `http://169.254.169.254:${port}/latest/meta-data/`,
    `http://[::ffff:169.254.169.254]:${port}/`,
    `http://[fe80::1]:${port}/`,
    `http://[fd00:ec2::254]:${port}/`,
    `http://metadata.google.internal:${port}/computeMetadata/v1/`,
    `http://rebind.example.test:${port}/v1/chat/completions`,
    `https://mixed.example.test:${port}/v1/messages`,
  ]) {
    const err = await refusal(url);
    assert.ok(err instanceof TypeError, url);
    assert.ok(err.cause instanceof OutboundBlockedError, url);
    assert.equal(outboundBlocked(err), true, url);
  }
  applyOutboundProtocol("http2");
  try {
    assert.equal(outboundBlocked(await refusal(`https://rebind.example.test:${port}/v1/messages`)), true);
    assert.equal(outboundBlocked(await refusal(`https://[fe80::1]:${port}/v1/messages`)), true);
  } finally {
    applyOutboundProtocol("http1");
  }
});

test("a refused upstream becomes a request-scoped gateway error that clients must not retry", async () => {
  const err = await refusal(`http://rebind.example.test:${port}/v1/chat/completions`);
  const gate = toGateError(err);
  assert.equal(gate.status, 502);
  assert.equal(gate.code, "upstream_url_blocked");
  assert.equal(gate.requestScoped, true);
  assert.deepEqual(retryHeaders(gate), { "x-should-retry": "false" });
  assert.equal(outboundBlocked(new TypeError("fetch failed", { cause: new Error("other side closed") })), false);
  assert.equal(toGateError(new TypeError("fetch failed")).code, "upstream_error");
});
