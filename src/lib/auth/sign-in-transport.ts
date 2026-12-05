import "server-only";
import db from "@/lib/db/prisma";
import { appSessionFields, finishAppSession } from "@/lib/auth/app-sessions";
import { cookieChallenges } from "@/lib/auth/login-challenge";
import { assertAppAllowed } from "@/lib/settings/mobile-app";
import {
  newAppSessionToken,
  newSessionToken,
  pruneSessions,
  requestMeta,
  setSessionCookie,
  startSession,
} from "@/lib/auth/session";
import type { AppSessionGrant, AppSignIn } from "@/types/app-api";
import type { AppDevice } from "@/types/auth";
import type { IssuedSession, SessionFactor, SignInTransport } from "@/types/security";

export const webSignIn: SignInTransport = {
  ...cookieChallenges,
  async prepareSession(userId) {
    await pruneSessions(userId);
    return { ...newSessionToken(), fields: {} };
  },
  async deliverSession(issue) {
    await setSessionCookie(issue.token, issue.expiresAt);
  },
  startSession,
};

export function appSignIn(input: { challengeToken?: string; device?: AppDevice } = {}): AppSignIn {
  let challengeToken = input.challengeToken ?? null;
  let granted: AppSessionGrant | null = null;

  async function prepareSession(userId: string): Promise<IssuedSession> {
    if (!input.device) throw new Error("VALIDATION");
    await assertAppAllowed(userId);
    await pruneSessions(userId, "app");
    return { ...newAppSessionToken(), fields: appSessionFields(input.device) };
  }

  async function deliverSession(issue: IssuedSession, factor: SessionFactor) {
    if (!input.device) throw new Error("VALIDATION");
    granted = await finishAppSession(issue, factor, input.device);
  }

  return {
    kind: "app",
    readChallenge: async () => challengeToken,
    writeChallenge: async (token) => {
      challengeToken = token;
    },
    clearChallenge: async () => {
      challengeToken = null;
    },
    prepareSession,
    deliverSession,
    async startSession(userId, factor) {
      const issue = await prepareSession(userId);
      const meta = await requestMeta();
      await db.orm.public.Session.create({
        userId,
        tokenHash: issue.tokenHash,
        expiresAt: issue.expiresAt,
        secondFactor: factor,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        ...issue.fields,
      });
      await deliverSession(issue, factor);
    },
    challengeToken: () => challengeToken,
    session: () => granted,
  };
}
