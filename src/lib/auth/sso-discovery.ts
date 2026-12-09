import "server-only";
import { readyProviderForEmail } from "@/lib/auth/identity-providers";
import { withReturnQuery } from "@/lib/auth/return-path";
import { requestMeta } from "@/lib/auth/session";
import { assertRequestRate } from "@/lib/auth/throttle";
import { clientBucket } from "@/lib/http/client-ip";
import { ssoDiscoverySchema } from "@/schemas/settings";

const MINUTE_MS = 60_000;
const CLIENT_LOOKUPS_PER_MINUTE = 20;
const LOOKUPS_PER_MINUTE = 300;

export async function discoveredProvider(raw: unknown): Promise<{ slug: string; returnPath: string | null }> {
  const { ipAddress } = await requestMeta();
  await assertRequestRate(`sso-discovery:${clientBucket(ipAddress)}`, CLIENT_LOOKUPS_PER_MINUTE, MINUTE_MS);
  await assertRequestRate("sso-discovery", LOOKUPS_PER_MINUTE, MINUTE_MS);
  const parsed = ssoDiscoverySchema.safeParse(raw);
  const provider = parsed.success ? await readyProviderForEmail(parsed.data.email) : null;
  if (!provider) throw new Error("SSO_NOT_FOUND");
  return { slug: provider.slug, returnPath: parsed.data?.return ?? null };
}

export async function discoverSsoProvider(raw: unknown): Promise<{ url: string }> {
  const { slug, returnPath } = await discoveredProvider(raw);
  const params = new URLSearchParams({ provider: slug });
  return { url: withReturnQuery(`/sso/login?${params.toString()}`, returnPath) };
}
