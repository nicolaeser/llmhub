import { X509Certificate, constants, createPrivateKey, randomUUID, sign, type KeyObject } from "node:crypto";
import { parseJsonOrNull } from "@/lib/utils/json";

export const ASSERTION_LIFETIME_S = 600;
export const SERVICE_ASSERTION_LIFETIME_S = 3600;
export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

const KEY_BLOCK = /-----BEGIN ((?:RSA |ENCRYPTED )?PRIVATE KEY)-----([\s\S]*?)-----END \1-----/;
const CERT_BLOCK = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/;
const THUMBPRINT = /^(?:[0-9A-Fa-f]{40}|[0-9A-Fa-f]{64})$/;
const EMAIL = /^[^\s@]{1,128}@[A-Za-z0-9.-]{1,200}$/;

export type ServiceAccountKey = { clientEmail: string; privateKey: string; keyId: string };

function pemBody(raw: string): string {
  return raw.replace(/\\n/g, "").replace(/[^A-Za-z0-9+/=]/g, "");
}

function rebuilt(label: string, body: string): string {
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function rsaKey(pem: string): KeyObject | null {
  try {
    const key = createPrivateKey(pem);
    return key.asymmetricKeyType === "rsa" ? key : null;
  } catch {
    return null;
  }
}

export function normalizeRsaKey(raw: string): string | null {
  const text = raw.replace(/\r\n?/g, "\n").replace(/\\n/g, "\n");
  const block = KEY_BLOCK.exec(text);
  if (!block || block[1] === "ENCRYPTED PRIVATE KEY") return null;
  const key = rsaKey(block[0]) ?? rsaKey(rebuilt(block[1]!, pemBody(block[2]!)));
  if (!key) return null;
  return String(key.export({ type: "pkcs8", format: "pem" }));
}

export function certificateThumbprint(raw: string): string {
  const block = CERT_BLOCK.exec(raw.replace(/\r\n?/g, "\n"));
  if (!block) return "";
  try {
    const cert = new X509Certificate(rebuilt("CERTIFICATE", pemBody(block[1]!)));
    return cert.fingerprint.replace(/:/g, "").toUpperCase();
  } catch {
    return "";
  }
}

export function validThumbprint(value: string): boolean {
  return THUMBPRINT.test(value);
}

export function thumbprintHeader(thumbprint: string): Record<string, string> {
  const bytes = Buffer.from(thumbprint, "hex").toString("base64url");
  return thumbprint.length === 64 ? { alg: "PS256", "x5t#S256": bytes } : { alg: "RS256", x5t: bytes };
}

export function parseServiceAccount(raw: string): ServiceAccountKey | null {
  const json = parseJsonOrNull(raw.trim());
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const record = json as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : "service_account";
  const clientEmail = typeof record.client_email === "string" ? record.client_email.trim() : "";
  const privateKey = typeof record.private_key === "string" ? normalizeRsaKey(record.private_key) : null;
  if (type !== "service_account" || !EMAIL.test(clientEmail) || !privateKey) return null;
  const keyId = typeof record.private_key_id === "string" && /^[A-Za-z0-9]{1,128}$/.test(record.private_key_id) ? record.private_key_id : "";
  return { clientEmail, privateKey, keyId };
}

export function storedServiceAccount(key: ServiceAccountKey): string {
  return JSON.stringify({ type: "service_account", client_email: key.clientEmail, private_key: key.privateKey, private_key_id: key.keyId });
}

export function validEmail(value: string): boolean {
  return EMAIL.test(value);
}

export function signJwt(header: Record<string, string>, payload: Record<string, unknown>, privateKey: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const fullHeader = { alg: "RS256", typ: "JWT", ...header };
  const input = `${encode(fullHeader)}.${encode(payload)}`;
  const pss = fullHeader.alg === "PS256";
  const signature = sign("sha256", Buffer.from(input), {
    key: privateKey,
    ...(pss ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : {}),
  });
  return `${input}.${signature.toString("base64url")}`;
}

export function clientAssertion(input: { clientId: string; audience: string; privateKey: string; thumbprint: string; now: number }): string {
  const issued = Math.floor(input.now / 1000);
  return signJwt(
    thumbprintHeader(input.thumbprint),
    {
      aud: input.audience,
      iss: input.clientId,
      sub: input.clientId,
      jti: randomUUID(),
      nbf: issued,
      iat: issued,
      exp: issued + ASSERTION_LIFETIME_S,
    },
    input.privateKey,
  );
}

export function serviceAssertion(input: {
  key: ServiceAccountKey;
  audience: string;
  scopes: readonly string[];
  subject: string;
  now: number;
}): string {
  const issued = Math.floor(input.now / 1000);
  return signJwt(
    input.key.keyId ? { kid: input.key.keyId } : {},
    {
      iss: input.key.clientEmail,
      scope: input.scopes.join(" "),
      aud: input.audience,
      iat: issued,
      exp: issued + SERVICE_ASSERTION_LIFETIME_S,
      ...(input.subject ? { sub: input.subject } : {}),
    },
    input.key.privateKey,
  );
}
