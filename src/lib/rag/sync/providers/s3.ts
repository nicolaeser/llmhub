import { authorizationHeader, sha256Hex } from "@/lib/s3/sign";
import { presetEndpoint, s3Preset } from "@/lib/s3/presets";
import { defaultAwsEndpoint, objectUrl, originOf, resolveAddressing } from "@/lib/s3/url";
import { contentTypeFor, numberOf, relativeTo, textOf, urlSegment } from "@/lib/rag/sync/files";
import { SyncError } from "@/lib/rag/sync/http";
import { parseXml, xmlChild, xmlChildren, xmlText } from "@/lib/rag/sync/xml";
import type { S3AddressingSetting, S3AddressingStyle } from "@/types/s3";
import type { BrowseEntry, ConnectorContext, SyncConnector, SyncHttpResponse, SyncItem } from "@/types/knowledge-sync";

const PAGE_SIZE = 1000;
const BROWSE_LIMIT = 500;

type S3Target = { endpoint: string; region: string; addressing: S3AddressingStyle; bucket: string };

export function s3Endpoint(config: Record<string, unknown>): string {
  const explicit = textOf(config.endpoint).trim();
  if (explicit) return originOf(explicit);
  const preset = s3Preset(textOf(config.preset));
  const region = textOf(config.region) || preset.region;
  if (preset.id === "aws" || preset.id === "custom") return defaultAwsEndpoint(region);
  return originOf(presetEndpoint(preset, region));
}

function targetOf(ctx: ConnectorContext, bucket: string): S3Target {
  const config = ctx.connection.config;
  const endpoint = s3Endpoint(config);
  if (/[{}]/.test(endpoint)) throw new SyncError("CONNECTION_URL_BLOCKED");
  const setting = (textOf(config.addressing) || "auto") as S3AddressingSetting;
  const addressing = bucket ? resolveAddressing({ addressing: setting, bucket, endpoint }) : "path";
  return { endpoint, region: textOf(config.region) || "us-east-1", addressing: addressing === "domain" ? "path" : addressing, bucket };
}

function listUrl(target: S3Target): URL {
  const url = new URL(target.endpoint);
  if (!target.bucket) {
    url.pathname = "/";
    return url;
  }
  if (target.addressing === "virtual-hosted") {
    url.hostname = `${target.bucket}.${url.hostname}`;
    url.pathname = "/";
  } else {
    url.pathname = `/${urlSegment(target.bucket)}`;
  }
  return url;
}

async function signed(
  ctx: ConnectorContext,
  target: S3Target,
  url: URL,
  opts: { maxBytes?: number; accept?: number[] } = {},
): Promise<SyncHttpResponse> {
  const { authorization, headers } = authorizationHeader({
    method: "GET",
    url,
    region: target.region,
    accessKeyId: textOf(ctx.connection.config.accessKeyId),
    secretAccessKey: ctx.connection.secret.secretAccessKey ?? "",
    bodySha256: sha256Hex(""),
  });
  const sent = Object.fromEntries(Object.entries(headers).filter(([name]) => name !== "host"));
  return ctx.http.request(url.toString(), { headers: { ...sent, authorization }, maxBytes: opts.maxBytes, accept: opts.accept });
}

function s3Code(body: string): string {
  return /<Code>([^<]{1,80})<\/Code>/.exec(body)?.[1] ?? "";
}

export const s3Connector: SyncConnector = {
  provider: "s3",
  delta: false,
  minIntervalMs: 0,

  async test(ctx) {
    const target = targetOf(ctx, "");
    const response = await signed(ctx, target, listUrl(target), { accept: [403] });
    if (response.status === 403) {
      if (s3Code(response.text()) !== "AccessDenied") throw new SyncError("CONNECTION_REJECTED", 403);
      return { account: textOf(ctx.connection.config.accessKeyId), detail: "buckets_hidden" };
    }
    const buckets = xmlChildren(xmlChild(parseXml(response.text()), "listallmybucketsresult", "buckets"), "bucket");
    return { account: textOf(ctx.connection.config.accessKeyId), detail: `buckets:${buckets.length}` };
  },

  async browse(ctx, location) {
    const bucket = location.bucket ?? "";
    if (!bucket) {
      const target = targetOf(ctx, "");
      const response = await signed(ctx, target, listUrl(target));
      const buckets = xmlChildren(xmlChild(parseXml(response.text()), "listallmybucketsresult", "buckets"), "bucket");
      return buckets.slice(0, BROWSE_LIMIT).map((node): BrowseEntry => {
        const name = xmlText(node, "name");
        return { id: name, name, kind: "bucket", hint: "", config: { bucket: name, prefix: "" }, browsable: true };
      });
    }
    const target = targetOf(ctx, bucket);
    const url = listUrl(target);
    url.searchParams.set("list-type", "2");
    url.searchParams.set("delimiter", "/");
    url.searchParams.set("max-keys", String(BROWSE_LIMIT));
    if (location.prefix) url.searchParams.set("prefix", location.prefix);
    const result = xmlChild(parseXml((await signed(ctx, target, url)).text()), "listbucketresult");
    return xmlChildren(result, "commonprefixes").map((node): BrowseEntry => {
      const prefix = xmlText(node, "prefix");
      const name = prefix.replace(/\/$/, "").split("/").pop() ?? prefix;
      return { id: prefix, name, kind: "folder", hint: prefix, config: { bucket, prefix }, browsable: true };
    });
  },

  async listPage(ctx, source, state) {
    const bucket = textOf(source.bucket);
    const prefix = textOf(source.prefix);
    const target = targetOf(ctx, bucket);
    const url = listUrl(target);
    url.searchParams.set("list-type", "2");
    url.searchParams.set("max-keys", String(PAGE_SIZE));
    if (prefix) url.searchParams.set("prefix", prefix);
    if (typeof state === "string" && state) url.searchParams.set("continuation-token", state);
    const result = xmlChild(parseXml((await signed(ctx, target, url)).text()), "listbucketresult");
    if (!result) throw new SyncError("CONNECTION_RESPONSE_INVALID");
    const items = xmlChildren(result, "contents")
      .map((node): SyncItem | null => {
        const key = xmlText(node, "key");
        if (!key || key.endsWith("/")) return null;
        const name = key.split("/").pop() ?? key;
        return {
          externalId: key,
          path: relativeTo(prefix, key) || name,
          name,
          version: xmlText(node, "etag").replace(/"/g, "") || xmlText(node, "lastmodified"),
          size: numberOf(xmlText(node, "size")),
          contentType: contentTypeFor(name),
          title: name,
          ref: {},
        };
      })
      .filter((item): item is SyncItem => item !== null);
    const truncated = xmlText(result, "istruncated") === "true";
    const next = xmlText(result, "nextcontinuationtoken");
    return { items, next: truncated && next ? next : null };
  },

  async fetch(ctx, source, item) {
    const bucket = textOf(source.bucket);
    const target = targetOf(ctx, bucket);
    const url = objectUrl(
      { endpoint: target.endpoint, region: target.region, bucket, prefix: "", addressing: target.addressing, publicBaseUrl: "" },
      item.externalId,
    );
    const response = await signed(ctx, target, url, { maxBytes: ctx.fileBytes });
    return { payload: response.bytes, filename: item.name, contentType: item.contentType, title: item.title };
  },
};
