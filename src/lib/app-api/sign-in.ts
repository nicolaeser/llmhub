import "server-only";
import { AuthError } from "@/lib/auth/errors";
import {
  cancelSignIn,
  completePasswordChange,
  confirmEnrollment,
  passwordSignIn,
  startEnrollment,
  verifyLoginSecondFactor,
} from "@/lib/auth/sign-in";
import { registerAccount } from "@/lib/auth/self-service-requests";
import { discoveredProvider } from "@/lib/auth/sso-discovery";
import { appSignIn } from "@/lib/auth/sign-in-transport";
import type { AppEnrollment, AppEnrollmentConfirmation, AppSignIn, AppSignInStep } from "@/types/app-api";
import type { AppDevice } from "@/types/auth";
import type { LoginResult } from "@/types/security";

export const APP_AUTH_RATE = { name: "auth", limit: 60, windowMs: 60_000 };
export const APP_TOKEN_RATE = { name: "token", limit: 30, windowMs: 60_000 };

function stepOf(result: LoginResult, transport: AppSignIn): AppSignInStep {
  if (result.step === "done") {
    const session = transport.session();
    if (!session) throw new AuthError("LOGIN_CHALLENGE_EXPIRED");
    return { step: "done", session, recoveryCodesRemaining: result.recoveryCodesRemaining };
  }
  const challengeToken = transport.challengeToken();
  if (!challengeToken) throw new AuthError("LOGIN_CHALLENGE_EXPIRED");
  if (result.step === "verify") {
    return { step: "verify", challengeToken, methods: result.methods, expiresAt: result.expiresAt };
  }
  return { step: result.step, challengeToken, expiresAt: result.expiresAt };
}

export async function appPasswordSignIn(input: { email: string; password: string }): Promise<AppSignInStep> {
  const transport = appSignIn();
  return stepOf(await passwordSignIn(input, transport), transport);
}

export async function appSecondFactor(input: {
  challengeToken: string;
  method: "totp" | "recovery";
  code: string;
  device: AppDevice;
}): Promise<AppSignInStep> {
  const transport = appSignIn({ challengeToken: input.challengeToken, device: input.device });
  return stepOf(await verifyLoginSecondFactor({ method: input.method, code: input.code }, transport), transport);
}

export async function appStartEnrollment(input: { challengeToken: string }): Promise<AppEnrollment> {
  const enrollment = await startEnrollment(appSignIn({ challengeToken: input.challengeToken }));
  return { secret: enrollment.secret, otpauthUri: enrollment.uri, expiresAt: enrollment.expiresAt };
}

export async function appConfirmEnrollment(input: {
  challengeToken: string;
  code: string;
  device: AppDevice;
}): Promise<AppEnrollmentConfirmation> {
  const transport = appSignIn({ challengeToken: input.challengeToken, device: input.device });
  const confirmed = await confirmEnrollment({ code: input.code }, transport);
  return { recoveryCodes: confirmed.recoveryCodes, next: stepOf(confirmed.next, transport) };
}

export async function appCompletePasswordChange(input: {
  challengeToken: string;
  password: string;
  device: AppDevice;
}): Promise<AppSignInStep> {
  const transport = appSignIn({ challengeToken: input.challengeToken, device: input.device });
  return stepOf(await completePasswordChange({ password: input.password }, transport), transport);
}

export async function appCancelSignIn(input: { challengeToken: string }): Promise<void> {
  await cancelSignIn(appSignIn({ challengeToken: input.challengeToken }));
}

export async function appRegister(input: unknown, headers: Headers): Promise<AppSignInStep> {
  const transport = appSignIn();
  const step = await registerAccount(input, headers, transport);
  if (step.step !== "enroll") throw new AuthError("LOGIN_CHALLENGE_EXPIRED");
  return stepOf(step, transport);
}

export async function appDiscoverSso(input: { email: string }): Promise<{ provider: string }> {
  const { slug } = await discoveredProvider({ email: input.email });
  return { provider: slug };
}
