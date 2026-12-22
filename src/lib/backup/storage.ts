import "server-only";

import { backupKeyId, backupKeys } from "@/lib/crypto";
import { s3Delete, s3Request } from "@/lib/s3/client";
import { s3FromParts } from "@/lib/s3/config";
import { joinKey } from "@/lib/s3/url";
import type { BackupKind, BackupObject, BackupSettings } from "@/types/backup";
import type { S3Runtime } from "@/types/s3";

const REQUEST_TIMEOUT_MS = 60_000;
const LIST_PAGES_MAX = 100;
const NAME_PREFIX: Record<BackupKind, string> = { database: "llmhub", "sign-ins": "sign-ins" };
const NAME = /^(llmhub|sign-ins)-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-([0-9a-f]{16})\.backup$/;

export function backupRuntime(settings: Pick<BackupSettings, "storage" | "access_key_id" | "secret_access_key">): S3Runtime | null {
  return s3FromParts(
    { ...settings.storage, public_base_url: "" },
    { S3_ACCESS_KEY_ID: settings.access_key_id, S3_SECRET_ACCESS_KEY: settings.secret_access_key },
  );
}

export function ownKeyIds(): string[] {
  return backupKeys().map((key) => backupKeyId(key).toString("hex"));
}

export function backupName(kind: BackupKind, at: Date): string {
  const stamp = at.toISOString().replace(/[-:]|\.\d{3}/g, "");
  return `${NAME_PREFIX[kind]}-${stamp}-${ownKeyIds()[0]}.backup`;
}

export function parseBackupName(name: string): Omit<BackupObject, "bytes"> | null {
  const match = NAME.exec(name);
  if (!match) return null;
  const [, prefix, year, month, day, hour, minute, second, keyId] = match;
  const at = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  if (Number.isNaN(at.getTime())) return null;
  return { name, kind: prefix === "llmhub" ? "database" : "sign-ins", createdAt: at.toISOString(), keyId };
}

function xmlText(body: string, tag: string): string {
  const raw = body.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] ?? "";
  return raw.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&");
}

export async function listBackups(runtime: S3Runtime): Promise<BackupObject[]> {
  const bucket = { ...runtime, prefix: "" };
  const folder = joinKey(runtime.prefix);
  const found: BackupObject[] = [];
  let token = "";
  for (let page = 0; page < LIST_PAGES_MAX; page += 1) {
    const res = await s3Request(bucket, "GET", "", {
      query: { "list-type": "2", prefix: folder ? `${folder}/` : "", delimiter: "/", ...(token ? { "continuation-token": token } : {}) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await res.text();
    for (const [, entry] of body.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const parsed = parseBackupName(xmlText(entry, "Key").split("/").at(-1) ?? "");
      if (parsed) found.push({ ...parsed, bytes: Number(xmlText(entry, "Size")) || 0 });
    }
    token = xmlText(body, "IsTruncated") === "true" ? xmlText(body, "NextContinuationToken") : "";
    if (!token) break;
  }
  return found.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function* readBackupObject(runtime: S3Runtime, name: string, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const res = await s3Request(runtime, "GET", name, { signal });
  if (!res.body) return;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function deleteBackupObject(runtime: S3Runtime, name: string): Promise<void> {
  return s3Delete(runtime, name, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
}
