import type { KnowledgeSettings } from "@/types/knowledge";
import type { z } from "zod";
import type {
  alertEmailsSchema,
  alertWebhooksSchema,
  catalogSettingsSchema,
  jevSettingsInputSchema,
  generalSettingsSchema,
} from "@/schemas/settings";
import type { AlertEmails, AlertWebhook, WebhookEvent, WebhookFormat } from "@/types/alerts";
import type { MobileAppSettings } from "@/types/app-api";
import type { OidcDiscoveryFailure, OidcDiscoveryFailureDetail, OidcSettings, OidcTokenAuth } from "@/types/auth";
import type { SemanticCacheSettings } from "@/types/cache";
import type { GuardrailPolicy, PiiDetectorSettings, PiiPolicy } from "@/types/guardrails";
import type { ContentStorage } from "@/types/logs";
import type { JevSettings } from "@/types/model-catalog";
import type { AntigravitySettings } from "@/types/providers";
import type { VectorStoreDefaults } from "@/types/rag";
import type { FeatureModelChoice } from "@/types/models";
import type { S3Settings } from "@/types/s3";
import type { ComplianceArchiveSettings } from "@/types/archive";
import type { UpdaterView, UpdateStatus } from "@/types/updates";
import type { OUTBOUND_PROTOCOLS } from "@/lib/http/outbound-protocol";

export type SettingsTab =
  | "general"
  | "updates"
  | "sign-in"
  | "storage"
  | "logging"
  | "archive"
  | "cache"
  | "catalog"
  | "mobile-app";

export type OutboundProtocol = (typeof OUTBOUND_PROTOCOLS)[number];

export type GeneralSettingsInput = z.infer<typeof generalSettingsSchema>;

export type GeneralSettings = Required<GeneralSettingsInput>;

export type GeneralSettingsView = {
  canReadUsage: boolean;
  settings: GeneralSettings;
  updates: UpdateStatus;
  updater: UpdaterView | null;
  env: { appUrl: string; s3Keys: boolean; oidcSecret: boolean; smtp: boolean; redis: boolean };
  canManage: boolean;
};

export type IssuerCheck =
  | {
      ok: true;
      issuer: string;
      usesTenantId: boolean;
      tokenAuth: OidcTokenAuth;
      algorithms: string[];
      supported: boolean;
      appRoles: boolean;
    }
  | ({ ok: false; reason: OidcDiscoveryFailure } & OidcDiscoveryFailureDetail);

export type StorageSettingsView = {
  settings: S3Settings;
  keys: { accessKeyId: boolean; secretAccessKey: boolean };
  active: boolean;
  canManage: boolean;
};

export type CatalogSettings = z.infer<typeof catalogSettingsSchema>;

export type JevSettingsInput = z.infer<typeof jevSettingsInputSchema>;

export type CatalogSettingsDraft = Omit<CatalogSettings, "catalog_jev"> & { catalog_jev: Required<JevSettingsInput> };

export type CatalogSettingsView = {
  settings: CatalogSettingsDraft;
  jevKeySet: boolean;
  jevProviders: Record<string, string[]>;
  models: FeatureModelChoice[];
  canManage: boolean;
};

export type LoggingSettingsView = {
  alertWebhooks: AlertWebhookView[];
  alertRules: AlertRules;
  alertEmails: AlertEmails;
  mailEnabled: boolean;
  logRetentionDays: number;
  spendRetentionDays: number;
  usageRetentionDays: number;
  auditRetentionDays: number;
  securityRetentionDays: number;
  objectRetentionDays: number;
  fileRetentionDays: number;
  docsRetentionDays: number;
  contentRetentionDays: number;
  contentMaxGb: number;
  storage: ContentStorage | null;
  logArchive: boolean;
  logContent: boolean;
  logAttachments: boolean;
  s3Ready: boolean;
  canManage: boolean;
  budgetAlerts: { thresholds: number[]; canManage: boolean };
  labelKeys: string[];
};

export type AlertWebhookInput = z.infer<typeof alertWebhooksSchema>[number];

export type AlertEmailsInput = z.infer<typeof alertEmailsSchema>;

export type AlertWebhookView = {
  id: string;
  url: string;
  format: WebhookFormat;
  events: WebhookEvent[];
  secretSet: boolean;
};

export type AlertRules = {
  spendAnomalyFactor: number;
  spendAnomalyMinCost: number;
  keyExpiryWarningDays: number;
  errorRatePercent: number;
  trafficWindowMinutes: number;
  trafficMinRequests: number;
  latencyP95Ms: number;
  latencyFactor: number;
};

export type AlertWebhookDraft = AlertWebhookInput & {
  key: string;
  secretSet: boolean;
};

export type Enterprise = {
  oidc?: OidcSettings;
  alert_webhooks?: AlertWebhook[];
  log_retention_days?: number;
  spend_retention_days?: number;
  usage_retention_days?: number;
  audit_retention_days?: number;
  security_retention_days?: number;
  object_retention_days?: number;
  file_retention_days?: number;
  docs_retention_days?: number;
  cache_ttl_seconds?: number;
  cache_semantic?: SemanticCacheSettings;
  log_archive?: boolean;
  log_content?: boolean;
  log_attachments?: boolean;
  content_retention_days?: number;
  content_max_gb?: number;
  pii?: PiiPolicy;
  pii_detector?: PiiDetectorSettings;
  guardrails?: GuardrailPolicy;
  s3?: S3Settings;
  compliance_archive?: ComplianceArchiveSettings;
  budget_alert_thresholds?: number[];
  label_keys?: string[];
  spend_anomaly_factor?: number;
  spend_anomaly_min_cost?: number;
  key_expiry_warning_days?: number;
  error_rate_threshold?: number;
  traffic_window_minutes?: number;
  traffic_min_requests?: number;
  latency_p95_ms?: number;
  latency_factor?: number;
  alert_emails?: AlertEmails;
  registration_enabled?: boolean;
  catalog_jev?: JevSettings;
  antigravity?: AntigravitySettings;
  catalog_auto_routes?: boolean;
  catalog_min_confidence?: number;
  update_check?: boolean;
  auto_update?: boolean;
  outbound_protocol?: OutboundProtocol;
  vector_stores?: VectorStoreDefaults;
  knowledge?: KnowledgeSettings;
  mobile_app?: MobileAppSettings;
};
