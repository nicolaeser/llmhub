import "server-only";
import { digest } from "@/lib/crypto";
import { asNumber, asRecord } from "@/lib/gateway/core";
import { GateError } from "@/lib/gateway/errors";
import { systemPrincipal } from "@/lib/gateway/access/system-principal";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { meter } from "@/lib/gateway/billing/meter";
import { forwardToModel } from "@/lib/gateway/dispatch/upstream";
import { sameBaseUrl, upstreamBaseUrl } from "@/lib/gateway/upstreams/base-url";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { routableAliases } from "@/lib/models/aliases";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import { jevCallsEndpoint, jevEndpointFor, JEV_PATH } from "@/lib/gateway/catalog/jev-source";
import { JevError, jevEndpointTarget, jevStatusCode, postJevEndpoint } from "@/lib/gateway/catalog/jev-endpoint";
import {
  JEV_NONE,
  JEV_ROUND_SIZE,
  JEV_SUGGEST_CONFIDENCE,
} from "@/lib/gateway/catalog/model-catalog";
import type {
  JevCandidate,
  JevConnectionTest,
  JevErrorCode,
  JevRoute,
  JevSettings,
  JevSource,
  JevTask,
  JevVerdict,
} from "@/types/model-catalog";
import type { SystemFeature } from "@/types/gateway";

const JEV_TIMEOUT_MS = 30_000;
const JEV_FEATURE: SystemFeature = "catalog";
const JEV_QUESTION = "same_model";

export const JEV_PROBE_TASK: JevTask = {
  providerId: "",
  upstreamId: "gpt-4o",
  kind: "openai",
  vendor: "openai",
  name: "GPT-4o",
  candidates: [{ alias: "gpt-4o", label: "GPT-4o" }],
};

export function jevCustomBaseUrl(value: string, internal: boolean, current = ""): string {
  const text = value.trim();
  if (!text) throw new Error("JEV_BASE_URL_REQUIRED");
  const url = current && sameBaseUrl(text, current) ? current : upstreamBaseUrl(text);
  const strict = checkServerUrl(url, true);
  if (!strict.ok) throw new Error(strict.code === "MCP_URL_BLOCKED" ? "UPSTREAM_URL_BLOCKED" : "INVALID_URL");
  if (!checkServerUrl(url, internal).ok) throw new Error("JEV_URL_PRIVATE");
  return url;
}

export function jevEndpointUrl(settings: Pick<JevSettings, "source" | "base_url">): string {
  return jevEndpointFor(settings.source === "custom" ? settings.base_url : "");
}

export function jevRequest(task: JevTask, model: string) {
  const criteria: Record<string, string> = {};
  for (const candidate of task.candidates) criteria[candidate.alias] = candidate.label;
  criteria[JEV_NONE] = "None of these. It is a different model, size, version, snapshot, or variant.";
  return {
    model,
    state: {
      provider_kind: task.kind,
      provider_model_id: task.upstreamId,
      provider_display_name: task.name || task.upstreamId,
      vendor: task.vendor || "unknown",
    },
    questions: {
      [JEV_QUESTION]: {
        type: "choice",
        instructions:
          "Which public model alias serves exactly the same model as the provider model in the state? Different sizes, versions, snapshots, and variants such as free, thinking, online, or quantized builds are different models.",
        criteria,
      },
    },
  };
}

export function jevAnswer(json: unknown): JevVerdict | null {
  const answer = asRecord(asRecord(asRecord(json)?.answers)?.[JEV_QUESTION]);
  const choice = typeof answer?.choice === "string" ? answer.choice : "";
  if (!choice) return null;
  const probability = asRecord(answer?.probabilities)?.[choice];
  const raw = typeof probability === "number" ? probability : answer?.confidence;
  const confidence = typeof raw === "number" && Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
  return { alias: choice, confidence };
}

export function jevVerdict(task: JevTask, json: unknown): JevVerdict | null {
  const answer = jevAnswer(json);
  if (!answer || answer.alias === JEV_NONE || !task.candidates.some((candidate) => candidate.alias === answer.alias)) {
    return null;
  }
  return answer;
}

export function jevFingerprint(settings: JevSettings | undefined): string {
  if (!settings) return "";
  const parts = [
    settings.enabled,
    settings.source,
    settings.model,
    settings.alias,
    settings.api_key,
    settings.base_url,
    settings.internal,
  ];
  return digest(parts.join("|")).slice(0, 16);
}

export function jevAlias(settings: Pick<JevSettings, "alias"> | undefined): string {
  return modelAlias(settings?.alias ?? "");
}

export async function jevAliasRoutable(alias: string): Promise<boolean> {
  const wanted = modelAlias(alias);
  if (!wanted) return false;
  return (await routableAliases("internal", [wanted])).has(wanted);
}

export function jevEndpointReady(settings: JevSettings): boolean {
  if (settings.source === "system_one") return Boolean(settings.api_key);
  return settings.source === "custom" && Boolean(settings.base_url);
}

export async function jevRoute(settings: JevSettings | undefined, options: { ignoreEnabled?: boolean } = {}): Promise<JevRoute | null> {
  if (!settings || (!settings.enabled && !options.ignoreEnabled)) return null;
  if (jevCallsEndpoint(settings.source)) return jevEndpointReady(settings) ? { kind: "endpoint", settings } : null;
  const alias = jevAlias(settings);
  return (await jevAliasRoutable(alias)) ? { kind: "alias", alias } : null;
}

type JevAnswer = { verdict: JevVerdict | null; cost: number; status: number; json: unknown };

function answered(json: unknown, status: number): unknown {
  if (!jevAnswer(json)) throw new JevError("JEV_INVALID_RESPONSE", status);
  return json;
}

async function askJevAlias(alias: string, task: JevTask, feature: SystemFeature): Promise<JevAnswer> {
  const principal = systemPrincipal(feature);
  const body = jevRequest(task, alias);
  const usage = meter(principal, alias, body);
  let hit;
  try {
    hit = await forwardToModel([alias], principal, JEV_PATH, body, { pool: "internal", timeoutMs: JEV_TIMEOUT_MS });
  } catch (err) {
    await usage.fail(err);
    if (err instanceof GateError) throw new JevError(jevStatusCode(err.status), err.status, { cause: err });
    throw new JevError("JEV_FAILED", 0, { cause: err });
  }
  const metered = await usage.ok(hit, usageFromUnknown(asRecord(hit.json)?.usage, hit.json));
  const json = answered(hit.json, hit.status);
  return {
    verdict: jevVerdict(task, json),
    cost: asNumber(asRecord(asRecord(json)?.usage)?.cost, metered),
    status: hit.status,
    json,
  };
}

async function askJevEndpoint(settings: JevSettings, task: JevTask): Promise<JevAnswer> {
  const { json, status } = await postJevEndpoint(jevEndpointTarget(settings), jevRequest(task, settings.model), JEV_TIMEOUT_MS);
  answered(json, status);
  return {
    verdict: jevVerdict(task, json),
    cost: asNumber(asRecord(asRecord(json)?.usage)?.cost, 0),
    status,
    json,
  };
}

export function askJev(route: JevRoute, task: JevTask, feature: SystemFeature = JEV_FEATURE): Promise<JevAnswer> {
  return route.kind === "endpoint" ? askJevEndpoint(route.settings, task) : askJevAlias(route.alias, task, feature);
}

export function jevErrorCode(err: unknown): JevErrorCode {
  return err instanceof JevError ? err.code : "JEV_FAILED";
}

export async function probeJev(route: JevRoute, source: JevSource): Promise<JevConnectionTest> {
  const model = route.kind === "endpoint" ? route.settings.model : route.alias;
  const started = Date.now();
  try {
    const answer = await askJev(route, JEV_PROBE_TASK, "model_test");
    return {
      answered: true,
      source,
      model,
      latencyMs: Date.now() - started,
      status: answer.status,
      code: "",
      answer: jevAnswer(answer.json),
    };
  } catch (err) {
    return {
      answered: false,
      source,
      model,
      latencyMs: Date.now() - started,
      status: err instanceof JevError ? err.status : 0,
      code: jevErrorCode(err),
      answer: null,
    };
  }
}

export function jevRounds(candidates: JevCandidate[]): JevCandidate[][] {
  const rounds: JevCandidate[][] = [];
  for (let start = 0; start < candidates.length; start += JEV_ROUND_SIZE) {
    rounds.push(candidates.slice(start, start + JEV_ROUND_SIZE));
  }
  return rounds;
}

export async function askJevStaged(
  route: JevRoute,
  task: JevTask,
): Promise<{ verdict: JevVerdict | null; cost: number; calls: number }> {
  if (task.candidates.length <= JEV_ROUND_SIZE) {
    const { verdict, cost } = await askJev(route, task);
    return { verdict, cost, calls: 1 };
  }
  let cost = 0;
  let calls = 0;
  const finalists: { candidate: JevCandidate; verdict: JevVerdict }[] = [];
  for (const round of jevRounds(task.candidates)) {
    const answer = await askJev(route, { ...task, candidates: round });
    cost += answer.cost;
    calls += 1;
    const verdict = answer.verdict;
    const candidate = verdict && round.find((item) => item.alias === verdict.alias);
    if (verdict && candidate && verdict.confidence >= JEV_SUGGEST_CONFIDENCE) finalists.push({ candidate, verdict });
  }
  if (finalists.length <= 1) return { verdict: finalists[0]?.verdict ?? null, cost, calls };
  const final = await askJev(route, { ...task, candidates: finalists.map((row) => row.candidate) });
  return { verdict: final.verdict, cost: cost + final.cost, calls: calls + 1 };
}
