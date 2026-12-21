import assert from "node:assert/strict";
import { test } from "bun:test";
import { constants, gzipSync, zstdCompressSync } from "node:zlib";
import { systemOneBytes } from "@/lib/gateway/protocols/systemone-encoding";
import { MAX_JSON_BYTES } from "@/lib/http/api";

const body = Buffer.from(JSON.stringify({ model: "jev-latest", state: "Grüße", questions: { ok: { type: "noul" } } }));

function request(bytes: Uint8Array<ArrayBuffer>, encoding?: string): Request {
  return new Request("https://hub.test/api/v1/systemone", {
    method: "POST",
    body: bytes,
    headers: encoding ? { "Content-Encoding": encoding } : {},
  });
}

test("System One decodes SDK payloads without changing their bytes", async () => {
  const gzip = gzipSync(body);
  assert.deepEqual(await systemOneBytes(request(body)), body);
  assert.deepEqual(await systemOneBytes(request(body, "identity")), body);
  assert.deepEqual(await systemOneBytes(request(gzip, "gzip")), body);
  assert.deepEqual(await systemOneBytes(request(gzip, "X-Gzip")), body);
  assert.deepEqual(await systemOneBytes(request(zstdCompressSync(body), "zstd")), body);
});

test("System One rejects unknown and stacked encodings before reading the body", async () => {
  for (const encoding of ["br", "zstd, gzip", "gzip, gzip"]) {
    const req = request(body, encoding);
    await assert.rejects(systemOneBytes(req), { status: 415, code: "invalid_request", param: "Content-Encoding" });
    assert.equal(req.bodyUsed, false);
  }
});

test("System One reports truncated streams and oversized zstd windows as bad input", async () => {
  const badInput = { status: 400, code: "invalid_request" };
  await assert.rejects(systemOneBytes(request(gzipSync(body).subarray(0, -1), "gzip")), badInput);
  await assert.rejects(systemOneBytes(request(zstdCompressSync(body).subarray(0, -1), "zstd")), badInput);
  const oversizedWindow = zstdCompressSync(Buffer.alloc(8 * 1024 * 1024 + 1), {
    params: { [constants.ZSTD_c_windowLog]: 24 },
  });
  await assert.rejects(systemOneBytes(request(oversizedWindow, "zstd")), badInput);
});

test("System One bounds both the incoming and the decompressed bytes", async () => {
  const tooLarge = { status: 413, code: "payload_too_large" };
  const req = request(body, "gzip");
  req.headers.set("Content-Length", String(MAX_JSON_BYTES + 1));
  await assert.rejects(systemOneBytes(req), tooLarge);
  assert.equal(req.bodyUsed, false);
  const compressed = zstdCompressSync(Buffer.alloc(MAX_JSON_BYTES + 1));
  await assert.rejects(systemOneBytes(request(compressed, "zstd")), tooLarge);
});
