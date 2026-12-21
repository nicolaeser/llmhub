import type { z } from "zod";
import type {
  CONNECT_BUDGET_PERIODS,
  CONNECT_STATS_RANGES,
  connectJoinSchema,
  connectShareCreateSchema,
  connectShareUpdateSchema,
  connectStateSchema,
  connectStatsSchema,
} from "@/schemas/connect";
import type { DiscoveredModel, SubscriptionLimits } from "@/types/providers";

export type ConnectAccountStatus = "active" | "paused" | "expired";

export type ConnectLinkStatus = "active" | "error" | "revoked";

export type ConnectHostLogging = "on" | "off" | "unknown";

export type ConnectHoldReason = "none" | "logging" | "pii" | "both";

export type ConnectAccountPool = "subscription" | "api";

export type ConnectBudgetPeriod = (typeof CONNECT_BUDGET_PERIODS)[number];

export type ConnectInvite = { url: string; token: string };

export type ConnectWireState = z.infer<typeof connectStateSchema>;

export type ConnectStateAccount = {
  id: string;
  kind: string;
  account: string;
  plan: string;
  status: ConnectAccountStatus;
  limits: SubscriptionLimits | null;
  models: DiscoveredModel[];
};

export type ConnectState = {
  protocol: number;
  hub: { name: string; version: string };
  share: { id: string; enabled: boolean; usageCeiling: number };
  logging: { content: boolean; pii?: boolean } | null;
  accounts: ConnectStateAccount[];
  at: string;
};

export type ConnectShareAuth = {
  id: string;
  label: string;
  keyId: string;
  enabled: boolean;
  usageCeiling: number;
  accountIds: string[];
  apiAccountIds: string[];
  confirmed: boolean;
};

export type ConnectFetchFailure =
  | "CONNECT_URL_BLOCKED"
  | "CONNECT_REJECTED"
  | "CONNECT_UNREACHABLE"
  | "CONNECT_INCOMPATIBLE"
  | "CONNECT_INVITE_USED";

export type ConnectClaim = { ok: true; secret: string } | { ok: false; failure: ConnectFetchFailure };

export type ConnectStateRead = { ok: true; state: ConnectState } | { ok: false; failure: ConnectFetchFailure };

export type ConnectScope = { shareId: string; accountId: string; usageCeiling: number; pool: ConnectAccountPool; model?: string };

export type ConnectUsage = { requests: number; tokens: number; cost: number };

export type ConnectStatsRange = (typeof CONNECT_STATS_RANGES)[number];

export type ConnectStatsTotals = {
  requests: number;
  errors: number | null;
  rateLimited: number | null;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cost: number;
  avgLatencyMs: number | null;
};

export type ConnectStatsDay = { day: string; requests: number; tokens: number; cost: number };

export type ConnectStatsSlice = { id: string; requests: number; tokens: number; cost: number };

export type ConnectStatsSide = {
  from: string;
  to: string;
  days: number;
  totals: ConnectStatsTotals;
  daily: ConnectStatsDay[];
  connections: ConnectStatsSlice[];
  models: ConnectStatsSlice[];
  otherModels: { count: number; requests: number; tokens: number; cost: number } | null;
};

export type ConnectStats = { range: ConnectStatsRange; shares: ConnectStatsSide; links: ConnectStatsSide };

export type ConnectStatsInput = z.infer<typeof connectStatsSchema>;

export type ConnectShareAccountView = {
  providerId: string;
  kind: string;
  pool: ConnectAccountPool;
  name: string;
  account: string;
  plan: string;
  status: ConnectAccountStatus;
  usage: ConnectUsage;
};

export type ConnectShareSettings = {
  allowApi: boolean;
  budget: number;
  budgetPeriod: ConnectBudgetPeriod;
  rpm: number;
  logContent: boolean;
  inspectPii: boolean;
};

export type ConnectBudgetUsage = { spend: number; maxBudget: number; boost: number; resetsAt: string | null };

export type ConnectShareView = {
  id: string;
  label: string;
  enabled: boolean;
  usageCeiling: number;
  settings: ConnectShareSettings;
  keyId: string;
  peerName: string;
  peerVersion: string;
  lastSeenAt: string | null;
  claimed: boolean;
  refusedAt: string | null;
  refusedPeer: string;
  logsContent: boolean;
  inspectsPii: boolean;
  peerNoLogging: boolean;
  peerNoPii: boolean;
  createdAt: string;
  createdBy: string;
  accounts: ConnectShareAccountView[];
  usage: ConnectUsage;
  budgetUsage: ConnectBudgetUsage | null;
};

export type ConnectShareCreated = { share: ConnectShareView; invite: string };

export type ShareableAccount = {
  providerId: string;
  kind: string;
  pool: ConnectAccountPool;
  name: string;
  account: string;
  plan: string;
  status: ConnectAccountStatus;
};

export type ConnectLinkAccountView = {
  providerId: string;
  remoteId: string;
  kind: string;
  pool: ConnectAccountPool;
  account: string;
  plan: string;
  status: ConnectAccountStatus;
  enabled: boolean;
  usage: ConnectUsage;
};

export type ConnectLinkView = {
  id: string;
  label: string;
  host: string;
  internal: boolean;
  status: ConnectLinkStatus;
  error: string;
  hostName: string;
  hostVersion: string;
  usageCeiling: number;
  paused: boolean;
  logging: ConnectHostLogging;
  pii: ConnectHostLogging;
  requireNoLogging: boolean;
  requireNoPii: boolean;
  held: boolean;
  holdReason: ConnectHoldReason;
  syncedAt: string | null;
  checkedAt: string | null;
  createdAt: string;
  accounts: ConnectLinkAccountView[];
  usage: ConnectUsage;
};

export type ConnectPage = {
  shares: ConnectShareView[];
  links: ConnectLinkView[];
  shareable: ShareableAccount[];
  gatewayLogs: boolean;
  platformPii: boolean;
  usageDays: number;
  appUrl: string;
  canManage: boolean;
};

export type ConnectSyncResult = {
  status: ConnectLinkStatus;
  failure: ConnectFetchFailure | null;
  added: number;
  removed: number;
  changed: number;
};

export type ConnectSyncOptions = { forceModels?: boolean; catalogDelayMs?: number };

export type ConnectSyncOutcome = { link: ConnectLinkView; result: ConnectSyncResult | null };

export type ConnectSyncTotals = { total: number; synced: number };

export type ConnectSyncAllOutcome = ConnectSyncTotals & { links: ConnectLinkView[] };

export type ConnectShareCreateInput = z.infer<typeof connectShareCreateSchema>;

export type ConnectShareUpdateInput = z.infer<typeof connectShareUpdateSchema>;

export type ConnectJoinInput = z.infer<typeof connectJoinSchema>;

export type ConnectRoute = { baseUrl: string; token: string; remoteId: string; hub: string };

export type ConnectAccountRef = {
  linkId: string;
  remoteId: string;
  status: string;
  requireNoLogging: boolean;
  requireNoPii: boolean;
  held: boolean;
  holdReason: ConnectHoldReason;
};

export type ConnectSyncPlan = {
  create: ConnectStateAccount[];
  update: { providerId: string; account: ConnectStateAccount }[];
  remove: string[];
};
