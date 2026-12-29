import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { passkeyRegistrationOptions, registerPasskey, verifyPasskeyAssertion } from "@/lib/auth/passkeys";
import { env } from "@/lib/env";
import { authenticationResponseSchema } from "@/schemas/auth";
import { softwareAuthenticator } from "./integration/support/authenticator";

test("passkey enrollment and assertions support ML-DSA and existing EC credentials", async () => {
  const user = { id: "local-user", username: "local", email: "local@example.test" };
  for (const algorithm of ["ml-dsa-44", "ml-dsa-65", "ml-dsa-87", "ec"] as const) {
    const authenticator = softwareAuthenticator(new URL(env.NEXT_PUBLIC_APP_URL).origin, algorithm);
    recordedDb.reset({
      AuthCeremony: {
        first: () => recordedDb.called("AuthCeremony", "create")[0]?.data,
        deleteAndCount: () => 1,
      },
      UserPasskey: {
        first: () => recordedDb.called("UserPasskey", "create")[0]?.data,
        updateAndCount: () => 1,
      },
    });
    const options = await passkeyRegistrationOptions(user);
    const algorithms = options.pubKeyCredParams.map(({ alg }) => alg);
    assert.deepEqual(algorithms.slice(0, 3), [-48, -49, -50]);
    for (const alg of [-7, -8, -35, -257]) assert.ok(algorithms.includes(alg));
    await registerPasskey(user.id, "test", authenticator.attestation(options.challenge), null);
    const assertion = authenticator.assertion("test-challenge", { counter: 1 });
    assert.deepEqual(await verifyPasskeyAssertion(assertion, "test-challenge", true, user.id), { userId: user.id });
    await assert.rejects(verifyPasskeyAssertion(assertion, "wrong-challenge", true, user.id), /PASSKEY_VERIFICATION_FAILED/);
    assert.equal(recordedDb.called("UserPasskey", "updateAndCount").length, 1);
    assertion.response.signature = "A".repeat(6171);
    assert.equal(authenticationResponseSchema.safeParse(assertion).success, false);
  }
});
