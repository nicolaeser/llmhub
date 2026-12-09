import { createSign, generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pkceChallenge } from "@/lib/crypto";
import { uniqueName } from "./database";

export const FAKE_OIDC_CLIENT_ID = "hub-app-integration";

type Issued = { challenge: string; nonce: string; email: string; scope: string; sid: string };

export class FakeOidcProvider {
  readonly issued = new Map<string, Issued>();
  readonly refreshTokens = new Set<string>();
  issuer = "";
  offlineAccess = true;
  private server: Server | null = null;
  private readonly keys = generateKeyPairSync("rsa", { modulusLength: 2048 });

  async start(): Promise<string> {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.issuer;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.server?.close(resolve));
  }

  approve(authorizeUrl: string, email: string, sid = uniqueName("sid")): string {
    const params = new URL(authorizeUrl).searchParams;
    const code = uniqueName("code");
    this.issued.set(code, {
      challenge: params.get("code_challenge") ?? "",
      nonce: params.get("nonce") ?? "",
      email,
      scope: params.get("scope") ?? "",
      sid,
    });
    return code;
  }

  idToken(claims: Record<string, unknown>): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const body = `${encode({ alg: "RS256", kid: "app-it" })}.${encode(claims)}`;
    const signer = createSign("RSA-SHA256");
    signer.update(body);
    return `${body}.${signer.sign(this.keys.privateKey).toString("base64url")}`;
  }

  private handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", this.issuer);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        jwks_uri: `${this.issuer}/jwks`,
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        scopes_supported: ["openid", "email", "profile", ...(this.offlineAccess ? ["offline_access"] : [])],
      });
    }
    if (url.pathname === "/jwks") {
      return json(200, {
        keys: [{ ...this.keys.publicKey.export({ format: "jwk" }), kid: "app-it", alg: "RS256", use: "sig" }],
      });
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const form = new URLSearchParams(raw);
        const grant = this.issued.get(form.get("code") ?? "");
        if (!grant || pkceChallenge(form.get("code_verifier") ?? "") !== grant.challenge) {
          return json(400, { error: "invalid_grant" });
        }
        this.issued.delete(form.get("code") ?? "");
        const now = Math.floor(Date.now() / 1000);
        const refreshToken = grant.scope.split(" ").includes("offline_access") ? uniqueName("refresh") : "";
        if (refreshToken) this.refreshTokens.add(refreshToken);
        return json(200, {
          id_token: this.idToken({
            iss: this.issuer,
            aud: FAKE_OIDC_CLIENT_ID,
            exp: now + 300,
            iat: now,
            nonce: grant.nonce,
            sub: `sub-${grant.email}`,
            sid: grant.sid,
            email: grant.email,
            email_verified: true,
          }),
          ...(refreshToken ? { refresh_token: refreshToken } : {}),
        });
      });
      return;
    }
    json(404, {});
  }
}
