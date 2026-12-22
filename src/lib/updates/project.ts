import { releaseChannel } from "@/lib/updates/release-status";

export const PROJECT_REPOSITORY = "nicolaeser/llmhub";

const REPOSITORY_URL = `https://github.com/${PROJECT_REPOSITORY}`;

export const PROJECT_AUTHOR = "Nico Laeser";

export const PROJECT_LICENSE = "MIT";

export const PROJECT_LINKS = {
  author: "https://github.com/nicolaeser",
  repository: REPOSITORY_URL,
  releases: `${REPOSITORY_URL}/releases`,
  issues: `${REPOSITORY_URL}/issues`,
  license: `${REPOSITORY_URL}/blob/main/LICENSE`,
} as const;

export function releaseUrl(version: string): string | null {
  return releaseChannel(version) ? `${PROJECT_LINKS.releases}/tag/${version}` : null;
}
