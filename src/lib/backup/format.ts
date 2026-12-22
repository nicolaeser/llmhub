import "server-only";

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { BackupError } from "@/lib/backup/errors";
import { backupKeyId, backupKeys } from "@/lib/crypto";
import type { BackupKind } from "@/types/backup";

const MAGIC = Buffer.from("LLMHUBBK", "latin1");
const VERSION = 1;
const KIND_BYTES: Record<BackupKind, number> = { database: 1, "sign-ins": 2 };
const CHUNK_BYTES = 1024 * 1024;
const TAG_BYTES = 16;
const SALT_BYTES = 16;
const KEY_ID_OFFSET = MAGIC.length + 2;
const SALT_OFFSET = KEY_ID_OFFSET + 8;
const HEADER_BYTES = SALT_OFFSET + SALT_BYTES;

type Source = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

function fileKey(key: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", key, salt, "llmhub-backup-file", 32));
}

function nonce(index: number, last: boolean): Buffer {
  const value = Buffer.alloc(12);
  value.writeUIntBE(index, 5, 6);
  value[11] = last ? 1 : 0;
  return value;
}

function sealChunk(key: Buffer, header: Buffer, index: number, last: boolean, plain: Buffer): Buffer {
  const cipher = createCipheriv("aes-256-gcm", key, nonce(index, last));
  cipher.setAAD(header);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function openChunk(key: Buffer, header: Buffer, index: number, last: boolean, sealed: Buffer): Buffer | null {
  if (sealed.length < TAG_BYTES) return null;
  const body = sealed.subarray(0, sealed.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce(index, last));
    decipher.setAAD(header);
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    return null;
  }
}

async function* blocks(source: Source, size: number): AsyncGenerator<{ block: Buffer; last: boolean }> {
  let pending: Buffer[] = [];
  let length = 0;
  for await (const part of source) {
    if (!part.byteLength) continue;
    pending.push(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
    length += part.byteLength;
    if (length <= size) continue;
    let joined = Buffer.concat(pending, length);
    while (joined.length > size) {
      yield { block: joined.subarray(0, size), last: false };
      joined = joined.subarray(size);
    }
    pending = [joined];
    length = joined.length;
  }
  yield { block: Buffer.concat(pending, length), last: true };
}

export async function* encryptBackup(kind: BackupKind, source: Source): AsyncGenerator<Buffer> {
  const [key] = backupKeys();
  const salt = randomBytes(SALT_BYTES);
  const header = Buffer.concat([MAGIC, Buffer.from([VERSION, KIND_BYTES[kind]]), backupKeyId(key), salt]);
  const secret = fileKey(key, salt);
  yield header;
  let index = 0;
  for await (const { block, last } of blocks(source, CHUNK_BYTES)) {
    yield sealChunk(secret, header, index, last, block);
    index += 1;
  }
}

function readHeader(header: Buffer, kind: BackupKind): Buffer {
  if (header.length < HEADER_BYTES || !header.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupError("NOT_A_BACKUP");
  if (header[MAGIC.length] !== VERSION) throw new BackupError("UNSUPPORTED_VERSION");
  if (header[MAGIC.length + 1] !== KIND_BYTES[kind]) throw new BackupError("NOT_A_BACKUP");
  const id = header.subarray(KEY_ID_OFFSET, SALT_OFFSET);
  const key = backupKeys().find((candidate) => backupKeyId(candidate).equals(id));
  if (!key) throw new BackupError("WRONG_KEY");
  return fileKey(key, header.subarray(SALT_OFFSET, HEADER_BYTES));
}

async function splitHeader(source: Source): Promise<{ header: Buffer; rest: AsyncGenerator<Uint8Array> }> {
  const reader = (async function* () {
    yield* source;
  })();
  let head: Buffer = Buffer.alloc(0);
  while (head.length < HEADER_BYTES) {
    const next = await reader.next();
    if (next.done) break;
    head = Buffer.concat([head, next.value]);
  }
  const rest = (async function* () {
    yield head.subarray(HEADER_BYTES);
    yield* reader;
  })();
  return { header: head.subarray(0, HEADER_BYTES), rest };
}

export async function* decryptBackup(kind: BackupKind, source: Source): AsyncGenerator<Buffer> {
  const { header, rest } = await splitHeader(source);
  const secret = readHeader(header, kind);
  let index = 0;
  for await (const { block, last } of blocks(rest, CHUNK_BYTES + TAG_BYTES)) {
    const plain = openChunk(secret, header, index, last, block);
    if (!plain) {
      const cut = last && (block.length < TAG_BYTES || openChunk(secret, header, index, false, block) !== null);
      throw new BackupError(cut ? "TRUNCATED" : "TAMPERED");
    }
    yield plain;
    index += 1;
  }
}
