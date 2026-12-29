import type { SsoProviderOption } from "@/types/identity-providers";
import type { z } from "zod";
import type { secondFactorProofSchema } from "@/schemas/auth";
import type { AppPlatform, SessionKind } from "@/types/auth";

export type SecondFactorMethod = "TOTP" | "RECOVERY" | "PASSKEY";

export type SessionFactor = SecondFactorMethod | "SSO";

export type ChallengePurpose = "VERIFY" | "ENROLL" | "PASSWORD";

export type ChallengeTransport = {
  kind: "web" | "app";
  readChallenge(): Promise<string | null>;
  writeChallenge(token: string, expiresAt: Date): Promise<void>;
  clearChallenge(): Promise<void>;
};

export type SessionFields = {
  kind?: "app";
  deviceName?: string;
  platform?: string;
  appVersion?: string;
  installationId?: string;
};

export type IssuedSession = {
  token: string;
  tokenHash: string;
  expiresAt: Date;
  fields: SessionFields;
};

export type SignInTransport = ChallengeTransport & {
  prepareSession(userId: string): Promise<IssuedSession>;
  deliverSession(issue: IssuedSession, factor: SessionFactor): Promise<void>;
  startSession(userId: string, factor: SessionFactor): Promise<void>;
};

export type TotpCredential = { secret: string; algorithm: "sha1" | "sha256" };

export type SecondFactorProof = z.infer<typeof secondFactorProofSchema>;

export type LoginChallengeRecord = {
  id: string;
  userId: string;
  purpose: string;
  factor: string | null;
  attempts: number;
  webauthnChallenge: string | null;
  expiresAt: Date;
  consumedAt: Date | null;
  user: {
    id: string;
    email: string;
    username: string;
    blocked: boolean;
    mustChangePassword: boolean;
    isOwner: boolean;
    emergencyAccess: boolean;
    externalId: string | null;
  };
};

export type LoginMethod = "totp" | "recovery" | "passkey";

export type LoginStep =
  | { step: null }
  | { step: "verify"; methods: LoginMethod[]; expiresAt: string }
  | { step: "enroll"; expiresAt: string }
  | { step: "password"; expiresAt: string };

export type LoginResult =
  | Exclude<LoginStep, { step: null }>
  | {
      step: "done";
      method: SecondFactorMethod;
      recoveryCodesRemaining: number | null;
    };

export type LoginFlowStep = LoginStep | LoginResult;

export type LoginContext = {
  step: LoginStep;
  ssoEnabled: boolean;
  ssoProvider: string;
  ssoProviders: SsoProviderOption[];
  ssoDiscovery: boolean;
  ssoOnly: boolean;
  passkeysEnabled: boolean;
  registrationEnabled: boolean;
  passwordResetEnabled: boolean;
};

export type TotpEnrollment = {
  secret: string;
  uri: string;
  qrDataUrl: string;
  expiresAt: string;
};

export type EnrollmentConfirmation = {
  recoveryCodes: string[];
  next: LoginResult;
};

export type SecurityEventAction =
  | "2fa.enrolled"
  | "2fa.replaced"
  | "2fa.recovery_regenerated"
  | "2fa.recovery_used"
  | "2fa.locked"
  | "2fa.reset"
  | "password.changed"
  | "password.reset"
  | "password.change_required"
  | "sessions.revoked"
  | "sessions.unverified"
  | "passkey.added"
  | "passkey.removed"
  | "role.changed"
  | "account.blocked"
  | "account.unblocked"
  | "credentials.suspended"
  | "credentials.restored"
  | "emergency_access.granted"
  | "emergency_access.removed"
  | "emergency_access.sign_in"
  | "sso.refused"
  | "management_key.created"
  | "management_key.revoked"
  | "app_session.created"
  | "app_session.revoked";

type SecurityEventActor = "self" | "user" | "system";

export type SecurityEventView = {
  id: string;
  action: SecurityEventAction;
  actor: SecurityEventActor;
  actorName: string | null;
  createdAt: string;
};

export type PasskeyView = {
  id: string;
  name: string;
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
};

export type SessionView = {
  id: string;
  current: boolean;
  kind: SessionKind;
  deviceName: string | null;
  platform: AppPlatform | null;
  appVersion: string | null;
  secondFactor: SessionFactor | null;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
  lastActive: string;
  expiresAt: string;
};

export type SecurityOverview = {
  user: {
    username: string;
    email: string;
    isOwner: boolean;
    roleName: string | null;
    roleTemplateKey: string | null;
  };
  password: { changedAt: string | null };
  credentials: { suspendedAt: string | null; canRestore: boolean };
  twoFactor: {
    enabledAt: string | null;
    recoveryCodesRemaining: number;
    recoveryCodesTotal: number;
  };
  passkeys: PasskeyView[];
  passkeysAvailable: boolean;
  sessions: SessionView[];
  events: SecurityEventView[];
};

export type PasswordPolicyCode = "WEAK_PASSWORD" | "PASSWORD_GUESSABLE";

export type AttemptLimit = {
  key: string;
  limit: number;
  windowMs: number;
};

export type AuthCleanupResult = {
  sessions: number;
  challenges: number;
  ceremonies: number;
  enrollments: number;
};
