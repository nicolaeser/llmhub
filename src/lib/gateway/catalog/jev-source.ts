import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { DEFAULT_JEV_MODEL, JEV_DEFAULT_BASE_URL } from "@/lib/gateway/catalog/model-catalog";
import type { JevSettings, JevSource } from "@/types/model-catalog";

export const JEV_SOURCES = ["system_one", "custom", "provider"] as const satisfies readonly JevSource[];

export const JEV_PATH = "/systemone";

export const DEFAULT_JEV_SETTINGS: JevSettings = {
  enabled: false,
  source: "system_one",
  model: DEFAULT_JEV_MODEL,
  alias: "",
  api_key: "",
  base_url: "",
  internal: false,
};

function trimmedBase(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function isJevSource(value: unknown): value is JevSource {
  return JEV_SOURCES.some((source) => source === value);
}

export function isDefaultJevBaseUrl(value: string): boolean {
  return trimmedBase(value) === JEV_DEFAULT_BASE_URL;
}

export function jevCallsEndpoint(source: JevSource): boolean {
  return source !== "provider";
}

export function jevEndpointFor(baseUrl: string): string {
  const base = trimmedBase(baseUrl) || JEV_DEFAULT_BASE_URL;
  return `${base.endsWith("/v1") ? base : `${base}/v1`}${JEV_PATH}`;
}

export function legacyJevSource(apiKey: string, baseUrl: string): JevSource {
  if (trimmedBase(baseUrl) && !isDefaultJevBaseUrl(baseUrl)) return "custom";
  if (apiKey || trimmedBase(baseUrl)) return "system_one";
  return "provider";
}

export function legacyJevSettings(input: {
  enabled: boolean;
  model: string;
  api_key: string;
  base_url: string;
}): JevSettings {
  const source = legacyJevSource(input.api_key, input.base_url);
  return {
    enabled: input.enabled,
    source,
    model: input.model,
    alias: source === "provider" ? modelAlias(input.model || DEFAULT_JEV_MODEL) : "",
    api_key: input.api_key,
    base_url: source === "custom" ? trimmedBase(input.base_url) : "",
    internal: source === "custom",
  };
}
