export const OUTBOUND_PROTOCOLS = ["http1", "http2"] as const;

export const DEFAULT_OUTBOUND_PROTOCOL: (typeof OUTBOUND_PROTOCOLS)[number] = "http1";

export function outboundProtocol(value: unknown): (typeof OUTBOUND_PROTOCOLS)[number] {
  return OUTBOUND_PROTOCOLS.find((protocol) => protocol === value) ?? DEFAULT_OUTBOUND_PROTOCOL;
}
