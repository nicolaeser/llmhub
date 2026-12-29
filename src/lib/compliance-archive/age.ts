import "server-only";
import { createGzip } from "node:zlib";
import { Encrypter } from "age-encryption";
import { piped } from "@/lib/compliance-archive/streams";

export function archiveEncrypter(recipient: string) {
  if (!recipient.startsWith("age1pq1")) throw new Error("ARCHIVE_RECIPIENT_INVALID");
  const encrypter = new Encrypter();
  try {
    encrypter.addRecipient(recipient);
  } catch {
    throw new Error("ARCHIVE_RECIPIENT_INVALID");
  }
  return encrypter;
}

export async function* ageArchive(lines: AsyncIterable<Buffer>, recipient: string): AsyncGenerator<Buffer> {
  const encrypter = archiveEncrypter(recipient);
  const chunks = piped(lines, createGzip({ level: 6 }))[Symbol.asyncIterator]();
  const compressed = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await chunks.next();
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    async cancel() {
      await chunks.return?.();
    },
  });
  const encrypted = await encrypter.encrypt(compressed);
  for await (const chunk of encrypted) yield Buffer.from(chunk);
}
