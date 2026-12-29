import type { BudgetCeiling, CostCap } from "@/types/billing";
import type { ConnectScope } from "@/types/connect";
import type { OutputGuard, PiiMode } from "@/types/guardrails";
import type { VirtualKeyView } from "@/types/keys";
import type { HeldPause } from "@/types/structure";
import type { RouteLimits } from "@/types/model-templates";
import type { PublicPool, ResolvedDeployment, ResolvedModelGroup, RoutePool } from "@/types/routing";

export type JsonMap = Record<string, unknown>;

export type Principal = {
  actor: string;
  key?: VirtualKeyView;
  scopePause?: HeldPause;
  teamId: string;
  orgId: string;
  userId: string;
  memberId: string;
  models: string[];
  routeLimits: RouteLimits;
  dataRules?: boolean;
  pool?: RoutePool;
  system?: SystemFeature;
  connect?: ConnectScope;
  client?: RequestClient;
  trace?: RequestTrace;
};

export type RequestClient = { session: string; agent: string };

export type SystemFeature = "catalog" | "kickoff" | "mcp_builder" | "model_test" | "pii";

export type RequestTrace = {
  endpoint: string;
  requestedModel?: string;
  requestedFallbacks?: ReadonlyMap<string, string>;
  request?: unknown;
  piiMode: PiiMode | "";
  piiInput: Set<string>;
  piiOutput: Set<string>;
  guardInput: Set<string>;
  guardOutput: Set<string>;
  guardBlocked: boolean;
  costCap?: CostCap | null;
  ceilings?: BudgetCeiling[];
  holds?: string[];
  labels?: LabelCandidates;
  accountSession?: string;
  sessionHeaders?: Record<string, string>;
  affinityDeployment?: string;
};

export type LabelCandidates = Record<string, string>;

export type ScreenedRequest = {
  principal: Principal;
  model: string;
  body: JsonMap;
  clean: JsonMap;
  output: OutputGuard | null;
};

export type ScreenOptions = {
  pool?: PublicPool;
  auth?: Request;
  gate?: (req: Request) => Promise<Principal>;
  read?: (req: Request) => Promise<JsonMap>;
  prepare?: (gated: GatedRequest) => Promise<GatedRequest>;
};

export type ModelRouteOptions = { screen?: ScreenOptions; mcp?: boolean };

export type ProxyFirstResult = {
  status: number;
  json: unknown;
  raw: Uint8Array;
  contentType: string;
  depId: string;
  alias: string;
  dep: ResolvedDeployment;
  group: ResolvedModelGroup;
};

export type HubServiceMode = "fast" | "ultrafast" | "priority" | "flex" | "default" | "";

export type ModeSupport = "confirmed" | "unverified" | "none";

export type ChatSseTranslator = {
  pushLine(line: string): string[];
  flush(): string | null;
};

export type ReasoningSignatureCheck = (value: unknown) => value is string;

export type ResponsesStreamOptions = {
  isSignature?: ReasoningSignatureCheck;
  onEvent?: (type: string, data: JsonMap) => void;
  failure?: (data: JsonMap) => Error;
};

export type StoredObjectRecord = {
  id: string;
  kind: string;
  owner: string;
  filename: string;
  purpose: string;
  contentType: string;
  bytes: number;
  payload: Uint8Array;
  meta: Record<string, unknown>;
  createdAt: Date;
};

export type StoredPayloadLocation = {
  backend: "s3";
  key: string;
  url?: string;
};

export type GatedRequest = {
  principal: Principal;
  raw: JsonMap;
};

export type IdempotencyReplayMode = "body" | "too_large" | "stream" | "private";

export type IdempotencyScope = {
  pool: RoutePool;
  owner: string;
  endpoint: string;
};

export type IdempotencyClaim = {
  id: string;
  lease: string;
  fingerprint: string;
};

export type IdempotencyOutcome =
  | { kind: "claimed"; claim: IdempotencyClaim }
  | { kind: "replay"; status: number; contentType: string; body: Uint8Array };

export type IdempotentRequest = {
  req: Request;
  principal: Principal;
  fingerprint: () => string;
  finishedEvents?: readonly string[];
};

export type UploadFingerprint = {
  purpose: string;
  filename: string;
  contentType: string;
  payload: Uint8Array;
};
