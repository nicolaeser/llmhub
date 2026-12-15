import "server-only";
import { promisify } from "node:util";
import { constants, gunzip, zstdDecompress } from "node:zlib";
import { GateError } from "@/lib/gateway/errors";
import { isPayloadTooLarge, MAX_JSON_BYTES, readCapped } from "@/lib/http/api";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";

const decodeGzip = promisify(gunzip);
const decodeZstd = promisify(zstdDecompress);
const decodeOptions = { maxOutputLength: MAX_JSON_BYTES, rejectGarbageAfterEnd: true };
const ZSTD_WINDOW_LOG_MAX = 23;

export async function systemOneBytes(req: Request): Promise<Buffer> {
  const encoding = req.headers.get("content-encoding")?.trim().toLowerCase();
  if (encoding && !["identity", "gzip", "x-gzip", "zstd"].includes(encoding)) {
    throw new GateError(415, "invalid_request", "expected a single gzip or zstd encoding", { param: "Content-Encoding" });
  }
  try {
    const bytes = await readCapped(req, MAX_JSON_BYTES);
    if (!encoding || encoding === "identity") return bytes;
    if (encoding === "zstd") {
      return await decodeZstd(bytes, {
        ...decodeOptions,
        params: { [constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG_MAX },
      });
    }
    return await decodeGzip(bytes, decodeOptions);
  } catch (err) {
    if (isPayloadTooLarge(err) || (err instanceof Error && "code" in err && err.code === "ERR_BUFFER_TOO_LARGE")) {
      throw new GateError(413, "payload_too_large", "request body is too large");
    }
    logger.warn("gateway.systemone_decode_failed", errorFields(err));
    throw new GateError(400, "invalid_request", "could not decode the request body");
  }
}
