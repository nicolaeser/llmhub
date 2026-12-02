import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import type { LookupFunction } from "node:net";
import { buildConnector } from "undici";
import { linkLocalOrMetadata, metadataHostname, parseAddress } from "@/lib/http/ip-address";
import { logger } from "@/lib/logging/logger";

export const OUTBOUND_BLOCKED_CODE = "UPSTREAM_URL_BLOCKED";

export class OutboundBlockedError extends Error {
  readonly code = OUTBOUND_BLOCKED_CODE;

  constructor(readonly host: string) {
    super(`refused to connect to ${host}: it is or resolves to a link-local or cloud metadata address`);
    this.name = "OutboundBlockedError";
  }
}

export function outboundBlocked(err: unknown): boolean {
  const cause = err instanceof Error && err.cause ? err.cause : err;
  return cause instanceof Error && (cause as { code?: unknown }).code === OUTBOUND_BLOCKED_CODE;
}

export function outboundAddressAllowed(raw: string): boolean {
  const target = parseAddress(raw);
  return target !== null && !linkLocalOrMetadata(target);
}

export function outboundHostAllowed(host: string): boolean {
  if (parseAddress(host)) return outboundAddressAllowed(host);
  return !metadataHostname(host);
}

export function screenedLookup(allowed: (address: string) => boolean, refused: (hostname: string) => Error): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { all: true, family: options.family ?? 0, hints: options.hints }, (err, found) => {
      if (err) {
        callback(err, "", 0);
        return;
      }
      const addresses = found as LookupAddress[];
      if (!addresses.length || addresses.some((entry) => !allowed(entry.address))) {
        callback(refused(hostname), "", 0);
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

export const outboundLookup = screenedLookup(outboundAddressAllowed, (hostname) => new OutboundBlockedError(hostname));

function warnBlocked(err: OutboundBlockedError, protocol: string, port: string): void {
  logger.warn("http.outbound_blocked", { host: err.host, port: port || null, protocol });
}

export function guardedConnector(options: buildConnector.BuildOptions): buildConnector.connector {
  const connect = buildConnector({ ...options, lookup: outboundLookup });
  return (target, callback) => {
    if (!outboundHostAllowed(target.hostname)) {
      const err = new OutboundBlockedError(target.hostname);
      warnBlocked(err, target.protocol, target.port);
      callback(err, null);
      return;
    }
    return connect(target, (...result) => {
      if (result[0] instanceof OutboundBlockedError) warnBlocked(result[0], target.protocol, target.port);
      callback(...result);
    });
  };
}
