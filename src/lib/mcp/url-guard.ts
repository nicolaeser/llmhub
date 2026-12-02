import { BlockList } from "node:net";
import { addressFamily, linkLocalOrMetadata, metadataHostname, parseAddress } from "@/lib/http/ip-address";
import type { McpUrlVerdict } from "@/types/mcp";

const ALWAYS_BLOCKED = new BlockList();
ALWAYS_BLOCKED.addSubnet("0.0.0.0", 8, "ipv4");
ALWAYS_BLOCKED.addSubnet("224.0.0.0", 4, "ipv4");
ALWAYS_BLOCKED.addSubnet("240.0.0.0", 4, "ipv4");
ALWAYS_BLOCKED.addAddress("::", "ipv6");
ALWAYS_BLOCKED.addSubnet("ff00::", 8, "ipv6");

const PRIVATE = new BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("100.64.0.0", 10, "ipv4");
PRIVATE.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.0.0.0", 24, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("198.18.0.0", 15, "ipv4");
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("64:ff9b::", 96, "ipv6");
PRIVATE.addSubnet("64:ff9b:1::", 48, "ipv6");

const MAX_URL_LENGTH = 2048;

export function addressAllowed(raw: string, internal: boolean): boolean {
  const target = parseAddress(raw);
  if (!target) return false;
  if (linkLocalOrMetadata(target) || ALWAYS_BLOCKED.check(target.address, target.family)) return false;
  if (PRIVATE.check(target.address, target.family)) return internal;
  return true;
}

export function checkServerUrl(raw: string, internal: boolean): McpUrlVerdict {
  const text = raw.trim();
  if (!text || text.length > MAX_URL_LENGTH || !URL.canParse(text)) return { ok: false, code: "MCP_URL_INVALID" };
  const url = new URL(text);
  if (url.username || url.password || url.hash) return { ok: false, code: "MCP_URL_INVALID" };
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, code: "MCP_URL_INVALID" };
  if (url.protocol === "http:" && !internal) return { ok: false, code: "MCP_URL_INSECURE" };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host) return { ok: false, code: "MCP_URL_INVALID" };
  if (addressFamily(host)) return addressAllowed(host, internal) ? { ok: true, url } : { ok: false, code: "MCP_URL_BLOCKED" };
  const lower = host.toLowerCase().replace(/\.$/, "");
  if (!internal && (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".internal") || lower.endsWith(".local"))) {
    return { ok: false, code: "MCP_URL_BLOCKED" };
  }
  if (metadataHostname(lower)) return { ok: false, code: "MCP_URL_BLOCKED" };
  return { ok: true, url };
}
