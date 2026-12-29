import type { ZodType } from "zod";
import type { AppPlatform, AuthenticatedSession, OidcIdentity, Permission } from "@/types/auth";
import type { ConsoleScopeState } from "@/types/console";
import type { LoginMethod, SessionFactor, SignInTransport } from "@/types/security";

export type MobileAppSettings = {
  enabled: boolean;
  push: boolean;
  background_verification: boolean;
  expo_access_token: string;
  allowed_role_ids: string[] | null;
  push_detail: "full" | "minimal";
  require_app_lock: boolean;
  lock_after_seconds: number;
};

export type AppRouteContext<P> = { params: Promise<P> };

export type AppRouteHandler<B, Q, P> = (input: {
  req: Request;
  principal: AuthenticatedSession;
  params: P;
  query: Q;
  body: B;
  form: FormData | null;
}) => Promise<unknown>;

export type PublicAppRouteHandler<B> = (input: { req: Request; body: B }) => Promise<unknown>;

export type AppPermissionAnyOf = {
  anyOf: readonly Permission[];
  platformAnyOf?: readonly Permission[];
  companyAnyOf?: readonly Permission[];
};

export type AppPermissionRule = Permission | readonly Permission[] | AppPermissionAnyOf | null;

export type AppRouteCache = "private";

export type AppRouteSpec<B, Q, P> = {
  permission: AppPermissionRule;
  platformOnly?: boolean;
  body?: ZodType<B>;
  query?: ZodType<Q>;
  params?: ZodType<P>;
  stepUp?: boolean;
  form?: number;
  status?: 200 | 204;
  allowRecheck?: boolean;
  anyRole?: boolean;
  cache?: AppRouteCache;
};

export type AppRouteMeta = {
  public: boolean;
  permission: AppPermissionRule;
  platformOnly: boolean;
  stepUp: boolean;
  body: "json" | "multipart" | null;
  query: boolean;
};

export type AppApiMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type AppApiOperation = {
  method: AppApiMethod;
  path: string;
  public: boolean;
  permission: AppPermissionRule;
  platformOnly: boolean;
  stepUp: boolean;
  summary: string;
};

export type PublicAppRouteSpec<B> = {
  body?: ZodType<B>;
  form?: never;
  rate?: { name: string; limit: number; windowMs: number };
  status?: 200 | 204;
  allowDisabled?: boolean;
};

export type AppSessionGrant = {
  token: string;
  id: string;
  factor: SessionFactor;
  createdAt: string;
  expiresAt: string;
  idleTimeoutSeconds: number;
};

export type AppSessionInfo = {
  id: string;
  factor: SessionFactor;
  createdAt: string;
  expiresAt: string;
  idleTimeoutSeconds: number;
  deviceName: string | null;
  platform: AppPlatform | null;
};

export type AppSessionPayload = {
  user: {
    id: string;
    username: string;
    email: string;
    isOwner: boolean;
    orgId: string | null;
    mustChangePassword: false;
  };
  role: { id: string; templateKey: string | null; name: string | null } | null;
  permissions: Permission[];
  companyScoped: boolean;
  workspaceOrgId: string | null;
  session: AppSessionInfo;
  sso: { recheckDueAt: string | null; provider: { slug: string; name: string } | null } | null;
  nav: string[];
  scope: ConsoleScopeState;
  accessKey: string;
  policy: MobileAppPolicy;
};

export type InstanceMetadata = {
  product: "llmhub";
  name: string;
  appUrl: string;
  build: string;
  version: string | null;
  api: { versions: string[]; revision: number };
  appAccess: boolean;
  signIn: {
    password: boolean;
    passkeys: boolean;
    registration: boolean;
    passwordReset: boolean;
    sso: {
      enabled: boolean;
      displayName: string;
      ssoOnly: boolean;
      localRestricted: boolean;
      providers: { slug: string; name: string }[];
      discovery: boolean;
    };
  };
  capabilities: {
    push: boolean;
    live: true;
    connect: boolean;
    connectPurge: boolean;
    connectStats: boolean;
    search: boolean;
    notificationSettings: boolean;
    digest: boolean;
    policy: boolean;
    mcpInstances: boolean;
    mcpBuilds: boolean;
    mcpBuildBudgets: boolean;
    mcpInstanceToolRefresh: boolean;
    mcpHostedVerify: boolean;
    jevSource: boolean;
    chat: boolean;
    chatModelRoutes: boolean;
    totpEnrollment: boolean;
    cooldownReset: boolean;
    kickoffDiagnostics: boolean;
    embedWidgets: boolean;
    media: boolean;
  };
};

export type AppSignInStep =
  | { step: "verify"; challengeToken: string; methods: LoginMethod[]; expiresAt: string }
  | { step: "enroll" | "password"; challengeToken: string; expiresAt: string }
  | { step: "done"; session: AppSessionGrant; recoveryCodesRemaining: number | null };

export type AppEnrollment = { secret: string; otpauthUri: string; expiresAt: string };

export type AppEnrollmentConfirmation = { recoveryCodes: string[]; next: AppSignInStep };

export type AppSignIn = SignInTransport & {
  challengeToken(): string | null;
  session(): AppSessionGrant | null;
};

export type AppReturnError = "access_denied" | "login_required" | "sso_unavailable" | "app_access_disabled" | "server_error";

export type AppReturnResult = { url: string; error: boolean };

export type AppConfirmationProblem = "invalid" | "expired" | "server";

export type AppConfirmation =
  | { kind: "problem"; problem: AppConfirmationProblem }
  | { kind: "redirect"; to: string }
  | { kind: "return"; result: AppReturnResult }
  | {
      kind: "confirm";
      account: { username: string; email: string };
      device: { name: string; platform: AppPlatform };
    };

export type StoredAppGrant = {
  identity: OidcIdentity;
  sid: string;
  refreshToken: string;
  refusal: string;
  providerId: string;
};

export type MobileAppPolicy = { requireAppLock: boolean; lockAfterSeconds: number; pushDetail: "full" | "minimal" };

export type MobileAppSettingsInput = {
  enabled: boolean;
  push: boolean;
  backgroundVerification: boolean;
  allowedRoleIds: string[] | null;
  pushDetail: "full" | "minimal";
  requireAppLock: boolean;
  lockAfterSeconds: number;
  expoAccessToken?: string | null;
};

export type MobileAppSettingsView = {
  enabled: boolean;
  push: boolean;
  backgroundVerification: boolean;
  expoAccessTokenSet: boolean;
  allowedRoleIds: string[] | null;
  pushDetail: "full" | "minimal";
  requireAppLock: boolean;
  lockAfterSeconds: number;
  roles: { id: string; name: string | null; templateKey: string | null }[];
  appSessions: number;
  canManage: boolean;
};

export type MobileAppEntry = { link: string; qrDataUrl: string; enabled: boolean };
