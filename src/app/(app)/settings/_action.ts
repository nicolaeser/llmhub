"use server";

import { runAction } from "@/lib/http/action-result";
import { loadMobileAppSettings, saveMobileAppSettings } from "@/lib/settings/mobile-app";
import type { MobileAppSettingsInput } from "@/types/app-api";
import { loadCache, loadCacheStats, saveCache } from "@/lib/settings/caching";
import { loadCatalogSettings, saveCatalogSettings, testJevConnection } from "@/lib/settings/catalog";
import { loadGeneralSettings, saveGeneralSettings } from "@/lib/settings/general";
import { loadLogging, saveLogging } from "@/lib/settings/logging-alerts";
import { loadBackups, saveBackups, startBackup, testBackups } from "@/lib/settings/backups";
import { loadComplianceArchive, retryComplianceArchive, saveComplianceArchive, testComplianceArchive } from "@/lib/settings/compliance-archive";
import { savePlatformLabelKeys } from "@/lib/settings/request-labels";
import { testFeatureModel } from "@/lib/models/feature-model-test";
import { startAppRolesCheck } from "@/lib/auth/app-roles-check";
import {
  checkOidcIssuer,
  createIdentityProvider,
  deleteIdentityProvider,
  issueScimToken,
  loadSignInSettings,
  revokeLegacyScim,
  revokeScimToken,
  setAppRolesMode,
  setIdentityProviderEnabled,
  updateIdentityProvider,
} from "@/lib/settings/sign-in";
import { loadStorageSettings, saveStorageSettings, testStorageSettings } from "@/lib/settings/storage";
import { saveBudgetAlerts } from "@/lib/tenancy/budgets";

export async function loadGeneralSettingsAction() {
  return runAction(() => loadGeneralSettings());
}

export async function saveGeneralSettingsAction(...args: Parameters<typeof saveGeneralSettings>) {
  return runAction(() => saveGeneralSettings(...args));
}

export async function loadSignInSettingsAction() {
  return runAction(() => loadSignInSettings());
}

export async function createIdentityProviderAction(...args: Parameters<typeof createIdentityProvider>) {
  return runAction(() => createIdentityProvider(...args));
}

export async function updateIdentityProviderAction(...args: Parameters<typeof updateIdentityProvider>) {
  return runAction(() => updateIdentityProvider(...args));
}

export async function setIdentityProviderEnabledAction(...args: Parameters<typeof setIdentityProviderEnabled>) {
  return runAction(() => setIdentityProviderEnabled(...args));
}

export async function deleteIdentityProviderAction(...args: Parameters<typeof deleteIdentityProvider>) {
  return runAction(() => deleteIdentityProvider(...args));
}

export async function revokeLegacyScimAction(...args: Parameters<typeof revokeLegacyScim>) {
  return runAction(() => revokeLegacyScim(...args));
}

export async function checkOidcIssuerAction(...args: Parameters<typeof checkOidcIssuer>) {
  return runAction(() => checkOidcIssuer(...args));
}

export async function setAppRolesModeAction(...args: Parameters<typeof setAppRolesMode>) {
  return runAction(() => setAppRolesMode(...args));
}

export async function startAppRolesCheckAction(...args: Parameters<typeof startAppRolesCheck>) {
  return runAction(() => startAppRolesCheck(...args));
}

export async function issueScimTokenAction(...args: Parameters<typeof issueScimToken>) {
  return runAction(() => issueScimToken(...args));
}

export async function revokeScimTokenAction(...args: Parameters<typeof revokeScimToken>) {
  return runAction(() => revokeScimToken(...args));
}

export async function loadStorageSettingsAction() {
  return runAction(() => loadStorageSettings());
}

export async function saveStorageSettingsAction(...args: Parameters<typeof saveStorageSettings>) {
  return runAction(() => saveStorageSettings(...args));
}

export async function testStorageSettingsAction(...args: Parameters<typeof testStorageSettings>) {
  return runAction(() => testStorageSettings(...args));
}

export async function loadLoggingAction() {
  return runAction(() => loadLogging());
}

export async function saveLoggingAction(...args: Parameters<typeof saveLogging>) {
  return runAction(() => saveLogging(...args));
}

export async function loadCacheAction() {
  return runAction(() => loadCache());
}

export async function loadCacheStatsAction(...args: Parameters<typeof loadCacheStats>) {
  return runAction(() => loadCacheStats(...args));
}

export async function saveCacheAction(...args: Parameters<typeof saveCache>) {
  return runAction(() => saveCache(...args));
}

export async function loadCatalogSettingsAction() {
  return runAction(() => loadCatalogSettings());
}

export async function saveCatalogSettingsAction(...args: Parameters<typeof saveCatalogSettings>) {
  return runAction(() => saveCatalogSettings(...args));
}

export async function testJevConnectionAction(...args: Parameters<typeof testJevConnection>) {
  return runAction(() => testJevConnection(...args));
}

export async function saveBudgetAlertsAction(...args: Parameters<typeof saveBudgetAlerts>) {
  return runAction(() => saveBudgetAlerts(...args));
}

export async function savePlatformLabelKeysAction(...args: Parameters<typeof savePlatformLabelKeys>) {
  return runAction(() => savePlatformLabelKeys(...args));
}

export async function testFeatureModelAction(...args: Parameters<typeof testFeatureModel>) {
  return runAction(() => testFeatureModel(...args));
}

export async function loadBackupsAction() {
  return runAction(() => loadBackups());
}

export async function saveBackupsAction(...args: Parameters<typeof saveBackups>) {
  return runAction(() => saveBackups(...args));
}

export async function testBackupsAction(...args: Parameters<typeof testBackups>) {
  return runAction(() => testBackups(...args));
}

export async function startBackupAction() {
  return runAction(() => startBackup());
}

export async function loadComplianceArchiveAction() {
  return runAction(() => loadComplianceArchive());
}

export async function saveComplianceArchiveAction(...args: Parameters<typeof saveComplianceArchive>) {
  return runAction(() => saveComplianceArchive(...args));
}

export async function testComplianceArchiveAction(...args: Parameters<typeof testComplianceArchive>) {
  return runAction(() => testComplianceArchive(...args));
}

export async function retryComplianceArchiveAction() {
  return runAction(() => retryComplianceArchive());
}

export async function loadMobileAppSettingsAction() {
  return runAction(() => loadMobileAppSettings());
}

export async function saveMobileAppSettingsAction(input: MobileAppSettingsInput) {
  return runAction(() => saveMobileAppSettings(input));
}
