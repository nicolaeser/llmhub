import "server-only";
import db from "@/lib/db/prisma";
import { open, seal } from "@/lib/crypto";
import { asBool, asNumber, asNumberArray, asRecord, asString, asStringArray, asStringMap } from "@/lib/gateway/core";
import {
  defaultGuardrails,
  GUARDRAIL_ACTIONS,
  INJECTION_CHECKS,
  MAX_RULE_PATTERNS,
  MAX_RULES,
  RULE_KINDS,
  RULE_TARGETS,
  SECRET_ENTITIES,
} from "@/lib/gateway/safety/guardrails";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { chainLayers, effectivePolicies, policyChain, sameRef } from "@/lib/gateway/safety/policy-layers";
import { labelKeyList, MAX_LABEL_KEYS } from "@/lib/usage/labels";
import { PII_DETECTORS, PII_FAILURES } from "@/lib/gateway/safety/pii";
import { PII_MODES, PII_TIMEOUT_DEFAULT_SECONDS, PII_TIMEOUT_MAX_SECONDS, PII_TIMEOUT_MIN_SECONDS } from "@/schemas/guardrails";
import { SEMANTIC_THRESHOLD_DEFAULT, SEMANTIC_THRESHOLD_MIN } from "@/lib/gateway/cache/cache-settings";
import { DEFAULT_AUTO_CONFIDENCE, DEFAULT_JEV_MODEL, JEV_SUGGEST_CONFIDENCE } from "@/lib/gateway/catalog/model-catalog";
import { DEFAULT_JEV_SETTINGS, isJevSource, legacyJevSettings } from "@/lib/gateway/catalog/jev-source";
import {
  anomalyFactor,
  DEFAULT_ERROR_RATE_PERCENT,
  DEFAULT_KEY_EXPIRY_WARNING_DAYS,
  DEFAULT_LATENCY_FACTOR,
  DEFAULT_LATENCY_P95_MS,
  DEFAULT_SPEND_ANOMALY_FACTOR,
  DEFAULT_SPEND_ANOMALY_MIN_COST,
  DEFAULT_TRAFFIC_MIN_REQUESTS,
  DEFAULT_TRAFFIC_WINDOW_MINUTES,
  errorRateThreshold,
  latencyThresholdMs,
  trafficMinRequests,
  trafficWindowMinutes,
} from "@/lib/alerts/rules";
import { MAX_ALERT_EMAILS, WEBHOOK_EVENTS, WEBHOOK_FORMATS } from "@/lib/alerts/events";
import { alertRecipientSchema } from "@/schemas/settings";
import type { JsonMap, Principal } from "@/types/gateway";
import type { AlertEmails, AlertStateKind, AlertWebhook, WebhookFormat } from "@/types/alerts";
import type { CatalogRouting, JevSettings } from "@/types/model-catalog";
import { DEFAULT_OIDC_SCOPES, MAX_ALLOWED_DOMAINS, MAX_ROLE_MAPPINGS, OIDC_PROVIDER_IDS, oidcScopes, trimIssuer } from "@/lib/auth/oidc-presets";
import { S3_ADDRESSING, S3_PRESET_IDS } from "@/lib/s3/presets";
import { DEFAULT_BACKUPS, normalizeBackups } from "@/lib/backup/settings";
import { DEFAULT_COMPLIANCE_ARCHIVE, normalizeComplianceArchive, storedComplianceArchive } from "@/lib/compliance-archive/settings";
import type { OidcSettings, RoleMapping } from "@/types/auth";
import type { S3AddressingSetting, S3Settings } from "@/types/s3";
import type { Enterprise } from "@/types/settings";
import type { AntigravitySettings } from "@/types/providers";
import type { MobileAppSettings } from "@/types/app-api";
import type {
  GuardrailPolicy,
  GuardrailRule,
  InjectionPolicy,
  PiiDetectorSettings,
  PiiPolicy,
  PlatformPolicies,
  PolicyLayer,
  PolicyRef,
  PolicySection,
  SecretsPolicy,
} from "@/types/guardrails";
import type { SemanticCacheSettings } from "@/types/cache";
import type { VectorStoreDefaults } from "@/types/rag";
import type { KnowledgeSettings } from "@/types/knowledge";
import {
  DEFAULT_CONTENT_MAX_GB,
  DEFAULT_CONTENT_RETENTION_DAYS,
  DEFAULT_DOCS_RETENTION_DAYS,
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_OBJECT_RETENTION_DAYS,
  DEFAULT_SECURITY_RETENTION_DAYS,
  clampContentMaxGb,
} from "@/lib/settings/retention-defaults";

const SETTING_ENTERPRISE = "enterprise";
const ALERT_STATE_SETTINGS: Record<AlertStateKind, string> = {
  budget: "budget_alert_state",
  spend_anomaly: "spend_anomaly_state",
  key_expiry: "key_expiry_alert_state",
  error_rate: "error_rate_alert_state",
  latency: "latency_alert_state",
  notify_limits: "notification_limit_state",
  notify_health: "notification_health_state",
  notify_updates: "notification_update_state",
  notify_connect: "notification_connect_state",
  notify_security: "notification_security_cursor",
  notify_push: "notification_push_state",
};
const LEGACY_WEBHOOK_ID = "legacy";

const DEFAULT_PII: PiiPolicy = {
  enabled: true,
  mode: "mask",
  output: true,
  entities: [],
  detector: "patterns",
  failure: "patterns",
};

const DEFAULT_PII_DETECTOR: PiiDetectorSettings = { model: "", timeout_seconds: PII_TIMEOUT_DEFAULT_SECONDS };

const DEFAULT_JEV: JevSettings = DEFAULT_JEV_SETTINGS;
const DEFAULT_ANTIGRAVITY: AntigravitySettings = { client_secret: "" };
const DEFAULT_MOBILE_APP: MobileAppSettings = {
  enabled: true,
  push: false,
  background_verification: false,
  expo_access_token: "",
  allowed_role_ids: null,
  push_detail: "full",
  require_app_lock: false,
  lock_after_seconds: 300,
};

const APP_LOCK_SECONDS = { min: 60, max: 3600 } as const;

const DEFAULT_SEMANTIC_CACHE: SemanticCacheSettings = {
  enabled: false,
  model: "",
  threshold: SEMANTIC_THRESHOLD_DEFAULT,
};

export const MAX_KNOWLEDGE_LIMIT_MB = 10_000_000;

const DEFAULT_KNOWLEDGE: KnowledgeSettings = {
  access: "all",
  storage_limit_mb: null,
  company_limit_mb: null,
  store_limit_mb: null,
};

const DEFAULT_VECTOR_STORES: VectorStoreDefaults = {
  embedding_model: "",
  embedding_dimensions: 0,
  ocr_model: "",
  rerank_model: "",
};

const DEFAULT_ENTERPRISE: Enterprise = {
  cache_ttl_seconds: 0,
  cache_semantic: DEFAULT_SEMANTIC_CACHE,
  log_retention_days: DEFAULT_LOG_RETENTION_DAYS,
  spend_retention_days: 0,
  usage_retention_days: 0,
  audit_retention_days: 0,
  security_retention_days: DEFAULT_SECURITY_RETENTION_DAYS,
  object_retention_days: DEFAULT_OBJECT_RETENTION_DAYS,
  file_retention_days: 0,
  docs_retention_days: DEFAULT_DOCS_RETENTION_DAYS,
  content_retention_days: DEFAULT_CONTENT_RETENTION_DAYS,
  content_max_gb: DEFAULT_CONTENT_MAX_GB,
  alert_webhooks: [],
  log_archive: false,
  log_content: true,
  log_attachments: true,
  registration_enabled: false,
  catalog_jev: DEFAULT_JEV,
  antigravity: DEFAULT_ANTIGRAVITY,
  catalog_auto_routes: true,
  catalog_min_confidence: DEFAULT_AUTO_CONFIDENCE,
  update_check: true,
  auto_update: false,
  vector_stores: DEFAULT_VECTOR_STORES,
  knowledge: DEFAULT_KNOWLEDGE,
  pii: DEFAULT_PII,
  pii_detector: DEFAULT_PII_DETECTOR,
  guardrails: defaultGuardrails(),
  budget_alert_thresholds: [50, 80, 100],
  label_keys: [],
  spend_anomaly_factor: DEFAULT_SPEND_ANOMALY_FACTOR,
  spend_anomaly_min_cost: DEFAULT_SPEND_ANOMALY_MIN_COST,
  key_expiry_warning_days: DEFAULT_KEY_EXPIRY_WARNING_DAYS,
  error_rate_threshold: DEFAULT_ERROR_RATE_PERCENT,
  traffic_window_minutes: DEFAULT_TRAFFIC_WINDOW_MINUTES,
  traffic_min_requests: DEFAULT_TRAFFIC_MIN_REQUESTS,
  latency_p95_ms: DEFAULT_LATENCY_P95_MS,
  latency_factor: DEFAULT_LATENCY_FACTOR,
  alert_emails: { recipients: [], events: [] },
  oidc: normalizeOidc({}),
  s3: normalizeS3({}),
  compliance_archive: DEFAULT_COMPLIANCE_ARCHIVE,
  backups: DEFAULT_BACKUPS,
  mobile_app: DEFAULT_MOBILE_APP,
};

function normalizePii(raw: unknown): PiiPolicy {
  const rec = asRecord(raw) ?? {};
  return {
    enabled: rec.enabled == null ? true : asBool(rec.enabled, true),
    mode: pick(rec.mode, PII_MODES, "mask"),
    output: rec.output == null ? true : asBool(rec.output, true),
    entities: asStringArray(rec.entities),
    detector: pick(rec.detector, PII_DETECTORS, "patterns"),
    failure: pick(rec.failure, PII_FAILURES, "patterns"),
  };
}

export function normalizePiiDetector(raw: unknown): PiiDetectorSettings {
  const rec = asRecord(raw) ?? {};
  const timeout = Math.trunc(asNumber(rec.timeout_seconds, PII_TIMEOUT_DEFAULT_SECONDS));
  return {
    model: modelAlias(asString(rec.model).trim()),
    timeout_seconds: Math.min(PII_TIMEOUT_MAX_SECONDS, Math.max(PII_TIMEOUT_MIN_SECONDS, timeout)),
  };
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.find((item) => item === value) ?? fallback;
}

function normalizeRule(raw: unknown, index: number): GuardrailRule[] {
  const rec = asRecord(raw);
  if (!rec) return [];
  const patterns = asStringArray(rec.patterns)
    .map((pattern) => pattern.trim())
    .filter(Boolean)
    .slice(0, MAX_RULE_PATTERNS);
  const name = asString(rec.name).trim();
  if (!patterns.length || !name) return [];
  return [
    {
      id: asString(rec.id).trim() || `rule_${index + 1}`,
      name,
      kind: pick(rec.kind, RULE_KINDS, "denylist"),
      target: pick(rec.target, RULE_TARGETS, "input"),
      action: pick(rec.action, GUARDRAIL_ACTIONS, "block"),
      patterns,
      caseSensitive: asBool(rec.caseSensitive, false),
    },
  ];
}

function normalizeInjection(raw: unknown): InjectionPolicy {
  const rec = asRecord(raw) ?? {};
  const fallback = defaultGuardrails().injection;
  const checks = asStringArray(rec.checks);
  return {
    enabled: asBool(rec.enabled, fallback.enabled),
    action: pick(rec.action, ["block", "flag"] as const, fallback.action),
    checks: Array.isArray(rec.checks) ? INJECTION_CHECKS.filter((check) => checks.includes(check)) : fallback.checks,
  };
}

function normalizeSecrets(raw: unknown): SecretsPolicy {
  const rec = asRecord(raw) ?? {};
  const fallback = defaultGuardrails().secrets;
  const entities = asStringArray(rec.entities);
  return {
    enabled: asBool(rec.enabled, fallback.enabled),
    action: pick(rec.action, GUARDRAIL_ACTIONS, fallback.action),
    entities: Array.isArray(rec.entities) ? SECRET_ENTITIES.filter((id) => entities.includes(id)) : fallback.entities,
  };
}

function normalizeRules(raw: unknown): GuardrailRule[] {
  return (Array.isArray(raw) ? raw : []).slice(0, MAX_RULES).flatMap(normalizeRule);
}

export function normalizeGuardrails(raw: unknown): GuardrailPolicy {
  const rec = asRecord(raw) ?? {};
  return {
    injection: normalizeInjection(rec.injection),
    secrets: normalizeSecrets(rec.secrets),
    rules: normalizeRules(rec.rules),
  };
}

export function webhookFormat(value: unknown): WebhookFormat {
  return WEBHOOK_FORMATS.find((format) => format === value) ?? "json";
}

function normalizeWebhooks(rec: JsonMap): AlertWebhook[] {
  const list = (Array.isArray(rec.alert_webhooks) ? rec.alert_webhooks : []).flatMap((entry) => {
    const hook = asRecord(entry);
    const id = asString(hook?.id);
    const url = asString(hook?.url).trim();
    if (!hook || !id || !url) return [];
    const events = asStringArray(hook.events);
    return [
      {
        id,
        url,
        secret: asString(hook.secret),
        format: webhookFormat(hook.format),
        events: WEBHOOK_EVENTS.filter((e) => events.includes(e)),
      },
    ];
  });
  if (list.length) return list;
  const legacy = asString(rec.alert_webhook).trim();
  if (!legacy) return [];
  return [
    {
      id: LEGACY_WEBHOOK_ID,
      url: legacy,
      secret: asString(rec.alert_webhook_secret),
      format: "json",
      events: [...WEBHOOK_EVENTS],
    },
  ];
}

export function normalizeAlertEmails(raw: unknown): AlertEmails {
  const rec = asRecord(raw) ?? {};
  const events = asStringArray(rec.events);
  const recipients = asStringArray(rec.recipients).flatMap((value) => {
    const parsed = alertRecipientSchema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
  return {
    recipients: [...new Set(recipients)].slice(0, MAX_ALERT_EMAILS),
    events: WEBHOOK_EVENTS.filter((event) => events.includes(event)),
  };
}

export function normalizeJev(raw: unknown): JevSettings {
  const rec = asRecord(raw);
  if (!rec) return DEFAULT_JEV;
  const common = {
    enabled: asBool(rec.enabled, false),
    model: asString(rec.model).trim() || DEFAULT_JEV_MODEL,
    api_key: asString(rec.api_key),
    base_url: asString(rec.base_url).trim(),
  };
  if (!isJevSource(rec.source)) return legacyJevSettings(common);
  return {
    ...common,
    source: rec.source,
    alias: modelAlias(asString(rec.alias)),
    base_url: rec.source === "system_one" ? "" : common.base_url,
    internal: rec.source === "custom" && asBool(rec.internal, false),
  };
}

export function normalizeMobileApp(raw: unknown): MobileAppSettings {
  const rec = asRecord(raw) ?? {};
  return {
    enabled: asBool(rec.enabled, DEFAULT_MOBILE_APP.enabled),
    push: asBool(rec.push, DEFAULT_MOBILE_APP.push),
    background_verification: asBool(rec.background_verification, DEFAULT_MOBILE_APP.background_verification),
    expo_access_token: asString(rec.expo_access_token),
    allowed_role_ids: Array.isArray(rec.allowed_role_ids) ? [...new Set(asStringArray(rec.allowed_role_ids))] : null,
    push_detail: rec.push_detail === "minimal" ? "minimal" : "full",
    require_app_lock: asBool(rec.require_app_lock, DEFAULT_MOBILE_APP.require_app_lock),
    lock_after_seconds: lockAfterSeconds(rec.lock_after_seconds),
  };
}

function lockAfterSeconds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MOBILE_APP.lock_after_seconds;
  return Math.min(APP_LOCK_SECONDS.max, Math.max(APP_LOCK_SECONDS.min, Math.trunc(value)));
}

export function normalizeAntigravity(raw: unknown): AntigravitySettings {
  return { client_secret: asString(asRecord(raw)?.client_secret) };
}

export function normalizeSemanticCache(raw: unknown): SemanticCacheSettings {
  const rec = asRecord(raw) ?? {};
  const model = modelAlias(asString(rec.model).trim());
  const threshold = asNumber(rec.threshold, SEMANTIC_THRESHOLD_DEFAULT);
  return {
    enabled: asBool(rec.enabled, false) && Boolean(model),
    model,
    threshold: Math.min(1, Math.max(SEMANTIC_THRESHOLD_MIN, threshold)),
  };
}

export function normalizeVectorDefaults(raw: unknown): VectorStoreDefaults {
  const rec = asRecord(raw) ?? {};
  const dimensions = Math.trunc(asNumber(rec.embedding_dimensions, 0));
  return {
    embedding_model: modelAlias(asString(rec.embedding_model)),
    embedding_dimensions: dimensions > 0 ? dimensions : 0,
    ocr_model: modelAlias(asString(rec.ocr_model)),
    rerank_model: modelAlias(asString(rec.rerank_model)),
  };
}

function limitMb(value: unknown): number | null {
  const number = Math.trunc(asNumber(value, 0));
  return number > 0 ? Math.min(number, MAX_KNOWLEDGE_LIMIT_MB) : null;
}

export function normalizeKnowledgeSettings(raw: unknown): KnowledgeSettings {
  const rec = asRecord(raw) ?? {};
  return {
    access: rec.access === "selected" ? "selected" : "all",
    storage_limit_mb: limitMb(rec.storage_limit_mb),
    company_limit_mb: limitMb(rec.company_limit_mb),
    store_limit_mb: limitMb(rec.store_limit_mb),
  };
}

export function catalogConfidence(value: unknown): number {
  const confidence = asNumber(value, DEFAULT_AUTO_CONFIDENCE);
  return Math.min(1, Math.max(JEV_SUGGEST_CONFIDENCE, confidence));
}

export function catalogRouting(enterprise: Enterprise): CatalogRouting {
  return {
    autoRoutes: enterprise.catalog_auto_routes ?? true,
    minConfidence: catalogConfidence(enterprise.catalog_min_confidence),
  };
}

export function normalizeEnterprise(raw: unknown): Enterprise {
  const rec = asRecord(raw) ?? {};
  return {
    cache_ttl_seconds: asNumber(rec.cache_ttl_seconds, 0),
    cache_semantic: normalizeSemanticCache(rec.cache_semantic),
    log_retention_days: asNumber(rec.log_retention_days, DEFAULT_LOG_RETENTION_DAYS),
    spend_retention_days: asNumber(rec.spend_retention_days, 0),
    usage_retention_days: asNumber(rec.usage_retention_days, 0),
    audit_retention_days: asNumber(rec.audit_retention_days, 0),
    security_retention_days: asNumber(rec.security_retention_days, DEFAULT_SECURITY_RETENTION_DAYS),
    object_retention_days: asNumber(rec.object_retention_days, DEFAULT_OBJECT_RETENTION_DAYS),
    file_retention_days: asNumber(rec.file_retention_days, 0),
    docs_retention_days: asNumber(rec.docs_retention_days, DEFAULT_DOCS_RETENTION_DAYS),
    content_retention_days: asNumber(rec.content_retention_days, DEFAULT_CONTENT_RETENTION_DAYS),
    content_max_gb: clampContentMaxGb(asNumber(rec.content_max_gb, DEFAULT_CONTENT_MAX_GB)),
    alert_webhooks: normalizeWebhooks(rec),
    log_archive: asBool(rec.log_archive, false),
    log_content: asBool(rec.log_content, true),
    log_attachments: asBool(rec.log_attachments, true),
    registration_enabled: asBool(rec.registration_enabled, false),
    catalog_jev: normalizeJev(rec.catalog_jev),
    antigravity: normalizeAntigravity(rec.antigravity),
    catalog_auto_routes: asBool(rec.catalog_auto_routes, true),
    catalog_min_confidence: catalogConfidence(rec.catalog_min_confidence),
    update_check: asBool(rec.update_check, true),
    auto_update: asBool(rec.auto_update, false),
    vector_stores: normalizeVectorDefaults(rec.vector_stores),
    knowledge: normalizeKnowledgeSettings(rec.knowledge),
    oidc: normalizeOidc(rec.oidc),
    pii: normalizePii(rec.pii ?? DEFAULT_PII),
    pii_detector: normalizePiiDetector(rec.pii_detector),
    guardrails: normalizeGuardrails(rec.guardrails),
    s3: normalizeS3(rec.s3),
    compliance_archive: normalizeComplianceArchive(rec.compliance_archive),
    backups: normalizeBackups(rec.backups),
    budget_alert_thresholds: (() => {
      const list = asNumberArray(rec.budget_alert_thresholds);
      return list.length ? list : [50, 80, 100];
    })(),
    label_keys: labelKeyList(rec.label_keys).keys.slice(0, MAX_LABEL_KEYS),
    spend_anomaly_factor: anomalyFactor(asNumber(rec.spend_anomaly_factor, DEFAULT_SPEND_ANOMALY_FACTOR)),
    spend_anomaly_min_cost: Math.max(0, asNumber(rec.spend_anomaly_min_cost, DEFAULT_SPEND_ANOMALY_MIN_COST)),
    key_expiry_warning_days: Math.max(0, Math.trunc(asNumber(rec.key_expiry_warning_days, DEFAULT_KEY_EXPIRY_WARNING_DAYS))),
    error_rate_threshold: errorRateThreshold(asNumber(rec.error_rate_threshold, DEFAULT_ERROR_RATE_PERCENT)),
    traffic_window_minutes: trafficWindowMinutes(asNumber(rec.traffic_window_minutes, DEFAULT_TRAFFIC_WINDOW_MINUTES)),
    traffic_min_requests: trafficMinRequests(asNumber(rec.traffic_min_requests, DEFAULT_TRAFFIC_MIN_REQUESTS)),
    latency_p95_ms: latencyThresholdMs(asNumber(rec.latency_p95_ms, DEFAULT_LATENCY_P95_MS)),
    latency_factor: anomalyFactor(asNumber(rec.latency_factor, DEFAULT_LATENCY_FACTOR)),
    alert_emails: normalizeAlertEmails(rec.alert_emails),
    mobile_app: normalizeMobileApp(rec.mobile_app),
  };
}

function normalizeRoleMappings(raw: unknown): RoleMapping[] {
  return (Array.isArray(raw) ? raw : [])
    .flatMap((entry) => {
      const rec = asRecord(entry);
      const group = asString(rec?.group).trim();
      const roleId = asString(rec?.role_id).trim();
      return group && roleId ? [{ group, role_id: roleId }] : [];
    })
    .slice(0, MAX_ROLE_MAPPINGS);
}

export function normalizeOidc(raw: unknown): OidcSettings {
  const rec = asRecord(raw) ?? {};
  return {
    enabled: asBool(rec.enabled, false),
    provider: pick(rec.provider, OIDC_PROVIDER_IDS, "generic"),
    issuer: trimIssuer(asString(rec.issuer)),
    client_id: asString(rec.client_id),
    scopes: oidcScopes(asString(rec.scopes, DEFAULT_OIDC_SCOPES)),
    groups_claim: asString(rec.groups_claim).trim(),
    role_mappings: normalizeRoleMappings(rec.role_mappings),
    default_role_id: asString(rec.default_role_id).trim(),
    default_org_id: asString(rec.default_org_id).trim(),
    allowed_domains: asStringArray(rec.allowed_domains)
      .map((domain) => domain.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, MAX_ALLOWED_DOMAINS),
    sso_only: asBool(rec.sso_only, false),
    display_name: asString(rec.display_name).trim().slice(0, 60),
    app_roles: asBool(rec.app_roles, false),
  };
}

function legacyAddressing(rec: JsonMap): S3AddressingSetting {
  if (asBool(rec.domain_bucket, false)) return "domain";
  return pick(rec.addressing, S3_ADDRESSING, "auto");
}

export function normalizeS3(raw: unknown): S3Settings {
  const rec = asRecord(raw) ?? {};
  const endpoint = asString(rec.endpoint).trim();
  const disabled = rec.enabled === false;
  return {
    preset: pick(rec.preset, S3_PRESET_IDS, endpoint ? "custom" : "aws"),
    bucket: disabled ? "" : asString(rec.bucket).trim(),
    region: asString(rec.region).trim() || "us-east-1",
    endpoint,
    prefix: asString(rec.prefix).trim(),
    addressing: legacyAddressing(rec),
    public_base_url: asString(rec.public_base_url).trim(),
  };
}

async function readJson(key: string): Promise<unknown | null> {
  const row = await db.orm.public.Setting.where({ key }).first();
  if (!row) return null;
  try {
    return JSON.parse(row.value) as unknown;
  } catch {
    return null;
  }
}

async function writeJson(key: string, value: unknown): Promise<void> {
  const serialized = JSON.stringify(value);
  await db.orm.public.Setting.upsert({ create: { key, value: serialized }, update: { value: serialized } });
}

export async function getEnterprise(): Promise<Enterprise> {
  const raw = await readJson(SETTING_ENTERPRISE);
  const enterprise = normalizeEnterprise({ ...DEFAULT_ENTERPRISE, ...(asRecord(raw) ?? {}) });
  const jev = enterprise.catalog_jev ?? DEFAULT_JEV;
  const antigravity = enterprise.antigravity ?? DEFAULT_ANTIGRAVITY;
  const archive = enterprise.compliance_archive ?? DEFAULT_COMPLIANCE_ARCHIVE;
  const backups = enterprise.backups ?? DEFAULT_BACKUPS;
  const mobileApp = enterprise.mobile_app ?? DEFAULT_MOBILE_APP;
  return {
    ...enterprise,
    alert_webhooks: (enterprise.alert_webhooks ?? []).map((hook) => ({ ...hook, secret: open(hook.secret) })),
    catalog_jev: { ...jev, api_key: open(jev.api_key) },
    antigravity: { client_secret: open(antigravity.client_secret) },
    compliance_archive: { ...archive, password: open(archive.password) },
    backups: { ...backups, secret_access_key: open(backups.secret_access_key) },
    mobile_app: { ...mobileApp, expo_access_token: open(mobileApp.expo_access_token) },
  };
}

export async function getPii(): Promise<PiiPolicy> {
  return normalizePii((await getEnterprise()).pii);
}

export async function getPiiDetector(): Promise<PiiDetectorSettings> {
  return normalizePiiDetector((await getEnterprise()).pii_detector);
}

export async function getGuardrails(): Promise<GuardrailPolicy> {
  return normalizeGuardrails((await getEnterprise()).guardrails);
}

function platformPoliciesOf(enterprise: Enterprise): PlatformPolicies {
  return { pii: normalizePii(enterprise.pii), guardrails: normalizeGuardrails(enterprise.guardrails) };
}

export async function getPlatformPolicies(): Promise<PlatformPolicies> {
  return platformPoliciesOf(await getEnterprise());
}

export const POLICY_OVERRIDE_FIELDS = ["orgId", "teamId", "projectId", "keyId", "pii", "injection", "secrets", "rules"] as const;

export type PolicyOverrideRow = {
  orgId: string | null;
  teamId: string | null;
  projectId: string | null;
  keyId: string | null;
  pii: unknown;
  injection: unknown;
  secrets: unknown;
  rules: unknown;
};

export function policyLayer(row: Pick<PolicyOverrideRow, PolicySection>): PolicyLayer {
  return {
    pii: row.pii == null ? null : normalizePii(row.pii),
    injection: row.injection == null ? null : normalizeInjection(row.injection),
    secrets: row.secrets == null ? null : normalizeSecrets(row.secrets),
    rules: row.rules == null ? null : normalizeRules(row.rules),
  };
}

export function policyRefOf(row: PolicyOverrideRow): PolicyRef | null {
  if (row.keyId) return { scope: "key", id: row.keyId };
  if (row.projectId) return { scope: "project", id: row.projectId };
  if (row.teamId) return { scope: "team", id: row.teamId };
  if (row.orgId) return { scope: "org", id: row.orgId };
  return null;
}

export function policyColumn(ref: PolicyRef): "orgId" | "teamId" | "projectId" | "keyId" {
  if (ref.scope === "org") return "orgId";
  if (ref.scope === "team") return "teamId";
  if (ref.scope === "project") return "projectId";
  return "keyId";
}

export function policyWhere(ref: PolicyRef): { orgId: string } | { teamId: string } | { projectId: string } | { keyId: string } {
  if (ref.scope === "org") return { orgId: ref.id };
  if (ref.scope === "team") return { teamId: ref.id };
  if (ref.scope === "project") return { projectId: ref.id };
  return { keyId: ref.id };
}

function principalChain(principal: Principal): PolicyRef[] {
  if (principal.key) {
    return policyChain({
      scope: "key",
      id: principal.key.token_id,
      projectId: principal.key.project_id,
      teamId: principal.teamId,
      orgId: principal.orgId,
    });
  }
  return principal.orgId ? [{ scope: "org", id: principal.orgId }] : [];
}

export async function chainOverrides(chain: readonly PolicyRef[]) {
  if (!chain.length) return [];
  const rows = await db.orm.public.PolicyOverride.where((row, { fns }) => fns.or(...chain.map((ref) => row[policyColumn(ref)].eq(ref.id))))
    .select(...POLICY_OVERRIDE_FIELDS)
    .all();
  return chainLayers(chain, (ref) => {
    const row = rows.find((candidate) => {
      const owner = policyRefOf(candidate);
      return owner !== null && sameRef(owner, ref);
    });
    return row ? policyLayer(row) : undefined;
  });
}

const tracedEnterprises = new WeakMap<object, Promise<Enterprise>>();
const tracedPolicies = new WeakMap<object, Promise<PlatformPolicies>>();

function oncePerTrace<T>(store: WeakMap<object, Promise<T>>, trace: object | undefined, load: () => Promise<T>): Promise<T> {
  if (!trace) return load();
  const known = store.get(trace);
  if (known) return known;
  const loading = load();
  store.set(trace, loading);
  loading.catch(() => store.delete(trace));
  return loading;
}

export function requestEnterprise(principal: Principal): Promise<Enterprise> {
  return oncePerTrace(tracedEnterprises, principal.trace, getEnterprise);
}

export function resolvePolicies(principal: Principal): Promise<PlatformPolicies> {
  return oncePerTrace(tracedPolicies, principal.trace, () => loadPolicies(principal));
}

async function loadPolicies(principal: Principal): Promise<PlatformPolicies> {
  const [layers, enterprise] = await Promise.all([chainOverrides(principalChain(principal)), requestEnterprise(principal)]);
  const { pii, guardrails } = effectivePolicies(platformPoliciesOf(enterprise), layers);
  return { pii, guardrails };
}

export async function resolvePii(principal: Principal): Promise<PiiPolicy> {
  return (await resolvePolicies(principal)).pii;
}

export async function getAlertState(kind: AlertStateKind): Promise<Record<string, string>> {
  return asStringMap(await readJson(ALERT_STATE_SETTINGS[kind]));
}

export async function saveAlertState(kind: AlertStateKind, state: Record<string, string>): Promise<void> {
  await writeJson(ALERT_STATE_SETTINGS[kind], state);
}

export async function patchEnterprise(patch: Partial<Enterprise>): Promise<Enterprise> {
  const current = await getEnterprise();
  const next: Enterprise = {
    ...current,
    ...patch,
    oidc: patch.oidc ? normalizeOidc({ ...current.oidc, ...patch.oidc }) : current.oidc,
    pii: patch.pii ? { ...current.pii, ...patch.pii } : current.pii,
    s3: patch.s3 ? normalizeS3({ ...current.s3, ...patch.s3 }) : current.s3,
    catalog_jev: patch.catalog_jev ? { ...current.catalog_jev, ...patch.catalog_jev } : current.catalog_jev,
    antigravity: patch.antigravity ? { ...current.antigravity, ...patch.antigravity } : current.antigravity,
    vector_stores: patch.vector_stores ? normalizeVectorDefaults({ ...current.vector_stores, ...patch.vector_stores }) : current.vector_stores,
    compliance_archive: patch.compliance_archive
      ? normalizeComplianceArchive({ ...current.compliance_archive, ...patch.compliance_archive })
      : current.compliance_archive,
    backups: patch.backups ? normalizeBackups({ ...current.backups, ...patch.backups }) : current.backups,
    mobile_app: patch.mobile_app ? normalizeMobileApp({ ...current.mobile_app, ...patch.mobile_app }) : current.mobile_app,
  };
  const jev = next.catalog_jev ?? DEFAULT_JEV;
  const antigravity = next.antigravity ?? DEFAULT_ANTIGRAVITY;
  const archive = next.compliance_archive ?? DEFAULT_COMPLIANCE_ARCHIVE;
  const backups = next.backups ?? DEFAULT_BACKUPS;
  const mobileApp = next.mobile_app ?? DEFAULT_MOBILE_APP;
  await writeJson(SETTING_ENTERPRISE, {
    ...next,
    alert_webhooks: (next.alert_webhooks ?? []).map((hook) => ({ ...hook, secret: seal(hook.secret) })),
    catalog_jev: { ...jev, api_key: seal(jev.api_key) },
    antigravity: { client_secret: seal(antigravity.client_secret) },
    compliance_archive: storedComplianceArchive({ ...archive, password: seal(archive.password) }),
    backups: { ...backups, secret_access_key: seal(backups.secret_access_key) },
    mobile_app: { ...mobileApp, expo_access_token: seal(mobileApp.expo_access_token) },
  });
  return next;
}

export async function savePii(pii: PiiPolicy): Promise<PiiPolicy> {
  const normalized = normalizePii(pii);
  await patchEnterprise({ pii: normalized });
  return normalized;
}

export async function saveGuardrails(policy: GuardrailPolicy): Promise<GuardrailPolicy> {
  const normalized = normalizeGuardrails(policy);
  await patchEnterprise({ guardrails: normalized });
  return normalized;
}

export async function loadSettings() {
  const enterprise = await getEnterprise();
  return {
    cacheTtlSeconds: enterprise.cache_ttl_seconds ?? 0,
    semanticCache: normalizeSemanticCache(enterprise.cache_semantic),
  };
}
