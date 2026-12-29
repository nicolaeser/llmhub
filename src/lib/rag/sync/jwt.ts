import { X509Certificate, constants, createPrivateKey, randomUUID, sign, type KeyObject } from "node:crypto";
import { parseJsonOrNull } from "@/lib/utils/json";

export const ASSERTION_LIFETIME_S = 600;
export const SERVICE_ASSERTION_LIFETIME_S = 3600;
export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

const KEY_BLOCK = /-----BEGIN ((?:RSA |ENCRYPTED )?PRIVATE KEY)-----([\s\S]*?)-----END \1-----/;
const CERT_BLOCK = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/;
const SHA256_THUMBPRINT = /^[0-9A-Fa-f]{64}$/;
const LEGACY_THUMBPRINT = /^[0-9A-Fa-f]{40}$/;
const MIN_PS256_BITS = 2048;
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

export function certificateThumbprint(raw: string, expected?: { privateKey: string; thumbprint: string }): string {
  const block = CERT_BLOCK.exec(raw);
  if (!block) return "";
  try {
    const body = block[1]!.replace(/\\n|\s/g, "");
    const cert = new X509Certificate(Buffer.from(body, "base64"));
    if (cert.raw.toString("base64") !== body) return "";
    if (expected && !cert.checkPrivateKey(createPrivateKey(expected.privateKey))) return "";
    const sha256 = cert.fingerprint256.replace(/:/g, "").toUpperCase();
    if (!SHA256_THUMBPRINT.test(sha256)) return "";
    if (expected?.thumbprint) {
      const digest = LEGACY_THUMBPRINT.test(expected.thumbprint) ? cert.fingerprint.replace(/:/g, "").toUpperCase() : sha256;
      if (expected.thumbprint.toUpperCase() !== digest) return "";
    }
    return sha256;
  } catch {
    return "";
  }
}

export function validThumbprint(value: string): boolean {
  return typeof value === "string" && (SHA256_THUMBPRINT.test(value) || LEGACY_THUMBPRINT.test(value));
}

function signingKey(privateKey: string, pss: boolean): KeyObject {
  const key = rsaKey(privateKey);
  if (!key || (pss && (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_PS256_BITS)) throw new Error("CONNECTION_KEY_INVALID");
  return key;
}

export function validateCertificateKey(thumbprint: string, privateKey: string | undefined): void {
  if (!validThumbprint(thumbprint)) throw new Error("CONNECTION_THUMBPRINT_REQUIRED");
  if (SHA256_THUMBPRINT.test(thumbprint)) signingKey(privateKey ?? "", true);
}

export function thumbprintHeader(thumbprint: string): Record<string, string> {
  if (!validThumbprint(thumbprint)) throw new Error("CONNECTION_KEY_INVALID");
  const bytes = Buffer.from(thumbprint, "hex").toString("base64url");
  return SHA256_THUMBPRINT.test(thumbprint) ? { alg: "PS256", "x5t#S256": bytes } : { alg: "RS256", x5t: bytes };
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

function validDigest(value: string, size: number): boolean {
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === size && bytes.toString("base64url") === value;
}

function validSigningHeader({ alg, typ, x5t, "x5t#S256": sha256 }: Record<string, string>): boolean {
  if (typ !== "JWT") return false;
  if (alg === "PS256") return x5t === undefined && (sha256 === undefined || validDigest(sha256, 32));
  return alg === "RS256" && sha256 === undefined && (x5t === undefined || validDigest(x5t, 20));
}

export function signJwt(header: Record<string, string>, payload: Record<string, unknown>, privateKey: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const fullHeader = { alg: "RS256", typ: "JWT", ...header };
  if (!validSigningHeader(fullHeader)) throw new Error("CONNECTION_KEY_INVALID");
  const pss = fullHeader.alg === "PS256";
  const key = signingKey(privateKey, pss);
  const input = `${encode(fullHeader)}.${encode(payload)}`;
  const options = pss
    ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }
    : { key, padding: constants.RSA_PKCS1_PADDING };
  const signature = sign("sha256", Buffer.from(input), options);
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
