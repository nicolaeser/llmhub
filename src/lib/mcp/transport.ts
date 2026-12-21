import "server-only";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { screenedLookup } from "@/lib/http/outbound-guard";
import { McpError } from "@/lib/mcp/errors";
import { addressAllowed, checkServerUrl } from "@/lib/mcp/url-guard";
import type { McpFetch } from "@/types/mcp";

const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

export function pinnedLookup(internal: boolean): LookupFunction {
  return screenedLookup(
    (address) => addressAllowed(address, internal),
    () => new McpError("MCP_URL_BLOCKED"),
  );
}

export function responseHeaders(res: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  return headers;
}

export function guardedFetch(internal: boolean): McpFetch {
  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const verdict = checkServerUrl(url, internal);
      if (!verdict.ok) {
        reject(new McpError(verdict.code));
        return;
      }
      const send = verdict.url.protocol === "https:" ? httpsRequest : httpRequest;
      const req = send(
        verdict.url,
        {
          method: init.method,
          headers: init.headers,
          signal: init.signal,
          lookup: pinnedLookup(internal),
        },
        (res) => {
          const status = res.statusCode ?? 502;
          if (status < 200 || NULL_BODY_STATUS.has(status)) {
            res.resume();
            resolve(new Response(null, { status: status < 200 ? 502 : status, headers: responseHeaders(res) }));
            return;
          }
          resolve(
            new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
              status,
              headers: responseHeaders(res),
            }),
          );
        },
      );
      req.on("error", (err) => reject(err instanceof McpError ? err : err.cause instanceof McpError ? err.cause : err));
      if (init.bytes !== undefined) req.write(init.bytes);
      else if (init.body !== undefined) req.write(init.body);
      req.end();
    });
}
