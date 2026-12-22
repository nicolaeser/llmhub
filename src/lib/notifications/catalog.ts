import type { NotificationCategory, NotificationParams, NotificationSeverity } from "@/types/notifications";

export type NotificationTypeSpec = { category: NotificationCategory; severity: NotificationSeverity };

export const NOTIFICATION_TYPES: Record<string, NotificationTypeSpec> = {
  budget_threshold: { category: "budgets", severity: "warning" },
  limit_near: { category: "limits", severity: "warning" },
  limit_exhausted: { category: "limits", severity: "critical" },
  limit_reset: { category: "limits", severity: "info" },
  key_expiring: { category: "keys", severity: "warning" },
  key_blocked: { category: "keys", severity: "warning" },
  provider_unhealthy: { category: "providers", severity: "critical" },
  provider_recovered: { category: "providers", severity: "info" },
  deployment_unhealthy: { category: "providers", severity: "warning" },
  deployment_recovered: { category: "providers", severity: "info" },
  account_signed_out: { category: "providers", severity: "warning" },
  upstream_exhaustion: { category: "providers", severity: "critical" },
  connect_link_revoked: { category: "providers", severity: "warning" },
  connect_link_error: { category: "providers", severity: "warning" },
  connect_share_first_use: { category: "providers", severity: "info" },
  connect_account_withheld: { category: "providers", severity: "warning" },
  connect_invite_refused: { category: "providers", severity: "warning" },
  spend_anomaly: { category: "spend", severity: "warning" },
  error_rate_spike: { category: "traffic", severity: "warning" },
  latency_spike: { category: "traffic", severity: "warning" },
  models_changed: { category: "models", severity: "info" },
  sign_in_new: { category: "security", severity: "info" },
  app_device_added: { category: "security", severity: "info" },
  password_changed: { category: "security", severity: "warning" },
  two_factor_changed: { category: "security", severity: "warning" },
  recovery_code_used: { category: "security", severity: "warning" },
  passkey_added: { category: "security", severity: "info" },
  passkey_removed: { category: "security", severity: "warning" },
  management_key_created: { category: "security", severity: "info" },
  management_key_revoked: { category: "security", severity: "info" },
  sessions_revoked: { category: "security", severity: "warning" },
  credentials_suspended: { category: "security", severity: "critical" },
  credentials_restored: { category: "security", severity: "info" },
  role_changed: { category: "security", severity: "info" },
  emergency_sign_in: { category: "security", severity: "critical" },
  session_recheck_required: { category: "security", severity: "warning" },
  sign_in_settings_changed: { category: "security", severity: "warning" },
  pii_blocked: { category: "safety", severity: "warning" },
  update_available: { category: "updates", severity: "info" },
  update_finished: { category: "updates", severity: "info" },
  update_failed: { category: "updates", severity: "critical" },
  archive_failed: { category: "system", severity: "critical" },
  backup_failed: { category: "system", severity: "critical" },
  digest_daily: { category: "digest", severity: "info" },
  digest_weekly: { category: "digest", severity: "info" },
};

export function notificationSpec(type: string): NotificationTypeSpec | null {
  return Object.hasOwn(NOTIFICATION_TYPES, type) ? NOTIFICATION_TYPES[type] : null;
}

export function timeSensitive(type: string, params: NotificationParams): boolean {
  const spec = notificationSpec(type);
  if (!spec) return false;
  if (spec.category === "security" || type === "limit_exhausted") return true;
  return type === "budget_threshold" && typeof params.threshold === "number" && params.threshold >= 100;
}

export function budgetSeverity(threshold: number): NotificationSeverity {
  if (threshold >= 100) return "critical";
  if (threshold >= 80) return "warning";
  return "info";
}
