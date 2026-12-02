import { BlockList, isIP } from "node:net";

export type AddressFamily = "ipv4" | "ipv6";

export type ParsedAddress = { address: string; family: AddressFamily };

const LINK_LOCAL_OR_METADATA = new BlockList();
LINK_LOCAL_OR_METADATA.addSubnet("169.254.0.0", 16, "ipv4");
LINK_LOCAL_OR_METADATA.addAddress("100.100.100.200", "ipv4");
LINK_LOCAL_OR_METADATA.addAddress("fd00:ec2::254", "ipv6");
LINK_LOCAL_OR_METADATA.addSubnet("fe80::", 10, "ipv6");

const METADATA_HOSTNAMES = new Set(["metadata.google.internal", "metadata"]);

export function addressFamily(address: string): AddressFamily | null {
  const version = isIP(address);
  if (version === 4) return "ipv4";
  if (version === 6) return "ipv6";
  return null;
}

export function mappedIpv4(address: string): string | null {
  const lower = address.toLowerCase();
  const dotted = /^(?:0{0,4}:){0,5}(?:0{0,4}:)?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower) ?? /^::(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted) return dotted[1]!;
  const hex = /^(?:0{0,4}:){0,5}(?:0{0,4}:)?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (!hex) return null;
  const high = parseInt(hex[1]!, 16);
  const low = parseInt(hex[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export function parseAddress(raw: string): ParsedAddress | null {
  const address = raw.replace(/^\[|\]$/g, "").split("%")[0]!;
  const family = addressFamily(address);
  if (!family) return null;
  const v4 = family === "ipv6" ? mappedIpv4(address) : null;
  return v4 ? { address: v4, family: "ipv4" } : { address, family };
}

export function linkLocalOrMetadata(target: ParsedAddress): boolean {
  return LINK_LOCAL_OR_METADATA.check(target.address, target.family);
}

export function metadataHostname(host: string): boolean {
  return METADATA_HOSTNAMES.has(host.toLowerCase().replace(/\.$/, ""));
}
