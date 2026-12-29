import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const ATTESTED_CREDENTIAL = 0x40;

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest();

function uint32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function uint16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16BE(value);
  return buffer;
}

export function softwareAuthenticator(origin: string, algorithm: "ec" | "ml-dsa-44" | "ml-dsa-65" | "ml-dsa-87" = "ec") {
  const rpId = new URL(origin).hostname;
  const { privateKey, publicKey } = algorithm === "ec" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync(algorithm);
  const jwk = publicKey.export({ format: "jwk" });
  const cose = new Map<number, number | Uint8Array>();
  if (algorithm === "ec") {
    cose.set(1, 2);
    cose.set(3, -7);
    cose.set(-1, 1);
    cose.set(-2, Buffer.from(jwk.x ?? "", "base64url"));
    cose.set(-3, Buffer.from(jwk.y ?? "", "base64url"));
  } else {
    cose.set(1, 7);
    cose.set(3, { "ml-dsa-44": -48, "ml-dsa-65": -49, "ml-dsa-87": -50 }[algorithm]);
    cose.set(-1, Buffer.from(Reflect.get(jwk, "pub"), "base64url"));
  }
  const coseKey = Buffer.from(isoCBOR.encode(cose));
  const rawId = randomBytes(16);
  const credentialId = rawId.toString("base64url");

  const flags = (userVerified: boolean) => USER_PRESENT | (userVerified ? USER_VERIFIED : 0);

  const clientData = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

  return {
    credentialId,
    coseKey,
    assertion(challenge: string, options: { counter: number; userVerified?: boolean }) {
      const authenticatorData = Buffer.concat([sha256(rpId), Buffer.from([flags(options.userVerified ?? true)]), uint32(options.counter)]);
      const clientDataJSON = clientData("webauthn.get", challenge);
      const signedData = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: clientDataJSON.toString("base64url"),
          authenticatorData: authenticatorData.toString("base64url"),
          signature: sign(algorithm === "ec" ? "sha256" : null, signedData, privateKey).toString("base64url"),
        },
        clientExtensionResults: {},
      };
    },
    attestation(challenge: string, options: { userVerified?: boolean } = {}) {
      const authData = Buffer.concat([
        sha256(rpId),
        Buffer.from([flags(options.userVerified ?? true) | ATTESTED_CREDENTIAL]),
        uint32(0),
        Buffer.alloc(16),
        uint16(rawId.length),
        rawId,
        coseKey,
      ]);
      const attestationObject = Buffer.from(
        isoCBOR.encode(
          new Map<string, string | Map<string, never> | Uint8Array>([
            ["fmt", "none"],
            ["attStmt", new Map<string, never>()],
            ["authData", authData],
          ]),
        ),
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: clientData("webauthn.create", challenge).toString("base64url"),
          attestationObject: attestationObject.toString("base64url"),
        },
        clientExtensionResults: {},
      };
    },
  };
}
