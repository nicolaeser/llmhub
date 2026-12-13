export type HealthBackend = "redis" | "memory";

export type CooldownReason = "limit" | "rejected" | "depleted" | "model" | "signed_out" | "connection" | "transient";
export type CooldownCause = { reason: CooldownReason; status: number | null; retryAt?: number | null };
export type CooldownDetail = Required<CooldownCause> & { at: number };

export type HealthCounts = {
  ok: number;
  fail: number;
  trips: number;
  latency: number[];
};

export type DeploymentHealthState = HealthCounts & { cooldownUntil: number | null };

export type HealthSummary = {
  attempts: number;
  failures: number;
  errorRate: number;
  p50: number | null;
  p95: number | null;
  trips: number;
};

export type DeploymentHealthView = HealthSummary & {
  id: string;
  alias: string;
  model: string;
  kind: string;
  provider: string;
  providerId: string | null;
  account: string;
  cooldown: CooldownDetail | null;
  rejected: boolean;
  cooldownUntil: number | null;
};

export type HealthReport = {
  canManage: boolean;
  minutes: number;
  backend: HealthBackend;
  generatedAt: number;
  cooldownMs: number;
  withTraffic: number;
  deployments: DeploymentHealthView[];
};

export type AdaptiveLimit = { limit: number; until: number };
