import "server-only";

import { z } from "zod";
import { BackupError } from "@/lib/backup/errors";
import { decryptBackup, encryptBackup } from "@/lib/backup/format";
import { backupName, listBackups, readBackupObject } from "@/lib/backup/storage";
import { digest } from "@/lib/crypto";
import { loginJournal } from "@/lib/gateway/upstreams/login-journal";
import { s3UploadStream } from "@/lib/s3/upload";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { LoginJournalFile } from "@/types/providers";
import type { S3Runtime } from "@/types/s3";

const bundleSchema = z.object({
  files: z.array(z.object({ providerId: z.string().min(1), name: z.string().min(1), sealed: z.string().min(1) })),
});

export async function readSignIns(): Promise<{ files: LoginJournalFile[]; fingerprint: string }> {
  const files = await loginJournal.files();
  const names = files.map((file) => `${file.providerId}/${file.name}`).sort();
  return { files, fingerprint: files.length ? digest(names.join("\n")) : "" };
}

export async function uploadSignIns(runtime: S3Runtime, files: readonly LoginJournalFile[], now: Date): Promise<string> {
  const name = backupName("sign-ins", now);
  const body = encryptBackup("sign-ins", [Buffer.from(JSON.stringify({ files }))]);
  await s3UploadStream(runtime, name, body, { contentType: "application/octet-stream" });
  return name;
}

export async function restoreSignIns(runtime: S3Runtime): Promise<number> {
  const newest = (await listBackups(runtime)).find((object) => object.kind === "sign-ins");
  if (!newest) return 0;
  const parts: Buffer[] = [];
  for await (const part of decryptBackup("sign-ins", readBackupObject(runtime, newest.name))) parts.push(part);
  const bundle = bundleSchema.safeParse(parseJsonOrNull(Buffer.concat(parts).toString("utf8")));
  if (!bundle.success) throw new BackupError("NOT_A_BACKUP");
  return loginJournal.restore(bundle.data.files);
}
