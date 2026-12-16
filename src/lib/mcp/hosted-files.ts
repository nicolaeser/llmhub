import "server-only";
import { ownerId } from "@/lib/gateway/core";
import { canReadObject, getObject, putObject } from "@/lib/gateway/storage/objects";
import { MEDIA_PURPOSE, mediaLink } from "@/lib/mcp/media";
import type { Principal } from "@/types/gateway";
import type { HostedFileStore } from "@/types/mcp";

export function hostedFileStore(principal: Principal): HostedFileStore {
  return {
    async read(id) {
      const object = await getObject(id);
      if (!object || object.kind !== "file" || !canReadObject(object, principal)) return null;
      return {
        filename: object.filename || "file",
        contentType: object.contentType || "application/octet-stream",
        data: object.payload,
      };
    },
    async store(file) {
      const stored = await putObject({
        kind: "file",
        owner: ownerId(principal),
        filename: file.filename,
        purpose: MEDIA_PURPOSE,
        contentType: file.contentType,
        payload: file.data,
        meta: { media: true, source: "hosted" },
      });
      return { url: mediaLink(stored.id), file_id: stored.id, content_type: file.contentType };
    },
  };
}
